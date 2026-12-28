import { createPoller } from './poll.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { readFrozenText } from './artifacts.js';
import { CollabError } from './errors.js';
import { isolationForRole } from './isolation.js';

const VERDICTS = new Set(['PASS', 'REWORK', 'BLOCKED']);

function parseJsonText(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [trimmed, fenced?.[1]?.trim()].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // 尝试下一个候选
    }
  }
  return null;
}

function normalizeReviewResult(result) {
  let verdict = result?.verdict;
  let findings = result?.findings;
  let evidence = result?.evidence;
  if (!VERDICTS.has(verdict)) {
    const parsed = parseJsonText(result?.text);
    if (parsed && VERDICTS.has(parsed.verdict)) {
      verdict = parsed.verdict;
      findings = parsed.findings ?? findings;
      evidence = parsed.evidence ?? evidence;
    }
  }
  if (!VERDICTS.has(verdict)) return null;
  const normalizedFindings = Array.isArray(findings) ? findings : [];
  if (verdict === 'REWORK' && normalizedFindings.length === 0) {
    return {
      verdict: 'BLOCKED',
      findings: [{ issue: 'REWORK 缺少问题清单', priority: 'high' }],
      evidence: evidence && typeof evidence === 'object' ? evidence : {},
    };
  }
  return {
    verdict,
    findings: normalizedFindings,
    evidence: evidence && typeof evidence === 'object' ? evidence : {},
  };
}

function resolveActualCost(result, job) {
  const value = Number(result?.costUsd);
  if (result?.costUsd !== null && result?.costUsd !== undefined && Number.isFinite(value) && value >= 0) {
    return value;
  }
  const estimate = Number(job?.estimatedCostUsd);
  return Number.isFinite(estimate) && estimate >= 0 ? estimate : 0;
}

function buildWorkerPrompt({ contract, workItem, job, prior, dependencies }) {
  const lines = [
    '你是协作团队中的 Worker。请严格按合同完成工作并给出可冻结的成果。不得代写独立审查结论。',
    `工作项：${workItem.title}`,
    `目标：${contract.objective || workItem.objective}`,
  ];
  if (contract.exactOutput == null) lines.push('直接回复完整正文，或使用 collab_write 将完整正文写入本轮 result.md，最后仅回复一行「交付文件：result.md」。不要提交摘要或索引。');
  if (contract.repository) lines.push(`仓库：${contract.repository}`);
  if (contract.baseRevision) lines.push(`基线版本：${contract.baseRevision}`);
  if (Array.isArray(contract.allowedPaths) && contract.allowedPaths.length) {
    lines.push(`允许写入范围：${contract.allowedPaths.join('、')}`);
  }
  if (Array.isArray(contract.constraints) && contract.constraints.length) {
    lines.push(`约束：${contract.constraints.join('；')}`);
  }
  if (contract.exactOutput != null) {
    lines.push(`完整成果必须逐字等于以下 JSON 字符串的内容（不含引号，不附加包装）：${JSON.stringify(contract.exactOutput)}`);
  }
  if (Array.isArray(contract.acceptance) && contract.acceptance.length) {
    lines.push('验收标准：');
    for (const item of contract.acceptance) lines.push(`- ${item}`);
  }
  lines.push(...dependencies);
  const findings = job?.payload?.findings;
  if (Array.isArray(findings) && findings.length) {
    lines.push(`整改意见：${JSON.stringify(findings)}`);
    lines.push('以下是上轮冻结成果，请修订后提交完整新版本，不要只交付差异。');
    for (const artifact of prior) lines.push(artifact.text);
  }
  return lines.join('\n');
}

