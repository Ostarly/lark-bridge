import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPlugin } from '../plugins/task-assistant/plugin.mjs';

const SILENT_LOG = { info() {}, warn() {}, error() {}, debug() {} };
const DUE = '2026-12-24T10:00:00+08:00';

function makeTemp() {
  const base = mkdtempSync(join(tmpdir(), 'lb-task-maintain-'));
  const rootDir = join(base, 'root');
  const stateDir = join(base, 'state', 'plugins', 'task-assistant');
  mkdirSync(rootDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, rootDir, stateDir, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function writeBindings(rootDir, chatId = 'oc_g1', binding = { profile: 'profile-a', appId: 'cli_a' }) {
  const dir = join(rootDir, 'task-assistant', 'bindings');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'groups.json'), JSON.stringify({ [chatId]: binding }));
}

class FakeChannel {
  constructor({ handler }) {
    this.requests = [];
    this.rawClient = {
      request: async (req) => {
        this.requests.push(req);
        return handler(req);
      },
    };
  }
}

function ownerRun(overrides = {}) {
  return {
    source: 'user',
    chatType: 'group',
    chatId: 'oc_g1',
    senderId: 'ou_owner',
    messageId: 'om_req_1',
    rootId: 'om_root_1',
    threadId: 'om_thread_1',
    text: '请处理任务',
    mentions: [],
    role: 'owner',
    ...overrides,
  };
}

function makeContext(temp, channel, { groups, confirmTtlMs } = {}) {
  return {
    config: {
      groups: groups ?? {
        oc_g1: { enabled: true, timezone: 'Asia/Shanghai' },
        oc_g2: { enabled: true, timezone: 'Asia/Shanghai' },
      },
      ...(confirmTtlMs ? { confirmTtlMs } : {}),
    },
    profile: 'profile-a',
    appId: 'cli_a',
    stateDir: temp.stateDir,
    rootDir: temp.rootDir,
    channel,
    log: SILENT_LOG,
  };
}

function createTaskHandler({ members = { ou_owner: '张三', ou_member: '李四' } } = {}) {
  let seq = 0;
  const tasks = new Map();
  const state = { deleteMode: 'ok', getMode: 'ok', patchMode: 'ok' };
  const handler = (req) => {
    if (req.method === 'POST' && req.url === '/open-apis/task/v2/tasks') {
      seq += 1;
      const guid = `mg-${seq}`;
      const task = {
        guid,
        summary: req.data.summary,
        due: { ...req.data.due },
        members: req.data.members.map((m) => ({
          ...m,
          name: members[m.id] || m.id,
        })),
        completed_at: '0',
        updated_at: 'v1',
        url: `https://applink/${guid}`,
      };
      tasks.set(guid, task);
      return { code: 0, data: { task } };
    }
    const match = /^\/open-apis\/task\/v2\/tasks\/([^/]+)$/.exec(req.url);
    if (match) {
      const guid = decodeURIComponent(match[1]);
      if (req.method === 'GET') {
        if (state.getMode === 'mismatch') {
          return { code: 0, data: { task: { ...tasks.get(guid), guid: 'wrong-guid' } } };
        }
        if (state.getMode === 'fail') return { code: 1470400, msg: 'SECRET_GET_MSG' };
        const task = tasks.get(guid);
        return task ? { code: 0, data: { task } } : { code: 1470404, msg: 'not found' };
      }
      if (req.method === 'PATCH') {
        if (state.patchMode === 'fail') return { code: 1470400, msg: 'SECRET_PATCH_MSG' };
        if (state.patchMode === 'empty') return {};
        const task = tasks.get(guid);
        if (!task) return { code: 1470404, msg: 'not found' };
        for (const field of req.data.update_fields || []) {
          if (field === 'due') task.due = { ...req.data.task.due };
          if (field === 'completed_at') task.completed_at = req.data.task.completed_at;
        }
        return { code: 0, data: { task: { ...task } } };
      }
      if (req.method === 'DELETE') {
        if (state.deleteMode === 'fail') return { code: 1470400, msg: 'SECRET_DELETE_MSG' };
        if (state.deleteMode === 'empty') return {};
        if (state.deleteMode === 'unknown') {
          const err = new Error('SECRET_DELETE_TIMEOUT');
          err.code = 'ETIMEDOUT';
          throw err;
        }
        if (state.deleteMode === '5xx') {
          const err = new Error('SECRET_DELETE_5XX');
          err.status = 500;
          err.response = { status: 500, data: { code: 1470400, msg: 'SECRET_DELETE_5XX_MSG' } };
          throw err;
        }
        tasks.delete(guid);
        return { code: 0, data: {} };
      }
    }
    throw new Error(`unexpected ${req.method} ${req.url}`);
  };
  return { handler, tasks, state };
}

