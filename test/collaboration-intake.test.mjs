import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { startGuardServer } from '../src/guard-server.js';
import { createBridge } from '../src/bridge.js';
import { ApprovalManager } from '../src/approvals.js';
import { SessionStore } from '../src/sessions.js';
import { classifyIntent } from '../src/collaboration/intent.js';
import { createTaskIntake } from '../src/collaboration/intake.js';
import { createCollaborationService } from '../src/collaboration/service.js';

const clear = '请设计邀请活动。由河流助手负责输出方案，山峰助手负责独立审查，发现问题要求整改，全部验收通过后再交付。';
const fuzzy = '这个需求比较复杂，帮我好好研究一下。';
const chatId = 'oc_group';
const owner = 'ou_owner';
const botNames = { lead: '星星助手', write: '河流助手', check: '山峰助手' };
const log = { info() {}, debug() {}, warn() {}, error() {} };
async function until(check) {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await wait(10);
  }
  assert.fail(`timeout: ${check}`);
}

async function setup(t, { unavailable = false, classify = () => '{"intent":"suggest"}', readDoc } = {}) {
  const checks = [];
  const dir = mkdtempSync(join(tmpdir(), 'lb-intake-'));
  const calls = [], invocations = [], sent = [], runs = [], services = [], edits = [];
  const originals = new Map();
  let revision = 0;
  const channel = {
    on(handlers) { this.handlers = handlers; },
    async fetchMessage(id) { return originals.get(id); },
    async getChatInfo() { return { name: '测试群' }; },
    async getChatBots() { return Object.keys(botNames).map(id => ({ id: `ou_${id}` })); },
    async send(to, payload, opts) {
      const messageId = `card-${sent.length}`;
      sent.push({ to, payload, opts, messageId });
      return { messageId };
    },
    async updateCard(id, card) { edits.push({ id, card }); },
    async stream(to, input) {
      await input.card.producer({ messageId: 'reply', current: {}, async update() {} });
      return { messageId: 'reply' };
    },
  };
  const approvals = new ApprovalManager({ channel, getOwnerId: () => owner });
  const register = approvals.registerRun.bind(approvals);
  const checkRuns = [];
  approvals.registerRun = (token, run) => {
    if (run.scope.startsWith('intent:')) checkRuns.push(run);
    else runs.push(run);
    return register(token, run);
  };
  const agent = {
    type: 'dsh', label: 'DSH', model: 'fake', dsh: { installDir: dir },
    runTask(args) {
      const { task, onEvent } = args;
      if (task.startsWith('协作意图判定')) {
        checks.push(args);
        onEvent({ type: 'session', sessionId: 'classification' });
        return { stop() {}, done: Promise.resolve().then(async () => {
          const text = await classify(task);
          onEvent({ type: 'final', sessionId: 'classification', text, reason: { kind: 'completed' } });
          return { code: 0 };
        }) };
      }
      invocations.push(args);
      calls.push(task);
      let text = '独立完成';
      if (task.includes('协作团队的 Manager')) text = JSON.stringify({
        title: '设计', requirement: '模型改写', budgetLimitUsd: 5,
        workItems: [{ objective: '设计邀请活动', workerBotId: 'write', reviewerBotIds: ['check'] }],
      });
      if (task.includes('协作团队中的 Worker')) text = ++revision === 1 ? '退回的草稿' : '交付正文'.repeat(1600) + '核对尾部';
      if (task.includes('PASS|REWORK|BLOCKED')) text = JSON.stringify(revision === 1
        ? { verdict: 'REWORK', findings: [{ issue: '缺少规则' }] }
        : { verdict: 'PASS', findings: [], evidence: { tail: true } });
      const sessionId = `s-${calls.length}`;
      onEvent({ type: 'session', sessionId });
      return { stop() {}, done: Promise.resolve().then(() => {
        onEvent({ type: 'final', sessionId, text, reason: { kind: 'completed' } });
        return { code: 0 };
      }) };
    },
  };
  const config = { appId: 'cli_lead', ownerOpenId: owner, workspace: dir, attachments: {},
    notify: { groupOnFinish: 'off' }, relay: { enabled: true }, timeouts: { idleMinutes: 0, maxTurnMinutes: 0 } };
  const common = { channel, agent, approvals, readDoc, guardUrl: 'http://127.0.0.1:1', log, stateDir: dir };
  async function start(botId) {
    const service = await createCollaborationService({ ...common, profile: botId, config: {
      ...config, appId: `cli_${botId}`, collaboration: { enabled: true, botId, displayName: botNames[botId],
        allowedChats: [chatId, 'oc_other'], allowedUsers: [owner], allowedBotIds: Object.keys(botNames),
        botOpenIds: Object.fromEntries(Object.keys(botNames).map(id => [id, `ou_${id}`])),
        allowWrites: true, isolatedWorkspaceRoot: join(dir, 'work') },
    } });
    services.push(service);
    return service;
  }
  t.after(async () => {
    for (const service of services) await service.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const manager = await start('lead'), worker = await start('write'), reviewer = await start('check');
  const actor = { chatId, actorUserId: owner };
  const proposal = await manager.proposeForChat({ ...actor, managerBotId: 'lead', workerBotIds: ['write'], reviewerBotIds: ['check'] });
  await manager.confirmForChat({ ...actor, proposalId: proposal.proposalId, token: proposal.token });
  if (unavailable) config.collaboration = { enabled: true, allowedChats: [chatId] };
  const bridge = createBridge({ ...common, config, collaboration: unavailable ? null : manager, profile: 'lead',
    profileInfo: { rootDir: dir, name: 'lead' }, store: new SessionStore(join(dir, 'sessions.json')),
    access: { isGroupEnabled: () => true }, relaySecret: 'ab'.repeat(32) });
  await bridge.init();
  t.after(() => bridge.shutdown());
  async function message(content, messageId = 'om_task', extra = {}) {
    const msg = { chatType: 'group', senderType: 'user', chatId, senderId: owner, messageId, content, ...extra };
    originals.set(messageId, msg);
    await channel.handlers.message(msg);
  }
  function click(index, button, extra = {}) {
    const { messageId, payload } = sent[index];
    const buttons = payload.card.body.elements.filter(el => el.tag === 'button');
    assert.equal(buttons.length, 3);
    return channel.handlers.cardAction({ messageId, chatId, operator: { openId: owner }, ...extra,
      action: { tag: 'button', value: buttons[button].behaviors[0].value } });
  }
  const projects = () => manager.db.all('SELECT * FROM projects');
  return { manager, worker, reviewer, channel, checks, checkRuns, calls, invocations, runs, sent, edits, message, click, projects, originals, start, approvals, config, agent };
}

const research = '有个复杂需求 需要点研究海外游戏增长方案';

function press(e, card, label, extra = {}) {
  const button = card.body.elements.find(el => el.tag === 'button' && el.text.content === label);
  assert.ok(button, `缺少按钮：${label}`);
  return e.channel.handlers.cardAction({ chatId, operator: { openId: owner }, messageId: e.sent[0].messageId,
    action: { value: button.behaviors[0].value }, ...extra });
}

async function launched(e) {
  await e.message(fuzzy);
  const reply = await e.click(0, 0);
  assert.equal(reply.card?.type, 'raw');
  assert.match(JSON.stringify(reply.card.data), /正在核对/);
  assert.doesNotMatch(JSON.stringify(reply.card.data), /仅由星星助手处理|暂不执行/);
  await until(() => e.edits.some(edit => JSON.stringify(edit.card).includes('project_')));
  return e.edits.at(-1).card;
}

test('已有项目的话题追问只读，不派单、不调用模型、不串话题；普通追问带上项目上下文', async t => {
  const e = await setup(t, { classify: text => text.includes('解释措辞') ? '{"intent":"ordinary"}' : '{"intent":"suggest"}' });
  await launched(e);
  const [project] = await e.projects();
  const count = () => e.manager.db.get('SELECT count(*) n FROM team_proposals');
  const before = await count(), calls = e.calls.length, checks = e.checks.length;
  for (const text of ['为什么阻塞了', '当前进度怎么样', '谁在处理', '为什么没有结果']) {
    await e.message(text, text, { rootId: 'om_task' });
    assert.ok(e.sent.at(-1).payload.markdown?.includes(project.project_id));
    assert.equal(e.sent.at(-1).opts.replyInThread, true);
  }
  await e.message('为什么阻塞了', 'other', { rootId: 'unrelated' });
  assert.match(e.sent.at(-1).payload.markdown, /未关联/);
  assert.deepEqual(await count(), before);
  assert.deepEqual(await e.projects(), [project]);
  assert.equal(e.calls.length, calls);
  assert.equal(e.checks.length, checks);
  await e.message('请解释措辞', 'more', { rootId: 'om_task' });
  await until(() => e.calls.length === calls + 1);
  assert.ok(e.calls.at(-1).includes(project.project_id));
  assert.equal(e.invocations.at(-1).runEnv.LARK_BRIDGE_NO_ORCA, '1');
});

test('同一话题多项目不猜测，访客不注入，只有团队 Owner 能查', async t => {
  const e = await setup(t);
  await launched(e);
  const [{ project_id: id, team_id: teamId }] = await e.projects();
  const scope = e.manager.scopeForChat(chatId);
  await e.manager.workflow.createProject({ teamId, scope, actor: { userType: 'user', userId: owner },
    title: '另一个项目', requirement: '新任务', threadRootMessageId: 'om_task' });
  const ctx = { isOwner: true, msg: { senderType: 'user', rootId: 'om_task', messageId: 'q' },
    text: '项目进度如何', senderId: owner, chatId, sendOpts: { replyInThread: true } };
  const intake = createTaskIntake({ service: e.manager, channel: e.channel, log });
  const guest = { ...ctx, isOwner: false, senderId: 'guest' };
  assert.equal(await intake.handle(guest), false);
  assert.equal(guest.collabProgress, undefined);
  await assert.rejects(intake.handle({ ...ctx, senderId: 'other' }));
  assert.ok(await intake.handle(ctx));
  assert.match(e.sent.at(-1).payload.markdown, /多个协作项目/);
  assert.ok(!e.sent.at(-1).payload.markdown.includes(id));
});

const docUrl = 'https://example.feishu.cn/docx/TestOnly123';
async function delegationFixture(t, needed = true) {
  const reads = [], checks = [];
  const e = await setup(t, { readDoc: async ({ url }) => { reads.push(url); return { ok: true, content: '模拟文档正文' }; } });
  const guard = await startGuardServer({ approvals: e.approvals, config: e.config, channel: e.channel, log });
  t.after(() => guard.close());
  await e.message(`${fuzzy} 仅参考这份文档 ${docUrl}`);
  await e.click(0, 0);
  await until(() => e.edits.some(edit => JSON.stringify(edit.card).includes('project_')));
  const invoke = async (args, tool, input = {}, route = '/plugin/tool') => {
    const res = await fetch(guard.url + route, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: args.guard.token, tool, args: input }) });
    return res.json();
  };
  const original = e.agent.runTask;
  const calls = [];
  e.agent.runTask = args => {
    if (args.task.startsWith('协作资料必要性判断')) {
      checks.push(args);
      args.onEvent({ type: 'final', text: JSON.stringify({ needed }) });
      return { stop() {}, done: Promise.resolve({ code: 0 }) };
    }
    if (args.task.includes('协作团队的 Manager') || args.task.startsWith('协作意图判定')) return original(args);
    const gate = Promise.withResolvers();
    calls.push({ args, invoke: (...a) => invoke(args, ...a), finish: gate.resolve });
    return { stop: gate.resolve, done: gate.promise.then(() => original(args).done) };
  };
  async function run(bot) {
    const index = calls.length;
    const done = bot.runner.tick();
    await until(() => calls.length > index);
    return { ...calls[index], done };
  }
  const click = (label, extra = {}) => {
    const msg = e.sent.at(-1);
    const value = msg.payload.card.body.elements.find(el => el.text?.content === label)?.behaviors?.[0].value;
    assert.ok(value, label);
    return e.channel.handlers.cardAction({ messageId: msg.messageId, chatId: 'private', operator: { openId: owner }, action: { value }, ...extra });
  };
  async function request(w) {
    const req = w.invoke('collab_document', { url: docUrl });
    await until(async () => (await e.manager.db.get(`SELECT count(*) n FROM db_metadata WHERE key LIKE 'access:req:%'`)).n > 0);
    await e.manager.delegation.tick();
    return { req };
  }
  return { ...e, run, decide: click, request, reads, assessments: checks };
}

