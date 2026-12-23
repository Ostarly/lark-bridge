import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ApprovalManager } from '../src/approvals.js';
import { startGuardServer } from '../src/guard-server.js';
import { createPluginRegistry } from '../src/plugins/registry.js';
import { createPlugin } from '../plugins/task-assistant/plugin.mjs';

const SILENT_LOG = { info() {}, warn() {}, error() {}, debug() {} };
const VALID_SCHEMA = { type: 'object', properties: {} };

function makeTemp() {
  const base = mkdtempSync(join(tmpdir(), 'lb-member-hardening-'));
  const rootDir = join(base, 'root');
  const stateDir = join(base, 'state', 'plugins', 'task-assistant');
  mkdirSync(join(rootDir, 'task-assistant', 'bindings'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(rootDir, 'task-assistant', 'bindings', 'groups.json'),
    JSON.stringify({ oc_g1: { profile: 'profile-a', appId: 'cli_a' } }),
  );
  writeFileSync(
    join(stateDir, 'state.json'),
    JSON.stringify({
      version: 1,
      appId: 'cli_a',
      profile: 'profile-a',
      chats: {
        oc_g1: {
          associations: {
            'task-assignee': {
              taskGuid: 'task-assignee',
              rootId: 'om_root_1',
              threadId: 'omt_1',
              originalDue: '2026-12-24T09:00:00+08:00',
              url: 'https://applink/task-assignee',
            },
            'task-multi': {
              taskGuid: 'task-multi',
              rootId: 'om_root_multi',
              threadId: 'omt_multi',
              originalDue: '2026-12-24T09:00:00+08:00',
              url: 'https://applink/task-multi',
            },
            'task-cancelled': {
              taskGuid: 'task-cancelled',
              rootId: 'om_root_cancelled',
              threadId: 'omt_cancelled',
              cancelled: true,
            },
            'task-fail': {
              taskGuid: 'task-fail',
              rootId: 'om_root_fail',
              threadId: 'omt_fail',
            },
            'task-owner-assignee': {
              taskGuid: 'task-owner-assignee',
              rootId: 'om_root_owner',
              threadId: 'omt_owner',
              originalDue: '2026-12-24T09:00:00+08:00',
            },
          },
          plans: {},
        },
      },
    }),
  );
  return { base, rootDir, stateDir, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function makeTask(guid, overrides = {}) {
  return {
    guid,
    summary: `任务-${guid}`,
    due: { timestamp: '1798074000000', is_all_day: false },
    completed_at: '0',
    updated_at: 'v1',
    url: `https://applink/${guid}`,
    members: [{ id: 'ou_member', name: '李四', type: 'user', role: 'assignee' }],
    ...overrides,
  };
}

function guestRun(overrides = {}) {
  return {
    source: 'user',
    chatType: 'group',
    chatId: 'oc_g1',
    senderId: 'ou_member',
    messageId: 'om_guest_1',
    rootId: 'om_root_1',
    threadId: 'omt_1',
    text: '成员操作',
    mentions: [],
    role: 'guest',
    ...overrides,
  };
}

function ownerRun(overrides = {}) {
  return {
    source: 'user',
    chatType: 'group',
    chatId: 'oc_g1',
    senderId: 'ou_owner',
    messageId: 'om_owner_1',
    rootId: 'om_root_1',
    threadId: 'omt_1',
    text: '维护任务',
    mentions: [],
    role: 'owner',
    ...overrides,
  };
}

function makePluginEnv(temp, { handler, getChatMembers } = {}) {
  const channel = {
    requests: [],
    sent: 0,
    rawClient: {
      request: async (req) => {
        channel.requests.push(req);
        return handler(req);
      },
    },
    async getChatMembers() {
      if (getChatMembers) return getChatMembers();
      return [
        { id: 'ou_owner', name: '张三' },
        { id: 'ou_member', name: '李四' },
        { id: 'ou_new', name: '王五' },
        { id: 'ou_other', name: '陌生人' },
      ];
    },
    async send() {
      channel.sent += 1;
    },
  };
  const plugin = createPlugin({
    config: {
      groups: {
        oc_g1: {
          enabled: true,
          timezone: 'Asia/Shanghai',
          memberAccess: true,
        },
      },
    },
    profile: 'profile-a',
    appId: 'cli_a',
    stateDir: temp.stateDir,
    rootDir: temp.rootDir,
    channel,
    log: SILENT_LOG,
  });
  return { channel, plugin };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('静态同名 guest 工具：不按当时 toolsForRun 可见性切换处理者，始终拒绝歧义', async () => {
  let visible = 'a';
  const routed = [];
  const registry = createPluginRegistry({
    log: SILENT_LOG,
    entries: [
      {
        id: 'a',
        enabled: true,
        guestTools: ['switchy'],
        load: async () => ({
          toolsForRun: (run) =>
            run.role === 'guest' && visible === 'a' ? [{ name: 'switchy' }] : [],
          handleTool: (run, tool) => {
            routed.push(`a:${tool}`);
            return 'a';
          },
        }),
      },
      {
        id: 'b',
        enabled: true,
        guestTools: ['switchy'],
        load: async () => ({
          toolsForRun: (run) =>
            run.role === 'guest' && visible === 'b' ? [{ name: 'switchy' }] : [],
          handleTool: (run, tool) => {
            routed.push(`b:${tool}`);
            return 'b';
          },
        }),
      },
    ],
  });
  await registry.start();
  assert.deepEqual(registry.guestToolsForRun(guestRun()), []);
  await assert.rejects(
    registry.handleTool(guestRun(), 'switchy', {}),
    (err) => err?.code === 'tool_conflict',
  );
  visible = 'b';
  assert.deepEqual(registry.guestToolsForRun(guestRun()), []);
  await assert.rejects(
    registry.handleTool(guestRun(), 'switchy', {}),
    (err) => err?.code === 'tool_conflict',
  );
  assert.deepEqual(routed, []);
  await registry.stop();
});

test('guard guest 不得回退通用 handleTool；仅路由 handleGuestTool', async () => {
  let genericCalls = 0;
  let guestCalls = 0;
  const pluginRegistry = {
    toolsForRun: () => [],
    handleTool: () => {
      genericCalls += 1;
      return 'generic';
    },
    guestToolsForRun: () => [
      { name: 'member_tool', description: 'member', inputSchema: VALID_SCHEMA },
    ],
  };
  const approvals = new ApprovalManager({
    channel: null,
    getOwnerId: () => 'ou_owner',
    timeoutMs: 100,
  });
  const guestContext = {
    ...guestRun({ messageId: 'om_guest_1' }),
    rootId: 'om_guest_1',
    threadId: null,
    text: 'x',
  };
  approvals.registerRun('guest-token', {
    role: 'guest',
    chatId: 'oc_g1',
    pluginContext: guestContext,
    pluginTools: [
      { name: 'member_tool', description: 'member', inputSchema: VALID_SCHEMA },
    ],
    guestAccessCheck: () => true,
  });
  const guard = await startGuardServer({
    approvals,
    config: { larkCli: '/bin/false' },
    log: SILENT_LOG,
    pluginRegistry,
  });
  try {
    const res = await fetch(guard.url + '/plugin/tool', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'guest-token', tool: 'member_tool', args: {} }),
    });
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error, '工具不可用或未授权');
    assert.equal(genericCalls, 0);
    assert.equal(guestCalls, 0);
    pluginRegistry.handleGuestTool = () => {
      guestCalls += 1;
      return 'guest';
    };
    const okRes = await fetch(guard.url + '/plugin/tool', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'guest-token', tool: 'member_tool', args: {} }),
    });
    const okBody = await okRes.json();
    assert.equal(okBody.ok, true);
    assert.equal(okBody.result, 'guest');
    assert.equal(genericCalls, 0);
    assert.equal(guestCalls, 1);
  } finally {
    guard.close();
  }
});

