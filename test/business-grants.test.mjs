import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createMeegoClient, planNodes } from '../src/business-meego.js';
import { createBridge } from '../src/bridge.js';
import { appendNotice } from '../src/notices.js';
import { SessionStore } from '../src/sessions.js';
import { ApprovalManager } from '../src/approvals.js';

const grant = { appId: 'cli_test', chatId: 'oc_group', senderId: 'ou_member', projectKey: 'a'.repeat(24),
  actions: ['status', 'transition', 'naming'] };
const notice = `📋 **多包每日通报** · 12-23 10:00 → 12-24 10:00
**① 提审未流转（2 个）**
- Alpha 1.1.2 · 12-23 23:07 提审 — Meego 工作项「Alpha 1.1」未流转，节点「iOS 发版」状态：not_started（需求状态：开发中）
- Delta 2.0.5 · 12-23 14:36 提审 — Meego 无对应工作项（iOS 多包2.0）
**② 过审未建下一版本（1 个）**
- Other 1.0 · 12-23 12:00 过审 → 应建下一版本`;
const member = { messageId: 'om_one', chatId: grant.chatId, chatType: 'group', senderId: grant.senderId,
  senderType: 'user', senderName: '成员', content: '流转确认', resources: [] };
async function until(fn) {
  for (let i = 0; i < 200; i++) { if (fn()) return; await wait(10); }
  assert.fail(`timeout ${fn}`);
}
async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'lb-business-'));
  const sent = [], updates = [], calls = [], queries = [], writes = [];
  const save = (g, profile) => writeFileSync(join(dir, 'business-grants.json'),
    JSON.stringify({ grants: [g], meegleProfiles: { [g.chatId]: profile } }), { mode: 0o600 });
  save(grant);
  const push = (sentAt = Date.now(), text = notice, jobId = 'daily-report') =>
    appendNotice(dir, { chatId: grant.chatId, jobId, text, sentAt });
  push();
  const channel = {
    on(h) { this.h = h; }, async send(to, payload, opts) {
      const record = { to, payload, opts, messageId: `om_card${sent.length}` };
      sent.push(record); return record;
    },
    async updateCard(id, card) { updates.push({ id, card }); },
    async getChatInfo() { return { name: '群' }; },
    async stream(to, input) { await input.card.producer({ messageId: 'stream', update: async () => {} }); return { messageId: 'stream' }; },
  };
  const rows = [{ name: 'Alpha 1.1', id: '111', template: 'iOS 多包1.1', status: '开发中' }];
  const graph = [
    { node_key: 'state_26', name: 'iOS 开发', pre_node_keys: [], status: 'doing' },
    { node_key: 'state_45', name: 'iOS 发版', pre_node_keys: ['state_26'], status: 'not_started' },
    { node_key: 'end', name: '过审回归', pre_node_keys: ['state_45'], status: 'not_started' },
  ];
  const client = {
    async items(names) { queries.push(names); return structuredClone(rows); },
    async nodes(id) { assert.equal(id, '111'); return structuredClone(graph); },
    async confirm(id, key) {
      writes.push([id, key]);
      const n = graph.find(n => n.node_key === key); assert.equal(n.status, 'doing'); n.status = 'finished';
      graph.find(n => n.pre_node_keys.includes(key)).status = 'doing';
    },
  };
  const access = { isGroupEnabled: () => true };
  const bridge = createBridge({ stateDir: dir, access, channel, businessClient: client,
    config: { appId: grant.appId, ownerOpenId: 'ou_owner', workspace: dir, guest: {}, notify: { groupOnFinish: 'off' }, attachments: {} },
    approvals: new ApprovalManager({ channel, getOwnerId: () => 'ou_owner' }), store: new SessionStore(join(dir, 'sessions.json')),
    agent: { type: 'fake', label: 'Fake', model: 'test', runTask(args) {
      calls.push(args); return { stop() {}, done: Promise.resolve().then(() => {
        args.onEvent({ type: 'final', text: '示例', reason: { kind: 'completed' } }); return { code: 0 };
      }) };
    } },
  });
  await bridge.init();
  t.after(() => { bridge.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  const send = (extra = {}) => channel.h.message({ ...member, ...extra });
  function click(extra = {}, index = 0, button = 0) {
    const card = sent[index];
    const value = card.payload.card.body.elements.filter(el => el.tag === 'button')[button].behaviors[0].value;
    return channel.h.cardAction({ chatId: member.chatId, messageId: card.messageId, operator: { openId: member.senderId },
      action: { value: { ...value, projectKey: 'evil', nodeId: 'end', itemId: '222' } }, ...extra });
  }
  return { send, click, rows, graph, queries, writes, sent, updates, calls, client, access, save, push };
}

test('授权访客只走日报草稿，原卡本人确认后逐节点回读，重复点击和消息重投无效', async t => {
  const e = await setup(t);
  await e.send(); await e.send();
  assert.equal(e.sent.length, 1);
  assert.equal(e.calls.length, 0);
  assert.deepEqual(e.queries[0], ['Alpha 1.1']);
  assert.equal(e.sent[0].opts.replyInThread, true);
  assert.match(JSON.stringify(e.sent[0].payload), /iOS 开发.*iOS 发版/);
  assert.match(JSON.stringify(e.sent[0].payload), /Delta/);
  for (const event of [{ chatId: 'oc_other' }, { messageId: 'copied' }, { operator: { openId: 'ou_other' } }]) {
    assert.equal((await e.click(event)).toast.type, 'error');
  }
  assert.deepEqual(e.writes, []);
  const results = await Promise.all([e.click(), e.click()]);
  assert.equal(results.filter(r => r.toast.type === 'success').length, 1);
  await until(() => /已完成/.test(JSON.stringify(e.updates)));
  assert.match(JSON.stringify(e.updates[0].card), /处理中···/);
  assert.equal(e.updates[0].card.body.elements.some(el => el.tag === 'button'), false);
  assert.deepEqual(e.writes, [['111', 'state_26'], ['111', 'state_45']]);
  assert.match(JSON.stringify(e.updates.at(-1)), /已完成/);
});

for (const kind of ['撤权', '关群', '日报变化', '依赖变化', '匹配不唯一', '取消']) {
  test(`${kind}：旧卡不能流转`, async t => {
    const e = await setup(t); await e.send();
    if (kind === '撤权') e.save({ ...grant, actions: ['status'] });
    if (kind === '关群') e.access.isGroupEnabled = () => false;
    if (kind === '日报变化') e.push(Date.now() + 1, notice + '\n更新');
    if (kind === '依赖变化') e.graph[1].pre_node_keys = [];
    if (kind === '匹配不唯一') e.rows.push({ ...e.rows[0], id: '222' });
    if (kind === '取消') await e.click({}, 0, 1);
    const r = await e.click();
    if (r.toast.type === 'success') {
      await until(() => e.updates.some(u => /已完成|已停止|已取消/.test(JSON.stringify(u.card))));
    }
    assert.deepEqual(e.writes, []);
  });
}

test('写入回包成功但回读不符时，不宣布成功也不继续下一个节点', async t => {
  const e = await setup(t); await e.send();
  e.client.confirm = async (...args) => { e.writes.push(args); };
  await e.click(); await until(() => /已停止/.test(JSON.stringify(e.updates)));
  assert.equal(e.writes.length, 1);
  assert.doesNotMatch(JSON.stringify(e.updates), /已完成/);
});

test('只有授权群、应用和成员的真人消息能匹配；查状态无写入口', async t => {
  const e = await setup(t);
  for (const overrides of [{ senderId: 'ou_other' }, { chatId: 'oc_other' }, { senderType: undefined }]) await e.send(overrides);
  e.save({ ...grant, appId: 'cli_other' }); await e.send();
  e.save({ ...grant, actions: ['status'] }); await e.send();
  assert.equal(e.queries.length, 0);
  await e.send({ content: '确认项目状态', messageId: 'm2' });
  assert.equal(e.queries.length, 1);
  const status = JSON.stringify(e.sent.at(-1));
  assert.match(status, /Alpha/); assert.doesNotMatch(status, /button/);
  assert.equal(e.writes.length, 0);
});

test('生成项目名称仅使用本条消息，访客无业务写权限、无个人工具', async t => {
  const e = await setup(t);
  await e.send({ content: '帮我生成项目名称，主题是旅行' });
  await until(() => e.calls.length === 1);
  assert.equal(e.calls[0].role, 'guest');
  assert.equal(e.calls[0].runEnv.LARK_BRIDGE_TASK_ONLY, '1');
  assert.equal(e.calls[0].runEnv.LARK_BRIDGE_PLUGIN_TOOLS, '[]');
  assert.match(e.calls[0].task, /旅行/);
  assert.doesNotMatch(e.calls[0].task, /feishu_search_messages/);
  assert.deepEqual(e.queries, []);
});


test('中途撤权：已写节点仍回读，后续节点不再执行', async t => {
  const e = await setup(t); await e.send();
  const confirm = e.client.confirm;
  e.client.confirm = async (...args) => { await confirm(...args); e.save({ ...grant, actions: [] }); };
  await e.click(); await until(() => /已停止/.test(JSON.stringify(e.updates)));
  assert.deepEqual(e.writes, [['111', 'state_26']]);
  assert.match(JSON.stringify(e.updates), /已停止.*回读通过.*iOS 开发/);
});

test('查询最终失败：不使用私人飞书搜索、不显示成功', async t => {
  const e = await setup(t);
  e.client.nodes = async () => { throw new Error('RPCRateLimit'); };
  await e.send();
  assert.match(e.sent[0].payload.markdown, /未执行/);
  assert.equal(e.queries.length, 1);
  assert.deepEqual(e.writes, []);
  assert.equal(e.calls.length, 0);
});

test('1.1 提审授权不能代为确认 1.0 过审', () => {
  const nodes = [
    { node_key: 'state_7', name: '1.0版本过审', pre_node_keys: [], status: 'doing' },
    { node_key: 'state_45', name: 'iOS 发版', pre_node_keys: ['state_7'], status: 'not_started' },
  ];
  assert.throws(() => planNodes(nodes, '1.1'), /过审/);
  nodes[0].status = 'finished';
  assert.deepEqual(planNodes(nodes, '1.1').steps.map(n => n.key), ['state_45']);
});

test('仅完成 1.0 提审前置和目标，不包含过审；拒绝未知依赖、重名节点及无效状态', () => {
  const nodes = [
    { node_key: 'state_59', name: '1.0版本研发', pre_node_keys: [], status: 'doing' },
    { node_key: 'state_56', name: '代码相似度对比', pre_node_keys: ['state_59'], status: 'not_started' },
    { node_key: 'state_4', name: '1.0版本提审', pre_node_keys: ['state_56'], status: 'not_started' },
    { node_key: 'doing', name: '1.0版本过审', pre_node_keys: ['state_4'], status: 'not_started' },
  ];
  assert.deepEqual(planNodes(nodes, '1.0').steps.map(n => n.key), ['state_59', 'state_56', 'state_4']);
  assert.throws(() => planNodes([...nodes, nodes[0]], '1.0'));
  assert.throws(() => planNodes(nodes, '2.0'));
  assert.throws(() => planNodes([{ ...nodes[0], status: 'unknown' }, ...nodes.slice(1)], '1.0'));
  assert.throws(() => planNodes([{ ...nodes[0], pre_node_keys: ['doing'] }, ...nodes.slice(1)], '1.0'));
});

test('CLI 适配限制精确名称、完整分页、纯数字工作项和固定 confirm 指令', async () => {
  const calls = [];
  const api = createMeegoClient(grant.projectKey, async argv => {
    calls.push(argv);
    return { list: [{ count: 2 }], data: { '1': [] } };
  });
  await assert.rejects(api.items(["Alpha' OR '1'='1"]));
  await assert.rejects(api.confirm('not-an-id', 'state_4'));
  await assert.rejects(api.confirm('111', '--rollback'));
  assert.equal(calls.length, 0);
  await assert.rejects(api.items(['Alpha 1.1']), /不完整/);
  await api.confirm('111', 'state_45');
  assert.deepEqual(calls[1], ['workflow', 'transition', '--project-key', grant.projectKey, '--work-item-id', '111', '--node-id', 'state_45', '--action', 'confirm']);
});


test('按群指定 meegle 账号时，查询和写入都带 --profile', async () => {
  const calls = [];
  const api = createMeegoClient(grant.projectKey, async argv => {
    calls.push(argv);
    return { list: [{ count: 0 }], data: { '1': [] } };
  }, 'zhangqi');
  assert.deepEqual(await api.items(['Alpha 1.1']), []);
  await api.confirm('111', 'state_45');
  assert.deepEqual(calls.map(argv => argv.slice(0, 2)), [['--profile', 'zhangqi'], ['--profile', 'zhangqi']]);
  assert.deepEqual(calls[1].slice(2), ['workflow', 'transition', '--project-key', grant.projectKey,
    '--work-item-id', '111', '--node-id', 'state_45', '--action', 'confirm']);
  assert.throws(() => createMeegoClient(grant.projectKey, async () => ({}), 'bad profile'), /无效账号/);
});

test('同一批次多张草稿只保留一次执行权，写入超时不重试', async t => {
  const e = await setup(t);
  await e.send(); await e.send({ messageId: 'om_two' });
  e.client.confirm = async (...args) => { e.writes.push(args); throw new Error('timeout'); };
  await e.click(); await until(() => /已停止/.test(JSON.stringify(e.updates)));
  assert.equal((await e.click({}, 1)).toast.type, 'error');
  assert.deepEqual(e.writes, [['111', 'state_26']]);
});

test('只读 CLI 明确限流时退避一次，写入遇同一错误不重试', async () => {
  const calls = [];
  const api = createMeegoClient(grant.projectKey, async args => {
    calls.push(args[1]);
    if (calls.length === 2) return { list: [{ count: 0 }], data: { '1': [] } };
    throw Object.assign(new Error('busy'), { stderr: 'RPCRateLimit' });
  });
  assert.deepEqual(await api.items(['Alpha']), []);
  await assert.rejects(api.confirm('111', 'state_45'), /busy/);
  assert.deepEqual(calls, ['query', 'query', 'transition']);
});

for (const [before, after] of [['a', 'b'], ['a', undefined], [undefined, 'b']]) {
  test(`群账号变更 ${before} → ${after} 后旧草稿不能执行`, async t => {
    const e = await setup(t);
    e.save(grant, before);
    await e.send();
    e.save(grant, after);
    assert.equal((await e.click()).toast.type, 'error');
    assert.deepEqual(e.writes, []);
  });
}

test('节点间更换群账号，已发出的写入回读后停止', async t => {
  const e = await setup(t);
  e.save(grant, 'a');
  await e.send();
  const confirm = e.client.confirm;
  e.client.confirm = async (...args) => { await confirm(...args); e.save(grant, 'b'); };
  await e.click();
  await until(() => /已停止|已完成并回读/.test(JSON.stringify(e.updates)));
  assert.equal(e.writes.length, 1);
});

test('日报被其他通报挤出最近三条仍可核对，新日报失效不得回退到旧日报', async t => {
  const e = await setup(t);
  for (let i = 0; i < 4; i++) e.push(Date.now(), '通知', 'other');
  await e.send();
  assert.ok(e.sent[0].payload.card);
  e.push(Date.now() + 1, '日报无效');
  assert.equal((await e.click()).toast.type, 'error');
  assert.deepEqual(e.writes, []);
});