test('委托：真实守卫只允许本轮草稿，拒绝私人消息、越界文件、审查写入和过期运行', async t => {
  const e = await delegationFixture(t);
  const w = await e.run(e.worker);
  assert.equal(w.args.runEnv.LARK_BRIDGE_TASK_ONLY, '1');
  assert.equal((await w.invoke('', {}, '/feishu/messages')).ok, false);
  assert.equal((await w.invoke('collab_write', { path: 'draft.txt', text: '草稿' })).ok, true);
  assert.equal((await w.invoke('collab_read', { path: 'draft.txt' })).result, '草稿');
  assert.match((await w.invoke('collab_list')).result, /draft.txt/);
  for (const path of ['../outside', '.env', '/tmp/other', 'secrets/key', '.git']) {
    assert.equal((await w.invoke('collab_write', { path, text: 'x' })).ok, false);
  }
  assert.equal((await w.invoke('collab_document', { url: docUrl + 'other' })).ok, false);
  w.finish(); await w.done;
  assert.equal((await w.invoke('collab_list')).ok, false);
  const r = await e.run(e.reviewer);
  assert.equal((await r.invoke('collab_write', { path: 'draft.txt', text: 'x' })).ok, false);
  assert.match(r.args.task, /退回的草稿/);
  r.finish(); await r.done;
  assert.equal(e.sent.length, 1);
  assert.equal(e.approvals.pending.size, 0);
});

