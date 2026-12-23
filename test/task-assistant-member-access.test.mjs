import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPlugin } from '../plugins/task-assistant/plugin.mjs';

const SILENT_LOG = { info() {}, warn() {}, error() {}, debug() {} };
const ms = (iso) => Date.parse(iso);
const clone = (value) => JSON.parse(JSON.stringify(value));

function makeTemp() {
  const base = mkdtempSync(join(tmpdir(), 'lb-task-member-access-'));
  const rootDir = join(base, 'root');
  const stateDir = join(base, 'state', 'plugins', 'task-assistant');
  mkdirSync(rootDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, rootDir, stateDir, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function writeBindings(rootDir, bindings = {
  oc_g1: { profile: 'profile-a', appId: 'cli_a' },
  oc_g2: { profile: 'profile-a', appId: 'cli_a' },
}) {
  const dir = join(rootDir, 'task-assistant', 'bindings');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'groups.json'), JSON.stringify(bindings));
}

function writeState(temp, chats) {
  writeFileSync(
    join(temp.stateDir, 'state.json'),
    JSON.stringify({ version: 1, appId: 'cli_a', profile: 'profile-a', chats }),
  );
}

function ownerRun(overrides = {}) {
  return {
    source: 'user',
    chatType: 'group',
    chatId: 'oc_g1',
    senderId: 'ou_owner',
    messageId: 'om_owner_msg',
    rootId: 'om_root_1',
    threadId: 'omt_1',
    text: '消息',
    mentions: [],
    role: 'owner',
    ...overrides,
  };
}

function guestRun(overrides = {}) {
  return {
    source: 'user',
    chatType: 'group',
    chatId: 'oc_g1',
    senderId: 'ou_member',
    messageId: 'om_guest_msg',
    rootId: 'om_root_1',
    threadId: 'omt_1',
    text: '我的任务',
    mentions: [],
    role: 'guest',
    ...overrides,
  };
}