test('群权限撤销：排队后、GET 后写前均失效；成员插件获得可信回调且不接收 token', async () => {
  const temp = makeTemp();
  const liveTask = makeTask('task-assignee');
  const gates = [];
  const patches = [];
  const env = makePluginEnv(temp, {
    handler: (req) => {
      if (req.method === 'GET' && req.url.startsWith('/open-apis/task/v2/tasks/')) {
        const gate = deferred();
        gates.push(gate);
        return gate.promise;
      }
      if (req.method === 'PATCH') {
        patches.push(req);
        return { code: 0, data: { task: liveTask } };
      }
      throw new Error(`unexpected ${req.method} ${req.url}`);
    },
  });
  let allowed = true;
  try {
    // GET 等待中撤权：反馈不写本地、不 PATCH
    const feedbackPromise = env.plugin.handleTool(
      guestRun({ messageId: 'om_fb_revoke', guestAccessCheck: () => allowed }),
      'task_assigned_update',
      { taskGuid: 'task-assignee', action: 'feedback', progress: '撤权后写入' },
    );
    while (gates.length < 1) await new Promise((resolve) => setTimeout(resolve, 5));
    allowed = false;
    gates[0].resolve({ code: 0, data: { task: liveTask } });
    let res = await feedbackPromise;
    assert.equal(res.ok, false);
    assert.equal(res.code, 'disabled');
    assert.equal(patches.length, 0);
    let state = JSON.parse(readFileSync(join(temp.stateDir, 'state.json'), 'utf8'));
    assert.equal(state.chats.oc_g1.associations['task-assignee'].local, undefined);

    // GET 等待中撤权：完成不 PATCH
    allowed = true;
    const completePromise = env.plugin.handleTool(
      guestRun({ messageId: 'om_complete_revoke', guestAccessCheck: () => allowed }),
      'task_assigned_update',
      { taskGuid: 'task-assignee', action: 'complete' },
    );
    while (gates.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    allowed = false;
    gates[1].resolve({ code: 0, data: { task: liveTask } });
    res = await completePromise;
    assert.equal(res.ok, false);
    assert.equal(res.code, 'disabled');
    assert.equal(patches.length, 0);
    assert.equal(liveTask.completed_at, '0');

    // 持锁查询的首批 GET 已发出；撤权后等在途结束，排队的更新不能另发 GET
    allowed = true;
    const firstPromise = env.plugin.handleTool(
      guestRun({ messageId: 'om_q_hold', guestAccessCheck: () => allowed }),
      'task_assigned_query',
      {},
    );
    while (gates.length < 3) await new Promise((resolve) => setTimeout(resolve, 5));
    const queuedPromise = env.plugin.handleTool(
      guestRun({
        messageId: 'om_queued_revoke',
        rootId: 'om_root_multi',
        threadId: 'omt_multi',
        guestAccessCheck: () => allowed,
      }),
      'task_assigned_update',
      { taskGuid: 'task-multi', action: 'feedback', progress: '排队后撤权' },
    );
    allowed = false;
    const inFlight = gates.slice(2);
    for (const gate of inFlight) gate.resolve({ code: 0, data: { task: liveTask } });
    const [firstRes, queuedRes] = await Promise.all([firstPromise, queuedPromise]);
    assert.equal(firstRes.ok, false);
    assert.equal(firstRes.code, 'disabled');
    assert.equal(queuedRes.ok, false);
    assert.equal(queuedRes.code, 'disabled');
    const getUrls = env.channel.requests
      .filter((req) => req.method === 'GET')
      .map((req) => req.url);
    assert.equal(firstRes.tasks, undefined);
    assert.equal(inFlight.length, 4);
    assert.equal(getUrls.length, 2 + inFlight.length);
    assert.equal(getUrls.filter(url => url.endsWith('/task-multi')).length, 1);
    assert.equal(patches.length, 0);
    assert.equal(env.channel.sent, 0);
  } finally {
    await env.plugin.stop().catch(() => {});
    temp.cleanup();
  }
});

test('未授权反馈错误一致且先校验负责人再核对话题；多负责人提示仅当前负责人可见', async () => {
  const temp = makeTemp();
  const patches = [];
  const tasks = new Map([
    ['task-assignee', makeTask('task-assignee')],
    [
      'task-multi',
      makeTask('task-multi', {
        members: [
          { id: 'ou_member', name: '李四', type: 'user', role: 'assignee' },
          { id: 'ou_new', name: '王五', type: 'user', role: 'assignee' },
        ],
      }),
    ],
    [
      'task-owner-assignee',
      makeTask('task-owner-assignee', {
        members: [
          { id: 'ou_owner', name: '张三', type: 'user', role: 'assignee' },
        ],
      }),
    ],
  ]);
  const env = makePluginEnv(temp, {
    handler: (req) => {
      if (req.method === 'GET' && req.url.startsWith('/open-apis/task/v2/tasks/')) {
        const guid = decodeURIComponent(req.url.split('/').at(-1));
        if (guid === 'task-fail') {
          const err = new Error('SECRET_GET');
          err.code = 'ETIMEDOUT';
          throw err;
        }
        const task = tasks.get(guid);
        if (!task) return { code: 1470404, msg: 'SECRET_NOT_FOUND' };
        return { code: 0, data: { task } };
      }
      if (req.method === 'PATCH') {
        patches.push(req);
        return { code: 0, data: { task: {} } };
      }
      throw new Error(`unexpected ${req.method} ${req.url}`);
    },
  });
  try {
    const stranger = guestRun({
      senderId: 'ou_other',
      messageId: 'om_stranger',
      guestAccessCheck: () => true,
    });
    const expectedDenied = {
      ok: false,
      error: '仅当前负责人本人可操作',
      code: 'not_assignee',
    };
    // 陌生人反馈：同话题/错话题/未关联/已取消/GET失败/多负责人全部一致，不能探测存在
    for (const [taskGuid, rootId, threadId] of [
      ['task-assignee', 'om_root_1', 'omt_1'],
      ['task-assignee', 'om_other_root', 'omt_other'],
      ['not-associated', 'om_root_1', 'omt_1'],
      ['task-cancelled', 'om_root_cancelled', 'omt_cancelled'],
      ['task-fail', 'om_root_fail', 'omt_fail'],
      ['task-multi', 'om_root_multi', 'omt_multi'],
    ]) {
      const res = await env.plugin.handleTool(
        guestRun({
          senderId: 'ou_other',
          messageId: `om_s_${taskGuid}_${rootId}`,
          rootId,
          threadId,
          guestAccessCheck: () => true,
        }),
        'task_assigned_update',
        { taskGuid, action: 'feedback', progress: '陌生人反馈' },
      );
      assert.deepEqual(res, expectedDenied, `${taskGuid}@${rootId}`);
    }
    // 陌生人完成：普通/多负责人/未关联/取消/失败也全部一致，不得到多人提示
    for (const [taskGuid, rootId, threadId] of [
      ['task-assignee', 'om_root_1', 'omt_1'],
      ['task-multi', 'om_root_multi', 'omt_multi'],
      ['not-associated', 'om_root_1', 'omt_1'],
      ['task-cancelled', 'om_root_cancelled', 'omt_cancelled'],
      ['task-fail', 'om_root_fail', 'omt_fail'],
    ]) {
      const res = await env.plugin.handleTool(
        guestRun({
          senderId: 'ou_other',
          messageId: `om_sc_${taskGuid}`,
          rootId,
          threadId,
          guestAccessCheck: () => true,
        }),
        'task_assigned_update',
        { taskGuid, action: 'complete' },
      );
      assert.deepEqual(res, expectedDenied, taskGuid);
    }
    assert.equal(patches.length, 0);

    // 当前负责人本人才得到多负责人提示 / 话题错误
    const multi = await env.plugin.handleTool(
      guestRun({
        messageId: 'om_multi_current',
        rootId: 'om_root_multi',
        threadId: 'omt_multi',
        guestAccessCheck: () => true,
      }),
      'task_assigned_update',
      { taskGuid: 'task-multi', action: 'complete' },
    );
    assert.equal(multi.ok, false);
    assert.equal(multi.needsClarification, true);
    assert.equal(multi.code, 'multiple_assignees');
    assert.equal(patches.length, 0);
    const currentWrongTopic = await env.plugin.handleTool(
      guestRun({
        messageId: 'om_cur_topic',
        rootId: 'om_root_1',
        threadId: 'omt_other',
        guestAccessCheck: () => true,
      }),
      'task_assigned_update',
      { taskGuid: 'task-assignee', action: 'feedback', progress: '当前负责人跨话题' },
    );
    assert.equal(currentWrongTopic.ok, false);
    assert.equal(currentWrongTopic.code, 'not_same_topic');

    // owner 未授权反馈同样先校验负责人，错误与未关联/取消/GET失败一致
    for (const [taskGuid, rootId, threadId] of [
      ['task-assignee', 'om_root_1', 'omt_1'],
      ['task-assignee', 'om_other_root', 'omt_other'],
      ['not-associated', 'om_root_1', 'omt_1'],
      ['task-cancelled', 'om_root_cancelled', 'omt_cancelled'],
      ['task-fail', 'om_root_fail', 'omt_fail'],
    ]) {
      const res = await env.plugin.handleTool(
        ownerRun({
          senderId: 'ou_owner',
          messageId: `om_o_${taskGuid}_${rootId}`,
          rootId,
          threadId,
        }),
        'task_update',
        { taskGuid, action: 'feedback', progress: 'owner 越权反馈' },
      );
      assert.deepEqual(res, expectedDenied, `${taskGuid}@${rootId}`);
    }
    // owner 是当前负责人时错话题仍得到明确话题错误
    const ownerTopic = await env.plugin.handleTool(
      ownerRun({
        senderId: 'ou_owner',
        messageId: 'om_owner_topic',
        rootId: 'om_other_root',
        threadId: 'omt_1',
      }),
      'task_update',
      { taskGuid: 'task-owner-assignee', action: 'feedback', progress: '错话题' },
    );
    assert.equal(ownerTopic.ok, false);
    assert.equal(ownerTopic.code, 'not_same_topic');
  } finally {
    await env.plugin.stop().catch(() => {});
    temp.cleanup();
  }
});

test('客户端改派后查询共用反馈提取：失效旧进度/ETA/阻塞全部不返回；新负责人只反馈一项不继承旧数据', async () => {
  const temp = makeTemp();
  const stateFile = join(temp.stateDir, 'state.json');
  const initialState = JSON.parse(readFileSync(stateFile, 'utf8'));
  initialState.chats.oc_g1.associations = {
    'task-assignee': {
      ...initialState.chats.oc_g1.associations['task-assignee'],
      originalDue: '2026-12-20T08:15:00+08:00',
      followupStopped: true,
      lastFollowupWorkday: '2026-12-23',
    },
  };
  writeFileSync(stateFile, JSON.stringify(initialState));
  const liveTask = makeTask('task-assignee', {
    summary: '客户端改派任务',
    due: { timestamp: String(Date.parse('2026-12-23T09:00:00+08:00')), is_all_day: false },
    members: [{ id: 'ou_member', name: '李四', type: 'user', role: 'assignee' }],
  });
  const patches = [];
  const env = makePluginEnv(temp, {
    handler: (req) => {
      if (req.method === 'GET' && req.url === '/open-apis/task/v2/tasks/task-assignee') {
        return { code: 0, data: { task: JSON.parse(JSON.stringify(liveTask)) } };
      }
      if (req.method === 'PATCH') {
        patches.push(req);
        return { code: 0, data: { task: liveTask } };
      }
      throw new Error(`unexpected ${req.method} ${req.url}`);
    },
  });
  try {
    // A（ou_member）在原话题反馈完整进度的本地上下文
    let res = await env.plugin.handleTool(
      guestRun({ messageId: 'om_a_feedback', guestAccessCheck: () => true }),
      'task_assigned_update',
      {
        taskGuid: 'task-assignee',
        action: 'feedback',
        progress: 'A进度',
        eta: '2026-12-24T15:00:00+08:00',
        blocked: true,
        reason: 'A阻塞',
      },
    );
    assert.equal(res.ok, true);
    let state = JSON.parse(readFileSync(stateFile, 'utf8'));
    let assoc = state.chats.oc_g1.associations['task-assignee'];
    assert.equal(assoc.local.progress, 'A进度');
    assert.equal(assoc.local.eta, '2026-12-24T15:00:00+08:00');
    assert.equal(assoc.local.blocked, true);
    assert.equal(assoc.local.blockedReason, 'A阻塞');
    assert.equal(assoc.local.feedbackBy, 'ou_member');

    // 飞书客户端直接改派 B（仅改实时 members，不跑 tick）
    liveTask.members = [{ id: 'ou_new', name: '王五', type: 'user', role: 'assignee' }];

    const ownerQuery = await env.plugin.handleTool(
      ownerRun({ messageId: 'om_owner_query_after_client' }),
      'task_query',
      {},
    );
    assert.equal(ownerQuery.ok, true);
    const ownerTask = ownerQuery.tasks.find((item) => item.taskGuid === 'task-assignee');
    assert.equal(ownerTask.progress, null);
    assert.equal(ownerTask.eta, null);
    assert.equal(ownerTask.blocked, false);
    assert.equal(ownerTask.blockedReason, null);
    assert.equal(ownerTask.reason, null);
    assert.equal(JSON.stringify(ownerQuery).includes('A进度'), false);
    assert.equal(JSON.stringify(ownerQuery).includes('A阻塞'), false);
    assert.equal(JSON.stringify(ownerQuery).includes('2026-12-24T15:00:00+08:00'), false);

    const bQuery = await env.plugin.handleTool(
      guestRun({
        senderId: 'ou_new',
        messageId: 'om_b_query',
        guestAccessCheck: () => true,
      }),
      'task_assigned_query',
      {},
    );
    assert.equal(bQuery.ok, true);
    assert.equal(bQuery.tasks.length, 1);
    const bTask = bQuery.tasks[0];
    assert.equal(bTask.taskGuid, 'task-assignee');
    assert.equal(bTask.progress, null);
    assert.equal(bTask.eta, null);
    assert.equal(bTask.blocked, false);
    assert.equal(bTask.blockedReason, null);
    assert.equal(bTask.reason, null);
    assert.deepEqual(bTask.assignees, [{ name: '王五', isSelf: true }]);
    assert.equal(JSON.stringify(bQuery).includes('A进度'), false);
    assert.equal(JSON.stringify(bQuery).includes('A阻塞'), false);

    // 新负责人 B 只反馈 progress 一项：不得继承 A 的 ETA/阻塞/原因
    res = await env.plugin.handleTool(
      guestRun({
        senderId: 'ou_new',
        messageId: 'om_b_feedback',
        guestAccessCheck: () => true,
      }),
      'task_assigned_update',
      {
        taskGuid: 'task-assignee',
        action: 'feedback',
        progress: 'B进度',
      },
    );
    assert.equal(res.ok, true);
    state = JSON.parse(readFileSync(stateFile, 'utf8'));
    assoc = state.chats.oc_g1.associations['task-assignee'];
    assert.equal(assoc.local.progress, 'B进度');
    assert.equal(assoc.local.feedbackBy, 'ou_new');
    assert.equal(assoc.local.eta, undefined);
    assert.equal(assoc.local.etaMs, undefined);
    assert.equal(assoc.local.blocked, undefined);
    assert.equal(assoc.local.blockedReason, undefined);
    assert.equal(assoc.local.reason, undefined);
    assert.equal(assoc.originalDue, '2026-12-20T08:15:00+08:00');
    assert.equal(assoc.followupStopped, true);
    assert.equal(assoc.lastFollowupWorkday, '2026-12-23');
    assert.equal(patches.length, 0);

    const ownerAgain = await env.plugin.handleTool(
      ownerRun({ messageId: 'om_owner_query_b' }),
      'task_query',
      {},
    );
    const ownerB = ownerAgain.tasks.find((item) => item.taskGuid === 'task-assignee');
    assert.equal(ownerB.progress, 'B进度');
    assert.equal(ownerB.eta, null);
    assert.equal(ownerB.blocked, false);
    assert.equal(ownerB.blockedReason, null);
    const bAgain = await env.plugin.handleTool(
      guestRun({
        senderId: 'ou_new',
        messageId: 'om_b_query_again',
        guestAccessCheck: () => true,
      }),
      'task_assigned_query',
      {},
    );
    assert.equal(bAgain.tasks[0].progress, 'B进度');
    assert.equal(bAgain.tasks[0].eta, null);
    assert.equal(bAgain.tasks[0].blocked, false);
    assert.equal(bAgain.tasks[0].blockedReason, null);
    assert.equal(JSON.stringify(bAgain).includes('A阻塞'), false);
  } finally {
    await env.plugin.stop().catch(() => {});
    temp.cleanup();
  }
});

test('成员查询在 await getRoster 后、返回前复查 canSend：撤权拒绝且不返回任务', async () => {
  const temp = makeTemp();
  const stateFile = join(temp.stateDir, 'state.json');
  const seeded = JSON.parse(readFileSync(stateFile, 'utf8'));
  seeded.chats.oc_g1.associations = {
    'task-assignee': seeded.chats.oc_g1.associations['task-assignee'],
  };
  writeFileSync(stateFile, JSON.stringify(seeded));
  const rosterGate = deferred();
  let rosterStarted = false;
  let allowed = true;
  const liveTask = makeTask('task-assignee', {
    summary: '成员查询撤权项',
    due: { timestamp: String(Date.parse('2026-12-23T09:00:00+08:00')), is_all_day: false },
    members: [{ id: 'ou_new', name: '王五', type: 'user', role: 'assignee' }],
  });
  const env = makePluginEnv(temp, {
    handler: (req) => {
      if (req.method === 'GET' && req.url === '/open-apis/task/v2/tasks/task-assignee') {
        return { code: 0, data: { task: liveTask } };
      }
      throw new Error(`unexpected ${req.method} ${req.url}`);
    },
    getChatMembers: async () => {
      rosterStarted = true;
      return rosterGate.promise;
    },
  });
  try {
    const queryPromise = env.plugin.handleTool(
      guestRun({
        senderId: 'ou_new',
        messageId: 'om_roster_revoke',
        guestAccessCheck: () => allowed,
      }),
      'task_assigned_query',
      {},
    );
    while (!rosterStarted) await new Promise((resolve) => setTimeout(resolve, 5));
    allowed = false;
    rosterGate.resolve([{ id: 'ou_new', name: '王五' }]);
    const res = await queryPromise;
    assert.equal(res.ok, false);
    assert.equal(res.code, 'disabled');
    assert.equal('tasks' in res, false);
  } finally {
    await env.plugin.stop().catch(() => {});
    temp.cleanup();
  }
});