async function setupMaintain({ confirmTtlMs } = {}) {
  const temp = makeTemp();
  writeBindings(temp.rootDir);
  const fake = createTaskHandler();
  const channel = new FakeChannel({ handler: fake.handler });
  const plugin = createPlugin(makeContext(temp, channel, { confirmTtlMs }));
  await plugin.start?.();
  const createRun = ownerRun({ messageId: 'om_create_1' });
  const created = await plugin.handleTool(createRun, 'task_create', {
    items: [{ summary: '原任务标题', assignee: '我', due: DUE }],
  });
  assert.equal(created.ok, true);
  const taskGuid = created.items[0].taskGuid;
  return { temp, channel, fake, plugin, taskGuid, cleanup: () => temp.cleanup() };
}

async function requestCancel(env, run = ownerRun({ messageId: 'om_cancel_req' })) {
  const res = await env.plugin.handleTool(run, 'task_update', {
    taskGuid: env.taskGuid,
    action: 'cancel_request',
  });
  assert.equal(res.ok, true);
  assert.ok(res.confirmationCode);
  assert.ok(res.preview);
  return res;
}

test('task_update：暴露条件与关联任务/live GET guid 匹配校验', async () => {
  const env = await setupMaintain();
  try {
    const tools = env.plugin.toolsForRun(ownerRun());
    assert.deepEqual(
      tools.map((item) => item.name),
      ['task_create', 'task_query', 'task_update'],
    );
    const updateTool = tools.find((item) => item.name === 'task_update');
    assert.equal(updateTool.inputSchema.type, 'object');
    assert.equal(tools.some((item) => item.name === 'task_confirm_delete'), false);
    assert.deepEqual(env.plugin.toolsForRun(ownerRun({ role: 'guest' })), []);

    const before = env.channel.requests.length;
    let res = await env.plugin.handleTool(ownerRun({ messageId: 'om_unknown' }), 'task_update', {
      taskGuid: 'not-associated',
      action: 'complete',
    });
    assert.equal(res.ok, false);
    assert.equal(env.channel.requests.length, before);

    env.fake.state.getMode = 'mismatch';
    res = await env.plugin.handleTool(ownerRun({ messageId: 'om_mismatch' }), 'task_update', {
      taskGuid: env.taskGuid,
      action: 'complete',
    });
    assert.equal(res.ok, false);
    assert.equal(env.fake.state.getMode, 'mismatch');
    assert.equal(env.channel.requests.at(-1).method, 'GET');
    assert.equal(
      env.channel.requests.filter((req) => req.method === 'PATCH').length,
      0,
    );
    env.fake.state.getMode = 'ok';
  } finally {
    env.cleanup();
  }
});