function makeContext(temp, channel, groups) {
  return {
    config: {
      groups: groups ?? {
        oc_g1: {
          enabled: true,
          timezone: 'Asia/Shanghai',
          memberAccess: true,
        },
        oc_g2: {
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
  };
}

class FakeChannel {
  constructor(handler) {
    this.requests = [];
    this.sendCalls = 0;
    this.roster = [
      { id: 'ou_owner', name: '张三' },
      { id: 'ou_member', name: '李四' },
      { id: 'ou_new', name: '王五' },
      { id: 'ou_other', name: '赵六' },
    ];
    this.rawClient = {
      request: async (req) => {
        this.requests.push(req);
        return handler(req);
      },
    };
  }
  async getChatMembers() {
    return this.roster;
  }
  async send() {
    this.sendCalls += 1;
    throw new Error('channel.send must never be called');
  }
}

function makeTask(overrides = {}) {
  return {
    due: { timestamp: String(ms('2026-12-24T09:00:00+08:00')), is_all_day: false },
    completed_at: '0',
    updated_at: 'v1',
    ...overrides,
  };
}

function makeEnv(temp, groups) {
  const names = { ou_owner: '张三', ou_member: '李四', ou_new: '王五', ou_other: '赵六' };
  const tasks = new Map([
    [
      'task-assignee',
      makeTask({
        guid: 'task-assignee',
        summary: '李四负责项',
        url: 'https://applink/task-assignee',
        members: [
          { id: 'ou_member', name: '李四', type: 'user', role: 'assignee' },
          { id: 'ou_owner', name: '张三', type: 'user', role: 'follower' },
        ],
      }),
    ],
    [
      'task-follower',
      makeTask({
        guid: 'task-follower',
        summary: '李四关注项',
        url: 'https://applink/task-follower',
        members: [
          { id: 'ou_owner', name: '张三', type: 'user', role: 'assignee' },
          { id: 'ou_member', name: '李四', type: 'user', role: 'follower' },
        ],
      }),
    ],
    [
      'task-unrelated',
      makeTask({
        guid: 'task-unrelated',
        summary: '无关任务标题',
        url: 'https://applink/task-unrelated',
        members: [{ id: 'ou_new', name: '王五', type: 'user', role: 'assignee' }],
      }),
    ],
    [
      'task-multi',
      makeTask({
        guid: 'task-multi',
        summary: '会签任务',
        url: 'https://applink/task-multi',
        members: [
          { id: 'ou_member', name: '李四', type: 'user', role: 'assignee' },
          { id: 'ou_new', name: '王五', type: 'user', role: 'assignee' },
        ],
      }),
    ],
    [
      'task-fail',
      makeTask({
        guid: 'task-fail',
        summary: '读取失败任务',
        url: 'https://applink/task-fail',
        members: [{ id: 'ou_member', name: '李四', type: 'user', role: 'assignee' }],
      }),
    ],
    [
      'task-mismatch',
      makeTask({
        guid: 'task-mismatch',
        summary: 'GUID不匹配任务',
        url: 'https://applink/task-mismatch',
        members: [{ id: 'ou_member', name: '李四', type: 'user', role: 'assignee' }],
      }),
    ],
    [
      'task-other-chat',
      makeTask({
        guid: 'task-other-chat',
        summary: '跨群任务',
        url: 'https://applink/task-other-chat',
        members: [{ id: 'ou_member', name: '李四', type: 'user', role: 'assignee' }],
      }),
    ],
  ]);
  const calls = { patches: [], gets: [] };
  const behavior = { failGuids: new Set(['task-fail']), mismatchGuids: new Set(['task-mismatch']) };
  const handler = (req) => {
    if (req.method === 'GET' && req.url.startsWith('/open-apis/task/v2/tasks/')) {
      const guid = decodeURIComponent(req.url.split('/').at(-1));
      calls.gets.push(guid);
      if (behavior.failGuids.has(guid)) {
        const err = new Error('SECRET_GET_MESSAGE');
        err.code = 'ETIMEDOUT';
        throw err;
      }
      const task = tasks.get(guid);
      if (!task) return { code: 1470404, msg: 'SECRET_NOT_FOUND' };
      if (behavior.mismatchGuids.has(guid)) {
        return { code: 0, data: { task: { ...clone(task), guid: 'wrong-guid' } } };
      }
      return { code: 0, data: { task: clone(task) } };
    }
    if (req.method === 'PATCH' && req.url.startsWith('/open-apis/task/v2/tasks/')) {
      const guid = decodeURIComponent(req.url.split('/').at(-1));
      calls.patches.push(req);
      const task = tasks.get(guid);
      if (!task) return { code: 1470404, msg: 'SECRET_NOT_FOUND' };
      if (req.data?.update_fields?.includes('completed_at')) {
        task.completed_at = req.data.task.completed_at;
      }
      return { code: 0, data: { task: clone(task) } };
    }
    if (req.method === 'POST' && req.url === '/open-apis/task/v2/tasks') {
      const task = makeTask({
        guid: 'owner-created',
        summary: req.data.summary,
        due: req.data.due,
        url: 'https://applink/owner-created',
        members: req.data.members.map((m) => ({ ...m, name: names[m.id] || m.id })),
      });
      tasks.set('owner-created', task);
      return { code: 0, data: { task } };
    }
    throw new Error(`unexpected ${req.method} ${req.url}`);
  };
  const channel = new FakeChannel(handler);
  const plugin = createPlugin(makeContext(temp, channel, groups));
  return { channel, plugin, tasks, calls, behavior };
}

function seedState(temp, extra = {}) {
  const assoc = (taskGuid, rootId, threadId, overrides = {}) => ({
    taskGuid,
    rootId,
    threadId,
    originalDue: '2026-12-24T09:00:00+08:00',
    url: `https://applink/${taskGuid}`,
    ...overrides,
  });
  writeState(temp, {
    oc_g1: {
      associations: {
        'task-assignee': assoc('task-assignee', 'om_root_1', 'omt_1', {
          followupStopped: true,
        }),
        'task-follower': assoc('task-follower', 'om_root_2', 'omt_2'),
        'task-unrelated': assoc('task-unrelated', 'om_root_3', 'omt_3'),
        'task-multi': assoc('task-multi', 'om_root_4', 'omt_4'),
        'task-fail': assoc('task-fail', 'om_root_5', 'omt_5'),
        'task-mismatch': assoc('task-mismatch', 'om_root_6', 'omt_6'),
        'task-cancelled': assoc('task-cancelled', 'om_root_7', 'omt_7', {
          cancelled: true,
        }),
        ...(extra.associations ?? {}),
      },
      plans: {},
    },
    oc_g2: {
      associations: {
        'task-other-chat': assoc('task-other-chat', 'om_root_g2', 'omt_g2'),
      },
      plans: {},
    },
  });
}

test('访客成员权限：显式开关/绑定/可信身份门槛；只暴露两个成员窄工具，不暴露 owner 工具；主人权限不变', async () => {
  const temp = makeTemp();
  try {
    writeBindings(temp.rootDir);
    seedState(temp);
    const env = makeEnv(temp);
    await env.plugin.start?.();
    try {
      const guest = guestRun();
      assert.deepEqual(
        env.plugin.toolsForRun(guest).map((tool) => tool.name),
        ['task_assigned_query', 'task_assigned_update'],
      );
      const owner = ownerRun();
      assert.deepEqual(
        env.plugin.toolsForRun(owner).map((tool) => tool.name),
        ['task_create', 'task_query', 'task_update'],
      );
      assert.deepEqual(
        env.plugin.toolsForRun(
          ownerRun({ text: '确认删除 ABC123', messageId: 'om_confirm_1' }),
        ).map((tool) => tool.name),
        ['task_confirm_delete'],
      );

      // 非用户/非群/不可信来源不暴露
      for (const bad of [
        guestRun({ source: 'relay' }),
        guestRun({ chatType: 'p2p' }),
        guestRun({ senderId: '' }),
        guestRun({ messageId: '' }),
      ]) {
        assert.deepEqual(env.plugin.toolsForRun(bad), []);
      }

      // 群停用 / 未显式 memberAccess / 绑定不匹配：访客关闭且零 API
      const before = env.channel.requests.length;
      for (const groups of [
        {
          oc_g1: { enabled: false, memberAccess: true, timezone: 'Asia/Shanghai' },
        },
        {
          oc_g1: { enabled: true, memberAccess: false, timezone: 'Asia/Shanghai' },
        },
        { oc_g1: { enabled: true, timezone: 'Asia/Shanghai' } },
      ]) {
        const denied = createPlugin(makeContext(temp, env.channel, groups));
        assert.deepEqual(denied.toolsForRun(guest), []);
        const q = await denied.handleTool(guest, 'task_assigned_query', {});
        assert.equal(q.ok, false);
        const u = await denied.handleTool(guest, 'task_assigned_update', {
          taskGuid: 'task-assignee',
          action: 'feedback',
          progress: '伪造',
        });
        assert.equal(u.ok, false);
      }
      writeBindings(temp.rootDir, { oc_g1: { profile: 'profile-other', appId: 'cli_a' } });
      const wrongBinding = createPlugin(makeContext(temp, env.channel, {
        oc_g1: { enabled: true, memberAccess: true, timezone: 'Asia/Shanghai' },
      }));
      assert.deepEqual(wrongBinding.toolsForRun(guest), []);
      assert.equal(
        (await wrongBinding.handleTool(guest, 'task_assigned_query', {})).ok,
        false,
      );
      writeBindings(temp.rootDir);
      assert.equal(env.channel.requests.length, before);

      // 访客不能调用任何 owner 工具（含确认删除/通用 query/update）
      for (const [tool, args] of [
        ['task_query', {}],
        ['task_create', { items: [] }],
        ['task_update', { taskGuid: 'task-assignee', action: 'complete' }],
        ['task_confirm_delete', {}],
      ]) {
        const res = await env.plugin.handleTool(guest, tool, args);
        assert.equal(res.ok, false, tool);
      }
      // 访客即使原文是确认删除，也不能触发 owner 确认入口
      const guestConfirm = await env.plugin.handleTool(
        guestRun({ text: '确认删除 ABC123', messageId: 'om_guest_confirm' }),
        'task_assigned_query',
        {},
      );
      assert.equal(guestConfirm.ok, true);
      assert.equal(env.calls.patches.length, 0);
      assert.equal(env.channel.sendCalls, 0);

      // 主人权限不变：memberAccess false 仍可用 owner 工具并执行 owner 完成
      const ownerEnv = makeEnv(temp, {
        oc_g1: { enabled: true, memberAccess: false, timezone: 'Asia/Shanghai' },
      });
      assert.deepEqual(
        ownerEnv.plugin.toolsForRun(owner).map((tool) => tool.name),
        ['task_create', 'task_query', 'task_update'],
      );
      const ownerComplete = await ownerEnv.plugin.handleTool(
        ownerRun({ messageId: 'om_owner_complete' }),
        'task_update',
        { taskGuid: 'task-unrelated', action: 'complete' },
      );
      assert.equal(ownerComplete.ok, true);
      assert.equal(ownerEnv.calls.patches.length, 1);
    } finally {
      await env.plugin.stop().catch(() => {});
    }
  } finally {
    temp.cleanup();
  }
});

test('成员查询：仅本群关联实时GET成功且guid匹配，按实时 members 用户 open_id 精确过滤；无关/未知/跨群不可见且无计数/错误/历史泄露', async () => {
  const temp = makeTemp();
  try {
    writeBindings(temp.rootDir);
    seedState(temp);
    const env = makeEnv(temp);
    await env.plugin.start?.();
    try {
      const res = await env.plugin.handleTool(guestRun(), 'task_assigned_query', {});
      assert.equal(res.ok, true);
      assert.deepEqual(
        res.tasks.map((task) => task.taskGuid).sort(),
        ['task-assignee', 'task-follower', 'task-multi'],
      );
      const serialized = JSON.stringify(res);
      for (const hiddenText of [
        '无关任务标题',
        'task-unrelated',
        'task-other-chat',
        'task-fail',
        'task-mismatch',
        'task-cancelled',
        '读取失败任务',
        'GUID不匹配任务',
        '跨群任务',
        'SECRET_',
      ]) {
        assert.equal(serialized.includes(hiddenText), false, hiddenText);
      }
      assert.equal(serialized.includes('ou_member'), false);
      assert.equal('error' in res, false);
      assert.equal('checked' in res, false);
      assert.equal('total' in res, false);
      assert.equal('count' in res, false);
      assert.equal(res.tasks.some((task) => 'error' in task || 'status' in task), false);
      const assigneeView = res.tasks.find((t) => t.taskGuid === 'task-assignee');
      assert.equal(assigneeView.summary, '李四负责项');
      assert.deepEqual(assigneeView.assignees, [{ name: '李四', isSelf: true }]);
      assert.deepEqual(assigneeView.followers, [{ name: '张三', isSelf: false }]);
      const followerView = res.tasks.find((t) => t.taskGuid === 'task-follower');
      assert.deepEqual(followerView.assignees, [{ name: '张三', isSelf: false }]);
      assert.deepEqual(followerView.followers, [{ name: '李四', isSelf: true }]);

      // 伪造身份参数拒绝且不发起任何查询
      const before = env.channel.requests.length;
      for (const args of [
        { senderId: 'ou_new' },
        { operator: 'ou_new' },
        { memberId: 'ou_new' },
        { openId: 'ou_new' },
      ]) {
        const forged = await env.plugin.handleTool(guestRun(), 'task_assigned_query', args);
        assert.equal(forged.ok, false);
      }
      assert.equal(env.channel.requests.length, before);

      // 实时成员变化立即生效（不依赖本地旧负责人）：改派后原负责人不可见，新负责人可见
      const task = env.tasks.get('task-assignee');
      task.members = [{ id: 'ou_new', name: '王五', type: 'user', role: 'assignee' }];
      const unrelated = env.tasks.get('task-unrelated');
      unrelated.members = [{ id: 'ou_member', name: '李四', type: 'user', role: 'assignee' }];
      const afterReassign = await env.plugin.handleTool(guestRun(), 'task_assigned_query', {});
      assert.deepEqual(
        afterReassign.tasks.map((item) => item.taskGuid).sort(),
        ['task-follower', 'task-multi', 'task-unrelated'],
      );
    } finally {
      await env.plugin.stop();
    }
  } finally {
    temp.cleanup();
  }
});

test('成员更新：反馈仅当前负责人本人原话题；完成仅唯一负责人本人且显式complete；关注只读/改派后/跨群/伪造身份/其他动作/停用拒绝', async () => {
  const temp = makeTemp();
  try {
    writeBindings(temp.rootDir);
    seedState(temp);
    const env = makeEnv(temp);
    await env.plugin.start?.();
    try {
      // 关注者只读：查询可见，但反馈/完成拒绝
      const followerQuery = await env.plugin.handleTool(
        guestRun({ senderId: 'ou_member' }),
        'task_assigned_query',
        {},
      );
      assert.equal(followerQuery.tasks.some((t) => t.taskGuid === 'task-follower'), true);
      let res = await env.plugin.handleTool(guestRun(), 'task_assigned_update', {
        taskGuid: 'task-follower',
        action: 'feedback',
        progress: '关注人越权反馈',
      });
      assert.equal(res.ok, false);
      res = await env.plugin.handleTool(guestRun(), 'task_assigned_update', {
        taskGuid: 'task-follower',
        action: 'complete',
      });
      assert.equal(res.ok, false);
      assert.equal(env.calls.patches.length, 0);

      // 负责人反馈：同话题本地写入，不 PATCH、不改 due、保留停催
      res = await env.plugin.handleTool(guestRun({ messageId: 'om_guest_feedback' }), 'task_assigned_update', {
        taskGuid: 'task-assignee',
        action: 'feedback',
        progress: '成员进度',
        eta: '2026-12-24T15:00:00+08:00',
        blocked: true,
        reason: '等接口',
      });
      assert.equal(res.ok, true);
      assert.equal(res.action, 'feedback');
      assert.equal(env.calls.patches.length, 0);
      let state = JSON.parse(readFileSync(join(temp.stateDir, 'state.json'), 'utf8'));
      let assoc = state.chats.oc_g1.associations['task-assignee'];
      assert.equal(assoc.local.progress, '成员进度');
      assert.equal(assoc.local.eta, '2026-12-24T15:00:00+08:00');
      assert.equal(assoc.local.blocked, true);
      assert.equal(assoc.local.blockedReason, '等接口');
      assert.equal(assoc.local.feedbackBy, 'ou_member');
      assert.equal(assoc.originalDue, '2026-12-24T09:00:00+08:00');
      assert.equal(assoc.followupStopped, true);

      // 反馈必须原话题
      for (const overrides of [{ threadId: 'omt_other' }, { rootId: 'om_root_other' }]) {
        res = await env.plugin.handleTool(
          guestRun({ messageId: `om_topic_${overrides.rootId ?? overrides.threadId}`, ...overrides }),
          'task_assigned_update',
          {
            taskGuid: 'task-assignee',
            action: 'feedback',
            progress: '跨话题反馈',
          },
        );
        assert.equal(res.ok, false);
      }
      state = JSON.parse(readFileSync(join(temp.stateDir, 'state.json'), 'utf8'));
      assert.equal(
        state.chats.oc_g1.associations['task-assignee'].local.progress,
        '成员进度',
      );

      // 明确 complete 才写；feedback 里塞 complete/confirmed 不触发 PATCH
      const patchesBefore = env.calls.patches.length;
      res = await env.plugin.handleTool(guestRun({ messageId: 'om_complete_forged' }), 'task_assigned_update', {
        taskGuid: 'task-assignee',
        action: 'feedback',
        progress: '只反馈',
        completed: true,
        complete: true,
        confirmed: true,
      });
      assert.equal(res.ok, true);
      assert.equal(env.calls.patches.length, patchesBefore);
      state = JSON.parse(readFileSync(join(temp.stateDir, 'state.json'), 'utf8'));
      assert.equal(state.chats.oc_g1.associations['task-assignee'].local.progress, '只反馈');
      assert.equal(env.tasks.get('task-assignee').completed_at, '0');

      // 完成仅唯一负责人本人
      res = await env.plugin.handleTool(guestRun({ messageId: 'om_multi_complete' }), 'task_assigned_update', {
        taskGuid: 'task-multi',
        action: 'complete',
      });
      assert.equal(res.ok, false);
      assert.equal(res.needsClarification, true);
      assert.equal(env.calls.patches.length, patchesBefore);

      res = await env.plugin.handleTool(guestRun({ messageId: 'om_complete_ok' }), 'task_assigned_update', {
        taskGuid: 'task-assignee',
        action: 'complete',
      });
      assert.equal(res.ok, true);
      assert.equal(res.action, 'complete');
      assert.equal(env.calls.patches.length, patchesBefore + 1);
      const patch = env.calls.patches.at(-1);
      assert.equal(patch.url, '/open-apis/task/v2/tasks/task-assignee');
      assert.deepEqual(patch.params, { user_id_type: 'open_id' });
      assert.deepEqual(patch.data.update_fields, ['completed_at']);
      assert.ok(Number(patch.data.task.completed_at) > 0);

      // 其他动作严格拒绝
      const requestsBefore = env.channel.requests.length;
      for (const action of [
        'reschedule',
        'reassign',
        'add_follower',
        'stop_followup',
        'cancel_request',
        'delete',
        'cancel_confirm',
      ]) {
        res = await env.plugin.handleTool(guestRun({ messageId: `om_action_${action}` }), 'task_assigned_update', {
          taskGuid: 'task-follower',
          action,
          due: '2026-12-25T10:00:00+08:00',
          target: '王五',
        });
        assert.equal(res.ok, false, action);
      }
      assert.equal(env.channel.requests.length, requestsBefore);

      // 伪造操作者参数拒绝且零 API/零写
      state = JSON.parse(readFileSync(join(temp.stateDir, 'state.json'), 'utf8'));
      const stateBeforeForged = JSON.stringify(state);
      for (const extra of [
        { operator: 'ou_new' },
        { senderId: 'ou_new' },
        { operatorId: 'ou_new' },
        { openId: 'ou_new' },
        { userId: 'ou_new' },
        { actor: 'ou_new' },
      ]) {
        res = await env.plugin.handleTool(
          guestRun({ messageId: `om_forged_${Object.keys(extra)[0]}` }),
          'task_assigned_update',
          {
            taskGuid: 'task-unrelated',
            action: 'complete',
            ...extra,
          },
        );
        assert.equal(res.ok, false);
      }
      assert.equal(env.channel.requests.length, requestsBefore);
      assert.equal(
        JSON.stringify(JSON.parse(readFileSync(join(temp.stateDir, 'state.json'), 'utf8'))),
        stateBeforeForged,
      );

      // 改派后旧负责人反馈/完成均拒绝
      env.tasks.get('task-assignee').members = [
        { id: 'ou_new', name: '王五', type: 'user', role: 'assignee' },
      ];
      env.tasks.get('task-assignee').completed_at = '0';
      for (const action of ['feedback', 'complete']) {
        res = await env.plugin.handleTool(guestRun({ messageId: `om_after_reassign_${action}` }), 'task_assigned_update', {
          taskGuid: 'task-assignee',
          action,
          ...(action === 'feedback' ? { progress: '旧负责人反馈' } : {}),
        });
        assert.equal(res.ok, false, action);
      }
      const patchesAfterReassign = env.calls.patches.length;
      // 跨群任务拒绝，不在本群关联内且不得 GET/PATCH
      const getsBeforeCross = env.calls.gets.length;
      res = await env.plugin.handleTool(guestRun({ messageId: 'om_cross_group' }), 'task_assigned_update', {
        taskGuid: 'task-other-chat',
        action: 'feedback',
        progress: '跨群反馈',
      });
      assert.equal(res.ok, false);
      assert.equal(env.calls.gets.length, getsBeforeCross);
      assert.equal(env.calls.patches.length, patchesAfterReassign);

      // 群停用即拒绝，零 API
      const stoppedEnv = makeEnv(temp, {
        oc_g1: { enabled: false, memberAccess: true, timezone: 'Asia/Shanghai' },
      });
      const requestsBeforeDisabled = stoppedEnv.channel.requests.length;
      res = await stoppedEnv.plugin.handleTool(guestRun(), 'task_assigned_update', {
        taskGuid: 'task-follower',
        action: 'feedback',
        progress: '停用后',
      });
      assert.equal(res.ok, false);
      assert.equal(stoppedEnv.channel.requests.length, requestsBeforeDisabled);
    } finally {
      await env.plugin.stop();
    }
  } finally {
    temp.cleanup();
  }
});
