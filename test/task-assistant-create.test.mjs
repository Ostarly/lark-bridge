import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPlugin } from '../plugins/task-assistant/plugin.mjs';

const SILENT_LOG = { info() {}, warn() {}, error() {}, debug() {} };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTemp() {
  const base = mkdtempSync(join(tmpdir(), 'lb-task-assistant-'));
  const rootDir = join(base, 'root');
  const stateDir = join(base, 'state', 'plugins', 'task-assistant');
  mkdirSync(rootDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, rootDir, stateDir, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function writeBindings(rootDir, bindings) {
  const file = join(rootDir, 'task-assistant', 'bindings', 'groups.json');
  mkdirSync(join(rootDir, 'task-assistant', 'bindings'), { recursive: true });
  writeFileSync(file, JSON.stringify(bindings));
}

class FakeChannel {
  constructor({ members = [], handler } = {}) {
    this.members = members;
    this.memberCalls = [];
    this.requests = [];
    this.handler = handler;
    this.rawClient = {
      request: async (req) => {
        this.requests.push(req);
        return this.handler(req);
      },
    };
  }
  async getChatMembers(chatId, opts) {
    this.memberCalls.push({ chatId, opts });
    return this.members;
  }
}

function makeContext({
  temp,
  channel,
  profile = 'profile-a',
  appId = 'cli_a',
  groups = {
    oc_g1: { enabled: true, timezone: 'Asia/Shanghai' },
    oc_g2: { enabled: true, timezone: 'Asia/Shanghai' },
  },
} = {}) {
  return {
    config: { groups },
    profile,
    appId,
    stateDir: temp.stateDir,
    rootDir: temp.rootDir,
    channel,
    log: SILENT_LOG,
  };
}

function ownerRun(overrides = {}) {
  return {
    source: 'user',
    chatType: 'group',
    chatId: 'oc_g1',
    senderId: 'ou_owner',
    messageId: 'om_create_1',
    rootId: 'om_create_1',
    threadId: null,
    text: '批量建任务',
    mentions: [],
    role: 'owner',
    ...overrides,
  };
}

function createEchoHandler() {
  const tasks = new Map();
  let seq = 0;
  const handler = (req) => {
    if (req.method === 'POST' && req.url === '/open-apis/task/v2/tasks') {
      seq += 1;
      const guid = `guid-${seq}`;
      const task = {
        guid,
        summary: req.data.summary,
        due: req.data.due,
        url: `https://applink.feishu.cn/client/todo/detail?guid=${guid}`,
        members: req.data.members,
      };
      tasks.set(guid, task);
      return { code: 0, data: { task } };
    }
    if (req.method === 'GET' && req.url.startsWith('/open-apis/task/v2/tasks/')) {
      const guid = decodeURIComponent(req.url.slice('/open-apis/task/v2/tasks/'.length));
      const task = tasks.get(guid);
      if (!task) return { code: 1470404, msg: 'not found' };
      return { code: 0, data: { task } };
    }
    throw new Error(`unexpected request ${req.method} ${req.url}`);
  };
  return { handler, tasks };
}

test('本人原话题查询与汇总：核实创建回执，不串群、不混用不同应用的身份', async t => {
  const temp = makeTemp();
  t.after(temp.cleanup);
  writeBindings(temp.rootDir, { oc_g1: { profile: 'profile-a', appId: 'cli_a' } });
  const channel = new FakeChannel({ members: [{ id: 'ou_owner', name: '甲' }] });
  const context = makeContext({ temp, channel, groups: { oc_g1: { enabled: true, memberAccess: true } } });
  const run = ownerRun({ pluginId: 'task-assistant', messageId: 'om_ask', threadId: 'omt_1', text: '任务面板看不见' });
  const topic = { chat_id: run.chatId, root_id: run.rootId, thread_id: run.threadId };
  const guids = Array.from({ length: 13 }, (_, i) => `12345678-1111-2222-3333-${String(i + 1).padStart(12, '0')}`);
  const now = Date.now();
  const receipt = indexes => ({ ...topic, msg_type: 'interactive', sender: { sender_type: 'app', id: 'cli_a' },
    create_time: String(now - 1000), update_time: String(now + 1000),
    body: { content: JSON.stringify({ header: { title: { content: 'Claude · 已完成' } }, body: { elements: [
      { tag: 'markdown', content: '两项飞书任务均已创建并核验成功。' },
      { tag: 'markdown', content: indexes.map(i => `[改造${i}](https://applink.feishu.cn/client/todo/detail?guid=${guids[i]}&suite_entity_num=t${i})`).join('\n') },
    ] } }) } });
  const items = [{ ...topic, message_id: run.messageId, sender: { sender_type: 'user', id: 'ou_cli' } },
    receipt([0, 1, 0]), { ...receipt([2]), chat_id: 'oc_other' }, { ...receipt([2]), root_id: 'om_other' },
    { ...receipt([2]), sender: { sender_type: 'app', id: 'cli_b' } }, { ...receipt([2]), deleted: true }];
  const calls = [];
  let fault;
  const plugin = createPlugin(context, async (_, args) => {
    calls.push(args);
    if (args[0] === 'api') {
      if (fault === 'revoked') writeBindings(temp.rootDir, {});
      if (fault === 'denied') return { code: 1 };
      return { code: 0, json: { ok: true, data: { items } } };
    }
    const guid = JSON.parse(args[args.indexOf('--params') + 1]).task_guid;
    const i = guids.indexOf(guid);
    const task = { guid, summary: `改造${i}`, created_at: String(now), creator: { type: 'user', id: 'ou_cli' },
      members: [{ type: 'user', id: i ? 'ou_owner' : 'ou_cli', role: 'assignee' }], tasklists: [],
      status: 'todo', completed_at: '0', due: { timestamp: String(now + 60000) }, ...fault };
    return { code: 0, json: { ok: true, data: { task } } };
  });
  const query = () => plugin.handleTool(run, 'task_query', {});
  const result = await query();
  assert.equal(result.ok, true);
  assert.deepEqual(result.tasks.map(task => task.summary), ['改造0', '改造1']);
  assert.equal(result.tasks[0].assignees[0].isSelf, true);
  assert.equal(result.tasks[0].inTasklist, false);
  assert.equal(result.tasks[0].readOnly, true);
  assert.equal(calls.length, 3);
  // 同一任务有多份回执时，较早的无效回执不能覆盖有效回执，也不能拼接时间窗。
  items.push({ ...receipt([0, 2]), update_time: String(now - 50) },
    { ...receipt([2]), create_time: String(now + 50) });
  calls.length = 0;
  const repeated = await query();
  assert.equal(repeated.ok, false);
  assert.deepEqual(repeated.tasks.map(task => task.summary), ['改造0', '改造1']);
  assert.equal(calls.length, 4);
  items.splice(-2);
  items.push({ ...receipt([2]), body: { content: '{' } });
  const damaged = await query();
  assert.equal(damaged.ok, false);
  assert.deepEqual(damaged.tasks.map(task => task.summary), ['改造0', '改造1']);
  items.pop();
  calls.length = 0;
  items.push(receipt(guids.map((_, i) => i)));
  const limited = await query();
  assert.equal(limited.ok, false);
  assert.equal(limited.tasks.length, 12);
  assert.equal(calls.length, 13);
  items.pop();
  const mine = await plugin.handleTool({ ...run, text: '总结我的任务' }, 'task_summary', {});
  assert.match(mine.text, /改造0/);
  assert.doesNotMatch(mine.text, /改造1/);
  calls.length = 0;
  const guest = { ...run, role: 'guest', guestAccessCheck: () => true };
  assert.deepEqual((await plugin.handleTool(guest, 'task_assigned_query', {})).tasks, []);
  assert.deepEqual((await plugin.handleTool({ ...run, threadId: null }, 'task_query', {})).tasks, []);
  assert.equal(calls.length, 0);
  for (fault of [{ guid: guids[2] }, { creator: { id: 'ou_other' } }, { created_at: '1' }, { summary: '无关' }, 'denied']) {
    const failed = await query();
    assert.equal(failed.ok, false);
    assert.deepEqual(failed.tasks, []);
  }
  const incomplete = await plugin.handleTool({ ...run, text: '总结我的任务' }, 'task_summary', {});
  assert.equal(incomplete.partial, true);
  assert.match(incomplete.text, /未.*核实/);
  assert.doesNotMatch(incomplete.text, /今日新增 0/);
  fault = undefined;
  Object.assign(items[1], { message_id: 'om_receipt', parent_id: run.messageId });
  assert.equal((await query()).ok, true);
  calls.length = 0;
  const newTopic = { ...run, messageId: 'om_new', rootId: 'om_new', threadId: null };
  const reopened = createPlugin(context, async (_, args) => {
    assert.equal(args[0], 'task');
    const guid = JSON.parse(args[args.indexOf('--params') + 1]).task_guid;
    calls.push(guid);
    return { code: 0, json: { ok: true, data: { task: { guid, summary: '新标题', created_at: String(now),
      creator: { type: 'user', id: 'ou_cli' }, members: [] } } } };
  });
  const fromDb = await reopened.handleTool(newTopic, 'task_query', {});
  assert.equal(fromDb.ok, true);
  assert.deepEqual(fromDb.tasks.map(task => task.summary), ['新标题', '新标题']);
  assert.deepEqual(calls.sort(), guids.slice(0, 2));
  await reopened.stop();
  calls.length = 0;
  assert.equal((await query()).tasks.length, 2);
  assert.equal(calls.length, 3);
  fault = 'revoked';
  calls.length = 0;
  assert.equal((await query()).code, 'disabled');
  assert.equal(calls.length, 1);
  assert.equal(channel.requests.length, 0);
});

test('task-assistant：仅 owner 直接群 + 群启用 + 静态绑定匹配暴露与执行；关停/隔离拒绝', async () => {
  const temp = makeTemp();
  try {
    writeBindings(temp.rootDir, {
      oc_g1: { profile: 'profile-a', appId: 'cli_a' },
      oc_g2: { profile: 'profile-a', appId: 'cli_a' },
    });
    const channel = new FakeChannel({ members: [], handler: () => ({ code: 0 }) });
    const plugin = createPlugin(makeContext({ temp, channel }));
    await plugin.start?.();
    const tools = plugin.toolsForRun(ownerRun());
    assert.deepEqual(
      tools.map((item) => item.name),
      ['task_create', 'task_query', 'task_update'],
    );
    for (const tool of tools) {
      assert.equal(typeof tool.description, 'string');
      assert.equal(tool.inputSchema.type, 'object');
    }
    assert.deepEqual(plugin.toolsForRun(ownerRun({ role: 'guest' })), []);
    assert.deepEqual(plugin.toolsForRun(ownerRun({ source: 'relay' })), []);
    assert.deepEqual(plugin.toolsForRun(ownerRun({ chatType: 'p2p' })), []);
    assert.deepEqual(
      plugin.toolsForRun(ownerRun({ chatId: 'oc_other' })),
      [],
    );

    const disabledChannel = new FakeChannel({ members: [], handler: () => ({ code: 0 }) });
    const disabled = createPlugin(
      makeContext({
        temp,
        channel: disabledChannel,
        groups: { oc_g1: { enabled: false } },
      }),
    );
    assert.deepEqual(disabled.toolsForRun(ownerRun()), []);
    const disabledRes = await disabled.handleTool(ownerRun(), 'task_create', { items: [] });
    assert.equal(disabledRes.ok, false);
    assert.equal(disabledChannel.requests.length, 0);

    const wrongProfile = createPlugin(
      makeContext({ temp, channel: new FakeChannel({ handler: () => ({ code: 0 }) }), profile: 'profile-b' }),
    );
    assert.deepEqual(wrongProfile.toolsForRun(ownerRun()), []);
    const wrongApp = createPlugin(
      makeContext({ temp, channel: new FakeChannel({ handler: () => ({ code: 0 }) }), appId: 'cli_b' }),
    );
    assert.deepEqual(wrongApp.toolsForRun(ownerRun()), []);

    // 群 2 使用同一绑定匹配可启用，但状态与群 1 隔离。
    assert.ok(plugin.toolsForRun(ownerRun({ chatId: 'oc_g2' })).length > 0);

    // 关停后拒绝暴露与执行。
    await plugin.stop();
    assert.deepEqual(plugin.toolsForRun(ownerRun()), []);
    const stoppedRes = await plugin.handleTool(ownerRun(), 'task_query', {});
    assert.equal(stoppedRes.ok, false);
    assert.equal(channel.requests.length, 0);

    // 绑定不匹配（即使 config 启用）也不可执行。
    writeBindings(temp.rootDir, { oc_g1: { profile: 'other', appId: 'cli_a' } });
    const rebound = createPlugin(makeContext({ temp, channel }));
    await rebound.start?.();
    assert.deepEqual(rebound.toolsForRun(ownerRun()), []);
    assert.equal((await rebound.handleTool(ownerRun(), 'task_query', {})).ok, false);
  } finally {
    temp.cleanup();
  }
});

test('task-assistant：批量创建、人员/时间解析、API 契约、原始 url 与逐 GUID 回读', async () => {
  const temp = makeTemp();
  try {
    writeBindings(temp.rootDir, {
      oc_g1: { profile: 'profile-a', appId: 'cli_a' },
      oc_g2: { profile: 'profile-a', appId: 'cli_a' },
    });
    const { handler, tasks } = createEchoHandler();
    const members = [
      { id: 'ou_owner', name: '张三', isBot: false },
      { id: 'ou_member', name: '李四', isBot: false },
      { id: 'ou_f2', name: '王五', isBot: false },
    ];
    const channel = new FakeChannel({ members, handler });
    const plugin = createPlugin(makeContext({ temp, channel }));
    await plugin.start?.();
    const run = ownerRun({
      messageId: 'om_batch_1',
      rootId: 'om_root_batch',
      threadId: 'om_thread_batch',
      mentions: [{ openId: 'ou_f2', name: '王五', isBot: false }],
    });
    const res = await plugin.handleTool(run, 'task_create', {
      items: [
        { summary: '写文档', assignee: '我', due: '2026-12-24T10:00:00+08:00' },
        {
          summary: '评审',
          assignee: '李四',
          followers: ['@王五', '我'],
          due: '2026-12-25T18:30:00+08:00',
        },
      ],
    });
    assert.equal(res.ok, true);
    assert.equal(res.items.length, 2);
    assert.deepEqual(res.items.map((item) => item.status), ['succeeded', 'succeeded']);
    assert.equal(channel.memberCalls.length, 1);
    assert.deepEqual(channel.memberCalls[0], {
      chatId: 'oc_g1',
      opts: { idType: 'open_id', force: true },
    });
    assert.equal(channel.requests.length, 2);
    for (const req of channel.requests) {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/open-apis/task/v2/tasks');
      assert.deepEqual(req.params, { user_id_type: 'open_id' });
      assert.match(req.data.client_token, UUID_RE);
      assert.equal(req.data.due.is_all_day, false);
      assert.equal(typeof req.data.due.timestamp, 'string');
      assert.equal('reminders' in req.data, false);
    }
    const db = new DatabaseSync(join(temp.stateDir, 'links.db'), { readOnly: true });
    try {
      const rows = db.prepare('SELECT value FROM db_metadata').all().map(row => JSON.parse(row.value));
      assert.deepEqual(rows.map(row => row.taskGuid).sort(), ['guid-1', 'guid-2']);
      assert.ok(rows.every(row => row.rootId === run.rootId && row.messageId === run.messageId));
      assert.doesNotMatch(JSON.stringify(rows), /clientToken|写文档|评审/);
    } finally { db.close(); }
    const firstReq = channel.requests[0].data;
    assert.equal(firstReq.summary, '写文档');
    assert.deepEqual(firstReq.members, [
      { id: 'ou_owner', type: 'user', role: 'assignee' },
    ]);
    assert.equal(firstReq.due.timestamp, String(Date.parse('2026-12-24T10:00:00+08:00')));
    const secondReq = channel.requests[1].data;
    assert.deepEqual(secondReq.members, [
      { id: 'ou_member', type: 'user', role: 'assignee' },
      { id: 'ou_f2', type: 'user', role: 'follower' },
      { id: 'ou_owner', type: 'user', role: 'follower' },
    ]);
    for (const [index, item] of res.items.entries()) {
      assert.equal(item.taskGuid, `guid-${index + 1}`);
      assert.equal(item.url, `https://applink.feishu.cn/client/todo/detail?guid=guid-${index + 1}`);
      assert.equal(item.originalDue, index === 0 ? '2026-12-24T10:00:00+08:00' : '2026-12-25T18:30:00+08:00');
    }

    const stateFile = join(temp.stateDir, 'state.json');
    assert.equal(statSync(stateFile).mode & 0o777, 0o600);
    const stateText = readFileSync(stateFile, 'utf8');
    const state = JSON.parse(stateText);
    assert.equal(state.appId, 'cli_a');
    assert.equal(state.profile, 'profile-a');
    assert.ok(state.chats.oc_g1.associations['guid-1']);
    assert.equal(state.chats.oc_g1.associations['guid-1'].originalDue, '2026-12-24T10:00:00+08:00');
    assert.equal(state.chats.oc_g1.associations['guid-1'].url, res.items[0].url);
    assert.equal(state.chats.oc_g1.associations['guid-1'].rootId, 'om_root_batch');
    assert.equal(state.chats.oc_g1.associations['guid-1'].threadId, 'om_thread_batch');
    assert.equal(state.chats.oc_g1.plans.om_batch_1.rootId, 'om_root_batch');
    assert.equal(state.chats.oc_g1.plans.om_batch_1.threadId, 'om_thread_batch');
    assert.match(state.chats.oc_g1.plans.om_batch_1.fingerprint, /^[0-9a-f]{64}$/);
    assert.equal(stateText.includes('写文档'), false);
    assert.equal(stateText.includes('李四'), false);
    assert.equal(stateText.includes('ou_owner'), false);

    const query = await plugin.handleTool(ownerRun({ messageId: 'om_query_1' }), 'task_query', {});
    assert.equal(query.ok, true);
    assert.equal(query.tasks.length, 2);
    const getCalls = channel.requests.filter((req) => req.method === 'GET');
    assert.equal(getCalls.length, 2);
    assert.deepEqual(
      getCalls.map((req) => req.url),
      ['/open-apis/task/v2/tasks/guid-1', '/open-apis/task/v2/tasks/guid-2'],
    );
    for (const req of getCalls) assert.deepEqual(req.params, { user_id_type: 'open_id' });
    assert.equal(query.tasks[0].taskGuid, 'guid-1');
    assert.equal(query.tasks[0].summary, '写文档');
    assert.equal(query.tasks[0].originalDue, '2026-12-24T10:00:00+08:00');
    assert.equal('items' in query, false);
    assert.equal('task' in query.tasks[0], false);
    assert.equal(tasks.size, 2);

    // 群 2 无关联：不读取群 1 的 GUID。
    const before = channel.requests.length;
    const otherGroup = await plugin.handleTool(ownerRun({ chatId: 'oc_g2', messageId: 'om_q2' }), 'task_query', {});
    assert.equal(otherGroup.ok, true);
    assert.equal(otherGroup.tasks.length, 0);
    assert.equal(channel.requests.length, before);
  } finally {
    temp.cleanup();
  }
});

test('task-assistant：人员重名/缺失/任意ID/非可信@/时间无时区均拒绝且不创建任务', async () => {
  const temp = makeTemp();
  try {
    writeBindings(temp.rootDir, { oc_g1: { profile: 'profile-a', appId: 'cli_a' } });
    const { handler } = createEchoHandler();
    const members = [
      { id: 'ou_owner', name: '张三', isBot: false },
      { id: 'ou_li_1', name: '李四', isBot: false },
      { id: 'ou_li_2', name: '李四', isBot: false },
      { id: 'ou_wang', name: '王五', isBot: false },
    ];
    const channel = new FakeChannel({ members, handler });
    const plugin = createPlugin(makeContext({ temp, channel }));
    await plugin.start?.();
    const validDue = '2026-12-24T10:00:00+08:00';
    const cases = [
      [{ summary: 'a', assignee: '李四', due: validDue }, /重名|歧义/],
      [{ summary: 'a', assignee: '不存在', due: validDue }, /找不到|缺失|人员/],
      [{ summary: 'a', assignee: 'ou_li_1', due: validDue }, /ID|任意/],
      [{ summary: 'a', assignee: '王五', followers: ['不存在'], due: validDue }, /找不到|人员/],
      [{ summary: 'a', assignee: '@王五', due: validDue }, /@|可信|提及/],
      [{ summary: 'a', assignee: '我', due: '2026-12-24T10:00:00' }, /时区|ISO|歧义/],
      [{ summary: 'a', assignee: '我', due: '2026-12-24T10:00:00+08:00', followers: ['李四'] }, /重名|歧义/],
    ];
    for (const [index, [item, pattern]] of cases.entries()) {
      const res = await plugin.handleTool(ownerRun({ messageId: `om_bad_${index}` }), 'task_create', {
        items: [item],
      });
      assert.equal(res.ok, false, `case ${index}`);
      assert.match(String(res.error), pattern, `case ${index}`);
    }
    assert.equal(channel.requests.length, 0);
  } finally {
    temp.cleanup();
  }
});

test('task-assistant：同消息重放/并发不重建、变更计划拒绝、client_token 稳定、重启恢复', async () => {
  const temp = makeTemp();
  try {
    writeBindings(temp.rootDir, { oc_g1: { profile: 'profile-a', appId: 'cli_a' } });
    const { handler } = createEchoHandler();
    const channel = new FakeChannel({
      members: [{ id: 'ou_owner', name: '张三', isBot: false }],
      handler,
    });
    const plugin = createPlugin(makeContext({ temp, channel }));
    await plugin.start?.();
    const args = {
      items: [
        { summary: '任务A', assignee: '我', due: '2026-12-24T10:00:00+08:00' },
        { summary: '任务B', assignee: '我', due: '2026-12-25T10:00:00+08:00' },
      ],
    };
    const run = ownerRun({ messageId: 'om_replay' });
    const first = await plugin.handleTool(run, 'task_create', args);
    assert.equal(first.ok, true);
    assert.equal(channel.requests.length, 2);
    const firstTokens = channel.requests.map((req) => req.data.client_token);
    assert.notEqual(firstTokens[0], firstTokens[1]);
    for (const token of firstTokens) assert.match(token, UUID_RE);

    const replay = await plugin.handleTool(run, 'task_create', args);
    assert.equal(replay.ok, true);
    assert.deepEqual(
      replay.items.map((item) => item.taskGuid),
      first.items.map((item) => item.taskGuid),
    );
    assert.equal(channel.requests.length, 2);

    const conflict = await plugin.handleTool(run, 'task_create', {
      items: [{ summary: '任务变更', assignee: '我', due: '2026-12-24T10:00:00+08:00' }],
    });
    assert.equal(conflict.ok, false);
    assert.match(String(conflict.error), /变更|计划/);
    assert.equal(channel.requests.length, 2);

    const concurrentArgs = {
      items: [{ summary: '并发任务', assignee: '我', due: '2026-12-26T10:00:00+08:00' }],
    };
    const concurrentRun = ownerRun({ messageId: 'om_concurrent' });
    const [c1, c2] = await Promise.all([
      plugin.handleTool(concurrentRun, 'task_create', concurrentArgs),
      plugin.handleTool(concurrentRun, 'task_create', concurrentArgs),
    ]);
    assert.equal(c1.ok, true);
    assert.equal(c2.ok, true);
    assert.equal(c1.items[0].taskGuid, c2.items[0].taskGuid);
    assert.equal(channel.requests.length, 3);

    // 重启（新插件实例、同一 stateDir）：重放不重建，回读仍能取到关联任务。
    const restarted = createPlugin(makeContext({ temp, channel }));
    await restarted.start?.();
    const replayAfterRestart = await restarted.handleTool(run, 'task_create', args);
    assert.equal(replayAfterRestart.ok, true);
    assert.equal(channel.requests.length, 3);
    assert.equal(replayAfterRestart.items[0].taskGuid, 'guid-1');
    const state = JSON.parse(readFileSync(join(temp.stateDir, 'state.json'), 'utf8'));
    assert.deepEqual(
      state.chats.oc_g1.plans.om_replay.items.map((item) => item.clientToken),
      firstTokens,
    );
    const readback = await restarted.handleTool(ownerRun({ messageId: 'om_after_restart' }), 'task_query', {});
    assert.equal(readback.ok, true);
    assert.equal(readback.tasks.length, 3);
  } finally {
    temp.cleanup();
  }
});

test('task-assistant：部分失败不重建成功项；超时/未知不盲重试；重试同一 client_token', async () => {
  const temp = makeTemp();
  try {
    writeBindings(temp.rootDir, { oc_g1: { profile: 'profile-a', appId: 'cli_a' } });
    let mode = 'partial';
    let seq = 0;
    const created = new Map();
    const tokensBySummary = new Map();
    const calls = [];
    const handler = (req) => {
      calls.push(req);
      if (req.method === 'POST') {
        const summary = req.data.summary;
        tokensBySummary.set(summary, req.data.client_token);
        if (mode === 'partial' && summary === '失败项') {
          return { code: 1470400, msg: 'bad request' };
        }
        if (mode === 'timeout' && summary === '超时项') {
          const err = new Error('timeout');
          err.code = 'ETIMEDOUT';
          throw err;
        }
        seq += 1;
        const guid = `p-guid-${seq}`;
        const task = { guid, summary, due: req.data.due, url: `https://example/${guid}` };
        created.set(guid, task);
        return { code: 0, data: { task } };
      }
      const guid = decodeURIComponent(req.url.slice('/open-apis/task/v2/tasks/'.length));
      const task = created.get(guid);
      return task ? { code: 0, data: { task } } : { code: 1470404, msg: 'not found' };
    };
    const channel = new FakeChannel({
      members: [{ id: 'ou_owner', name: '张三', isBot: false }],
      handler,
    });
    const plugin = createPlugin(makeContext({ temp, channel }));
    await plugin.start?.();
    const run = ownerRun({ messageId: 'om_partial' });
    const args = {
      items: [
        { summary: '成功项', assignee: '我', due: '2026-12-24T10:00:00+08:00' },
        { summary: '失败项', assignee: '我', due: '2026-12-25T10:00:00+08:00' },
      ],
    };
    const first = await plugin.handleTool(run, 'task_create', args);
    assert.equal(first.ok, false);
    assert.deepEqual(first.items.map((item) => item.status), ['succeeded', 'failed']);
    assert.equal(calls.length, 2);
    const failedToken = tokensBySummary.get('失败项');
    assert.match(failedToken, UUID_RE);

    mode = 'ok';
    const callsBeforeReplay = calls.length;
    const replay = await plugin.handleTool(run, 'task_create', args);
    assert.equal(replay.ok, true);
    assert.deepEqual(replay.items.map((item) => item.status), ['succeeded', 'succeeded']);
    assert.equal(calls.length, callsBeforeReplay + 1);
    assert.equal(calls.at(-1).data.summary, '失败项');
    assert.equal(calls.at(-1).data.client_token, failedToken);
    assert.equal(replay.items[0].taskGuid, first.items[0].taskGuid);

    mode = 'timeout';
    const timeoutRun = ownerRun({ messageId: 'om_timeout' });
    const timeoutArgs = {
      items: [{ summary: '超时项', assignee: '我', due: '2026-12-26T10:00:00+08:00' }],
    };
    const timedOut = await plugin.handleTool(timeoutRun, 'task_create', timeoutArgs);
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.items[0].status, 'unknown');
    const timeoutCalls = calls.length;

    mode = 'ok';
    const replayTimeout = await plugin.handleTool(timeoutRun, 'task_create', timeoutArgs);
    assert.equal(replayTimeout.ok, false);
    assert.equal(replayTimeout.items[0].status, 'unknown');
    assert.equal(calls.length, timeoutCalls);
  } finally {
    temp.cleanup();
  }
});

test('task-assistant：跨群并发保留双群状态并可重启重放；损坏/结构异常/身份不匹配拒绝且不覆盖', async () => {
  const temp = makeTemp();
  try {
    writeBindings(temp.rootDir, {
      oc_g1: { profile: 'profile-a', appId: 'cli_a' },
      oc_g2: { profile: 'profile-a', appId: 'cli_a' },
    });
    const { handler } = createEchoHandler();
    const channel = new FakeChannel({ members: [], handler });
    const plugin = createPlugin(makeContext({ temp, channel }));
    await plugin.start?.();
    const argsA = {
      items: [{ summary: '群A任务', assignee: '我', due: '2026-12-24T10:00:00+08:00' }],
    };
    const argsB = {
      items: [{ summary: '群B任务', assignee: '我', due: '2026-12-24T11:00:00+08:00' }],
    };
    const [a, b] = await Promise.all([
      plugin.handleTool(ownerRun({ chatId: 'oc_g1', messageId: 'om_a' }), 'task_create', argsA),
      plugin.handleTool(ownerRun({ chatId: 'oc_g2', messageId: 'om_b' }), 'task_create', argsB),
    ]);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(channel.requests.length, 2);
    const stateFile = join(temp.stateDir, 'state.json');
    const stateText = readFileSync(stateFile, 'utf8');
    const state = JSON.parse(stateText);
    assert.equal(Object.keys(state.chats.oc_g1.associations).length, 1);
    assert.equal(Object.keys(state.chats.oc_g2.associations).length, 1);

    const restarted = createPlugin(makeContext({ temp, channel }));
    await restarted.start?.();
    const requestsBefore = channel.requests.length;
    const [a2, b2] = await Promise.all([
      restarted.handleTool(ownerRun({ chatId: 'oc_g1', messageId: 'om_a' }), 'task_create', argsA),
      restarted.handleTool(ownerRun({ chatId: 'oc_g2', messageId: 'om_b' }), 'task_create', argsB),
    ]);
    assert.equal(a2.ok, true);
    assert.equal(b2.ok, true);
    assert.equal(a2.items[0].taskGuid, a.items[0].taskGuid);
    assert.equal(b2.items[0].taskGuid, b.items[0].taskGuid);
    assert.equal(channel.requests.length, requestsBefore);

    writeFileSync(stateFile, '{broken');
    let res = await restarted.handleTool(
      ownerRun({ chatId: 'oc_g1', messageId: 'om_bad_json' }),
      'task_create',
      argsA,
    );
    assert.equal(res.ok, false);
    assert.equal(res.code, 'state_invalid');
    assert.equal(readFileSync(stateFile, 'utf8'), '{broken');
    assert.equal(channel.requests.length, requestsBefore);

    const badStructure = JSON.stringify({
      version: 1,
      appId: 'cli_a',
      profile: 'profile-a',
      chats: [],
    });
    writeFileSync(stateFile, badStructure);
    res = await restarted.handleTool(
      ownerRun({ chatId: 'oc_g1', messageId: 'om_bad_structure' }),
      'task_create',
      argsA,
    );
    assert.equal(res.ok, false);
    assert.equal(readFileSync(stateFile, 'utf8'), badStructure);
    assert.equal(channel.requests.length, requestsBefore);

    writeFileSync(stateFile, stateText);
    writeBindings(temp.rootDir, { oc_g1: { profile: 'profile-b', appId: 'cli_b' } });
    const otherIdentity = createPlugin(
      makeContext({ temp, channel, profile: 'profile-b', appId: 'cli_b' }),
    );
    await otherIdentity.start?.();
    res = await otherIdentity.handleTool(
      ownerRun({ chatId: 'oc_g1', messageId: 'om_other_identity' }),
      'task_create',
      argsA,
    );
    assert.equal(res.ok, false);
    assert.equal(res.code, 'state_invalid');
    assert.equal(readFileSync(stateFile, 'utf8'), stateText);
    assert.equal(channel.requests.length, requestsBefore);
  } finally {
    temp.cleanup();
  }
});

test('task-assistant：停用/撤销绑定后等待队列与在途批量不再发下一请求，stop 等在途落定', async () => {
  const temp = makeTemp();
  try {
    writeBindings(temp.rootDir, { oc_g1: { profile: 'profile-a', appId: 'cli_a' } });
    const firstStarted = deferred();
    const releaseFirst = deferred();
    let postCount = 0;
    const handler = async () => {
      postCount += 1;
      if (postCount === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      return { code: 0, data: { task: { guid: `stop-guid-${postCount}`, url: `u-${postCount}` } } };
    };
    const channel = new FakeChannel({ members: [], handler });
    const plugin = createPlugin(makeContext({ temp, channel }));
    await plugin.start?.();
    const args = {
      items: [
        { summary: '项1', assignee: '我', due: '2026-12-24T10:00:00+08:00' },
        { summary: '项2', assignee: '我', due: '2026-12-25T10:00:00+08:00' },
      ],
    };
    const batch = plugin.handleTool(ownerRun({ messageId: 'om_stop' }), 'task_create', args);
    await firstStarted.promise;
    const queued = plugin.handleTool(
      ownerRun({ messageId: 'om_queued' }),
      'task_create',
      { items: [{ summary: '排队', assignee: '我', due: '2026-12-26T10:00:00+08:00' }] },
    );
    let stopSettled = false;
    const stopPromise = plugin.stop().then(() => {
      stopSettled = true;
    });
    await Promise.resolve();
    assert.equal(stopSettled, false);
    releaseFirst.resolve();
    const [batchRes, queuedRes] = await Promise.all([batch, queued, stopPromise]);
    assert.equal(batchRes.ok, false);
    assert.deepEqual(batchRes.items.map((item) => item.status), ['succeeded', 'ready']);
    assert.equal(queuedRes.ok, false);
    assert.equal(postCount, 1);
    assert.equal(stopSettled, true);
    const state = JSON.parse(readFileSync(join(temp.stateDir, 'state.json'), 'utf8'));
    assert.equal(state.chats.oc_g1.plans.om_stop.items[0].status, 'succeeded');
    assert.equal(state.chats.oc_g1.plans.om_stop.items[1].status, 'ready');
    assert.equal(state.chats.oc_g1.plans.om_queued, undefined);
  } finally {
    temp.cleanup();
  }
});

test('task-assistant：撤销绑定后在途批量不得发下一项', async () => {
  const temp = makeTemp();
  try {
    writeBindings(temp.rootDir, { oc_g1: { profile: 'profile-a', appId: 'cli_a' } });
    const firstStarted = deferred();
    const releaseFirst = deferred();
    let postCount = 0;
    const handler = async () => {
      postCount += 1;
      firstStarted.resolve();
      await releaseFirst.promise;
      return { code: 0, data: { task: { guid: 'revoke-guid', url: 'u' } } };
    };
    const channel = new FakeChannel({ members: [], handler });
    const plugin = createPlugin(makeContext({ temp, channel }));
    await plugin.start?.();
    const batch = plugin.handleTool(ownerRun({ messageId: 'om_revoke' }), 'task_create', {
      items: [
        { summary: '项1', assignee: '我', due: '2026-12-24T10:00:00+08:00' },
        { summary: '项2', assignee: '我', due: '2026-12-25T10:00:00+08:00' },
      ],
    });
    await firstStarted.promise;
    writeBindings(temp.rootDir, { oc_g1: { profile: 'other', appId: 'cli_a' } });
    releaseFirst.resolve();
    const res = await batch;
    assert.equal(res.ok, false);
    assert.deepEqual(res.items.map((item) => item.status), ['succeeded', 'ready']);
    assert.equal(postCount, 1);
    const state = JSON.parse(readFileSync(join(temp.stateDir, 'state.json'), 'utf8'));
    assert.equal(state.chats.oc_g1.plans.om_revoke.items[1].status, 'ready');
  } finally {
    temp.cleanup();
  }
});

test('task-assistant：ready 可续、重启未知 pending 绝不重发，5xx/不明异常 unknown 且不泄露原文', async () => {
  const temp1 = makeTemp();
  const temp2 = makeTemp();
  try {
    writeBindings(temp1.rootDir, { oc_g1: { profile: 'profile-a', appId: 'cli_a' } });
    writeBindings(temp2.rootDir, { oc_g1: { profile: 'profile-a', appId: 'cli_a' } });
    const firstStarted = deferred();
    const releaseFirst = deferred();
    let firstPosts = 0;
    const handler1 = async () => {
      firstPosts += 1;
      firstStarted.resolve();
      await releaseFirst.promise;
      return { code: 0, data: { task: { guid: 'pending-guid', url: 'u' } } };
    };
    const channel1 = new FakeChannel({ members: [], handler: handler1 });
    const plugin1 = createPlugin(makeContext({ temp: temp1, channel: channel1 }));
    await plugin1.start?.();
    const args = {
      items: [
        { summary: '项1', assignee: '我', due: '2026-12-24T10:00:00+08:00' },
        { summary: '项2', assignee: '我', due: '2026-12-25T10:00:00+08:00' },
      ],
    };
    const run = ownerRun({ messageId: 'om_pending_ready' });
    const inflight = plugin1.handleTool(run, 'task_create', args);
    await firstStarted.promise;
    const snapshotText = readFileSync(join(temp1.stateDir, 'state.json'), 'utf8');
    const snapshot = JSON.parse(snapshotText);
    assert.deepEqual(
      snapshot.chats.oc_g1.plans.om_pending_ready.items.map((item) => item.status),
      ['pending', 'ready'],
    );

    // 模拟重启：复制崩溃瞬间状态到新目录，只保留同一身份。
    writeFileSync(join(temp2.stateDir, 'state.json'), snapshotText);
    let replayPosts = 0;
    const channel2 = new FakeChannel({
      members: [],
      handler: (req) => {
        replayPosts += 1;
        return { code: 0, data: { task: { guid: 'resumed-guid', url: 'u2' } } };
      },
    });
    const plugin2 = createPlugin(makeContext({ temp: temp2, channel: channel2 }));
    await plugin2.start?.();
    const resumed = await plugin2.handleTool(run, 'task_create', args);
    assert.equal(resumed.ok, false);
    assert.equal(replayPosts, 1);
    assert.equal(channel2.requests[0].data.summary, '项2');
    assert.equal(channel2.requests[0].data.client_token, snapshot.chats.oc_g1.plans.om_pending_ready.items[1].clientToken);
    assert.deepEqual(resumed.items.map((item) => item.status), ['unknown', 'succeeded']);
    releaseFirst.resolve();
    await inflight;
    await plugin1.stop();

    // 5xx 带 code / 普通异常：unknown，重放不重发，不泄露原始 msg/message。
    const temp3 = makeTemp();
    try {
      writeBindings(temp3.rootDir, { oc_g1: { profile: 'profile-a', appId: 'cli_a' } });
      let mode = '5xx';
      let posts = 0;
      const handler3 = (req) => {
        posts += 1;
        if (mode === '5xx') {
          const err = new Error('SECRET_ERR_MSG');
          err.status = 500;
          err.response = { status: 500, data: { code: 1470400, msg: 'SECRET_DATA_MSG' } };
          throw err;
        }
        if (mode === 'resolved5xx') {
          return { status: 500, code: 1470400, msg: 'SECRET_RESOLVED_MSG' };
        }
        if (mode === 'unknown') {
          throw new Error('SECRET_UNKNOWN_MSG');
        }
        return { code: 0, data: { task: { guid: 'late-guid', url: 'late-url' } } };
      };
      const channel3 = new FakeChannel({ members: [], handler: handler3 });
      const plugin3 = createPlugin(makeContext({ temp: temp3, channel: channel3 }));
      await plugin3.start?.();
      for (const currentMode of ['5xx', 'resolved5xx', 'unknown']) {
        mode = currentMode;
        const runCtx = ownerRun({ messageId: `om_${currentMode}` });
        const reqArgs = {
          items: [{ summary: '任务', assignee: '我', due: '2026-12-24T10:00:00+08:00' }],
        };
        const before = posts;
        const res = await plugin3.handleTool(runCtx, 'task_create', reqArgs);
        assert.equal(res.ok, false, currentMode);
        assert.equal(res.items[0].status, 'unknown', currentMode);
        assert.equal(posts, before + 1, currentMode);
        const serialized = JSON.stringify(res);
        assert.equal(serialized.includes('SECRET_'), false, currentMode);
        mode = 'ok';
        const replay = await plugin3.handleTool(runCtx, 'task_create', reqArgs);
        assert.equal(replay.items[0].status, 'unknown', currentMode);
        assert.equal(posts, before + 1, currentMode);
      }
    } finally {
      temp3.cleanup();
    }
  } finally {
    temp1.cleanup();
    temp2.cleanup();
  }
});

test('task-assistant：GET 返回 guid 必须一致；查询仅输出必要字段且不重复 task/items', async () => {
  const temp = makeTemp();
  try {
    writeBindings(temp.rootDir, { oc_g1: { profile: 'profile-a', appId: 'cli_a' } });
    let phase = 'create';
    let seq = 0;
    const handler = (req) => {
      if (req.method === 'POST') {
        seq += 1;
        return {
          code: 0,
          data: {
            task: {
              guid: `q-guid-${seq}`,
              url: `https://applink/${seq}`,
              summary: `任务${seq}`,
            },
          },
        };
      }
      const guid = decodeURIComponent(req.url.slice('/open-apis/task/v2/tasks/'.length));
      if (phase === 'create') return { code: 1470404, msg: 'not found' };
      if (guid === 'q-guid-1') {
        return {
          code: 0,
          data: {
            task: {
              guid: 'q-guid-WRONG',
              summary: '错误任务',
              description: '秘密全文',
              extra: 'SECRET_EXTRA',
            },
          },
        };
      }
      return {
        code: 0,
        data: {
          task: {
            guid,
            summary: '任务2',
            due: { timestamp: '1767000000000', is_all_day: false },
            completed_at: '0',
            url: 'https://applink/2',
            description: 'SECRET_DESCRIPTION',
            extra: 'SECRET_EXTRA_FIELD',
            members: [{ id: 'ou_should_not_leak' }],
          },
        },
      };
    };
    const channel = new FakeChannel({ members: [], handler });
    const plugin = createPlugin(makeContext({ temp, channel }));
    await plugin.start?.();
    const created = await plugin.handleTool(ownerRun({ messageId: 'om_q_create' }), 'task_create', {
      items: [
        { summary: '任务1', assignee: '我', due: '2026-12-24T10:00:00+08:00' },
        { summary: '任务2', assignee: '我', due: '2026-12-25T10:00:00+08:00' },
      ],
    });
    assert.equal(created.ok, true);
    phase = 'query';
    const query = await plugin.handleTool(ownerRun({ messageId: 'om_q_read' }), 'task_query', {});
    assert.equal(query.ok, false);
    assert.equal(query.tasks.length, 2);
    assert.equal('items' in query, false);
    assert.equal(query.tasks[0].taskGuid, 'q-guid-1');
    assert.equal(query.tasks[0].status, 'failed');
    assert.match(String(query.tasks[0].error), /标识|guid/i);
    assert.equal(query.tasks[1].taskGuid, 'q-guid-2');
    assert.equal(query.tasks[1].summary, '任务2');
    assert.equal(query.tasks[1].completedAt, null);
    assert.equal(query.tasks[1].url, 'https://applink/2');
    assert.equal('task' in query.tasks[1], false);
    assert.equal('description' in query.tasks[1], false);
    assert.equal('extra' in query.tasks[1], false);
    assert.equal('members' in query.tasks[1], false);
    const serialized = JSON.stringify(query);
    assert.equal(serialized.includes('SECRET_DESCRIPTION'), false);
    assert.equal(serialized.includes('SECRET_EXTRA_FIELD'), false);
    assert.equal(serialized.includes('ou_should_not_leak'), false);
    assert.equal(serialized.includes('错误任务'), false);
  } finally {
    temp.cleanup();
  }
});

test('task_summary：同群只读去重，按当前负责人、时区和最新状态统计，读取失败不可冒充零', async (t) => {
  const temp = makeTemp();
  t.after(temp.cleanup);
  writeBindings(temp.rootDir, { oc_g1: { profile: 'profile-a', appId: 'cli_a' } });
  const now = Date.parse('2026-12-23T20:43:00+08:00');
  t.mock.method(Date, 'now', () => now);
  const associations = {};
  for (const guid of ['mine', 'other', 'failed', 'deleted', 'done', 'late']) {
    associations[guid] = { taskGuid: guid, createdAt: now - 1000, cancelled: guid === 'deleted' };
  }
  associations.mine.followupStopped = true;
  associations.mine.local = { feedbackBy: 'ou_owner', blocked: true, eta: '2026-12-23T22:00:00+08:00' };
  associations.dup = associations.mine;
  writeFileSync(join(temp.stateDir, 'state.json'), JSON.stringify({ version: 1, profile: 'profile-a',
    appId: 'cli_a', chats: { oc_g1: { associations } } }));
  const channel = new FakeChannel({ handler(req) {
    const guid = req.url.split('/').at(-1);
    if (guid === 'failed') throw new Error('private-error');
    return { code: 0, data: { task: {
      guid, summary: guid, completed_at: guid === 'done' ? String(now - 500) : '0',
      due: { timestamp: String(now + (guid === 'other' ? 4 * 3600000 : guid === 'late' ? -1 : 10000)) },
      members: [{ role: 'assignee', type: 'user', id: guid === 'other' ? 'ou_other' : 'ou_owner' }],
    } } };
  } });
  const plugin = createPlugin(makeContext({ temp, channel, groups: { oc_g1: { enabled: true, memberAccess: true } } }));
  const run = ownerRun({ text: '总结今日任务' });
  assert.deepEqual(plugin.toolsForRun(run).map((tool) => tool.name), ['task_summary']);
  const result = await plugin.handleTool(run, 'task_summary', {});
  assert.equal(result.partial, true);
  assert.match(result.text, /今日新增 4.*今日完成 1/);
  assert.match(result.text, /今日到期未完 2/);
  assert.match(result.text, /逾期未完 1/);
  assert.match(result.text, /明日到期 1/);
  assert.match(result.text, /阻塞 1/);
  assert.match(result.text, /预计完成 1/);
  assert.match(result.text, /1 项.*未核实/);
  assert.doesNotMatch(JSON.stringify(result), /private-error|deleted|ou_other/);
  assert.equal(channel.requests.length, 5);
  assert.ok(channel.requests.every((req) => req.method === 'GET' && !req.url.includes('deleted')));
  const mine = await plugin.handleTool({ ...run, text: '总结我的任务' }, 'task_summary', {});
  assert.doesNotMatch(mine.text, /other|1 项.*未核实/);
  assert.match(mine.text, /明日到期 0/);
  const guest = { ...run, role: 'guest', guestAccessCheck: () => true };
  const personal = await plugin.handleTool(guest, 'task_summary', {});
  assert.match(personal.text, /mine/);
  assert.doesNotMatch(personal.text, /other|1 项.*未核实/);
  assert.equal((await plugin.handleTool(guest, 'task_summary', { scope: 'all' })).ok, false);
  channel.handler = () => { guest.guestAccessCheck = () => false; return {}; };
  assert.equal((await plugin.handleTool(guest, 'task_summary', {})).ok, false);
});

test('批量回读：三种入口限并发、乱序仍按关联返回，撤权后不读下一批', async (t) => {
  const temp = makeTemp();
  t.after(temp.cleanup);
  writeBindings(temp.rootDir, { oc_g1: { profile: 'profile-a', appId: 'cli_a' } });
  const ids = Array.from({ length: 9 }, (_, i) => `task${i}`);
  const associations = Object.fromEntries(ids.map(taskGuid => [taskGuid, { taskGuid }]));
  associations.dup = associations.task0;
  associations.deleted = { taskGuid: 'deleted', cancelled: true };
  writeFileSync(join(temp.stateDir, 'state.json'), JSON.stringify({ version: 1, profile: 'profile-a',
    appId: 'cli_a', chats: { oc_g1: { associations } } }));
  let peak = 0, active = 0, allowed = true, revoke = false;
  const channel = new FakeChannel({ members: [{ id: 'ou_owner', name: '测试人' }], async handler(req) {
    const guid = req.url.split('/').at(-1);
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, guid === ids[0] ? 10 : 1));
    active--;
    if (revoke) allowed = false;
    return { code: 0, data: { task: { guid, summary: guid, completed_at: '0',
      due: { timestamp: String(Date.now() + 100000) },
      members: [{ id: 'ou_owner', role: 'assignee', type: 'user' }] } } };
  } });
  const plugin = createPlugin(makeContext({ temp, channel, groups: { oc_g1: { enabled: true, memberAccess: true } } }));
  const guest = ownerRun({ role: 'guest', text: '我的任务有哪些', guestAccessCheck: () => allowed });
  for (const [tool, run] of [['task_query', ownerRun()], ['task_assigned_query', guest],
    ['task_summary', ownerRun({ text: '总结今日任务' })]]) {
    peak = 0;
    channel.requests.length = 0;
    const result = await plugin.handleTool(run, tool, {});
    assert.equal(result.ok, true);
    assert.equal(peak, 4);
    assert.equal(channel.requests.length, ids.length);
    if (result.tasks) assert.deepEqual(result.tasks.map(task => task.taskGuid), ids);
    else {
      assert.match(result.text, /测试人/);
      assert.doesNotMatch(result.text, /ou_owner|deleted/);
    }
  }
  channel.requests.length = 0;
  revoke = true;
  const rejected = await plugin.handleTool(guest, 'task_assigned_query', {});
  assert.equal(rejected.ok, false);
  assert.equal(rejected.tasks, undefined);
  assert.equal(channel.requests.length, 4);
  assert.equal(active, 0);
});