test('task_update：完成/正式改期保留 originalDue/停止催办仅本地', async () => {
  const env = await setupMaintain();
  try {
    // 改期：先 live GET，再 PATCH due；originalDue 保留，currentDue 更新
    let res = await env.plugin.handleTool(ownerRun({ messageId: 'om_resched' }), 'task_update', {
      taskGuid: env.taskGuid,
      action: 'reschedule',
      due: '2026-12-28T09:30:00+08:00',
    });
    assert.equal(res.ok, true);
    assert.equal(res.action, 'reschedule');
    assert.equal(res.originalDue, DUE);
    assert.equal(res.currentDue, '2026-12-28T09:30:00+08:00');
    const patchDue = env.channel.requests.filter((req) => req.method === 'PATCH').at(-1);
    assert.equal(patchDue.method, 'PATCH');
    assert.equal(patchDue.url, `/open-apis/task/v2/tasks/${env.taskGuid}`);
    assert.deepEqual(patchDue.params, { user_id_type: 'open_id' });
    assert.deepEqual(patchDue.data, {
      task: {
        due: {
          timestamp: String(Date.parse('2026-12-28T09:30:00+08:00')),
          is_all_day: false,
        },
      },
      update_fields: ['due'],
    });
    let state = JSON.parse(readFileSync(join(env.temp.stateDir, 'state.json'), 'utf8'));
    assert.equal(state.chats.oc_g1.associations[env.taskGuid].originalDue, DUE);
    assert.equal(
      state.chats.oc_g1.associations[env.taskGuid].currentDue,
      '2026-12-28T09:30:00+08:00',
    );

    // 缺少/歧义时区改期拒绝，不发 PATCH
    const patchesBefore = env.channel.requests.filter((req) => req.method === 'PATCH').length;
    res = await env.plugin.handleTool(ownerRun({ messageId: 'om_bad_due' }), 'task_update', {
      taskGuid: env.taskGuid,
      action: 'reschedule',
      due: '2026-12-28T09:30:00',
    });
    assert.equal(res.ok, false);
    res = await env.plugin.handleTool(ownerRun({ messageId: 'om_bad_date' }), 'task_update', {
      taskGuid: env.taskGuid,
      action: 'reschedule',
      due: '2026-02-30T10:00:00+08:00',
    });
    assert.equal(res.ok, false);
    assert.equal(env.channel.requests.filter((req) => req.method === 'PATCH').length, patchesBefore);
    env.fake.state.patchMode = 'empty';
    res = await env.plugin.handleTool(ownerRun({ messageId: 'om_empty_patch' }), 'task_update', {
      taskGuid: env.taskGuid,
      action: 'reschedule',
      due: '2026-12-29T09:30:00+08:00',
    });
    assert.equal(res.ok, false);
    env.fake.state.patchMode = 'ok';
    assert.equal(
      env.channel.requests.filter((req) => req.method === 'PATCH').length,
      patchesBefore + 1,
    );
    state = JSON.parse(readFileSync(join(env.temp.stateDir, 'state.json'), 'utf8'));
    assert.equal(
      state.chats.oc_g1.associations[env.taskGuid].currentDue,
      '2026-12-28T09:30:00+08:00',
    );

    // 停止催办仅本地：只 GET，不 PATCH/DELETE
    const beforeCounts = {
      GET: env.channel.requests.filter((req) => req.method === 'GET').length,
      PATCH: env.channel.requests.filter((req) => req.method === 'PATCH').length,
      DELETE: env.channel.requests.filter((req) => req.method === 'DELETE').length,
    };
    res = await env.plugin.handleTool(ownerRun({ messageId: 'om_stop_followup' }), 'task_update', {
      taskGuid: env.taskGuid,
      action: 'stop_followup',
    });
    assert.equal(res.ok, true);
    assert.equal(res.followupStopped, true);
    assert.equal(env.channel.requests.filter((req) => req.method === 'GET').length, beforeCounts.GET + 1);
    assert.equal(env.channel.requests.filter((req) => req.method === 'PATCH').length, beforeCounts.PATCH);
    assert.equal(env.channel.requests.filter((req) => req.method === 'DELETE').length, beforeCounts.DELETE);
    state = JSON.parse(readFileSync(join(env.temp.stateDir, 'state.json'), 'utf8'));
    assert.equal(state.chats.oc_g1.associations[env.taskGuid].followupStopped, true);
    assert.equal(state.chats.oc_g1.associations[env.taskGuid].originalDue, DUE);

    // 完成：PATCH completed_at
    res = await env.plugin.handleTool(ownerRun({ messageId: 'om_complete' }), 'task_update', {
      taskGuid: env.taskGuid,
      action: 'complete',
    });
    assert.equal(res.ok, true);
    assert.equal(res.action, 'complete');
    assert.ok(Number(res.completedAt) > 0);
    const patchComplete = env.channel.requests.filter((req) => req.method === 'PATCH').at(-1);
    assert.deepEqual(patchComplete.data.update_fields, ['completed_at']);
    assert.equal(patchComplete.data.task.completed_at, res.completedAt);
    const patchesAfterComplete = env.channel.requests.filter((req) => req.method === 'PATCH').length;
    const again = await env.plugin.handleTool(ownerRun({ messageId: 'om_complete_again' }), 'task_update', {
      taskGuid: env.taskGuid,
      action: 'complete',
    });
    assert.equal(again.ok, true);
    assert.equal(again.alreadyCompleted, true);
    assert.equal(
      env.channel.requests.filter((req) => req.method === 'PATCH').length,
      patchesAfterComplete,
    );
  } finally {
    env.cleanup();
  }
});