function buildReviewerPrompt({ contract, workItem, artifacts, job, contents, dependencies }) {
  const lines = [
    '你是协作团队中的独立 Reviewer。请只读检查冻结成果，独立给出 PASS / REWORK / BLOCKED 结论。',
    '本次独立核对由你执行，在 evidence 写明依据。只对 Worker 能修正的成果问题要求 REWORK；无法核实的必要流程证据应标记 BLOCKED，不可虚构。',
    ...((contract.constraints || []).map((constraint) => `约束：${constraint}`)),
    `工作项：${workItem.title}`,
    `目标：${contract.objective || workItem.objective}`,
  ];
  if (contract.exactOutput != null) {
    lines.push(`完整成果必须逐字等于以下 JSON 字符串的内容（不含引号，不附加包装）：${JSON.stringify(contract.exactOutput)}`);
  }
  if (Array.isArray(contract.acceptance) && contract.acceptance.length) {
    lines.push('验收标准：');
    for (const item of contract.acceptance) lines.push(`- ${item}`);
  }
  lines.push(...dependencies, '冻结成果：');
  for (const artifact of artifacts) {
    lines.push(`- [${artifact.kind} v${artifact.version}] ${artifact.location} (${artifact.checksum})`);
  }
  for (const part of contents) {
    if (!part.text) continue;
    lines.push(`--- ${part.kind} v${part.version} 内容全文 ---`);
    lines.push(part.text);
    lines.push('--- 全文结束 ---');
  }
  const reworkFindings = job.payload?.findings;
  if (Array.isArray(reworkFindings) && reworkFindings.length) {
    lines.push(`历史整改意见：${JSON.stringify(reworkFindings)}`);
  }
  if (job.retryCount || job.payload?.recoveredFrom) lines.push('上轮执行异常或送审材料已修复。请控制推理长度，逐项简明核对，保留具体证据，只返回一个 JSON 对象。');
  lines.push('请输出 JSON：{"verdict":"PASS|REWORK|BLOCKED","findings":[],"evidence":{}}');
  return lines.join('\n');
}

/**
 * 本机 Job Runner：只领取当前 Bot 的 Job，在独立 session key 下调用受限 Runtime，
 * 冻结成果后交给 WorkflowService 推进审查/整改。IPC 只提示有工作，权限仍由 DB 复核。
 */
export class CollaborationRunner {
  constructor({
    workflow, db, botId, execute, artifactStore, isolation,
    notify, onSettled, maxConcurrency = 1, log = null, pollIntervalMs = 2000, workRoot = null, leaseMs = 60_000,
  } = {}) {
    if (!workflow || !db || !botId || typeof execute !== 'function' || !artifactStore) {
      throw new CollabError('CollaborationRunner 参数不完整', 'invalid_config');
    }
    this.workflow = workflow;
    this.db = db;
    this.botId = botId;
    this.execute = execute;
    this.artifactStore = artifactStore;
    this.isolation = isolation || { readOnlyReady: false, writeReady: false, reason: '未评估隔离状态' };
    this.notify = notify;
    this.onSettled = onSettled;
    this.maxConcurrency = maxConcurrency;
    this.slots = new Set();
    this.claiming = null;
    this.log = log;
    this.leaseMs = leaseMs;
    this.workRoot = workRoot || this.isolation.isolatedWorkspaceRoot || join(artifactStore.rootDir, 'work');
    this.stopped = null; // 未启动定时器时也支持手动 tick。
    this.poll = createPoller(pollIntervalMs, async () => {
      // 定时扫描只等领取完成，慢任务不能阻止其他槽位定期补查。
      const processed = await this._fillSlots();
      return processed || this.running;
    }, err => this._log('warn', '协作调度失败', { error: err.message }));
  }

  get running() { return this.slots.size > 0; }

  start() {
    this.stopped = false;
    this.poll.start();
  }

  async stop() {
    this.stopped = true;
    await this.poll.stop();
    await this.claiming;
    await Promise.allSettled([...this.slots]);
  }

  async wake() {
    if (this.stopped !== false) return null;
    return this.tick();
  }

  _log(level, message, fields = {}) {
    if (this.log && typeof this.log[level] === 'function') {
      this.log[level](message, { botId: this.botId, ...fields });
    }
  }

  async _notifyRole(workItemId, jobType) {
    if (!this.notify) return;
    try {
      const rows = await this.db.all(
        `SELECT target_bot_id FROM jobs
         WHERE work_item_id = ? AND job_type = ? AND status = 'pending'`,
        [workItemId, jobType],
      );
      for (const row of rows) {
        if (row.target_bot_id !== this.botId) {
          try {
            await this.notify(row.target_bot_id, { workItemId, jobType });
          } catch (err) {
            this._log('warn', '通知目标 Bot 失败，等待轮询补偿', {
              targetBotId: row.target_bot_id, error: err.message,
            });
          }
        }
      }
    } catch (err) {
      this._log('warn', '查询待通知 Job 失败', { workItemId, error: err.message });
    }
  }

  _fillSlots(batch) {
    if (this.stopped || this.claiming || this.slots.size >= this.maxConcurrency) return 0;
    this.claiming = this._claimAvailable(batch).finally(() => { this.claiming = null; });
    return this.claiming;
  }