test('跨群创建独立推进，停止只阻止本轮剩余写入，两个群的关联均保留', async t => {
  const temp = makeTemp();
  t.after(temp.cleanup);
  const binding = { profile: 'profile-a', appId: 'cli_a' };
  writeBindings(temp.rootDir, { oc_g1: binding, oc_g2: binding });
  const gate = deferred(), entered = deferred();
  const sent = [];
  const channel = new FakeChannel({ handler: async req => {
    const guid = req.data.summary;
    sent.push(guid);
    if (guid === 'A1') { entered.resolve(); await gate.promise; }
    return { code: 0, data: { task: { guid } } };
  } });
  const plugin = createPlugin(makeContext({ temp, channel }));
  t.after(() => plugin.stop());
  const controller = new AbortController();
  const item = summary => ({ summary, assignee: '我', due: '2027-02-01T12:00:00+08:00' });
  const first = plugin.handleTool(ownerRun({ signal: controller.signal }), 'task_create', { items: [item('A1'), item('A2')] });
  await entered.promise;
  const second = plugin.handleTool(ownerRun({ chatId: 'oc_g2' }), 'task_create', { items: [item('B')] });
  await new Promise(resolve => setImmediate(resolve));
  const before = [...sent];
  controller.abort();
  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(sent, ['A1', 'B']);
  assert.deepEqual(before, ['A1', 'B']);
  const { chats } = JSON.parse(readFileSync(join(temp.stateDir, 'state.json')));
  assert.ok(chats.oc_g1.associations.A1 && chats.oc_g2.associations.B);
  assert.equal(chats.oc_g1.plans.om_create_1.items[1].status, 'ready');
});