test('取消请求：预览/短确认码/持久化绑定；同一目标重提作废旧码', async () => {
  const env = await setupMaintain();
  try {
    const first = await requestCancel(env);
    assert.match(first.confirmationCode, /^[A-Z0-9]{6}$/);
    assert.equal(first.preview.title, '原任务标题');
    assert.match(String(first.preview.assignee), /张三|ou_owner/);
    assert.ok(first.preview.due);
    assert.match(String(first.preview.impact), /删除/);
    assert.equal(/永久|不可恢复/.test(String(first.preview.impact)), false);
    assert.equal(env.channel.requests.filter((req) => req.method === 'DELETE').length, 0);
    const stateText = readFileSync(join(env.temp.stateDir, 'state.json'), 'utf8');
    const state = JSON.parse(stateText);
    const pending = state.chats.oc_g1.associations[env.taskGuid].pendingCancel;
    assert.equal(pending.code, first.confirmationCode);
    assert.equal(pending.appId, 'cli_a');
    assert.equal(pending.profile, 'profile-a');
    assert.equal(pending.chatId, 'oc_g1');
    assert.equal(pending.taskGuid, env.taskGuid);
    assert.equal(pending.requesterId, 'ou_owner');
    assert.equal(pending.requestMessageId, 'om_cancel_req');
    assert.equal(pending.rootId, 'om_root_1');
    assert.equal(pending.threadId, 'om_thread_1');
    assert.ok(pending.snapshot);
    assert.ok(pending.expiresAt > pending.createdAt);

    const second = await requestCancel(env, ownerRun({ messageId: 'om_cancel_req_2' }));
    assert.notEqual(second.confirmationCode, first.confirmationCode);
    const oldConfirm = await env.plugin.handleTool(
      ownerRun({ messageId: 'om_confirm_old', text: `确认删除 ${first.confirmationCode}` }),
      'task_confirm_delete',
      { taskGuid: env.taskGuid, action: 'cancel_confirm', confirmed: true },
    );
    assert.equal(oldConfirm.ok, false);
    assert.equal(env.channel.requests.filter((req) => req.method === 'DELETE').length, 0);
  } finally {
    env.cleanup();
  }
});