test('委托：只有 Manager 发额外文档卡，拒绝绑定原卡和本人，复验不重复申请', async t => {
  const e = await delegationFixture(t);
  const w = await e.run(e.worker);
  const req = w.invoke('collab_document', { url: docUrl });
  await until(async () => (await e.worker.db.get(`SELECT count(*) n FROM db_metadata WHERE key LIKE 'access:req:%'`)).n > 0);
  await e.worker.delegation.tick();
  assert.equal(e.sent.length, 1);
  const other = await e.start('lead');
  await Promise.all([e.manager.delegation.tick(), other.delegation.tick()]);
  assert.equal(e.sent.length, 2);
  assert.equal(e.sent[1].to, owner);
  assert.equal((await e.decide('允许本项目', { operator: { openId: 'other' } })).toast.type, 'error');
  assert.equal((await e.decide('允许本项目', { messageId: 'copy' })).toast.type, 'error');
  assert.equal((await e.decide('拒绝')).toast.type, 'success');
  assert.equal((await e.decide('允许本项目')).toast.type, 'error');
  assert.equal((await req).ok, false);
  w.finish(); await w.done;
  const r = await e.run(e.reviewer);
  assert.equal((await r.invoke('collab_document', { url: docUrl })).ok, false);
  r.finish(); await r.done;
  assert.equal(e.sent.length, 2);
});

test('委托：Manager 判定非必要，不向本人发卡也不读取', async t => {
  const e = await delegationFixture(t, false);
  const w = await e.run(e.worker);
  const { req } = await e.request(w);
  assert.equal((await req).ok, false);
  assert.equal(e.assessments.length, 1);
  assert.equal(e.assessments[0].runEnv.LARK_BRIDGE_PLUGIN_TOOLS, '[]');
  assert.equal(e.assessments[0].runEnv.LARK_BRIDGE_COLLAB_WEB, '');
  assert.equal(e.sent.length, 1);
  assert.deepEqual(e.reads, []);
  w.finish(); await w.done;
});

for (const label of ['允许本次', '允许本项目', '允许本团队', '允许本群 Manager']) {
  test(`委托：${label} 的范围和撤销`, async t => {
    const e = await delegationFixture(t);
    const w = await e.run(e.worker);
    const { req } = await e.request(w);
    assert.deepEqual(e.reads, []);
    const reply = await e.decide(label);
    assert.equal(reply.toast.type, 'success');
    assert.deepEqual(await req, { ok: true, result: '模拟文档正文' });
    assert.deepEqual(e.reads, [docUrl]);
    w.finish(); await w.done;
    const r = await e.run(e.reviewer);
    const reuse = await r.invoke('collab_document', { url: docUrl });
    assert.equal(reuse.ok, label !== '允许本次');
    if (label !== '允许本次') {
      e.sent.at(-1).payload.card = reply.card.data;
      assert.equal((await e.decide('撤销授权')).toast.type, 'success');
      assert.equal((await r.invoke('collab_document', { url: docUrl })).ok, false);
      assert.equal(e.reads.length, 2);
    }
    assert.equal(e.sent.length, 2);
    r.finish(); await r.done;
  });
}

test('委托：超时拒绝，审批卡不能在超时后复活', async t => {
  const e = await delegationFixture(t);
  const w = await e.run(e.worker);
  const { req } = await e.request(w);
  await e.manager.db.run(`UPDATE db_metadata SET value=json_set(value,'$.expires',1) WHERE key LIKE 'access:req:%'`);
  await e.manager.delegation.tick();
  assert.equal((await e.decide('允许本项目')).toast.type, 'error');
  assert.equal((await req).ok, false);
  assert.deepEqual(e.reads, []);
  w.finish(); await w.done;
});

test('规划未返回即换卡；原卡二次取消挡住迟到的建项', async t => {
  const e = await setup(t);
  const gate = Promise.withResolvers();
  const dispatch = e.manager.dispatch;
  e.manager.dispatch = async args => { await gate.promise; return dispatch(args); };
  await e.message(fuzzy);
  const reply = await e.click(0, 0);
  assert.equal(reply.card?.type, 'raw');
  assert.match(JSON.stringify(reply.card.data), /正在核对/);
  await press(e, reply.card.data, '取消任务');
  await until(() => e.edits.some(edit => JSON.stringify(edit.card).includes('确认取消')));
  await press(e, e.edits.at(-1).card, '确认取消');
  gate.resolve();
  await until(() => JSON.stringify(e.edits.at(-1)).includes('已取消'));
  await wait(50);
  assert.equal((await e.projects()).length, 0);
  assert.doesNotMatch(JSON.stringify(e.edits.at(-1)), /未能完成/);
});

test('进度按钮绑定原卡、本人和项目版本，暂停、恢复、二次取消不会串单', async t => {
  const e = await setup(t);
  const card = await launched(e);
  for (const extra of [{ messageId: 'copy' }, { chatId: 'oc_other' }, { operator: { openId: 'stranger' } }]) {
    assert.equal((await press(e, card, '暂停任务', extra)).toast.type, 'error');
  }
  assert.equal((await e.projects())[0].status, 'RUNNING');
  await press(e, card, '暂停任务');
  await until(() => JSON.stringify(e.edits.at(-1)).includes('继续任务'));
  assert.equal((await e.projects())[0].status, 'PAUSED');
  await press(e, e.edits.at(-1).card, '继续任务');
  await until(() => JSON.stringify(e.edits.at(-1)).includes('暂停任务'));
  assert.equal((await press(e, card, '暂停任务')).toast.type, 'error');
  await press(e, e.edits.at(-1).card, '取消任务');
  await until(() => JSON.stringify(e.edits.at(-1)).includes('确认取消'));
  assert.equal((await e.projects())[0].status, 'RUNNING');
  const confirm = e.edits.at(-1).card;
  await press(e, confirm, '确认取消');
  await until(() => JSON.stringify(e.edits.at(-1)).includes('已取消'));
  assert.equal((await press(e, confirm, '确认取消')).toast.type, 'error');
  assert.equal((await e.projects())[0].status, 'CANCELLED');
});

