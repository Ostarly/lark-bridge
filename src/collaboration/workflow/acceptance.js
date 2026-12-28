import { readFrozenText } from '../artifacts.js';
import { planMarkdownPages } from '../../delivery/planner.js';
import { chunkText } from '../../delivery/markdown.js';
import { CollabError } from '../errors.js';
import { newId, required, parseJson, eventOp, blockIfStalled } from './shared.js';

export async function deliveryPages(workflow, project, acceptedId, summary) {
  const created = await workflow.db.get(`SELECT payload_json FROM events WHERE project_id=? AND type='project.created'`, [project.project_id]);
  if (!parseJson(created?.payload_json, {}).proposalId) {
    return chunkText(summary, 3000, 110000).map(text => ({ format: 'markdown', content: { text } }));
  }
  // 最后一个 attempt 此时尚未提交 ACCEPTED；只纳入它和已经验收的版本。
  const rows = await workflow.db.all(`SELECT w.title,a.attempt_id FROM work_items w JOIN attempts a ON a.work_item_id=w.work_item_id
      WHERE w.project_id=? AND (a.status='accepted' OR a.attempt_id=?) ORDER BY w.created_at,w.rowid`, [project.project_id, acceptedId]);
  const sections = [];
  for (const row of rows) {
    const parts = readFrozenText(await workflow.listArtifacts(row.attempt_id));
    if (!parts.length) throw new CollabError('缺少冻结成果', 'artifact_missing');
    if (rows.length > 1) sections.push(`## ${row.title}`);
    sections.push(...parts.map(part => part.text));
  }
  const { pages } = planMarkdownPages({
    markdown: sections.join('\n\n'), limits: { maxCardBytes: 16000 },
    renderPage: ({ blocks, pageNumber, pageCount }) => ({
      schema: '2.0',
      header: { template: 'green', title: { tag: 'plain_text', content: `${project.title.slice(0, 80)} · 已验收 ${pageNumber}/${pageCount}` } },
      body: { elements: blocks.map(block => ({ tag: 'markdown', content: block.text })) },
    }),
  });
  if (!pages.length) throw new CollabError('没有可交付正文', 'artifact_missing');
  return pages.map(({ card }) => ({ format: 'card', content: { card } }));
}