test('确认删除：必须真实后续直入原文，拒绝参数伪造/同消息/换人/跨话题/过期/内容变化', async () => {
  const env = await setupMaintain();
  try {
    const req = await requestCancel(env);
    const code = req.confirmationCode;
    const detectDeletes = () =>
      env.channel.requests.filter((item) => item.method === 'DELETE').length;
    const confirmRun = (overrides = {}) =>
      ownerRun({
        messageId: 'om_confirm_1',
        text: `确认删除 ${code}`,
        ...overrides,
      });

    // 确认轮只暴露无参 task_confirm_delete，且允许 SDK 裁剪后的首尾空格
    const confirmTools = env.plugin.toolsForRun(
      ownerRun({ messageId: 'om_tools_confirm', text: `  确认删除 ${code}  ` }),
    );
    assert.deepEqual(confirmTools.map((item) => item.name), ['task_confirm_delete']);
    assert.deepEqual(Object.keys(confirmTools[0].inputSchema.properties || {}), []);
    assert.deepEqual(
      env.plugin.toolsForRun(ownerRun({ messageId: 'om_tools_normal' })).map((item) => item.name),
      ['task_create', 'task_query', 'task_update'],
    );

    // 普通消息调用确认工具 / 确认消息调用其他工具都不触发删除
    let res = await env.plugin.handleTool(ownerRun({ messageId: 'om_normal_confirm_tool' }), 'task_confirm_delete', {
      code,
      confirmed: true,
    });
    assert.equal(res.ok, false);
    assert.equal(detectDeletes(), 0);

    res = await env.plugin.handleTool(
      confirmRun({ messageId: 'om_confirm_wrong_tool' }),
      'task_update',
      { taskGuid: env.taskGuid, action: 'cancel_request' },
    );
    assert.equal(res.ok, false);
    assert.equal(detectDeletes(), 0);

    // 工具参数伪造：非确认原文时不删
    res = await env.plugin.handleTool(ownerRun({ messageId: 'om_forge' }), 'task_update', {
      taskGuid: env.taskGuid,
      action: 'cancel_confirm',
      confirmed: true,
      code,
      text: `确认删除 ${code}`,
    });
    assert.equal(res.ok, false);
    assert.equal(detectDeletes(), 0);

    // 同消息：不能与取消请求同一 messageId
    res = await env.plugin.handleTool(
      confirmRun({ messageId: 'om_cancel_req' }),
      'task_confirm_delete',
      {},
    );
    assert.equal(res.ok, false);
    assert.equal(detectDeletes(), 0);

    // 换人
    res = await env.plugin.handleTool(
      confirmRun({ senderId: 'ou_member', messageId: 'om_wrong_person' }),
      'task_confirm_delete',
      {},
    );
    assert.equal(res.ok, false);
    assert.equal(detectDeletes(), 0);

    // 跨话题
    res = await env.plugin.handleTool(
      confirmRun({ threadId: 'om_thread_other', messageId: 'om_wrong_topic' }),
      'task_confirm_delete',
      {},
    );
    assert.equal(res.ok, false);
    assert.equal(detectDeletes(), 0);

    // 内容变化：快照不一致不删
    const originalSummary = env.fake.tasks.get(env.taskGuid).summary;
    env.fake.tasks.get(env.taskGuid).summary = '被修改的标题';
    res = await env.plugin.handleTool(
      confirmRun({ messageId: 'om_changed' }),
      'task_confirm_delete',
      {},
    );
    assert.equal(res.ok, false);
    assert.equal(detectDeletes(), 0);
    env.fake.tasks.get(env.taskGuid).summary = originalSummary;

    // 过期：短 TTL
    const expiredEnv = await setupMaintain({ confirmTtlMs: 5 });
    try {
      const expiredReq = await requestCancel(expiredEnv);
      await new Promise((resolve) => setTimeout(resolve, 20));
      res = await expiredEnv.plugin.handleTool(
        ownerRun({
          messageId: 'om_expired_confirm',
          text: `确认删除 ${expiredReq.confirmationCode}`,
        }),
        'task_confirm_delete',
        {},
      );
      assert.equal(res.ok, false);
      assert.equal(
        expiredEnv.channel.requests.filter((item) => item.method === 'DELETE').length,
        0,
      );
    } finally {
      expiredEnv.cleanup();
    }

    // GET 后版本 updated_at 变化也拒绝
    const versionEnv = await setupMaintain();
    try {
      const versionReq = await requestCancel(versionEnv);
      versionEnv.fake.tasks.get(versionEnv.taskGuid).updated_at = 'v2';
      res = await versionEnv.plugin.handleTool(
        ownerRun({
          messageId: 'om_version_confirm',
          text: `确认删除 ${versionReq.confirmationCode}`,
        }),
        'task_confirm_delete',
        {},
      );
      assert.equal(res.ok, false);
      assert.equal(
        versionEnv.channel.requests.filter((item) => item.method === 'DELETE').length,
        0,
      );
    } finally {
      versionEnv.cleanup();
    }
  } finally {
    env.cleanup();
  }
});