test('原卡跟踪审查、退回、复验、投递与执行记录，重启不重派，其他 Bot 不写卡', async t => {
  const e = await setup(t);
  await launched(e);
  const initial = e.edits.length;
  await e.worker.runner.tick();
  await e.worker.progress.tick();
  assert.equal(e.edits.length, initial);
  await e.manager.progress.tick();
  assert.match(JSON.stringify(e.edits.at(-1)), /审查中 · 山峰助手/);
  await e.reviewer.runner.tick();
  await e.manager.progress.tick();
  assert.match(JSON.stringify(e.edits.at(-1)), /整改/);
  assert.match(JSON.stringify(e.edits.at(-1)), /缺少规则/);
  await e.worker.runner.tick(); await e.reviewer.runner.tick();
  await e.manager.progress.tick();
  assert.match(JSON.stringify(e.edits.at(-1)), /正在投递/);
  assert.doesNotMatch(JSON.stringify(e.edits.at(-1)), /已交付/);
  await e.manager.delivery.tick();
  const restarted = await e.start('lead');
  await restarted.progress.tick();
  const done = e.edits.at(-1).card;
  assert.match(JSON.stringify(done), /已交付/);
  assert.match(JSON.stringify(done), /审查 2 次.*整改 1 次/);
  const count = e.edits.length;
  await e.manager.progress.tick();
  assert.equal(e.edits.length, count);
  await press(e, done, '查看执行记录');
  await until(() => JSON.stringify(e.edits.at(-1)).includes('执行记录 ·'));
  assert.ok(e.edits.every(edit => edit.id === e.sent[0].messageId));
  assert.equal(e.calls.length, 5);
});

test('规划心跳仅由确认实例续期，正常长规划仍能建项', async t => {
  const e = await setup(t);
  const gate = Promise.withResolvers();
  const dispatch = e.manager.dispatch;
  e.manager.dispatch = async args => { await gate.promise; return dispatch(args); };
  await e.message(fuzzy);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const reply = await e.click(0, 0);
  const id = reply.card.data.body.elements[1].behaviors[0].value.id;
  const lease = async () => (await e.manager.db.get(`SELECT json_extract(payload_json,'$.live.planningUntil') AS expiry
    FROM team_proposals WHERE proposal_id=?`, [id])).expiry;
  assert.ok(await lease() > Date.now());
  const shortened = Date.now() + 20_000;
  await e.manager.db.run(`UPDATE team_proposals SET payload_json=json_set(payload_json,'$.live.planningUntil',?) WHERE proposal_id=?`, [shortened, id]);
  const other = await e.start('lead');
  await other.progress.tick();
  assert.equal(await lease(), shortened);
  t.mock.timers.tick(30_000);
  await until(async () => await lease() > shortened);
  gate.resolve();
  await until(() => JSON.stringify(e.edits.at(-1)).includes('project_'));
  assert.equal(await lease(), null);
  assert.equal((await e.projects()).length, 1);
});