test('关联库不可写时明示警告并保留飞书成功结果，重放不重复创建，读库失败不报零条', async t => {
  const temp = makeTemp();
  t.after(temp.cleanup);
  const id = { profile: 'profile-a', appId: 'cli_a' };
  writeBindings(temp.rootDir, { oc_g1: id, oc_g2: id });
  mkdirSync(join(temp.stateDir, 'links.db'));
  const channel = new FakeChannel({ members: [{ id: 'ou_owner', name: '本人' }], handler: createEchoHandler().handler });
  const plugin = createPlugin(makeContext({ temp, channel }));
  const run = ownerRun({ pluginId: 'task-assistant' });
  const args = { items: [{ summary: '报表', assignee: '我', due: '2027-01-01T10:00:00+08:00' }] };
  for (let i = 0; i < 2; i++) {
    const result = await plugin.handleTool(run, 'task_create', args);
    assert.equal(result.ok, true);
    assert.match(result.warning, /关联保存失败/);
  }
  assert.equal(channel.requests.length, 1);
  const query = await plugin.handleTool(run, 'task_query', {});
  assert.equal(query.ok, false);
  assert.equal(query.tasks[0].summary, '报表');
  const empty = await plugin.handleTool({ ...run, chatId: 'oc_g2', text: '总结本群任务' }, 'task_summary', {});
  assert.equal(empty.partial, true);
  assert.doesNotMatch(empty.text, /今日新增 0/);
});