test('确认删除成功：DELETE前原子消费、成功停催/跳过查询/不计完成/最小审计，重放拒绝', async () => {
  const env = await setupMaintain();
  try {
    const req = await requestCancel(env);
    const code = req.confirmationCode;
    const confirmRun = ownerRun({ messageId: 'om_confirm_ok', text: `确认删除 ${code}` });
    const res = await env.plugin.handleTool(confirmRun, 'task_confirm_delete', {});
    assert.equal(res.ok, true);
    assert.equal(res.action, 'cancel_confirm');
    assert.equal(res.cancelled, true);
    const deleteReq = env.channel.requests.find((item) => item.method === 'DELETE');
    assert.equal(deleteReq.url, `/open-apis/task/v2/tasks/${env.taskGuid}`);
    assert.deepEqual(deleteReq.params, { user_id_type: 'open_id' });

    const state = JSON.parse(readFileSync(join(env.temp.stateDir, 'state.json'), 'utf8'));
    const association = state.chats.oc_g1.associations[env.taskGuid];
    assert.equal(association.cancelled, true);
    assert.equal(association.followupStopped, true);
    assert.equal(association.originalDue, DUE);
    assert.equal(association.pendingCancel, undefined);
    assert.equal(association.cancelAudit.appId, 'cli_a');
    assert.equal(association.cancelAudit.profile, 'profile-a');
    assert.equal(association.cancelAudit.requestMessageId, 'om_cancel_req');
    assert.equal(association.cancelAudit.confirmMessageId, 'om_confirm_ok');
    assert.equal(association.cancelAudit.code, undefined);
    assert.equal(
      readFileSync(join(env.temp.stateDir, 'state.json'), 'utf8').includes(code),
      false,
    );
    assert.equal('completedAt' in association, false);

    // 成功后查询跳过已取消任务，不再 GET
    const requestsBeforeQuery = env.channel.requests.length;
    const query = await env.plugin.handleTool(ownerRun({ messageId: 'om_q_after_cancel' }), 'task_query', {});
    assert.equal(query.ok, true);
    assert.equal(query.tasks.length, 0);
    assert.equal(env.channel.requests.length, requestsBeforeQuery);

    // 重放确认码拒绝，不再 DELETE
    const deletesBefore = env.channel.requests.filter((item) => item.method === 'DELETE').length;
    const replay = await env.plugin.handleTool(
      ownerRun({ messageId: 'om_confirm_replay', text: `确认删除 ${code}` }),
      'task_confirm_delete',
      {},
    );
    assert.equal(replay.ok, false);
    assert.equal(env.channel.requests.filter((item) => item.method === 'DELETE').length, deletesBefore);
  } finally {
    env.cleanup();
  }
});

test('取消确认并发只 DELETE 一次；DELETE失败/超时不明不假成功、不盲重删、不泄露原文', async () => {
  const env = await setupMaintain();
  try {
    const req = await requestCancel(env);
    const result = await Promise.all([
      env.plugin.handleTool(
        ownerRun({ messageId: 'om_confirm_c1', text: `确认删除 ${req.confirmationCode}` }),
        'task_confirm_delete',
        {},
      ),
      env.plugin.handleTool(
        ownerRun({ messageId: 'om_confirm_c2', text: `确认删除 ${req.confirmationCode}` }),
        'task_confirm_delete',
        {},
      ),
    ]);
    assert.equal(result.filter((item) => item.ok).length, 1);
    assert.equal(env.channel.requests.filter((item) => item.method === 'DELETE').length, 1);

    for (const mode of ['fail', 'unknown', '5xx', 'empty']) {
      const bad = await setupMaintain();
      try {
        const reqBad = await requestCancel(bad);
        bad.fake.state.deleteMode = mode;
        const res = await bad.plugin.handleTool(
          ownerRun({ messageId: `om_confirm_${mode}`, text: `确认删除 ${reqBad.confirmationCode}` }),
          'task_confirm_delete',
          {},
        );
        assert.equal(res.ok, false, mode);
        assert.equal(res.cancelled, undefined, mode);
        assert.equal(
          bad.channel.requests.filter((item) => item.method === 'DELETE').length,
          1,
          mode,
        );
        const state = JSON.parse(readFileSync(join(bad.temp.stateDir, 'state.json'), 'utf8'));
        assert.notEqual(state.chats.oc_g1.associations[bad.taskGuid].cancelled, true, mode);
        assert.equal(state.chats.oc_g1.associations[bad.taskGuid].pendingCancel, undefined, mode);
        assert.equal(JSON.stringify(res).includes('SECRET_'), false, mode);
        // 失败后重复确认不再次 DELETE
        const replay = await bad.plugin.handleTool(
          ownerRun({
            messageId: `om_confirm_${mode}_replay`,
            text: `确认删除 ${reqBad.confirmationCode}`,
          }),
          'task_confirm_delete',
          {},
        );
        assert.equal(replay.ok, false, mode);
        assert.equal(
          bad.channel.requests.filter((item) => item.method === 'DELETE').length,
          1,
          mode,
        );
      } finally {
        bad.cleanup();
      }
    }
  } finally {
    env.cleanup();
  }
});