test('投递第二页结果未知时保留已确认页数，核对后才显示已交付', async t => {
  const e = await setup(t);
  await launched(e);
  for (let i = 0; i < 2; i++) { await e.worker.runner.tick(); await e.reviewer.runner.tick(); }
  const send = e.channel.send;
  let pages = 0;
  e.channel.send = async (...args) => ++pages === 2 ? {} : send(...args);
  await e.manager.delivery.tick();
  await e.manager.progress.tick();
  const card = e.edits.at(-1).card;
  assert.match(card.header.title.content, /投递待核对/);
  assert.match(card.body.elements[0].text.content, /已确认送达 1\//);
  assert.doesNotMatch(JSON.stringify(card), /已交付/);
  const row = await e.manager.db.get(`SELECT outbox_id FROM outbox WHERE status='unknown'`);
  await e.manager.reconcileForChat({ chatId, actorUserId: owner, outboxId: row.outbox_id, result: 'confirmed', remoteMessageId: 'page-2' });
  await e.manager.delivery.tick();
  await e.manager.progress.tick();
  assert.match(e.edits.at(-1).card.header.title.content, /已交付/);
  assert.equal(pages, (await e.manager.db.get('SELECT COUNT(*) AS n FROM outbox')).n);
});

test('规划进程中断后回收过期占位，迟到结果不建项，也不自动重派', async t => {
  const e = await setup(t);
  const gate = Promise.withResolvers();
  const dispatch = e.manager.dispatch;
  e.manager.dispatch = async args => { await gate.promise; return dispatch(args); };
  await e.message(fuzzy);
  const result = await e.click(0, 0);
  const id = result.card.data.body.elements[1].behaviors[0].value.id;
  await e.manager.db.run(`UPDATE team_proposals SET payload_json=json_set(payload_json,'$.live.planningUntil',1) WHERE proposal_id=?`, [id]);
  const next = await e.start('lead');
  await next.progress.tick();
  gate.resolve();
  await wait(80);
  assert.match(JSON.stringify(e.edits.at(-1)), /规划中断/);
  assert.equal((await e.projects()).length, 0);
});

test('两个 Manager 同时刷新只写一次；详情展开和收起不会被 SDK 前 128 字符去重误伤', async t => {
  const e = await setup(t);
  const first = await launched(e);
  const other = await e.start('lead');
  await e.worker.runner.tick();
  const before = e.edits.length;
  await Promise.all([e.manager.progress.tick(), other.progress.tick()]);
  assert.equal(e.edits.length, before + 1);
  const card = e.edits.at(-1).card;
  await press(e, card, '查看详情');
  await until(() => JSON.stringify(e.edits.at(-1)).includes('收起详情'));
  const key = c => JSON.stringify(c.body.elements[1].behaviors[0].value).slice(0, 128);
  assert.notEqual(key(card), key(e.edits.at(-1).card));
  assert.notEqual(key(first), key(card));
  await press(e, e.edits.at(-1).card, '收起详情');
  await until(() => JSON.stringify(e.edits.at(-1)).includes('查看详情'));
});

test('确认回调晚到覆盖暂停卡时，重启后按最新状态纠正一次，不重派', async t => {
  const e = await setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await e.message(fuzzy);
  const reply = await e.click(0, 0);
  await until(() => e.edits.some(edit => JSON.stringify(edit.card).includes('project_')));
  await press(e, e.edits.at(-1).card, '暂停任务');
  await until(() => JSON.stringify(e.edits.at(-1)).includes('继续任务'));
  await e.manager.progress.refresh(reply.card.data.body.elements[1].behaviors[0].value.id);
  const other = await e.start('lead');
  // 模拟客户端最后应用的却是最早的回调卡，之后没有任何工作项变化。
  e.edits.push({ id: e.sent[0].messageId, card: reply.card.data });
  const before = e.edits.length;
  t.mock.timers.tick(5000);
  await other.progress.tick();
  await e.manager.progress.tick();
  assert.match(JSON.stringify(e.edits.at(-1)), /继续任务/);
  assert.equal(e.edits.length, before + 1);
  assert.equal(e.calls.length, 1);
  assert.equal(e.sent.length, 1);
});

test('同版并发暂停只执行一次；旧实例超时后写回也会恢复到最新卡', async t => {
  const e = await setup(t);
  const card = await launched(e);
  const other = await e.start('lead');
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const update = e.channel.updateCard;
  e.channel.updateCard = async (...args) => {
    e.channel.updateCard = update;
    entered.resolve();
    await release.promise;
    return update(...args);
  };
  const clicks = await Promise.all([press(e, card, '暂停任务'), press(e, card, '暂停任务')]);
  assert.equal(clicks.filter(r => r.toast.type === 'success').length, 1);
  await entered.promise;
  try {
    const [project] = await e.projects();
    await other.manageProject({ chatId, actorUserId: owner, projectId: project.project_id, action: 'resume' });
    await other.db.run(`UPDATE team_proposals SET payload_json=json_set(payload_json,'$.live.until',1) WHERE token_hash='task'`);
    await other.progress.tick();
    assert.match(JSON.stringify(e.edits.at(-1)), /暂停任务/);
  } finally { release.resolve(); }
  const id = card.body.elements[1].behaviors[0].value.id;
  await e.manager.progress.refresh(id);
  await other.progress.tick();
  assert.match(JSON.stringify(e.edits.at(-1)), /暂停任务/);
  assert.equal((await e.manager.db.get(`SELECT COUNT(*) n FROM events WHERE type='project.paused'`)).n, 1);
});

test('持续限流有限重试，原话题只提醒一次；新状态可恢复，不接管旧卡', async t => {
  const e = await setup(t);
  const original = e.channel.updateCard;
  let attempts = 0;
  e.channel.updateCard = async () => { attempts++; throw Object.assign(new Error('busy'), { status: 429 }); };
  await e.message(fuzzy);
  await e.click(0, 0);
  await until(() => attempts > 0);
  await e.manager.progress.tick();
  for (let i = 0; i < 6; i++) {
    await e.manager.db.run(`UPDATE team_proposals SET payload_json=json_set(payload_json,'$.live.retryAt',0) WHERE token_hash='task'`);
    await e.manager.progress.tick();
  }
  assert.equal(attempts, 4);
  assert.equal(e.sent.length, 2);
  assert.equal(e.sent[1].opts.replyTo, 'om_task');
  assert.equal(e.sent[1].opts.replyInThread, true);
  e.channel.updateCard = original;
  await e.worker.runner.tick(); await e.manager.progress.tick();
  assert.match(JSON.stringify(e.edits.at(-1)), /审查中/);
  await e.manager.db.run(`UPDATE team_proposals SET payload_json=json_remove(payload_json,'$.live') WHERE token_hash='task'`);
  await e.reviewer.runner.tick(); await e.manager.progress.tick();
  assert.equal(e.edits.length, 1);
});

test('飞书 500 后退避，恢复时只刷新最新进度，不重发消息或重派任务', async t => {
  const e = await setup(t);
  let attempts = 0;
  const patch = e.channel.updateCard;
  e.channel.updateCard = async (...args) => {
    if (++attempts === 1) throw Object.assign(new Error('Internal Error'), { response: { status: 500, data: { code: 2200 } } });
    await patch(...args);
  };
  await e.message(fuzzy); await e.click(0, 0);
  await until(() => attempts === 1);
  await e.manager.progress.tick();
  assert.equal(attempts, 1);
  await e.worker.runner.tick();
  await wait(1100); await e.manager.progress.tick();
  assert.match(JSON.stringify(e.edits.at(-1)), /审查中/);
  assert.equal(attempts, 2);
  assert.equal(e.sent.length, 1);
  assert.equal((await e.projects()).length, 1);
});

test('真实口语、省略主语、错字和问句经独立无工具判定，只弹原话题三选一卡', async t => {
  const e = await setup(t);
  const cases = ['有个需求有点复杂 研究下 AI 的历史', research, '巴西手游竞品都捋一遍，整套拉新策略出来', '能帮忙研旧一下不同市场的投放和回收吗？'];
  for (const [i, text] of cases.entries()) {
    await e.message(text, `case${i}`);
    const check = e.checks[i];
    assert.ok(check?.task.includes(text), text);
    assert.equal(check.role, 'guest');
    assert.equal(check.sessionId, undefined);
    assert.equal(check.permissionMode, 'read-only');
    assert.equal(check.approvalPolicy, 'never');
    assert.equal(check.runEnv.LARK_BRIDGE_TASK_ONLY, '1');
    assert.equal(check.runEnv.LARK_BRIDGE_PLUGIN_TOOLS, '[]');
    assert.equal(e.checkRuns[i].taskOnly, true);
    assert.equal(e.checkRuns[i].relayAsk, undefined);
    assert.ok(!e.manager.execute.sessions.get(e.checkRuns[i].scope)?.sessionId);
    assert.equal(e.sent[i].opts.replyTo, `case${i}`);
    assert.equal(e.sent[i].payload.card.body.elements.filter(el => el.tag === 'button').length, 3);
  }
  assert.equal(e.calls.length, 0);
  assert.equal((await e.projects()).length, 0);
});

test('判定结果确实控制路由；普通提问进入单人队列，不透传引用', async t => {
  const e = await setup(t, { classify: () => '{"intent":"ordinary"}' });
  e.originals.set('quote', { content: '引用中的秘密', messageId: 'quote', senderId: owner });
  await e.message('解释一下这个概念', 'normal', { replyToMessageId: 'quote' });
  await until(() => e.calls.length === 1);
  assert.equal(e.checks.length, 1);
  assert.doesNotMatch(e.checks[0].task, /引用中的秘密/);
  assert.equal(e.sent.length, 0);
  assert.equal(e.runs.at(-1).relayAsk, null);
});

test('同话题的回答和卡片故障追问续用普通会话，不判定、不弹卡；明确协作仍需确认', async t => {
  const e = await setup(t);
  await e.message('你好');
  await until(() => e.calls.length === 1);
  const thread = { rootId: 'om_task' };
  await e.message('公司人员变动', 'answer', thread);
  await e.message('怎么点击了以后卡住了？', 'why', thread);
  assert.equal(e.checks.length, 0);
  assert.equal(e.sent.length, 0);
  await until(() => e.calls.length === 3);
  assert.equal(e.invocations[1].sessionId, 's-1');
  await e.message('请团队协作完成增长方案', 'team', thread);
  assert.equal(e.sent.length, 1);
  await e.message('怎么点击了以后卡住了？', 'top-level');
  await until(() => e.calls.length === 4);
  assert.equal(e.checks.length, 0);
  await e.message('能帮我做一份跨模块方案并独立审核吗？', 'new-work', thread);
  assert.equal(e.checks.length, 1);
  assert.equal(e.sent.length, 2);
  assert.equal((await e.projects()).length, 0);
});

test('新需求缺少信息由 Manager 在对话里澄清，无待确认提案', async t => {
  const e = await setup(t, { classify: () => '{"intent":"clarify","question":"目标市场是什么？"}' });
  await e.message(research);
  await e.message('请帮我做一套完整方案，涉及多个模块', 'complex');
  assert.equal(e.sent.length, 0);
  await until(() => e.calls.length === 2);
  assert.equal((await e.manager.db.all("SELECT * FROM team_proposals WHERE status='pending'")).length, 0);
  assert.equal((await e.projects()).length, 0);
});

// 模拟升级前已发出的待澄清卡，仍须保留原来的补充、核验和确认约束。
async function legacyQuestion(e) {
  await e.message(research);
  const id = e.sent[0].payload.card.body.elements[1].behaviors[0].value.id;
  await e.manager.db.run(`UPDATE team_proposals SET payload_json=json_set(payload_json,'$.question','目标市场是什么？') WHERE proposal_id=?`, [id]);
}

test('已有澄清卡确认后继续等补充，复核新卡原文后才能建项', async t => {
  const e = await setup(t);
  await legacyQuestion(e);
  await Promise.all([e.click(0, 0), e.click(0, 0)]);
  await until(() => e.edits.length === 1);
  assert.match(JSON.stringify(e.edits[0]), /补充/);
  assert.equal((await e.click(0, 0)).toast.type, 'error');
  await e.message('开始吧', 'early', { rootId: 'om_task' });
  assert.equal(e.calls.length, 0);
  assert.equal((await e.projects()).length, 0);
  await e.message('补充：仅北美', 'answer', { rootId: 'om_task' });
  assert.ok(e.checks[1].task.includes(research));
  assert.ok(e.checks[1].task.includes('仅北美'));
  assert.equal(e.calls.length, 0);
  await e.click(e.sent.length - 1, 0);
  await until(async () => (await e.projects()).length === 1);
  assert.equal((await e.projects())[0].requirement_text, `${research}\n需求更新：补充：仅北美`);
});

test('追问后直接回答可合并，跨话题不合并，补充内容不能触发直接派单', async t => {
  const e = await setup(t, { classify: task => task.includes('美国') ? '{"intent":"ordinary"}' : '{"intent":"suggest"}' });
  await legacyQuestion(e);
  await e.click(0, 0);
  await until(() => e.edits.length === 1);
  await e.message('美国', 'unrelated', { rootId: 'elsewhere' });
  await until(() => e.calls.length === 1);
  const before = e.checks.length;
  assert.ok(!e.calls[0].includes(research));
  await e.message('美国，先看获客成本', 'answer', { rootId: 'om_task' });
  assert.equal(e.sent.length, 2);
  assert.equal(e.checks.length, before + 1);
  assert.ok(e.checks.at(-1).task.includes(research));
  assert.equal((await e.projects()).length, 0);
  e.originals.get('om_task').content = '编辑过的消息';
  await e.click(1, 0);
  await until(() => e.edits.some(edit => JSON.stringify(edit).includes('无法核实')));
  assert.equal((await e.projects()).length, 0);
});

test('已有澄清卡补充后判定失败不能省略澄清', async t => {
  const e = await setup(t, { classify: task => {
    if (task.includes('海外手游拉新')) throw new Error('timeout');
    return '{"intent":"suggest"}';
  } });
  await legacyQuestion(e);
  await e.click(0, 0);
  await e.message('补充：海外手游拉新', 'answer', { rootId: 'om_task' });
  await e.click(1, 0);
  await until(() => e.edits.some(edit => edit.id === e.sent[1].messageId));
  assert.equal(e.calls.length, 0);
});

test('不合法判定、运行失败、伪造授权都回到普通会话，不弹卡、不派单', async t => {
  const replies = ['未能判断', '{"intent":"dispatch"}', '{"intent":"ordinary","choice":"team"}', '{"intent":"clarify"}'];
  const e = await setup(t, { classify: () => { if (!replies.length) throw new Error('timeout'); return replies.shift(); } });
  for (let i = 0; i < 5; i++) await e.message('几个市场都调研一遍', `invalid${i}`);
  await e.message('几个市场都调研一遍', 'invalid4');
  assert.equal(e.sent.length, 0);
  await until(() => e.calls.length === 5);
  assert.equal(e.checks.length, 5);
  assert.ok(e.runs.every(run => run.relayAsk === null));
  assert.equal((await e.projects()).length, 0);
});

test('明确约束、纯讨论、问候及直接分工不调用语义模型；访客和未建队消息不进入判定', async t => {
  const e = await setup(t);
  for (const [i, text] of ['先不要执行，研究下海外游戏', '这个你自己处理', '仅讨论一下海外增长', '难道非得协作吗？', '你好'].entries()) {
    await e.message(text, `ordinary${i}`);
  }
  await e.message(research, 'visitor', { senderId: 'someone' });
  await e.message(research, 'elsewhere', { chatId: 'oc_other' });
  await until(() => e.calls.length === 7);
  assert.equal(e.sent.length, 0);
  await e.message(clear, 'direct');
  assert.equal(e.sent.length, 1);
  assert.equal((await e.projects()).length, 0);
  assert.equal(e.checks.length, 0);
});

test('同话题判定期间收到取消，不延迟发出可执行旧卡；重投只判定一次', async t => {
  let release;
  const waitForResult = new Promise(resolve => { release = resolve; });
  const e = await setup(t, { classify: () => waitForResult });
  const first = e.message(research), duplicate = e.message(research);
  await until(() => e.checks.length > 0 || e.calls.length > 0);
  const cancel = e.message('暂不执行', 'stop', { rootId: 'om_task' });
  release('{"intent":"suggest"}');
  await Promise.all([first, duplicate, cancel]);
  assert.equal(e.checks.length, 1);
  const pending = await e.manager.db.all("SELECT * FROM team_proposals WHERE status='pending'");
  assert.equal(pending.length, 0);
  assert.equal(e.calls.length, 0);
});

test('自然语言 → 确认卡 → 正式派单 → 退回、复审全文 → 原话题仅交付最终版本', async t => {
  const e = await setup(t);
  await e.message(fuzzy);
  assert.match(JSON.stringify(e.sent[0]?.payload.card || {}), /河流助手/);
  assert.equal(e.calls.length, 0);
  assert.equal((await e.projects()).length, 0);
  for (const extra of [{ operator: { openId: 'other' } }, { chatId: 'oc_other' }, { messageId: 'copy' }]) {
    assert.equal((await e.click(0, 0, extra)).toast.type, 'error');
  }
  const clicks = await Promise.all([e.click(0, 0), e.click(0, 0)]);
  assert.equal(clicks.filter(c => c.toast.type === 'success').length, 1);
  await until(() => e.edits.some(item => JSON.stringify(item.card).includes('project_')));
  await e.message(fuzzy);
  assert.equal((await e.projects()).length, 1);
  assert.equal((await e.projects())[0].requirement_text, fuzzy);
  for (let round = 0; round < 2; round++) {
    await e.worker.runner.tick();
    await e.reviewer.runner.tick();
  }
  assert.equal(e.calls.length, 5);
  assert.match(e.calls[3], /缺少规则/);
  assert.match(e.calls[3], /退回的草稿/);
  assert.match(e.calls[4], /核对尾部/);
  await e.manager.delivery.tick();
  const parts = e.sent.slice(1);
  assert.ok(parts.length > 1);
  assert.ok(parts.every(p => p.opts.replyInThread && p.opts.replyTo === 'om_task'));
  const text = parts.flatMap(p => p.payload.card.body.elements.map(el => el.content)).join('');
  assert.equal(text.split('交付正文').length - 1, 1600);
  assert.match(text, /核对尾部/);
  assert.doesNotMatch(text, /退回的草稿/);
  assert.equal((await e.projects())[0].status, 'DELIVERED');
});

test('明确分工也先确认，重复事件只发一张卡、只规划一次', async t => {
  const e = await setup(t);
  await Promise.all([e.message(clear), e.message(clear)]);
  assert.equal(e.sent.length, 1);
  assert.equal(e.calls.length, 0);
  assert.equal((await e.projects()).length, 0);
  await e.click(0, 0);
  await until(async () => (await e.projects()).length === 1);
  assert.equal(e.calls.length, 1);
});

test('回查缺少 isBot 时只兼容真实本机提及，不忽略伪造文本、其他人或正文变化', async t => {
  const e = await setup(t);
  const name = '星星助手';
  const cases = [
    [`${fuzzy}@${name}`, [{ name }], true], [`@${name}${fuzzy}`, [{ name }], true],
    [`@${name} ${fuzzy}`, [{ name }], true], [`${fuzzy} @${name}`, [{ name }], true],
    [`${fuzzy}@${name}`, [], false], [`${fuzzy}@${name}`, [{ name, openId: 'ou_other' }], false],
    [`修改过@${name}`, [{ name }], false], [`${fuzzy}@其他人`, [{ name: '其他人' }], false],
    [undefined, [{ name }], false],
  ];
  for (const [i, [content, mentions, allowed]] of cases.entries()) {
    const id = `mention-${i}`;
    await e.message(fuzzy, id, { mentions: [{ name, openId: 'ou_lead', isBot: true }] });
    Object.assign(e.originals.get(id), { content, mentions, chatId: '' });
    await e.click(i, 1);
    await until(() => e.edits.length > i);
    assert.match(JSON.stringify(e.edits[i].card), allowed ? /加入单人队列/ : /无法核实/);
  }
  await until(() => e.calls.length === 4);
  assert.equal((await e.projects()).length, 0);
});

test('仅 Manager 走普通执行队列，不能调用 Relay；暂不执行不启动模型', async t => {
  const e = await setup(t);
  await e.message(fuzzy);
  await e.click(0, 2);
  await e.click(0, 0);
  assert.equal(e.calls.length, 0);
  await e.message(fuzzy, 'om_other');
  await e.click(1, 1);
  await until(() => e.calls.length === 1);
  assert.match(e.calls[0], /帮我好好研究一下/);
  assert.equal(e.runs[0].relayAsk, null);
  assert.equal((await e.projects()).length, 0);
});

test('同一话题唯一提案可文字确认，跨话题、过期和旧版本都不能确认', async t => {
  const e = await setup(t);
  await e.message(fuzzy);
  await e.message('开始吧', 'm2', { rootId: 'other' });
  assert.equal((await e.projects()).length, 0);
  await e.message('改成只研究奖励机制', 'm3', { rootId: 'om_task' });
  await e.click(0, 0);
  assert.equal((await e.projects()).length, 0);
  await e.message('按照刚才的分工开始吧', 'm4', { rootId: 'om_task' });
  await until(async () => (await e.projects()).length === 1);
  assert.match((await e.projects())[0].requirement_text, /只研究奖励机制/);
  await e.message(fuzzy, 'm5');
  await e.manager.db.run("UPDATE team_proposals SET expires_at = 1 WHERE status = 'pending'");
  assert.equal((await e.click(e.sent.length - 1, 0)).toast.type, 'error');
  assert.equal((await e.projects()).length, 1);
});


test('禁止执行、讨论分工、举例和复述都不能构成授权', () => {
  const members = [{ id: 'w', name: '河流助手', worker: true }, { id: 'r', name: '山峰助手', reviewer: true }];
  for (const mode of ['smart', 'cautious', 'proactive']) {
    for (const text of ['先给我评估。' + clear, '先不要让河流助手执行。', '让河流助手审核一下是否合适？',
      '我只是问一下', '先讨论，不要执行。' + clear, '你自己处理就行。' + clear, '上次你们三个协作完成这个需求',
      '如果你们三个协作完成这个需求会怎样', '请解释“你们三个协作完成这个需求”', '暂时不让你们协作完成这个需求',
      '请帮我设计一个复杂方案，但先等我确认', '你们三个协作完成这个需求之前先问我']) {
      assert.equal(classifyIntent(text, mode, members), 'ordinary', text);
    }
  }
  assert.equal(classifyIntent('你们三个协作完成这个需求'), 'proposal');
  assert.equal(classifyIntent('这个需求比较复杂，帮我好好研究一下。'), 'suggest');
  assert.equal(classifyIntent('帮我把这个方案做完整一点，最好能保证没有逻辑漏洞。'), 'suggest');
  assert.equal(classifyIntent('你看看这个项目怎么推进比较好。'), 'suggest');
  assert.equal(classifyIntent('让河流助手负责输出，山峰助手负责审核。', 'smart', members), 'proposal');
  assert.notEqual(classifyIntent('让山峰助手负责输出，河流助手负责审核。', 'smart', members), 'proposal');
});

test('谨慎、智能、主动按团队独立保存，普通讨论不发卡，未建队保留普通会话', async t => {
  const e = await setup(t);
  const other = { chatId: 'oc_other', actorUserId: owner };
  await e.message(clear, 'normal', { chatId: other.chatId });
  await until(() => e.calls.length === 1);
  const p = await e.manager.proposeForChat({ ...other, managerBotId: 'lead', workerBotIds: ['write'], reviewerBotIds: ['check'] });
  await e.manager.confirmForChat({ ...other, proposalId: p.proposalId, token: p.token });
  await e.message('/collab mode 谨慎', 'cmd');
  assert.equal((await e.manager.getTeamForChat(chatId)).policy.intakeMode, 'cautious');
  assert.equal((await e.manager.getTeamForChat(other.chatId)).policy.intakeMode, 'smart');
  await e.message(clear);
  assert.equal(e.sent.filter(s => s.payload.card).length, 1);
  await e.message('/collab mode 主动', 'cmd2');
  await e.message('先给我评估，' + clear, 'discussion');
  await until(() => e.calls.length === 2);
  assert.equal(e.runs[1].relayAsk, null);
  assert.equal(e.sent.filter(s => s.payload.card).length, 1);
  assert.equal((await e.projects()).length, 0);
  await e.message('帮我设计一个复杂的推广方案', 'new');
  assert.equal(e.sent.filter(s => s.payload.card).length, 2);
  assert.equal((await e.projects()).length, 0);
  await e.click(e.sent.length - 1, 0);
  await until(async () => (await e.projects()).length === 1);
});

test('重复文字确认不串单；多个候选要求点卡片', async t => {
  const e = await setup(t);
  const root = { rootId: 'thread' };
  await e.message(fuzzy, 'm1', root);
  await e.message('开始吧', 'yes', root);
  await until(() => e.edits.length > 0);
  await e.message(fuzzy, 'm2', root);
  await e.message('开始吧', 'yes', root);
  await e.message(fuzzy, 'm3', root);
  await e.message('开始吧', 'yes2', root);
  assert.match(e.sent.at(-1).payload.markdown, /多条提案/);
  assert.equal((await e.projects()).length, 1);
});

test('编辑、撤回、读不到原文均不派单；角色变化换卡；建队确认拒绝任务 ID', async t => {
  const e = await setup(t);
  await e.message(fuzzy);
  const value = e.sent[0].payload.card.body.elements[1].behaviors[0].value;
  await assert.rejects(e.manager.confirmForChat({ chatId, actorUserId: owner, proposalId: value.id, token: 'x' }), /不存在/);
  e.originals.get('om_task').content = '新内容';
  await e.click(0, 0);
  await until(() => e.edits.length === 1);
  await e.message(fuzzy, 'gone');
  e.originals.delete('gone');
  await e.click(1, 1);
  await until(() => e.edits.length === 2);
  await e.message(fuzzy, 'roles');
  const team = await e.manager.getTeamForChat(chatId);
  await e.manager.teams.updateTeamRoles({ teamId: team.teamId, scope: e.manager.scopeForChat(chatId),
    actor: { userId: owner, userType: 'user' }, addWorkers: ['lead'] });
  assert.equal((await e.click(2, 0)).toast.type, 'error');
  await until(() => e.sent.length === 4);
  assert.match(JSON.stringify(e.sent[3].payload.card), /Worker · 星星助手、河流助手/);
  assert.equal((await e.projects()).length, 0);
  assert.equal(e.calls.length, 0);
});

test('两个 Manager 实例竞争同一确认，非 Manager 不能处理；带真实 @ 的原消息可以核对', async t => {
  const e = await setup(t);
  await e.message(fuzzy);
  const original = e.originals.get('om_task');
  Object.assign(original, { chatId: '', content: `@星星助手 ${fuzzy}`, mentions: [{ name: '星星助手', isBot: true }] });
  const action = { value: e.sent[0].payload.card.body.elements[1].behaviors[0].value };
  const evt = { chatId, messageId: e.sent[0].messageId, operator: { openId: owner }, action };
  const worker = createTaskIntake({ service: e.worker, channel: e.channel, log });
  await assert.rejects(worker.action(evt), /Manager/);
  const second = createTaskIntake({ service: await e.start('lead'), channel: e.channel, log });
  const results = await Promise.all([e.click(0, 0), second.action(evt)]);
  assert.equal(results.filter(r => r.toast.type === 'success').length, 1);
  await until(() => e.edits.length > 0);
  assert.equal(e.calls.length, 1);
  assert.equal((await e.projects()).length, 1);
});

test('卡片发送失败、群成员缺失和非 Owner 消息都不能派单', async t => {
  const e = await setup(t);
  const send = e.channel.send;
  e.channel.send = async (id, payload, opts) => {
    if (payload.card) throw new Error('飞书拒绝');
    return send(id, payload, opts);
  };
  await e.message(fuzzy);
  await e.message('开始吧', 'go', { rootId: 'om_task' });
  e.channel.getChatBots = async () => [];
  await e.message(clear, 'missing');
  assert.equal(e.calls.length, 0);
  await e.message(clear, 'guest', { senderId: 'visitor' });
  await until(() => e.runs.length > 0);
  assert.equal(e.runs[0].role, 'guest');
  assert.equal(e.runs[0].relayAsk, null);
  assert.equal((await e.projects()).length, 0);
});


test('修改时明确先不执行，关闭旧提案且不再次弹卡', async t => {
  const e = await setup(t);
  await e.message(fuzzy);
  await e.message('补充一下：先别执行，先讨论活动规则', 'edit', { rootId: 'om_task' });
  await until(() => e.calls.length === 1);
  assert.equal(e.sent.filter(s => s.payload.card).length, 1);
  assert.equal((await e.click(0, 0)).toast.type, 'error');
  assert.equal(e.runs[0].relayAsk, null);
  assert.equal((await e.projects()).length, 0);
});

test('团队确认后规划失败不走普通会话，也不退回 Relay', async t => {
  const e = await setup(t);
  await e.message(fuzzy);
  e.manager.dispatch = async () => { throw new Error('规划失败'); };
  await e.click(0, 0);
  await until(() => e.edits.length > 0);
  assert.match(JSON.stringify(e.edits[0]), /未能完成/);
  assert.equal((await e.click(0, 1)).toast.type, 'error');
  assert.equal(e.calls.length, 0);
  assert.equal((await e.projects()).length, 0);
});


test('初始化失败时，启用群的协作不能退回旧 Relay，普通聊天仍能回答', async t => {
  const e = await setup(t, { unavailable: true });
  await e.message(clear);
  assert.match(e.sent[0]?.payload.markdown || '', /协作服务暂不可用/);
  assert.equal(e.calls.length, 0);
  await e.message('为什么阻塞了', 'blocked', { rootId: 'om_task' });
  assert.match(e.sent.at(-1).payload.markdown, /协作服务暂不可用/);
  assert.equal(e.calls.length, 0);
  await e.message('你好', 'm2');
  await e.message('加拿大的首都是哪里？', 'm3');
  await until(() => e.runs.length === 2);
  assert.ok(e.runs.every(run => run.relayAsk === null));
  assert.equal(e.calls.length, 2);
  await e.message(research, 'm4');
  assert.match(e.sent.at(-1)?.payload.markdown || '', /协作服务暂不可用/);
  assert.equal(e.calls.length, 2);
});


test('单项查询直接回复，不额外请求模型或写协作提案，复杂请求保留判定', async t => {
  const e = await setup(t);
  for (const [i, query] of ['帮我看看今天新增', '这个怎么理解？', '今天天气怎么样'].entries()) {
    await e.message(query, `simple${i}`);
  }
  await until(() => e.calls.length === 3 || e.sent.length > 0);
  assert.equal(e.checks.length, 0);
  assert.equal((await e.manager.db.get("SELECT COUNT(*) n FROM team_proposals WHERE token_hash='task'")).n, 0);
  await e.message('帮我看看今天新增，研究一下渠道变化和竞品策略', 'complex');
  assert.equal(e.checks.length, 1);
});