  async _claimAvailable(batch) {
    let processed = 0;
    try {
      // 串行领取、并行执行，空队列只查询一次。并发资格仍以数据库事务为准。
      while (!this.stopped && this.slots.size < this.maxConcurrency) {
        const job = await this.workflow.claimJob({ botId: this.botId, leaseMs: this.leaseMs });
        if (!job) break;
        if (this.stopped) {
          await this.workflow.releaseUnstarted(job, this.botId);
          break;
        }
        const slot = this.runJob(job).catch(err => {
          this._log('warn', '协作任务失败', { error: err.message });
        }).finally(() => {
          this.slots.delete(slot);
          if (!this.stopped) {
            this.poll.wake();
            this.onSettled?.();
          }
        });
        this.slots.add(slot);
        batch?.add(slot);
        processed++;
      }
    } catch (err) {
      this._log('warn', '领取 Job 失败', { error: err.message });
    }
    return processed;
  }

  // 手动 tick 仍然等待本轮领到的任务，任一任务结束后即可补位。
  async tick() {
    if (this.stopped || this.claiming || this.slots.size >= this.maxConcurrency) return { processed: 0, skipped: true };
    const batch = new Set();
    let processed = 0;
    for (;;) {
      processed += await this._fillSlots(batch);
      if (!batch.size) return { processed };
      await Promise.race(batch);
      for (const slot of batch) if (!this.slots.has(slot)) batch.delete(slot);
    }
  }

  async runJob(job) {
    const timer = setInterval(() => {
      void this.workflow.renewLease({
        jobId: job.jobId, botId: this.botId, leaseGeneration: job.leaseGeneration, leaseMs: this.leaseMs,
      }).catch((err) => {
        this._log('warn', '协作租约续期失败', { jobId: job.jobId, error: err.message });
        if (err.code === 'lease_invalid') this.execute.stopJob?.(job.jobId);
      });
    }, Math.max(1, Math.floor(this.leaseMs / 3)));
    timer.unref?.();
    try {
      return await this._executeJob(job);
    } finally {
      clearInterval(timer);
    }
  }

  async _executeJob(job) {
    if (job.jobType === 'worker') return this._runWorker(job);
    if (job.jobType === 'reviewer') return this._runReviewer(job);
    return this._fail(job, `不支持的 Job 类型：${job.jobType}`);
  }

  async _fail(job, reason, actualCostUsd = 0) {
    try {
      const failed = await this.workflow.failJob({
        jobId: job.jobId,
        botId: this.botId,
        leaseGeneration: job.leaseGeneration,
        reason,
        actualCostUsd,
      });
      if (failed?.status === 'pending') return { jobId: job.jobId, status: 'retry', reason };
    } catch (err) {
      this._log('debug', '标记 Job 失败时租约已变化', { jobId: job.jobId, error: err.message });
    }
    return { jobId: job.jobId, status: 'failed', reason };
  }

  _sessionKey(job, role, attemptId) {
    return `collab:${job.teamId}:${job.projectId}:${job.workItemId}:${attemptId}:${role}:${this.botId}`;
  }

  async _runWorker(job) {
    const gate = isolationForRole(this.isolation, 'worker');
    if (!gate.ok) return this._fail(job, `isolation_not_ready:${gate.reason}`);
    const view = await this.workflow.getWorkItemView(job.workItemId);
    if (!view || view.status !== 'RUNNING') {
      return this._fail(job, 'work_item_not_running');
    }
    const contract = view.contract || {};
    const workdir = join(
      this.workRoot,
      String(job.projectId).replace(/[^A-Za-z0-9._-]/g, '_'),
      String(job.workItemId).replace(/[^A-Za-z0-9._-]/g, '_'),
      String(job.attemptId).replace(/[^A-Za-z0-9._-]/g, '_'),
    );
    mkdirSync(workdir, { recursive: true });
    const sessionKey = this._sessionKey(job, 'worker', job.attemptId);
    let result;
    try {
      const dependencies = await this.workflow.dependencyText(job);
      const previous = job.payload?.reworkOfAttemptId;
      const prior = previous ? readFrozenText(await this.workflow.listArtifacts(previous)) : [];
      if (this.stopped) return this.workflow.releaseUnstarted(job, this.botId);
      result = await this.execute({
        role: 'worker',
        job,
        workItem: view,
        contract,
        sessionKey,
        workdir,
        permissionMode: gate.permissionMode,
        approvalPolicy: gate.approvalPolicy,
        prompt: buildWorkerPrompt({ contract, workItem: view, job, prior, dependencies }),
        timeoutMs: Number(contract.maxExecutionMinutes || 30) * 60_000,
      });
    } catch (err) {
      if (err.code === 'runtime_closed_before_start') return this.workflow.releaseUnstarted(job, this.botId);
      return this._fail(job, `worker_execute_failed:${err.message}`, err.costUsd ?? null);
    }
    if (!result || typeof result !== 'object') return this._fail(job, 'worker_empty_result');
    const cost = resolveActualCost(result, job);
    let frozen;
    try {
      frozen = this.artifactStore.freeze({
        teamId: job.teamId,
        projectId: job.projectId,
        workItemId: job.workItemId,
        attemptId: job.attemptId,
        artifacts: result.artifacts,
        fallbackText: result.text,
        workRoot: this.workRoot,
        literalText: contract.exactOutput != null && contract.exactOutput === result.text,
        leaseGeneration: job.leaseGeneration,
      });
      readFrozenText(frozen);
    } catch (err) {
      return this._fail(job, `artifact_freeze_failed:${err.message}`, cost);
    }
    try {
      await this.workflow.submitJob({
        jobId: job.jobId,
        botId: this.botId,
        leaseGeneration: job.leaseGeneration,
        artifacts: frozen,
        actualCostUsd: cost,
      });
    } catch (err) {
      return { jobId: job.jobId, status: 'submit_failed', reason: err.message };
    }
    await this._notifyRole(job.workItemId, 'reviewer');
    return {
      jobId: job.jobId,
      status: 'submitted',
      artifacts: frozen.length,
      costUsd: cost,
      sessionKey,
    };
  }

