import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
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

async function setup(t, { unavailable = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lb-intake-'));
  const calls = [], sent = [], runs = [], services = [], edits = [];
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
  approvals.registerRun = (token, run) => { runs.push(run); return register(token, run); };
  const agent = {
    type: 'dsh', label: 'DSH', model: 'fake', dsh: { installDir: dir },
    runTask({ task, onEvent }) {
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
  const common = { channel, agent, approvals, guardUrl: 'http://127.0.0.1:1', log, stateDir: dir };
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
  return { manager, worker, reviewer, channel, calls, runs, sent, edits, message, click, projects, originals, start };
}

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

test('明确分工直接派单，重复事件只规划一次', async t => {
  const e = await setup(t);
  await Promise.all([e.message(clear), e.message(clear)]);
  assert.equal((await e.projects()).length, 1);
  assert.equal(e.calls.length, 1);
  assert.equal(e.sent.some(s => s.payload.card), false);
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
  assert.equal(classifyIntent('你们三个协作完成这个需求'), 'dispatch');
  assert.equal(classifyIntent('这个需求比较复杂，帮我好好研究一下。'), 'suggest');
  assert.equal(classifyIntent('帮我把这个方案做完整一点，最好能保证没有逻辑漏洞。'), 'suggest');
  assert.equal(classifyIntent('你看看这个项目怎么推进比较好。'), 'suggest');
  assert.equal(classifyIntent('让河流助手负责输出，山峰助手负责审核。', 'smart', members), 'dispatch');
  assert.notEqual(classifyIntent('让山峰助手负责输出，河流助手负责审核。', 'smart', members), 'dispatch');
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
  assert.equal((await e.projects()).length, 1);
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
  await e.message('你好', 'm2');
  await until(() => e.runs.length === 1);
  assert.equal(e.runs[0].relayAsk, null);
  assert.equal(e.calls.length, 1);
});
