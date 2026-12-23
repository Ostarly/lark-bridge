import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ApprovalManager } from '../src/approvals.js';
import { startGuardServer } from '../src/guard-server.js';

class FakeChannel {
  constructor() {
    this.sent = [];
    this.updated = [];
    this._seen = 0;
    this._waiters = [];
  }
  send(to, input, opts) {
    const messageId = `m${this.sent.length + 1}`;
    const msg = { messageId, to, input, opts };
    this.sent.push(msg);
    const waiter = this._waiters.shift();
    if (waiter) waiter(msg);
    return Promise.resolve({ messageId });
  }
  nextSend() {
    if (this.sent.length > this._seen) return Promise.resolve(this.sent[this._seen++]);
    return new Promise((resolve) => {
      this._waiters.push((msg) => {
        this._seen += 1;
        resolve(msg);
      });
    });
  }
  updateCard(id, card) {
    this.updated.push({ id, card });
    return Promise.resolve();
  }
}

function approvalIdFromCard(card) {
  for (const el of card?.body?.elements ?? []) {
    for (const behavior of el.behaviors ?? []) {
      if (behavior?.value?.cmd === 'lark_dsh_approval' && behavior.value.decision === 'once') {
        return behavior.value.id;
      }
    }
  }
  return null;
}

function guestRun(overrides = {}) {
  return {
    role: 'guest',
    scope: 'oc_test',
    chatId: 'oc_test',
    guest: { openId: 'ou_guest', name: '测试访客' },
    groupName: '测试群',
    requestText: '帮我看一个文件',
    roundAllowed: new Set(),
    updateCard: null,
    onPendingChange: () => {},
    ...overrides,
  };
}