test('确认删除同话题：原顶层消息可在其下新开话题确认；无关顶层/已有话题串话题拒绝', async () => {
  const env = await setupMaintain();
  try {
    const topRun = ownerRun({
      messageId: 'om_top_req',
      rootId: 'om_top_req',
      threadId: null,
    });
    const req = await env.plugin.handleTool(topRun, 'task_update', {
      taskGuid: env.taskGuid,
      action: 'cancel_request',
    });
    assert.equal(req.ok, true);
    const detectDeletes = () =>
      env.channel.requests.filter((item) => item.method === 'DELETE').length;

    let res = await env.plugin.handleTool(
      ownerRun({
        messageId: 'om_unrelated_top',
        rootId: 'om_unrelated_top',
        threadId: null,
        text: `确认删除 ${req.confirmationCode}`,
      }),
      'task_confirm_delete',
      {},
    );
    assert.equal(res.ok, false);
    assert.equal(detectDeletes(), 0);

    // 在原 om_ 消息下新开话题（rootId 等于原请求 messageId），允许确认，且首尾空格被裁剪
    res = await env.plugin.handleTool(
      ownerRun({
        messageId: 'om_confirm_new_thread',
        rootId: 'om_top_req',
        threadId: 'omt_new_thread',
        text: ` 确认删除 ${req.confirmationCode} `,
      }),
      'task_confirm_delete',
      {},
    );
    assert.equal(res.ok, true);
    assert.equal(detectDeletes(), 1);
  } finally {
    env.cleanup();
  }

  // 原请求已有 threadId：同 threadId 但 rootId 不同也拒绝
  const threaded = await setupMaintain();
  try {
    const req = await requestCancel(threaded);
    const res = await threaded.plugin.handleTool(
      ownerRun({
        messageId: 'om_confirm_wrong_root',
        rootId: 'om_other_root',
        threadId: 'om_thread_1',
        text: `确认删除 ${req.confirmationCode}`,
      }),
      'task_confirm_delete',
      {},
    );
    assert.equal(res.ok, false);
    assert.equal(
      threaded.channel.requests.filter((item) => item.method === 'DELETE').length,
      0,
    );
  } finally {
    threaded.cleanup();
  }
});

test('确认删除成功后本地保存失败如实回报并禁止重删', async () => {
  const env = await setupMaintain();
  try {
    const req = await requestCancel(env);
    const originalRequest = env.channel.rawClient.request;
    env.channel.rawClient.request = async (request) => {
      const result = await originalRequest(request);
      if (request.method === 'DELETE') {
        rmSync(env.temp.stateDir, { recursive: true, force: true });
        writeFileSync(env.temp.stateDir, 'blocked');
      }
      return result;
    };
    const res = await env.plugin.handleTool(
      ownerRun({
        messageId: 'om_confirm_save_fail',
        text: `确认删除 ${req.confirmationCode}`,
      }),
      'task_confirm_delete',
      {},
    );
    assert.equal(res.ok, false);
    assert.equal(res.deleted, true);
    assert.equal(res.stateSaved, false);
    assert.equal(res.code, 'state_save_failed');
    assert.match(String(res.error), /禁止重复删除/);
    assert.equal(
      env.channel.requests.filter((item) => item.method === 'DELETE').length,
      1,
    );

    const replay = await env.plugin.handleTool(
      ownerRun({
        messageId: 'om_confirm_save_fail_replay',
        text: `确认删除 ${req.confirmationCode}`,
      }),
      'task_confirm_delete',
      {},
    );
    assert.equal(replay.ok, false);
    assert.equal(
      env.channel.requests.filter((item) => item.method === 'DELETE').length,
      1,
    );
  } finally {
    env.cleanup();
  }
});
