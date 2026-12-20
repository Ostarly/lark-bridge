import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyDshEvent, createRunState, renderCard } from '../src/card.js';
import { buildTaskResult } from '../src/tasks/result.js';
import { createLinearService } from '../src/linear.js';
import { computeCost, formatUsd } from '../src/pricing.js';

const SILENT = { info() {}, warn() {}, error() {}, debug() {} };
const STATES = [
  { id: 'st_todo', name: 'Todo', type: 'unstarted' },
  { id: 'st_prog', name: 'In Progress', type: 'started' },
  { id: 'st_done', name: 'Done', type: 'completed' },
  { id: 'st_cancel', name: 'Canceled', type: 'canceled' },
];

function startMock({ rejectParent = false, failCreate = false, loseFirstCreateResponse = false } = {}) {
  const state = {
    issues: {},
    calls: [],
    idSeq: 0,
    lastCreateInput: null,
    rejectParent,
    failCreate,
    loseFirstCreateResponse,
    failUpdate: false,
  };
  const findState = (id) => STATES.find((item) => item.id === id) || null;
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      let payload;
      try {
        payload = JSON.parse(body || '{}');
      } catch {
        payload = {};
      }
      state.calls.push({
        query: payload.query || '',
        variables: payload.variables || {},
        auth: req.headers.authorization,
      });
      const done = (data, errors) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(errors ? { errors } : { data }));
      };
      const query = payload.query || '';
      if (query.includes('LinearDiscover')) {
        done({
          viewer: { id: 'user_1', name: 'Owner', email: 'o@example.com' },
          teams: {
            nodes: [
              {
                id: 'team_1',
                name: 'AI Bots',
                key: 'AI',
                projects: { nodes: [{ id: 'proj_dsh', name: 'DSH' }] },
                states: { nodes: STATES },
              },
            ],
          },
        });
        return;
      }
      if (query.includes('LinearTeamDetail')) {
        done({
          team: {
            id: 'team_1',
            name: 'AI Bots',
            key: 'AI',
            projects: { nodes: [{ id: 'proj_dsh', name: 'DSH' }] },
            states: { nodes: STATES },
          },
        });
        return;
      }
      if (query.includes('LinearTeamLabels')) {
        done({ team: { labels: { nodes: [{ id: 'lab_1', name: 'lark' }] } } });
        return;
      }
      if (query.includes('LinearIssueCreate')) {
        if (state.failCreate) {
          done(null, [{ message: 'boom' }]);
          return;
        }
        const input = payload.variables?.input || {};
        if (state.rejectParent && input.parentId) {
          state.rejectParent = false;
          done(null, [{ message: 'invalid parent' }]);
          return;
        }
        state.idSeq += 1;
        const id = input.id || `issue_${state.idSeq}`;
        const issue = {
          id,
          identifier: `AI-${state.idSeq}`,
          url: `https://linear.app/issue/${id}`,
          title: input.title,
          description: input.description,
          createdAt: new Date().toISOString(),
          completedAt: null,
          canceledAt: null,
          state: findState(input.stateId) || findState('st_todo'),
        };
        state.issues[id] = issue;
        state.lastCreateInput = input;
        if (state.loseFirstCreateResponse) {
          state.loseFirstCreateResponse = false;
          done(null, [{ message: 'response lost after create' }]);
          return;
        }
        done({ issueCreate: { success: true, issue } });
        return;
      }
      if (query.includes('LinearIssueGet')) {
        done({ issue: state.issues[payload.variables?.id] || null });
        return;
      }
      if (query.includes('LinearIssueUpdate')) {
        if (state.failUpdate) {
          done(null, [{ message: 'update failed' }]);
          return;
        }
        const issue = state.issues[payload.variables?.id];
        if (!issue) {
          done(null, [{ message: 'not found' }]);
          return;
        }
        const input = payload.variables?.input || {};
        if (input.stateId) {
          const next = findState(input.stateId);
          issue.state = next;
          if (next?.type === 'completed') issue.completedAt = new Date().toISOString();
          if (next?.type === 'canceled') issue.canceledAt = new Date().toISOString();
        }
        if (typeof input.description === 'string') issue.description = input.description;
        done({ issueUpdate: { success: true, issue } });
        return;
      }
      done(null, [{ message: 'unknown query' }]);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}`, state });
    });
  });
}

async function setup(mockOptions) {
  const mock = await startMock(mockOptions);
  const dir = mkdtempSync(join(tmpdir(), 'lb-linear-'));
  const keyFile = join(dir, 'linear.secret');
  writeFileSync(keyFile, 'lin_api_test\n', { mode: 0o600 });
  const envName = 'LARK_TEST_LINEAR_KEY_DO_NOT_SET';
  const previous = process.env[envName];
  delete process.env[envName];
  const config = {
    linear: {
      configured: true,
      enabled: true,
      team: 'AI Bots',
      project: 'DSH',
      states: {},
      labels: ['lark', 'missing'],
      assignee: 'viewer',
      resultExcerptChars: 1500,
      endpoint: mock.url,
      apiKeyFile: keyFile,
      apiKeyEnv: envName,
    },
  };
  const service = await createLinearService({
    config,
    rootDir: dir,
    stateDir: dir,
    log: SILENT,
    fetchImpl: fetch,
  });
  return {
    ...mock,
    dir,
    config,
    service,
    cleanup: async () => {
      mock.server.close();
      rmSync(dir, { recursive: true, force: true });
      if (previous !== undefined) process.env[envName] = previous;
    },
  };
}

test('Linear 初始化：discover 解析团队/项目/状态/label/assignee', async () => {
  const testEnv = await setup();
  try {
    const { service, state } = testEnv;
    assert.ok(service);
    assert.equal(service.team.name, 'AI Bots');
    assert.equal(service.project.name, 'DSH');
    assert.equal(service.states.todo.id, 'st_todo');
    assert.equal(service.states.inProgress.id, 'st_prog');
    assert.equal(service.states.done.id, 'st_done');
    assert.equal(service.states.canceled.id, 'st_cancel');
    assert.deepEqual(service.labels, ['lab_1']);
    assert.equal(service.assigneeId, 'user_1');
    assert.equal(state.calls[0].auth, 'lin_api_test');
    assert.ok(state.calls[0].query.includes('LinearDiscover'));
  } finally {
    await testEnv.cleanup();
  }
});

test('Linear 生命周期：创建→进行中→完成，写入脚注、费用与子任务', async () => {
  const testEnv = await setup();
  try {
    const { service, state } = testEnv;
    const handle = service.createRunHandle({
      title: '验证登录',
      description: '**任务内容**\n验证登录',
      parentIssue: null,
      kind: 'owner',
    });
    await handle.idle();
    assert.equal(service.pendingCount(), 1);
    const ref = handle.issueRef();
    assert.ok(ref);
    assert.equal(state.issues[ref.id].state.id, 'st_todo');
    assert.equal(state.lastCreateInput.teamId, 'team_1');
    assert.equal(state.lastCreateInput.projectId, 'proj_dsh');
    assert.equal(state.lastCreateInput.stateId, 'st_todo');
    assert.deepEqual(state.lastCreateInput.labelIds, ['lab_1']);
    assert.equal(state.lastCreateInput.assigneeId, 'user_1');

    handle.addChildIssue({ id: 'issue_child', identifier: 'AI-99', url: 'https://linear.app/issue/issue_child' });
    handle.started();
    await handle.idle();
    assert.equal(state.issues[ref.id].state.id, 'st_prog');

    const runState = {
      terminal: 'done',
      startedAt: Date.now() - 5000,
      finishedAt: Date.now(),
      finalText: '登录验证通过',
      error: null,
      timeoutText: null,
      pricing: { prompt: 1e-7, completion: 6e-7, cacheRead: 3e-9, cacheWrite: 1e-7 },
      usageTotals: {
        inputTokens: 1000,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      },
      blocks: [],
    };
    handle.finished(runState);
    await handle.idle();
    const issue = state.issues[ref.id];
    assert.equal(issue.state.id, 'st_done');
    assert.ok(issue.completedAt);
    assert.ok(issue.description.includes('执行结果'));
    assert.ok(issue.description.includes('已完成'));
    assert.ok(issue.description.includes('登录验证通过'));
    assert.ok(issue.description.includes('AI-99'));
    assert.ok(issue.description.includes(formatUsd(computeCost(runState.usageTotals, runState.pricing))));
    assert.ok(issue.description.includes('总耗时'));
    assert.ok(issue.description.includes('执行耗时'));
    assert.equal(service.pendingCount(), 0);
  } finally {
    await testEnv.cleanup();
  }
});

test('Linear 排队取消与重启对账', async () => {
  const testEnv = await setup();
  try {
    const { service, state, config, dir } = testEnv;
    const queued = service.createRunHandle({ title: '排队任务', description: '描述' });
    await queued.idle();
    const queuedId = queued.issueRef().id;
    queued.cancel('排队中被停止');
    await queued.idle();
    assert.equal(state.issues[queuedId].state.id, 'st_cancel');
    assert.ok(state.issues[queuedId].description.includes('排队中被停止'));
    assert.equal(service.pendingCount(), 0);

    const crashed = service.createRunHandle({ title: '崩溃任务', description: '描述' });
    await crashed.idle();
    const crashedId = crashed.issueRef().id;
    assert.equal(service.pendingCount(), 1);

    const restarted = await createLinearService({
      config,
      rootDir: dir,
      stateDir: dir,
      log: SILENT,
      fetchImpl: fetch,
    });
    assert.ok(restarted);
    const result = await restarted.reconcilePending();
    assert.equal(result.total, 1);
    assert.equal(state.issues[crashedId].state.id, 'st_cancel');
    assert.ok(state.issues[crashedId].description.includes('桥重启'));
    assert.equal(restarted.pendingCount(), 0);
  } finally {
    await testEnv.cleanup();
  }
});

test('Linear 父任务 parentId 失败时不创建孤立子任务', async () => {
  const testEnv = await setup({ rejectParent: true });
  try {
    const handle = testEnv.service.createRunHandle({
      title: '子任务',
      description: '主任务：AI-1',
      parentIssue: { id: 'issue_parent', identifier: 'AI-1', url: 'https://linear.app/issue/issue_parent' },
      kind: 'peer',
    });
    await handle.idle();
    assert.equal(handle.issueRef(), null);
    const creates = testEnv.state.calls.filter((call) => call.query.includes('LinearIssueCreate'));
    assert.equal(creates.length, 1);
    assert.equal(creates[0].variables.input.parentId, 'issue_parent');
    assert.equal(testEnv.service.pendingCount(), 0);
  } finally {
    await testEnv.cleanup();
  }
});

test('Linear 创建响应丢失时按客户端 UUID 回查，不重复建单', async () => {
  const testEnv = await setup({ loseFirstCreateResponse: true });
  try {
    const handle = testEnv.service.createRunHandle({ title: '响应丢失', description: '描述' });
    await handle.idle();
    assert.ok(handle.issueRef());
    const creates = testEnv.state.calls.filter((call) => call.query.includes('LinearIssueCreate'));
    assert.equal(creates.length, 1);
    assert.match(
      creates[0].variables.input.id,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    assert.equal(Object.keys(testEnv.state.issues).length, 1);
  } finally {
    await testEnv.cleanup();
  }
});

test('Linear 创建失败只记日志，不抛到任务层', async () => {
  const testEnv = await setup({ failCreate: true });
  try {
    const handle = testEnv.service.createRunHandle({ title: '失败任务', description: '描述' });
    handle.started();
    handle.finished({ terminal: 'done', startedAt: Date.now() - 1000, finishedAt: Date.now(), finalText: 'ok' });
    await handle.idle();
    assert.equal(handle.issueRef(), null);
    assert.equal(testEnv.service.pendingCount(), 0);
  } finally {
    await testEnv.cleanup();
  }
});

test('Linear 已完成但同步失败：重启后补写 Done，不误取消', async () => {
  const testEnv = await setup();
  try {
    const { service, state, config, dir } = testEnv;
    const handle = service.createRunHandle({ title: '已完成任务', description: '描述' });
    await handle.idle();
    const issueId = handle.issueRef().id;
    state.failUpdate = true;
    handle.finished({
      terminal: 'done',
      startedAt: Date.now() - 500,
      finishedAt: Date.now(),
      finalText: 'P5 OK',
      blocks: [],
    });
    await handle.idle();
    assert.equal(state.issues[issueId].state.id, 'st_todo');
    assert.equal(service.pendingCount(), 1);
    const pending = JSON.parse(readFileSync(join(dir, 'linear-pending.json'), 'utf8'));
    assert.equal(pending.issues[issueId].terminal, 'done');
    assert.ok(pending.issues[issueId].footer.includes('P5 OK'));

    state.failUpdate = false;
    const restarted = await createLinearService({
      config,
      rootDir: dir,
      stateDir: dir,
      log: SILENT,
      fetchImpl: fetch,
    });
    const result = await restarted.reconcilePending();
    assert.equal(result.total, 1);
    assert.equal(result.reconciled, 1);
    assert.equal(state.issues[issueId].state.id, 'st_done');
    const description = state.issues[issueId].description;
    assert.ok(description.includes('P5 OK'));
    assert.equal((description.match(/lark-bridge:result:start/g) || []).length, 1);
    assert.equal(restarted.pendingCount(), 0);
    assert.equal((await restarted.reconcilePending()).total, 0);
  } finally {
    await testEnv.cleanup();
  }
});

test('Linear 重启对账保留远端的 Completed 状态和描述', async () => {
  const testEnv = await setup();
  try {
    const { service, state, config, dir } = testEnv;
    const handle = service.createRunHandle({ title: '人工任务', description: '描述' });
    await handle.idle();
    const issueId = handle.issueRef().id;
    state.issues[issueId].state = STATES.find((item) => item.id === 'st_done');
    state.issues[issueId].completedAt = new Date().toISOString();
    state.issues[issueId].description = '人工标记完成，不覆盖';
    const restarted = await createLinearService({
      config,
      rootDir: dir,
      stateDir: dir,
      log: SILENT,
      fetchImpl: fetch,
    });
    const result = await restarted.reconcilePending();
    assert.equal(result.reconciled, 0);
    assert.equal(state.issues[issueId].state.id, 'st_done');
    assert.equal(state.issues[issueId].description, '人工标记完成，不覆盖');
    assert.equal(restarted.pendingCount(), 0);
  } finally {
    await testEnv.cleanup();
  }
});

test('Linear 重启对账快照不会取消对账开始后才加入的任务', async () => {
  const testEnv = await setup();
  try {
    const { service, state } = testEnv;
    const old = service.createRunHandle({ title: '旧任务', description: '描述' });
    await old.idle();
    const oldId = old.issueRef().id;
    const reconciliation = service.reconcilePending();
    const fresh = service.createRunHandle({ title: '新任务', description: '描述' });
    await fresh.idle();
    await reconciliation;
    const freshId = fresh.issueRef().id;
    assert.equal(state.issues[oldId].state.id, 'st_cancel');
    assert.notEqual(state.issues[freshId].state.id, 'st_cancel');
    assert.equal(service.pendingCount(), 1);
  } finally {
    await testEnv.cleanup();
  }
});


test('Linear、卡片与任务结果共用分模型预估金额，缺价不写部分费用', async (t) => {
  const env = await setup();
  t.after(env.cleanup);
  for (const missing of [false, true]) {
    const handle = env.service.createRunHandle({ title: '本地计费', description: 'mock', kind: 'owner' });
    await handle.idle();
    const pricing = { prompt: 1e-6, completion: 2e-6, cacheRead: 0 };
    const state = createRunState({ model: 'a', pricing });
    state.priceForModel = (model) => model === 'a' ? pricing : missing ? null : { ...pricing, prompt: 5e-6 };
    applyDshEvent(state, { type: 'status', phase: 'step_end', usage: { inputTokens: 2000 },
      modelUsage: { a: { inputTokens: 1000 }, b: { inputTokens: 1000 } } });
    applyDshEvent(state, { type: 'final', text: 'done', reason: { kind: 'completed' } });
    handle.finished(state);
    await handle.idle();
    const cost = buildTaskResult({ state }).usage.costUsd;
    const expected = missing ? '暂不可用' : '$0.006000';
    assert.equal(cost === null ? '暂不可用' : formatUsd(cost), expected);
    assert.ok(JSON.stringify(renderCard(state)).includes(expected));
    assert.ok(env.state.issues[handle.issueRef().id].description.includes(expected));
  }
});
