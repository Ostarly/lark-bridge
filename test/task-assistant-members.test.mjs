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
  const base = mkdtempSync(join(tmpdir(), 'lb-task-members-'));
  const rootDir = join(base, 'root');
  const stateDir = join(base, 'state', 'plugins', 'task-assistant');
  mkdirSync(rootDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, rootDir, stateDir, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function writeBindings(rootDir, profile = 'profile-a', appId = 'cli_a') {
  const dir = join(rootDir, 'task-assistant', 'bindings');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'groups.json'),
    JSON.stringify({ oc_g1: { profile, appId } }),
  );
}

function ownerRun(overrides = {}) {
  return {
    source: 'user',
    chatType: 'group',
    chatId: 'oc_g1',
    senderId: 'ou_owner',
    messageId: 'om_msg_1',
    rootId: 'om_task_root',
    threadId: 'omt_task_thread',
    text: '消息',
    mentions: [],
    role: 'owner',
    ...overrides,
  };
}

function makeContext(temp, channel) {
  return {
    config: {
      groups: {
        oc_g1: {
          enabled: true,
          timezone: 'Asia/Shanghai',
          report: { chatId: 'oc_g1', rootMessageId: 'om_report_root', time: '18:30' },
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

function makeEnv(temp) {
  const names = { ou_owner: '张三', ou_member: '李四', ou_new: '王五' };
  const tasks = new Map();
  let seq = 0;
  let replySeq = 0;
  const calls = { add: [], remove: [], patch: [] };
  const modes = {
    add: 'ok',
    remove: 'ok',
    verify: 'ok',
    verifyDelayCanSendFalse: false,
    afterAddHook: null,
  };
  let awaitingVerify = false;
  let beforeAddTask = null;
  const rootChat = { om_task_root: 'oc_g1', om_report_root: 'oc_g1' };
  const handler = (req) => {
    if (req.method === 'POST' && req.url === '/open-apis/task/v2/tasks') {
      seq += 1;
      const guid = `mem-guid-${seq}`;
      const task = {
        guid,
        summary: req.data.summary,
        due: { ...req.data.due },
        completed_at: '0',
        updated_at: 'v1',
        url: `https://applink/${guid}`,
        members: req.data.members.map((member) => ({
          ...member,
          name: names[member.id] || member.id,
        })),
      };
      tasks.set(guid, task);
      return { code: 0, data: { task } };
    }
    const taskMatch = /^\/open-apis\/task\/v2\/tasks\/([^/]+)(?:\/(add_members|remove_members))?$/.exec(
      req.url,
    );
    if (taskMatch) {
      const guid = decodeURIComponent(taskMatch[1]);
      const action = taskMatch[2];
      if (req.method === 'GET' && !action) {
        const task = tasks.get(guid);
        if (!task) return { code: 1470404, msg: 'not found' };
        if (awaitingVerify && modes.verify === 'missing') {
          awaitingVerify = false;
          return { code: 0, data: { task: clone(beforeAddTask) } };
        }
        if (awaitingVerify && modes.verify === 'throw') {
          awaitingVerify = false;
          throw new Error('verify network');
        }
        awaitingVerify = false;
        return { code: 0, data: { task: clone(task) } };
      }
      if (req.method === 'PATCH') {
        calls.patch.push(req);
        return { code: 0, data: { task: tasks.get(guid) } };
      }
      if (req.method === 'POST' && action) {
        const task = tasks.get(guid);
        if (!task) return { code: 1470406, msg: 'not found' };
        if (action === 'add_members') {
          calls.add.push(req);
          if (modes.add === 'fail') return { code: 1470400, msg: 'SECRET_ADD_FAIL' };
          if (modes.add === 'unknown') {
            const err = new Error('SECRET_ADD_TIMEOUT');
            err.code = 'ETIMEDOUT';
            throw err;
          }
          if (modes.add === 'empty') return {};
          beforeAddTask = clone(task);
          for (const member of req.data.members) {
            if (
              task.members.some(
                (item) => item.id === member.id && item.role === member.role,
              )
            ) {
              continue;
            }
            task.members.push({ ...member, name: names[member.id] || member.id });
          }
          awaitingVerify = true;
          if (modes.afterAddHook) {
            const hook = modes.afterAddHook;
            modes.afterAddHook = null;
            hook();
          }
          return { code: 0, data: { task: clone(task) } };
        }
        if (action === 'remove_members') {
          calls.remove.push(req);
          if (modes.remove === 'fail') return { code: 1470400, msg: 'SECRET_REMOVE_FAIL' };
          if (modes.remove === 'unknown') {
            const err = new Error('SECRET_REMOVE_TIMEOUT');
            err.code = 'ETIMEDOUT';
            throw err;
          }
          if (modes.remove === 'empty') return {};
          for (const member of req.data.members) {
            task.members = task.members.filter(
              (item) => !(item.id === member.id && item.role === member.role),
            );
          }
          return { code: 0, data: { task: clone(task) } };
        }
      }
    }
    if (req.method === 'GET' && req.url.startsWith('/open-apis/im/v1/messages/')) {
      const rootId = decodeURIComponent(req.url.split('/').at(-1));
      return {
        code: 0,
        data: { items: [{ message_id: rootId, chat_id: rootChat[rootId] }] },
      };
    }
    if (req.method === 'POST' && req.url.endsWith('/reply')) {
      replySeq += 1;
      return { code: 0, data: { message_id: `om_reply_${replySeq}` } };
    }
    throw new Error(`unexpected ${req.method} ${req.url}`);
  };
  const channel = new FakeChannel(handler);
  const plugin = createPlugin(makeContext(temp, channel));
  const createTask = async (overrides = {}) => {
    const res = await plugin.handleTool(
      ownerRun({ messageId: `om_create_${seq + 1}`, text: '创建' }),
      'task_create',
      {
        items: [
          {
            summary: '改派任务',
            assignee: '我',
            followers: ['李四'],
            due: '2026-12-24T09:00:00+08:00',
            ...overrides,
          },
        ],
      },
    );
    assert.equal(res.ok, true);
    return res.items[0].taskGuid;
  };
  return { channel, tasks, calls, modes, plugin, createTask, names };
}

test('task_update reassign/add_follower：唯一姓名/可信@解析、任意ID拒绝、改派先加后核实再移旧、幂等与多负责人追问', async () => {
  const temp = makeTemp();
  try {
    writeBindings(temp.rootDir);
    const env = makeEnv(temp);
    await env.plugin.start?.();
    try {
      // add_follower：保留旧关注人，幂等；目标解析拒绝任意 ID/未可信 @/重名
      const taskGuide = await env.createTask({ summary: '关注人任务' });
      const addFollower = await env.plugin.handleTool(
        ownerRun({ messageId: 'om_add_f1' }),
        'task_update',
        { taskGuid: taskGuide, action: 'add_follower', target: '王五' },
      );
      assert.equal(addFollower.ok, true);
      assert.equal(env.calls.add.length, 1);
      assert.deepEqual(env.calls.add[0].params, { user_id_type: 'open_id' });
      assert.deepEqual(env.calls.add[0].data, {
        members: [{ id: 'ou_new', type: 'user', role: 'follower' }],
      });
      assert.equal(env.calls.remove.length, 0);
      assert.equal(env.calls.patch.length, 0);
      const membersAfterAdd = env.tasks.get(taskGuide).members;
      assert.ok(membersAfterAdd.some((m) => m.id === 'ou_member' && m.role === 'follower'));
      assert.ok(membersAfterAdd.some((m) => m.id === 'ou_new' && m.role === 'follower'));

      const addFollowerAgain = await env.plugin.handleTool(
        ownerRun({ messageId: 'om_add_f2' }),
        'task_update',
        { taskGuid: taskGuide, action: 'add_follower', follower: '王五' },
      );
      assert.equal(addFollowerAgain.ok, true);
      assert.equal(addFollowerAgain.alreadyFollower, true);
      assert.equal(env.calls.add.length, 1);

      const arbitrary = await env.plugin.handleTool(
        ownerRun({ messageId: 'om_add_bad_id' }),
        'task_update',
        { taskGuid: taskGuide, action: 'add_follower', target: 'ou_new' },
      );
      assert.equal(arbitrary.ok, false);
      assert.equal(env.calls.add.length, 1);

      const noMention = await env.plugin.handleTool(
        ownerRun({ messageId: 'om_add_no_mention' }),
        'task_update',
        { taskGuid: taskGuide, action: 'add_follower', target: '@王五' },
      );
      assert.equal(noMention.ok, false);
      const trustedMention = await env.plugin.handleTool(
        ownerRun({
          messageId: 'om_add_mention',
          mentions: [{ openId: 'ou_member', name: '李四', isBot: false }],
        }),
        'task_update',
        { taskGuid: taskGuide, action: 'add_follower', target: '@李四' },
      );
      assert.equal(trustedMention.ok, true);
      assert.equal(trustedMention.alreadyFollower, true);

      // reassign：先加新负责人 -> 实时 GET 核实 -> 再移旧负责人，旧关注人保留
      const taskReassign = await env.createTask({ summary: '改派流程任务' });
      await env.plugin.handleTool(ownerRun({ messageId: 'om_fb_old' }), 'task_update', {
        taskGuid: taskReassign,
        action: 'feedback',
        progress: '旧进度',
        eta: '2026-12-24T15:00:00+08:00',
        blocked: true,
        reason: '旧阻塞',
      });
      const stateBefore = JSON.parse(readFileSync(join(temp.stateDir, 'state.json'), 'utf8'));
      stateBefore.chats.oc_g1.associations[taskReassign].followupStopped = true;
      writeFileSync(join(temp.stateDir, 'state.json'), JSON.stringify(stateBefore));
      const reqStart = env.channel.requests.length;
      const reassign = await env.plugin.handleTool(
        ownerRun({
          messageId: 'om_reassign',
          mentions: [{ openId: 'ou_new', name: '王五', isBot: false }],
        }),
        'task_update',
        { taskGuid: taskReassign, action: 'reassign', target: '@王五' },
      );
      assert.equal(reassign.ok, true);
      const reassignReqs = env.channel.requests.slice(reqStart);
      const taskReqs = reassignReqs.filter((r) =>
        r.url.startsWith(`/open-apis/task/v2/tasks/${taskReassign}`),
      );
      const addIdx = taskReqs.findIndex((r) => r.url.endsWith('/add_members'));
      const removeIdx = taskReqs.findIndex((r) => r.url.endsWith('/remove_members'));
      assert.ok(addIdx >= 0 && removeIdx > addIdx);
      assert.ok(
        taskReqs.slice(addIdx + 1, removeIdx).some((r) => r.method === 'GET'),
        'add 后必须 GET 核实再 remove',
      );
      assert.deepEqual(taskReqs[addIdx].data, {
        members: [{ id: 'ou_new', type: 'user', role: 'assignee' }],
      });
      assert.deepEqual(taskReqs[removeIdx].data, {
        members: [{ id: 'ou_owner', type: 'user', role: 'assignee' }],
      });
      assert.equal(env.calls.patch.length, 0);
      const membersAfterReassign = env.tasks.get(taskReassign).members;
      assert.ok(membersAfterReassign.some((m) => m.id === 'ou_new' && m.role === 'assignee'));
      assert.equal(membersAfterReassign.some((m) => m.id === 'ou_owner' && m.role === 'assignee'), false);
      assert.ok(membersAfterReassign.some((m) => m.id === 'ou_member' && m.role === 'follower'));
      const stateAfter = JSON.parse(readFileSync(join(temp.stateDir, 'state.json'), 'utf8'));
      const assocAfter = stateAfter.chats.oc_g1.associations[taskReassign];
      assert.equal(assocAfter.originalDue, '2026-12-24T09:00:00+08:00');
      assert.equal(assocAfter.followupStopped, true);
      assert.equal(assocAfter.local?.progress, undefined);
      assert.equal(assocAfter.local?.eta, undefined);
      assert.equal(assocAfter.local?.blocked, undefined);
      assert.equal(assocAfter.local?.feedbackBy, undefined);

      // 同一目标幂等
      const addBefore = env.calls.add.length;
      const removeBefore = env.calls.remove.length;
      const idempotent = await env.plugin.handleTool(
        ownerRun({ messageId: 'om_reassign_again' }),
        'task_update',
        { taskGuid: taskReassign, action: 'reassign', target: '王五' },
      );
      assert.equal(idempotent.ok, true);
      assert.equal(idempotent.alreadyAssigned, true);
      assert.equal(env.calls.add.length, addBefore);
      assert.equal(env.calls.remove.length, removeBefore);

      // 多负责人须追问，不能擅自移人
      env.tasks.get(taskReassign).members.push({
        id: 'ou_member',
        name: '李四',
        type: 'user',
        role: 'assignee',
      });
      const multi = await env.plugin.handleTool(
        ownerRun({ messageId: 'om_reassign_multi' }),
        'task_update',
        { taskGuid: taskReassign, action: 'reassign', target: '张三' },
      );
      assert.equal(multi.ok, false);
      assert.equal(multi.needsClarification, true);
      assert.equal(env.calls.add.length, addBefore);
      assert.equal(env.calls.remove.length, removeBefore);

      // 重名目标须追问
      env.channel.roster.push({ id: 'ou_member_2', name: '李四' });
      const ambiguous = await env.plugin.handleTool(
        ownerRun({ messageId: 'om_add_ambiguous' }),
        'task_update',
        { taskGuid: taskGuide, action: 'add_follower', target: '李四' },
      );
      assert.equal(ambiguous.ok, false);
      assert.equal(ambiguous.needsClarification, true);
      assert.equal(env.calls.add.length, addBefore);

      // 访客不放开；非本群关联任务拒绝
      const guest = ownerRun({
        messageId: 'om_guest_member',
        senderId: 'ou_member',
        role: 'guest',
        text: '改派',
      });
      assert.deepEqual(env.plugin.toolsForRun(guest), []);
      const guestRes = await env.plugin.handleTool(guest, 'task_update', {
        taskGuid: taskGuide,
        action: 'add_follower',
        target: '王五',
      });
      assert.equal(guestRes.ok, false);
      assert.equal(guestRes.code, 'forbidden');
      const unassociated = await env.plugin.handleTool(
        ownerRun({ messageId: 'om_unassoc' }),
        'task_update',
        { taskGuid: 'not-associated', action: 'reassign', target: '王五' },
      );
      assert.equal(unassociated.ok, false);
      assert.equal(env.calls.add.length, addBefore);
    } finally {
      await env.plugin.stop();
    }
  } finally {
    temp.cleanup();
  }
});

test('reassign 部分失败/未知无自动重复副作用；add/remove 失败响应 {} 不假成功；调用间复核启用', async () => {
  const temp = makeTemp();
  try {
    writeBindings(temp.rootDir);
    const env = makeEnv(temp);
    await env.plugin.start?.();
    try {
      const options = (target = '王五') => ({
        taskGuid: '',
        action: 'reassign',
        target,
      });
      // add 明确失败
      const g1 = await env.createTask({ summary: 'add失败' });
      env.modes.add = 'fail';
      let res = await env.plugin.handleTool(ownerRun({ messageId: 'om_r_f1' }), 'task_update', {
        ...options(),
        taskGuid: g1,
      });
      assert.equal(res.ok, false);
      assert.equal(res.status, 'failed');
      assert.equal(res.added, false);
      assert.equal(res.removed, false);
      assert.equal(env.calls.remove.length, 0);
      assert.equal(JSON.stringify(res).includes('SECRET_'), false);
      env.modes.add = 'ok';

      // add 未知超时
      const g2 = await env.createTask({ summary: 'add未知' });
      env.modes.add = 'unknown';
      res = await env.plugin.handleTool(ownerRun({ messageId: 'om_r_unknown' }), 'task_update', {
        ...options(),
        taskGuid: g2,
      });
      assert.equal(res.ok, false);
      assert.equal(res.status, 'unknown');
      assert.equal(res.added, false);
      assert.equal(res.removed, false);
      assert.equal(env.calls.remove.length, 0);
      assert.equal(JSON.stringify(res).includes('SECRET_'), false);
      env.modes.add = 'ok';

      // add 响应 {} 不假成功
      const g3 = await env.createTask({ summary: 'add空响应' });
      env.modes.add = 'empty';
      res = await env.plugin.handleTool(ownerRun({ messageId: 'om_r_empty' }), 'task_update', {
        ...options(),
        taskGuid: g3,
      });
      assert.equal(res.ok, false);
      assert.equal(res.status, 'unknown');
      assert.equal(env.calls.remove.length, 0);
      env.modes.add = 'ok';

      // add 成功但核实 GET 缺目标：不移旧
      const g4 = await env.createTask({ summary: '核实缺目标' });
      env.modes.verify = 'missing';
      const removesBefore = env.calls.remove.length;
      res = await env.plugin.handleTool(ownerRun({ messageId: 'om_r_verify_missing' }), 'task_update', {
        ...options(),
        taskGuid: g4,
      });
      assert.equal(res.ok, false);
      assert.equal(res.partial, true);
      assert.equal(res.added, true);
      assert.equal(res.removed, false);
      assert.equal(env.calls.remove.length, removesBefore);
      env.modes.verify = 'ok';

      // add 成功但核实 GET 异常
      const g5 = await env.createTask({ summary: '核实异常' });
      env.modes.verify = 'throw';
      res = await env.plugin.handleTool(ownerRun({ messageId: 'om_r_verify_throw' }), 'task_update', {
        ...options(),
        taskGuid: g5,
      });
      assert.equal(res.ok, false);
      assert.equal(res.status, 'unknown');
      assert.equal(res.partial, true);
      assert.equal(res.added, true);
      assert.equal(res.removed, false);
      assert.equal(env.calls.remove.length, removesBefore);
      env.modes.verify = 'ok';

      // remove 明确失败/未知/空响应：明确部分失败/未知，不回滚假成功、不自动重试
      for (const mode of ['fail', 'unknown', 'empty']) {
        const g = await env.createTask({ summary: `remove-${mode}` });
        env.modes.remove = mode;
        const beforeRemoveCalls = env.calls.remove.length;
        res = await env.plugin.handleTool(
          ownerRun({ messageId: `om_r_remove_${mode}` }),
          'task_update',
          { ...options(), taskGuid: g },
        );
        assert.equal(res.ok, false, mode);
        assert.equal(res.partial, true, mode);
        assert.equal(res.added, true, mode);
        assert.equal(res.removed, false, mode);
        assert.equal(res.status, mode === 'fail' ? 'failed' : 'unknown', mode);
        assert.equal(env.calls.remove.length, beforeRemoveCalls + 1, mode);
        assert.equal(JSON.stringify(res).includes('SECRET_'), false, mode);
        env.modes.remove = 'ok';
      }

      // add 成功后、核实/移除前绑定失效：不再调用后续成员 API
      const g6 = await env.createTask({ summary: '调用间停用' });
      env.modes.afterAddHook = () => {
        writeBindings(temp.rootDir, 'profile-other', 'cli_a');
      };
      const reqStart = env.channel.requests.length;
      const removesBeforeStop = env.calls.remove.length;
      res = await env.plugin.handleTool(ownerRun({ messageId: 'om_r_disabled' }), 'task_update', {
        ...options(),
        taskGuid: g6,
      });
      writeBindings(temp.rootDir);
      assert.equal(res.ok, false);
      assert.equal(res.partial, true);
      assert.equal(res.added, true);
      assert.equal(res.removed, false);
      assert.equal(env.calls.remove.length, removesBeforeStop);
      const afterAddReqs = env.channel.requests.slice(reqStart);
      assert.ok(afterAddReqs.some((r) => r.url.endsWith('/add_members')));
      assert.equal(
        afterAddReqs.some(
          (r) => r.method === 'GET' && r.url.startsWith(`/open-apis/task/v2/tasks/${g6}`),
        ),
        true,
      );
      // add 之后不应再发 remove（上面已断言）；无自动重复
      assert.equal(
        afterAddReqs.filter((r) => r.method === 'POST' && r.url.endsWith('/remove_members'))
          .length,
        0,
      );
    } finally {
      await env.plugin.stop();
    }
  } finally {
    temp.cleanup();
  }
});

test('改派失效旧反馈：工具改派与飞书客户端实时回读改派；旧ETA/阻塞不压制新负责人，保留原截止/停催，不重复本日跟进', async () => {
  const temp = makeTemp();
  try {
    writeBindings(temp.rootDir);
    const env = makeEnv(temp);
    await env.plugin.start?.();
    try {
      // 工具改派：旧反馈清除，新负责人当日可被催一次
      const g1 = await env.createTask({ summary: '改派失效旧反馈' });
      await env.plugin.handleTool(ownerRun({ messageId: 'om_g1_fb' }), 'task_update', {
        taskGuid: g1,
        action: 'feedback',
        progress: '旧负责人进度',
        eta: '2026-12-24T15:00:00+08:00',
        blocked: true,
        reason: '旧负责人阻塞',
      });
      await env.plugin.tick(ms('2026-12-24T10:00:00+08:00'));
      assert.equal(
        env.channel.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/reply')).length,
        0,
      );
      const reassign = await env.plugin.handleTool(
        ownerRun({ messageId: 'om_g1_reassign' }),
        'task_update',
        { taskGuid: g1, action: 'reassign', target: '王五' },
      );
      assert.equal(reassign.ok, true);
      await env.plugin.tick(ms('2026-12-24T10:05:00+08:00'));
      const replies1 = env.channel.requests.filter(
        (r) => r.method === 'POST' && r.url === '/open-apis/im/v1/messages/om_task_root/reply',
      );
      assert.equal(replies1.length, 1);
      const text1 = JSON.parse(replies1[0].data.content).text;
      assert.ok(text1.includes('<at user_id="ou_new">王五</at>'));
      const state1 = JSON.parse(readFileSync(join(temp.stateDir, 'state.json'), 'utf8'));
      const a1 = state1.chats.oc_g1.associations[g1];
      assert.equal(a1.lastFollowupWorkday, '2026-12-24');
      assert.equal(a1.originalDue, '2026-12-24T09:00:00+08:00');
      // 同日不重复跟进
      await env.plugin.tick(ms('2026-12-24T11:00:00+08:00'));
      assert.equal(
        env.channel.requests.filter(
          (r) => r.method === 'POST' && r.url === '/open-apis/im/v1/messages/om_task_root/reply',
        ).length,
        1,
      );
      const state1b = JSON.parse(readFileSync(join(temp.stateDir, 'state.json'), 'utf8'));
      state1b.chats.oc_g1.associations[g1].followupStopped = true;
      writeFileSync(join(temp.stateDir, 'state.json'), JSON.stringify(state1b));

      // 飞书客户端外部改派：旧 feedbackBy 失效；若本日已跟进则同日不重复，下一工作日可催新负责人
      const g2 = await env.createTask({ summary: '客户端改派' });
      // 先让旧负责人本日被跟进一次
      await env.plugin.tick(ms('2026-12-24T10:00:00+08:00'));
      const replyCountBefore = env.channel.requests.filter(
        (r) => r.method === 'POST' && r.url === '/open-apis/im/v1/messages/om_task_root/reply',
      ).length;
      // 旧负责人反馈 ETA/阻塞想压制新负责人
      await env.plugin.handleTool(ownerRun({ messageId: 'om_g2_fb' }), 'task_update', {
        taskGuid: g2,
        action: 'feedback',
        progress: '旧阻塞进度',
        eta: '2026-12-25T15:00:00+08:00',
        blocked: true,
        reason: '旧阻塞',
      });
      // 客户端改派
      env.tasks.get(g2).members = [
        { id: 'ou_new', name: '王五', type: 'user', role: 'assignee' },
        { id: 'ou_member', name: '李四', type: 'user', role: 'follower' },
      ];
      await env.plugin.tick(ms('2026-12-24T11:00:00+08:00'));
      const state2 = JSON.parse(readFileSync(join(temp.stateDir, 'state.json'), 'utf8'));
      const a2 = state2.chats.oc_g1.associations[g2];
      assert.equal(a2.local?.progress, undefined);
      assert.equal(a2.local?.eta, undefined);
      assert.equal(a2.local?.blocked, undefined);
      assert.equal(a2.local?.feedbackBy, undefined);
      assert.equal(a2.originalDue, '2026-12-24T09:00:00+08:00');
      assert.equal(a2.lastFollowupWorkday, '2026-12-24');
      assert.equal(
        env.channel.requests.filter(
          (r) => r.method === 'POST' && r.url === '/open-apis/im/v1/messages/om_task_root/reply',
        ).length,
        replyCountBefore,
      );
      // 下一工作日可正常催新负责人（旧 ETA 已失效）
      await env.plugin.tick(ms('2026-12-25T10:00:00+08:00'));
      const replies2 = env.channel.requests.filter(
        (r) => r.method === 'POST' && r.url === '/open-apis/im/v1/messages/om_task_root/reply',
      );
      assert.equal(replies2.length, replyCountBefore + 1);
      assert.ok(JSON.parse(replies2.at(-1).data.content).text.includes('<at user_id="ou_new">王五</at>'));
    } finally {
      await env.plugin.stop();
    }
  } finally {
    temp.cleanup();
  }
});