  async _runReviewer(job) {
    const gate = isolationForRole(this.isolation, 'reviewer');
    if (!gate.ok) return this._fail(job, `isolation_not_ready:${gate.reason}`);
    const view = await this.workflow.getWorkItemView(job.workItemId);
    if (!view || view.status !== 'REVIEWING') {
      return this._fail(job, 'work_item_not_reviewing');
    }
    let artifacts;
    let contents, dependencies;
    try {
      artifacts = await this.workflow.listArtifacts(job.attemptId);
      if (artifacts.length === 0) throw new CollabError('没有可审查的冻结成果', 'artifact_missing');
      contents = readFrozenText(artifacts);
      dependencies = await this.workflow.dependencyText(job);
    } catch (err) {
      return this._fail(job, `artifact_verify_failed:${err.message}`);
    }
    const contract = view.contract || {};
    const sessionKey = this._sessionKey(job, 'reviewer', job.attemptId) + (job.retryCount ? `:retry:${job.leaseGeneration}` : '');
    const workdir = join(
      this.workRoot,
      String(job.projectId).replace(/[^A-Za-z0-9._-]/g, '_'),
      String(job.workItemId).replace(/[^A-Za-z0-9._-]/g, '_'),
      `${String(job.attemptId).replace(/[^A-Za-z0-9._-]/g, '_')}-review`,
      job.jobId,
    );
    mkdirSync(workdir, { recursive: true });
    let result;
    try {
      if (this.stopped) return this.workflow.releaseUnstarted(job, this.botId);
      result = await this.execute({
        role: 'reviewer',
        job,
        workItem: view,
        contract,
        artifacts,
        sessionKey,
        workdir,
        permissionMode: gate.permissionMode,
        approvalPolicy: gate.approvalPolicy,
        prompt: buildReviewerPrompt({ contract, workItem: view, artifacts, job, contents, dependencies }),
        timeoutMs: Number(contract.maxExecutionMinutes || 30) * 60_000,
      });
    } catch (err) {
      if (err.code === 'runtime_closed_before_start') return this.workflow.releaseUnstarted(job, this.botId);
      return this._fail(job, `reviewer_execute_failed:${err.message}`, err.costUsd ?? null);
    }
    const cost = resolveActualCost(result, job);
    const review = normalizeReviewResult(result);
    if (!review) return this._fail(job, 'reviewer_execute_failed:empty or invalid review', cost);
    try {
      for (const artifact of artifacts) this.artifactStore.verify(artifact.location, artifact.checksum);
    } catch (err) {
      return this._fail(job, `artifact_verify_failed:${err.message}`, cost);
    }
    try {
      const submitted = await this.workflow.submitReview({
        jobId: job.jobId,
        botId: this.botId,
        leaseGeneration: job.leaseGeneration,
        verdict: review.verdict,
        findings: review.findings,
        evidence: {
          ...review.evidence,
          artifacts: artifacts.map((a) => ({
            kind: a.kind, version: a.version, checksum: a.checksum,
          })),
        },
        actualCostUsd: cost,
      });
      review.verdict = submitted.review.verdict;
    } catch (err) {
      return { jobId: job.jobId, status: 'submit_failed', reason: err.message };
    }
    await this._notifyRole(job.workItemId, 'worker');
    return {
      jobId: job.jobId,
      status: 'reviewed',
      verdict: review.verdict,
      costUsd: cost,
      sessionKey,
    };
  }
}