function fakeLarkCli(dir) {
  const file = join(dir, 'fake-lark-cli');
  writeFileSync(
    file,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const out = (o) => { process.stdout.write(JSON.stringify(o)); process.exit(0); };
if (args[0] === 'drive' && args[1] === '+member-list') {
  const token = flag('--token') || '';
  if (/sharedtoken/.test(token)) out({ ok: true, data: { members: [{ member_type: 'openchat', member_id: 'oc_test' }] } });
  out({ ok: true, data: { members: [{ member_type: 'user', member_id: 'ou_x' }] } });
}
if (args[0] === 'drive' && args[1] === '+permission-get-setting') {
  const token = flag('--token') || '';
  if (/publictoken/.test(token)) out({ ok: true, data: { permission_public: { link_share_entity: 'tenant_readable' } } });
  out({ ok: true, data: { permission_public: { link_share_entity: 'closed' } } });
}
if (args[0] === 'docs' && args[1] === '+fetch') {
  out({ ok: true, data: { document: { content: '# 测试文档 ' + (flag('--doc') || '') } } });
}
if (args[0] === 'im' && args[1] === '+messages-search') {
  out({ ok: true, data: { items: [{ message_id: 'om_search_1', message_app_link: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_test&position=4&extra=a%2Fb', chat_name: '产品群', sender: { name: '张三' }, create_time: '123', content: 'hello search' }] } });
}
if (args[0] === 'im' && args[1] === '+messages-mget') {
  const id = flag('--message-ids');
  out({ ok: true, data: { messages: [{
    message_id: id, chat_name: '产品群', sender: { name: '张三' }, create_time: '123',
    content: id === 'om_long' ? '文'.repeat(19870) : '完整正文',
    thread_replies: [{ message_id: 'om_reply', sender: { name: '李四' }, content: '话题结论',
      message_app_link: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_test&position=456&extra=a%2Fb' }],
  }] } });
}
out({ ok: false, error: { message: 'fake lark-cli unsupported: ' + args.join(' ') } });
`,
  );
  chmodSync(file, 0o755);
  return file;
}

const passAudit = async ({ content }) => ({
  decision: 'pass',
  content,
  passContent: content,
  masked: false,
  flagged: [],
  reason: '',
});

async function post(base, path, body) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

test('ApprovalManager：本人自动放行、访客需授权、拒绝非法操作人、超时拒绝', async () => {
  const channel = new FakeChannel();
  let owner = 'ou_owner';
  const approvals = new ApprovalManager({
    channel,
    getOwnerId: () => owner,
    timeoutMs: 500,
  });
  approvals.registerRun('owner-token', { role: 'owner', guest: {}, onPendingChange: () => {} });
  assert.equal(await approvals.request({ token: 'owner-token', kind: 'tool', title: 't' }), 'once');
  assert.equal(channel.sent.length, 0);

  const run = guestRun();
  approvals.registerRun('guest-token', run);
  const p = approvals.request({
    token: 'guest-token',
    kind: 'tool',
    title: '读取本地文件',
    detail: '{"path":"/tmp/a"}',
  });
  const msg = await channel.nextSend();
  assert.equal(msg.to, 'ou_owner');
  const id = approvalIdFromCard(msg.input.card);
  assert.ok(id);
  assert.equal(approvals.decide(id, 'once', 'ou_guest').ok, false);
  assert.equal(approvals.decide(id, 'once', 'ou_owner').ok, true);
  assert.equal(await p, 'once');
  assert.equal(channel.updated.length, 1);

  // 本轮都允许：后续请求直接放行
  const p2 = approvals.request({ token: 'guest-token', kind: 'tool', title: '读取本地文件' });
  const msg2 = await channel.nextSend();
  const id2 = approvalIdFromCard(msg2.input.card);
  assert.equal(approvals.decide(id2, 'round', 'ou_owner').ok, true);
  assert.equal(await p2, 'round');
  assert.ok(run.roundAllowed.has('tool'));
  assert.equal(await approvals.request({ token: 'guest-token', kind: 'tool', title: '读取本地文件' }), 'round');
  assert.equal(channel.sent.length, 2);

  // 超时
  const timeoutManager = new ApprovalManager({
    channel: new FakeChannel(),
    getOwnerId: () => owner,
    timeoutMs: 30,
  });
  timeoutManager.registerRun('t', guestRun());
  assert.equal(await timeoutManager.request({ token: 't', kind: 'tool', title: '读取本地文件' }), 'deny');
  owner = 'ou_owner';
});

test('guard server：访客工具白名单、逐次授权、本轮放行、文档分享判定、消息搜索', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lark-guard-test-'));
  const channel = new FakeChannel();
  const approvals = new ApprovalManager({
    channel,
    getOwnerId: () => 'ou_owner',
    timeoutMs: 2000,
  });
  const guard = await startGuardServer({
    approvals,
    config: { larkCli: fakeLarkCli(dir) },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    outboundAudit: passAudit,
  });
  try {
    approvals.registerRun('owner-token', { role: 'owner', guest: {}, onPendingChange: () => {} });
    approvals.registerRun('guest-token', guestRun());

    // 本人直接放行
    assert.equal(
      (await post(guard.url, '/guard', { token: 'owner-token', tool: 'read', input: {} })).decision,
      'allow',
    );
    // 访客 bash 拒绝
    const bash = await post(guard.url, '/guard', { token: 'guest-token', tool: 'bash', input: {} });
    assert.equal(bash.decision, 'deny');
    // 公开网页工具免授权
    assert.equal(
      (await post(guard.url, '/guard', { token: 'guest-token', tool: 'web_search', input: {} })).decision,
      'allow',
    );

    // 读文件：逐次授权；拒绝/允许
    let reqPromise = post(guard.url, '/guard', {
      token: 'guest-token',
      tool: 'read',
      input: { path: '/tmp/a.txt' },
    });
    let msg = await channel.nextSend();
    const id = approvalIdFromCard(msg.input.card);
    assert.equal(approvals.decide(id, 'deny', 'ou_owner').ok, true);
    assert.equal((await reqPromise).decision, 'deny');

    reqPromise = post(guard.url, '/guard', {
      token: 'guest-token',
      tool: 'grep',
      input: { pattern: 'foo' },
    });
    msg = await channel.nextSend();
    assert.equal(approvals.decide(approvalIdFromCard(msg.input.card), 'round', 'ou_owner').ok, true);
    assert.equal((await reqPromise).decision, 'allow');
    // 本轮放行后，同类读工具不再弹窗
    const sentBefore = channel.sent.length;
    assert.equal(
      (await post(guard.url, '/guard', { token: 'guest-token', tool: 'glob', input: {} })).decision,
      'allow',
    );
    assert.equal(channel.sent.length, sentBefore);

    // 已对群开放的文档：免授权读取
    const shared = await post(guard.url, '/feishu/doc', {
      token: 'guest-token',
      url: 'https://presence.feishu.cn/docx/sharedtoken',
    });
    assert.equal(shared.ok, true);
    assert.ok(shared.content.includes('测试文档'));
    assert.equal(channel.sent.length, sentBefore);

    // 公开链接文档：免授权读取
    const pub = await post(guard.url, '/feishu/doc', {
      token: 'guest-token',
      url: 'https://presence.feishu.cn/docx/publictoken',
    });
    assert.equal(pub.ok, true);

    // 访客自己消息里发来的文档链接：免授权读取
    approvals.registerRun(
      'guest-own-doc-token',
      guestRun({
        chatId: 'oc_test',
        scope: 'oc_test:guest:ou_guest',
        requestText: '帮我看这个文档 https://presence.feishu.cn/docx/ownlinktoken',
      }),
    );
    const sentBeforeOwnDoc = channel.sent.length;
    const ownDoc = await post(guard.url, '/feishu/doc', {
      token: 'guest-own-doc-token',
      url: 'https://presence.feishu.cn/docx/ownlinktoken',
    });
    assert.equal(ownDoc.ok, true);
    assert.equal(channel.sent.length, sentBeforeOwnDoc);

    // 私有文档：需授权；拒绝
    reqPromise = post(guard.url, '/feishu/doc', {
      token: 'guest-token',
      url: 'https://presence.feishu.cn/docx/privatetoken',
    });
    msg = await channel.nextSend();
    const docId = approvalIdFromCard(msg.input.card);
    assert.ok(msg.input.card.body.elements[0].content.includes('读取飞书文档'));
    assert.equal(approvals.decide(docId, 'deny', 'ou_owner').ok, true);
    const denied = await reqPromise;
    assert.equal(denied.ok, false);

    // 私有文档：本轮都允许（仅作用于 doc 类型）
    reqPromise = post(guard.url, '/feishu/doc', {
      token: 'guest-token',
      url: 'https://presence.feishu.cn/docx/privatetoken',
    });
    msg = await channel.nextSend();
    assert.equal(approvals.decide(approvalIdFromCard(msg.input.card), 'round', 'ou_owner').ok, true);
    const priv = await reqPromise;
    assert.equal(priv.ok, true);

    // doc 本轮放行后再次读取不再弹窗
    const sentBefore2 = channel.sent.length;
    const priv2 = await post(guard.url, '/feishu/doc', {
      token: 'guest-token',
      url: 'https://presence.feishu.cn/docx/privatetoken',
    });
    assert.equal(priv2.ok, true);
    assert.equal(channel.sent.length, sentBefore2);

    // 消息搜索自动通过，出口审计 pass 时直接返回
    const msgs = await post(guard.url, '/feishu/messages', {
      token: 'guest-token',
      query: 'hello',
      limit: 3,
    });
    assert.equal(msgs.ok, true);
    assert.ok(msgs.content.includes('hello search'));
    assert.equal(channel.sent.length, sentBefore2);

    // 无效 token 被拒绝
    const bad = await post(guard.url, '/guard', {
      token: 'nope',
      tool: 'read',
      input: {},
    });
    assert.equal(bad.decision, 'deny');
  } finally {
    await guard.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('guard server：guest.autoApprove 命中的访客在指定群免审，其它访客仍需授权', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lark-auto-approve-'));
  const channel = new FakeChannel();
  const approvals = new ApprovalManager({
    channel,
    getOwnerId: () => 'ou_owner',
    timeoutMs: 2000,
  });
  const guard = await startGuardServer({
    approvals,
    config: {
      larkCli: fakeLarkCli(dir),
      guest: { autoApprove: [{ chatId: 'oc_meta', openId: 'ou_cao', label: '曹博' }] },
    },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    outboundAudit: passAudit,
  });
  try {
    approvals.registerRun(
      'auto-token',
      guestRun({ chatId: 'oc_meta', scope: 'oc_meta', guest: { openId: 'ou_cao', name: '曹博' } }),
    );
    approvals.registerRun(
      'other-token',
      guestRun({
        chatId: 'oc_meta',
        scope: 'oc_meta',
        guest: { openId: 'ou_other', name: '其它访客' },
      }),
    );

    assert.equal(
      (await post(guard.url, '/guard', { token: 'auto-token', tool: 'read', input: { path: '/tmp/a' } }))
        .decision,
      'allow',
    );
    const doc = await post(guard.url, '/feishu/doc', {
      token: 'auto-token',
      url: 'https://presence.feishu.cn/docx/anytoken',
    });
    assert.equal(doc.ok, true);
    const msgs = await post(guard.url, '/feishu/messages', { token: 'auto-token', query: 'meta' });
    assert.equal(msgs.ok, true);
    assert.equal(
      (await post(guard.url, '/guard', { token: 'auto-token', tool: 'bash', input: {} })).decision,
      'deny',
    );
    assert.equal(channel.sent.length, 0);

    const req = post(guard.url, '/guard', {
      token: 'other-token',
      tool: 'read',
      input: { path: '/tmp/a' },
    });
    const msg = await channel.nextSend();
    const id = approvalIdFromCard(msg.input.card);
    assert.ok(id);
    assert.equal(approvals.decide(id, 'deny', 'ou_owner').ok, true);
    assert.equal((await req).decision, 'deny');
  } finally {
    await guard.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ApprovalManager：拒绝本次 / 本轮拒绝；本轮拒绝后不再弹卡', async () => {
  const channel = new FakeChannel();
  const approvals = new ApprovalManager({ channel, getOwnerId: () => 'ou_owner', timeoutMs: 2000 });
  const run = guestRun();
  approvals.registerRun('guest-token', run);

  const p1 = approvals.request({ token: 'guest-token', kind: 'tool', title: '读取本地文件' });
  const msg1 = await channel.nextSend();
  const buttons = msg1.input.card.body.elements
    .filter((el) => el.tag === 'button')
    .map((el) => el.text.content);
  assert.deepEqual(buttons, ['允许本次', '本轮都允许', '拒绝本次', '本轮拒绝']);

  // 另一个并发请求，随后用“本轮拒绝”一次性拒绝全部。
  const p2 = approvals.request({ token: 'guest-token', kind: 'doc', title: '读取飞书文档' });
  const msg2 = await channel.nextSend();
  assert.ok(approvalIdFromCard(msg2.input.card));
  const id1 = approvalIdFromCard(msg1.input.card);
  const res = approvals.decide(id1, 'deny-round', 'ou_owner');
  assert.equal(res.ok, true);
  assert.equal(res.message, '已拒绝本轮');
  assert.equal(await p1, 'deny');
  assert.equal(await p2, 'deny');
  assert.equal(run.roundDenied, true);
  assert.equal(run.roundAllowed.has('tool'), false);
  assert.equal(channel.updated.length, 2);

  // 本轮后续不会再生成授权卡。
  const sentBefore = channel.sent.length;
  assert.equal(
    await approvals.request({ token: 'guest-token', kind: 'messages', title: '搜索本人飞书消息' }),
    'deny',
  );
  assert.equal(channel.sent.length, sentBefore);
});

test('guard server：访客低风险只读自动通过，敏感/原生搜索/工作区外仍需授权', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lark-risk-'));
  const workspace = join(dir, 'workspace');
  mkdirSync(join(workspace, 'docs'), { recursive: true });
  mkdirSync(join(workspace, '.claude'), { recursive: true });
  writeFileSync(join(workspace, 'docs', 'a.md'), 'hello');
  writeFileSync(join(workspace, '.env'), 'TOKEN=abc');
  const channel = new FakeChannel();
  const approvals = new ApprovalManager({
    channel,
    getOwnerId: () => 'ou_owner',
    timeoutMs: 1000,
  });
  const guard = await startGuardServer({
    approvals,
    config: { larkCli: fakeLarkCli(dir), workspace },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    outboundAudit: passAudit,
  });
  try {
    approvals.registerRun('guest-token', guestRun({ cwd: workspace }));
    // 工作区内普通文件：自动通过
    let r = await post(guard.url, '/guard', {
      token: 'guest-token',
      tool: 'read',
      input: { path: join(workspace, 'docs', 'a.md') },
    });
    assert.equal(r.decision, 'allow');
    assert.equal(channel.sent.length, 0);

    // MCP grep/glob（可过滤敏感文件）：自动通过
    r = await post(guard.url, '/guard', {
      token: 'guest-token',
      tool: 'grep',
      input: { pattern: 'hello', path: workspace },
    });
    assert.equal(r.decision, 'allow');
    assert.equal(channel.sent.length, 0);

    // 原生 grep 无法过滤敏感文件：仍需授权
    let req = post(guard.url, '/guard', {
      token: 'guest-token',
      tool: 'grep',
      native: true,
      input: { pattern: 'hello', path: workspace },
    });
    let msg = await channel.nextSend();
    assert.ok(msg.input.card.body.elements[0].content.includes('搜索本地文件内容'));
    assert.equal(approvals.decide(approvalIdFromCard(msg.input.card), 'deny', 'ou_owner').ok, true);
    assert.equal((await req).decision, 'deny');

    // 敏感文件与工作区外路径：仍需授权
    for (const path of [join(workspace, '.env'), '/etc/hosts', join(workspace, '.claude', 'settings.json')]) {
      req = post(guard.url, '/guard', { token: 'guest-token', tool: 'read', input: { path } });
      msg = await channel.nextSend();
      assert.equal(approvals.decide(approvalIdFromCard(msg.input.card), 'once', 'ou_owner').ok, true);
      assert.equal((await req).decision, 'allow');
    }
  } finally {
    await guard.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('guard server：消息搜索出口审计命中敏感时转本人授权，拒绝只返回通过项', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lark-audit-'));
  const channel = new FakeChannel();
  const approvals = new ApprovalManager({
    channel,
    getOwnerId: () => 'ou_owner',
    timeoutMs: 1000,
  });
  let mode = 'ask';
  const guard = await startGuardServer({
    approvals,
    config: { larkCli: fakeLarkCli(dir) },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    outboundAudit: async ({ content }) => {
      if (mode === 'ask') {
        return {
          decision: 'ask',
          content: `${content}\n（脱敏后）`,
          passContent: '部分安全结果',
          masked: true,
          flagged: [{ index: 0, reason: '含与任务无关的财务信息', preview: 'x' }],
          reason: '含与任务无关的财务信息',
        };
      }
      return { decision: 'pass', content, passContent: content, masked: false, flagged: [], reason: '' };
    },
  });
  try {
    approvals.registerRun('guest-token', guestRun());
    let req = post(guard.url, '/feishu/messages', { token: 'guest-token', query: 'meta' });
    let msg = await channel.nextSend();
    assert.ok(msg.input.card.body.elements[0].content.includes('敏感内容'));
    assert.equal(approvals.decide(approvalIdFromCard(msg.input.card), 'deny', 'ou_owner').ok, true);
    let res = await req;
    assert.equal(res.ok, true);
    assert.equal(res.content, '部分安全结果');

    mode = 'ask';
    req = post(guard.url, '/feishu/messages', { token: 'guest-token', query: 'meta' });
    msg = await channel.nextSend();
    assert.equal(approvals.decide(approvalIdFromCard(msg.input.card), 'once', 'ou_owner').ok, true);
    res = await req;
    assert.ok(res.content.includes('hello search'));
    assert.ok(res.content.includes('message_id=om_search_1'));
    assert.ok(res.content.includes('[message_app_link=https://applink.feishu.cn/client/chat/open?openChatId=oc_test&position=4&extra=a%2Fb]'));
    assert.ok(res.content.includes('经本人授权返回'));
  } finally {
    await guard.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('guard server：按 message_id 读取完整消息，访客同样走出口审计', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lark-mget-'));
  const channel = new FakeChannel();
  const approvals = new ApprovalManager({
    channel,
    getOwnerId: () => 'ou_owner',
    timeoutMs: 1000,
  });
  let auditCalls = 0;
  const guard = await startGuardServer({
    approvals,
    config: { larkCli: fakeLarkCli(dir) },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    outboundAudit: async ({ content }) => {
      auditCalls += 1;
      return { decision: 'pass', content: `${content}（审计）`, passContent: content, masked: false, flagged: [], reason: '' };
    },
  });
  try {
    approvals.registerRun('owner-token', { role: 'owner', guest: {}, roundAllowed: new Set(), onPendingChange: () => {} });
    // 本人直接读取，不经过审计
    let res = await post(guard.url, '/feishu/message', { token: 'owner-token', messageId: 'om_search_1' });
    assert.equal(res.ok, true);
    assert.ok(res.content.includes('完整正文'));
    assert.ok(res.content.includes('话题结论'));
    assert.ok(res.content.includes('om_search_1'));
    assert.ok(res.content.includes('message_id：om_reply · [message_app_link=https://applink.feishu.cn/client/chat/open?openChatId=oc_test&position=456&extra=a%2Fb]'));
    assert.equal(auditCalls, 0);

    // 详情总长度限制落在回复的原链中间时，保留 ID 便于回查，不暴露残缺链接。
    res = await post(guard.url, '/feishu/message', { token: 'owner-token', messageId: 'om_long' });
    assert.match(res.content, /om_reply.*\n…（内容过长，已截断）/);
    assert.doesNotMatch(res.content, /message_app_link|https:/);

    // 访客需要审计
    approvals.registerRun('guest-token', guestRun());
    res = await post(guard.url, '/feishu/message', { token: 'guest-token', message_id: 'om_search_1' });
    assert.equal(res.ok, true);
    assert.ok(res.content.includes('完整正文'));
    assert.ok(res.content.includes('（审计）'));
    assert.equal(auditCalls, 1);

    // 缺少 messageId
    res = await post(guard.url, '/feishu/message', { token: 'owner-token' });
    assert.equal(res.ok, false);
    assert.match(res.error, /message/);
  } finally {
    await guard.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('guard server：出口审计异常时走本人授权，拒绝不返回原始消息', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lark-audit-err-'));
  const channel = new FakeChannel();
  const approvals = new ApprovalManager({
    channel,
    getOwnerId: () => 'ou_owner',
    timeoutMs: 1000,
  });
  const guard = await startGuardServer({
    approvals,
    config: { larkCli: fakeLarkCli(dir) },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    outboundAudit: async () => {
      throw new Error('audit boom');
    },
  });
  try {
    approvals.registerRun('guest-token', guestRun());
    const req = post(guard.url, '/feishu/messages', { token: 'guest-token', query: 'meta' });
    const msg = await channel.nextSend();
    assert.ok(msg.input.card.body.elements[0].content.includes('出口审计异常'));
    assert.equal(approvals.decide(approvalIdFromCard(msg.input.card), 'deny', 'ou_owner').ok, true);
    const res = await req;
    assert.equal(res.ok, true);
    assert.ok(res.content.includes('已过滤'));
    assert.ok(!res.content.includes('hello search'));
  } finally {
    await guard.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