export async function acceptanceOps(workflow, { workItem, project, attempt, eventType, actor, reason, evidence }) {
  const at = workflow.now();
  const acceptedId = attempt.attempt_id;
  if (!await workflow._matchesExactOutput(workItem, acceptedId)) {
    throw new CollabError('冻结成果未匹配指定原文', 'exact_output_mismatch');
  }
  const operations = [
    {
      method: 'assertChange',
      sql: `UPDATE work_items
              SET status = 'ACCEPTED', blocked_reason = NULL,
                  status_version = status_version + 1, updated_at = ?
              WHERE work_item_id = ? AND status = 'REVIEWING' AND status_version = ?`,
      params: [at, workItem.work_item_id, workItem.status_version],
      message: 'work_item_state_changed',
    },
    {
      method: 'run',
      sql: "UPDATE attempts SET status = 'accepted', updated_at = ? WHERE attempt_id = ?",
      params: [at, acceptedId],
    },
  ];
  const deps = await workflow.db.all(
    `SELECT d.work_item_id, wi.* FROM task_dependencies d
       JOIN work_items wi ON wi.work_item_id = d.work_item_id
       WHERE d.depends_on_work_item_id = ?`,
    [workItem.work_item_id],
  );
  for (const dependent of deps) {
    if (dependent.status !== 'CREATED') continue;
    const depAttempt = await workflow.db.get(
      'SELECT * FROM attempts WHERE work_item_id = ? AND attempt_number = ?',
      [dependent.work_item_id, dependent.current_attempt],
    );
    const contract = parseJson(dependent.contract_json, {});
    const jobId = newId('job');
    operations.push(
      {
        // 在写事务内判断最后一个依赖，避免两个上游并发通过时都看见对方尚未通过。
        method: 'run',
        sql: `UPDATE work_items SET status = 'READY', status_version = status_version + 1, updated_at = ?
                WHERE work_item_id = ? AND status = 'CREATED' AND NOT EXISTS (
                  SELECT 1 FROM task_dependencies d JOIN work_items w ON w.work_item_id=d.depends_on_work_item_id
                  WHERE d.work_item_id=work_items.work_item_id AND w.status<>'ACCEPTED')`,
        params: [at, dependent.work_item_id],
      },
      {
        method: 'run',
        sql: `INSERT OR IGNORE INTO jobs (
            job_id, team_id, project_id, work_item_id, attempt_id, target_bot_id,
            job_type, status, available_at, repository, estimated_cost_usd,
            idempotency_key, payload_json, created_at, updated_at
          ) SELECT ?, ?, ?, ?, ?, ?, 'worker', 'pending', ?, ?, ?, ?, ?, ?, ? WHERE changes()=1`,
        params: [
          jobId, dependent.team_id, dependent.project_id, dependent.work_item_id,
          depAttempt.attempt_id, dependent.worker_bot_id, at,
          dependent.repository, Number(contract.estimatedCostUsd || 0),
          `work:${dependent.work_item_id}:${dependent.current_attempt}`,
          JSON.stringify({
            workItemId: dependent.work_item_id,
            attemptId: depAttempt.attempt_id,
            attemptNumber: dependent.current_attempt,
            workerBotId: dependent.worker_bot_id,
            reviewerBotIds: parseJson(dependent.reviewer_bot_ids_json, []),
            reviewMode: dependent.review_mode,
            objective: dependent.objective,
            acceptance: contract.acceptance || [],
            estimatedCostUsd: Number(contract.estimatedCostUsd || 0),
          }),
          at, at,
        ],
      },
    );
  }
  const others = await workflow.db.all(
    `SELECT work_item_id, status FROM work_items
       WHERE project_id = ? AND work_item_id <> ?`,
    [project.project_id, workItem.work_item_id],
  );
  const allAccepted = others.every((row) => row.status === 'ACCEPTED');
  if (allAccepted) {
    const items = await workflow.db.all(
      'SELECT title, worker_bot_id FROM work_items WHERE project_id = ? ORDER BY created_at, work_item_id',
      [project.project_id],
    );
    const summary = [
      `# ${project.title} 已验收`,
      '',
      project.requirement_text,
      '',
      '## 工作项',
      ...items.map((row) => `- ${row.title}（ACCEPTED，${row.worker_bot_id}）`),
    ].join('\n');
    const chunks = await workflow._deliveryPages(project, acceptedId, summary);
    const dedupeKey = `project:${project.project_id}:accepted`;
    const outboxOps = chunks.map(({ format, content }, index) => ({
      method: 'run',
      sql: `INSERT OR IGNORE INTO outbox (
          outbox_id, team_id, project_id, event_type, target_chat_id,
          target_thread_id, format, content_json, chunk_index, chunk_count,
          status, attempt_count, idempotency_key, dedupe_key, created_at, updated_at
        ) VALUES (?, ?, ?, 'project.accepted', ?, ?, ?, ?, ?, ?,
                  'pending', 0, ?, ?, ?, ?)`,
      params: [
        newId('ob'), workItem.team_id, project.project_id, project.chat_id,
        project.thread_root_message_id, format, JSON.stringify(content), index,
        chunks.length, `${dedupeKey}:${index}`, dedupeKey, at, at,
      ],
    }));
    operations.push(
      {
        method: 'assertChange',
        sql: `UPDATE projects
                SET status = 'ACCEPTED', blocked_reason = NULL,
                    status_version = status_version + 1, updated_at = ?
                WHERE project_id = ? AND status IN ('PLANNING', 'RUNNING', 'REVIEWING')
                  AND status_version = ?`,
        params: [at, project.project_id, project.status_version],
        message: 'project_state_changed',
      },
      ...outboxOps,
      eventOp({
        teamId: workItem.team_id, projectId: project.project_id,
        type: 'project.accepted', actorType: actor?.userType === 'bot' ? 'bot' : 'user',
        actorId: actor?.botId || actor?.userId || 'system',
        idempotencyKey: `project.accepted:${project.project_id}`,
        payload: { workItemId: workItem.work_item_id, chunks: chunks.length }, now: at,
      }),
    );
  }
  if (!allAccepted) operations.push(blockIfStalled(project.project_id, at));
  operations.push(eventOp({
    teamId: workItem.team_id, projectId: project.project_id,
    workItemId: workItem.work_item_id, attemptId: acceptedId,
    type: eventType, actorType: actor?.userType === 'bot' ? 'bot' : 'user',
    actorId: actor?.botId || actor?.userId || 'system', reason,
    idempotencyKey: `${eventType}:${acceptedId}`,
    payload: { reason, evidence }, now: at,
  }));
  return operations;
}

export async function acceptWorkItemManually(workflow, {
  teamId, scope, actor, workItemId, reason, evidence = {},
} = {}) {
  const team = await workflow.teams.requireOwner({ teamId, scope, actor });
  const workItem = await workflow.db.get('SELECT * FROM work_items WHERE work_item_id = ?', [workItemId]);
  if (!workItem || workItem.team_id !== team.teamId) {
    throw new CollabError('工作项不存在', 'work_item_not_found');
  }
  if (workItem.status !== 'REVIEWING') {
    throw new CollabError('工作项不在待验收状态', 'invalid_state');
  }
  const attempt = await workflow.db.get(
    'SELECT * FROM attempts WHERE work_item_id = ? AND attempt_number = ?',
    [workItem.work_item_id, workItem.current_attempt],
  );
  const pending = await workflow.db.get(
    `SELECT count(*) AS count FROM review_assignments
       WHERE attempt_id = ? AND status IN ('pending', 'failed')`,
    [attempt.attempt_id],
  );
  if (pending.count > 0) {
    throw new CollabError('仍有待处理或失效的审查分配，不能人工验收', 'reviews_pending');
  }
  const project = await workflow.db.get('SELECT * FROM projects WHERE project_id = ?', [workItem.project_id]);
  const cleanReason = required(reason, 'reason');
  const ops = await workflow._acceptanceOps({
    workItem, project, attempt, eventType: 'work_item.manual_accepted',
    actor, reason: cleanReason, evidence,
  });
  try {
    await workflow.db.transaction(ops);
  } catch (err) {
    if (/work_item_state_changed|project_state_changed/.test(err.message)) {
      throw new CollabError('工作项状态已变化', 'stale_state');
    }
    throw err;
  }
  return workflow.getWorkItemView(workItem.work_item_id);
}
