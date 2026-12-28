import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBridge } from '../src/bridge.js';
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

async function post(base, path, body) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

test('guard /attachment：本人可发图片/文件与说明，访客被拒，错误路径不发送', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-att-'));
  const channel = new FakeChannel();
  const approvals = new ApprovalManager({
    channel,
    getOwnerId: () => 'ou_owner',
    timeoutMs: 2000,
  });
  const guard = await startGuardServer({
    approvals,
    config: { larkCli: '/bin/true', attachments: { maxOutboundMb: 50, maxPerMessage: 10 } },
    channel,
    log: { info() {}, warn() {}, error() {}, debug() {} },
  });
  try {
    const image = join(dir, 'chart.png');
    const file = join(dir, 'report.txt');
    writeFileSync(image, 'img');
    writeFileSync(file, 'report');
    const ownerRun = {
      role: 'owner',
      chatId: 'oc_test',
      chatType: 'p2p',
      sendOpts: { replyTo: 'om_trigger', replyInThread: true },
      cwd: dir,
      scope: 'oc_test',
      guest: {},
      roundAllowed: new Set(),
      onPendingChange: () => {},
    };
    approvals.registerRun('owner-token', ownerRun);
    approvals.registerRun('guest-token', {
      role: 'guest',
      chatId: 'oc_test',
      cwd: dir,
      scope: 'oc_test',
      guest: { openId: 'ou_g', name: '访客' },
      roundAllowed: new Set(),
      onPendingChange: () => {},
    });

    const r = await post(guard.url, '/attachment', {
      token: 'owner-token',
      images: [image],
      files: [file],
      caption: '说明',
    });
    assert.equal(r.ok, true);
    assert.equal(r.sent.length, 3);
    assert.deepEqual(channel.sent.map((x) => x.input), [
      { text: '说明' },
      { image: { source: image } },
      { file: { source: file, fileName: 'report.txt' } },
    ]);
    assert.deepEqual(channel.sent[0].opts, ownerRun.sendOpts);

    const before = channel.sent.length;
    const guest = await post(guard.url, '/attachment', {
      token: 'guest-token',
      files: [file],
    });
    assert.equal(guest.ok, false);
    assert.equal(guest.error, '仅本人可以发送附件');
    assert.equal(channel.sent.length, before);

    const missing = await post(guard.url, '/attachment', {
      token: 'owner-token',
      files: [join(dir, 'missing.txt')],
      caption: '不应发送',
    });
    assert.equal(missing.ok, false);
    assert.ok(missing.errors.join('；').includes('不存在'));
    assert.equal(channel.sent.length, before);

    const bad = await post(guard.url, '/attachment', { token: 'nope', files: [file] });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, '无效的会话授权');

    const tooMany = await post(guard.url, '/attachment', {
      token: 'owner-token',
      files: Array.from({ length: 11 }, (_, i) => join(dir, `f${i}.txt`)),
    });
    assert.equal(tooMany.ok, false);
    assert.ok(tooMany.error.includes('最多发送 10 个'));
  } finally {
    await guard.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const content of ['把Demo｜统计优化需求发出来', '帮我分析一下今天的数据']) {
  test(`本人直接发起的任务可在原话题多次发送附件：${content}`, { timeout: 5000 }, (t) => checkDirectSend(t, content));
}

async function checkDirectSend(t, content) {
  const dir = mkdtempSync(join(tmpdir(), 'lb-att-owner-'));
  const file = join(dir, 'report.md');
  const image = join(dir, 'chart.png');
  writeFileSync(file, 'existing');
  writeFileSync(image, 'chart');
  const channel = new FakeChannel();
  const handlers = {};
  channel.on = (h) => Object.assign(handlers, h);
  channel.getChatInfo = async () => ({ name: '测试群' });
  channel.stream = async (_, input) => input.card.producer({ messageId: 'card', async update() {} });
  const approvals = new ApprovalManager({ channel, getOwnerId: () => 'owner', timeoutMs: 1500 });
  const config = { ownerOpenId: 'owner', workspace: dir, notify: { groupOnFinish: 'off' } };
  const guard = await startGuardServer({ approvals, channel, config });
  let pending;
  const bridge = createBridge({
    config, approvals, channel, guardUrl: guard.url,
    store: { get() {}, patch() {} },
    agent: {
      type: 'claude', label: 'mock', modelLabel: 'default',
      runTask({ guard: run }) {
        const send = (args) => post(run.url, '/attachment', { token: run.token, ...args });
        pending = Promise.all([
          send({ files: [file], images: [image] }),
          send({ files: [file], chatId: 'oc_other', replyTo: 'om_other' }),
        ]);
        return { done: pending.then(() => ({ code: 0 })) };
      },
    },
  });
  t.after(async () => {
    await bridge.shutdown();
    await guard.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await bridge.init();
  await handlers.message({
    senderId: 'owner', chatType: 'group', chatId: 'oc_group', messageId: 'om_request',
    content, resources: [],
  });
  await channel.nextSend();
  assert.deepEqual((await pending).map((r) => r.ok), [true, true]);
  assert.deepEqual(channel.sent.map(({ input }) => input.file?.source ?? input.image?.source).sort(), [file, file, image].sort());
  for (const msg of channel.sent) {
    assert.equal(msg.to, 'oc_group');
    assert.deepEqual(msg.opts, { replyTo: 'om_request', replyInThread: true });
  }
}

test('guard /attachment：定时任务、协作、来源缺失或话题不符时不能继承本人直发权限', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-att-confirm-'));
  const file = join(dir, 'report.zip');
  writeFileSync(file, 'zip');
  const channel = new FakeChannel();
  const approvals = new ApprovalManager({ channel, getOwnerId: () => 'owner', timeoutMs: 1500 });
  const guard = await startGuardServer({ approvals, channel, config: {} });
  t.after(async () => {
    await guard.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const text = '把 report.zip 发给我';
  const owner = {
    role: 'owner', chatType: 'group', chatId: 'oc_group', cwd: dir,
    sendOpts: { replyTo: 'om_request', replyInThread: true }, requestText: text,
    guest: {}, roundAllowed: new Set(),
  };
  for (const [i, overrides] of [
    {},
    { scope: 'cron:report', sendOpts: {} },
    { relayChain: ['peer'], requester: { openId: 'owner' } },
    { directOwnerMessageId: 'om_other' },
    { directOwnerMessageId: 'om_request', sendOpts: { replyTo: 'om_request', replyInThread: false } },
    { directOwnerMessageId: 'om_request', roundDenied: true },
    { directOwnerMessageId: 'om_request', role: 'guest' },
  ].entries()) {
    const token = `task-${i}`;
    approvals.registerRun(token, { ...owner, ...overrides });
    const req = post(guard.url, '/attachment', { token, files: [file], caption: text, directOwnerMessageId: 'om_request' });
    if (!overrides.role && !overrides.roundDenied) {
      const msg = await channel.nextSend();
      assert.ok(msg.input.card, JSON.stringify(overrides));
      approvals.decide(approvalIdFromCard(msg.input.card), 'deny', 'owner');
    }
    assert.equal((await req).ok, false);
  }
  assert.equal(channel.sent.length, 5);
  assert.ok(channel.sent.every((m) => m.input.card));
});

test('guard /attachment：非本人直接发起的群任务经本轮允许后不再弹卡', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-att-'));
  const channel = new FakeChannel();
  const approvals = new ApprovalManager({
    channel,
    getOwnerId: () => 'ou_owner',
    timeoutMs: 2000,
  });
  const guard = await startGuardServer({
    approvals,
    config: { larkCli: '/bin/true', attachments: { maxOutboundMb: 50, maxPerMessage: 10 } },
    channel,
    log: { info() {}, warn() {}, error() {}, debug() {} },
  });
  try {
    const file = join(dir, 'group-report.txt');
    writeFileSync(file, 'report');
    approvals.registerRun('group-token', {
      role: 'owner',
      chatId: 'oc_group',
      chatType: 'group',
      groupName: '测试群',
      sendOpts: { replyInThread: true },
      cwd: dir,
      scope: 'oc_group',
      guest: { openId: 'ou_owner', name: '本人' },
      roundAllowed: new Set(),
      onPendingChange: () => {},
    });

    const first = post(guard.url, '/attachment', {
      token: 'group-token',
      files: [file],
      caption: '群文件说明',
    });
    const cardMsg = await channel.nextSend();
    const content = cardMsg.input.card.body.elements[0].content;
    assert.ok(content.includes('发起人'));
    assert.ok(content.includes('在群内发送文件'));
    assert.ok(content.includes('group-report.txt'));
    assert.equal(channel.sent.length, 1);
    const id = approvalIdFromCard(cardMsg.input.card);
    assert.ok(id);
    assert.equal(approvals.decide(id, 'round', 'ou_owner').ok, true);
    const firstRes = await first;
    assert.equal(firstRes.ok, true);
    assert.equal(firstRes.sent.length, 2);
    assert.equal(channel.sent.length, 3);

    const second = await post(guard.url, '/attachment', {
      token: 'group-token',
      files: [file],
    });
    assert.equal(second.ok, true);
    assert.equal(second.sent.length, 1);
    assert.equal(channel.sent.length, 4);
  } finally {
    await guard.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('guard：访客读取本次 run 自己的附件自动放行，其它文件仍需授权', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-att-'));
  const attDir = join(dir, 'attachments');
  const otherDir = join(dir, 'other');
  mkdirSync(attDir);
  mkdirSync(otherDir);
  const own = join(attDir, 'mine.txt');
  const other = join(otherDir, 'owner.txt');
  writeFileSync(own, 'mine');
  writeFileSync(other, 'owner');
  const channel = new FakeChannel();
  const approvals = new ApprovalManager({
    channel,
    getOwnerId: () => 'ou_owner',
    timeoutMs: 2000,
  });
  const guard = await startGuardServer({
    approvals,
    config: { larkCli: '/bin/true' },
    channel,
    log: { info() {}, warn() {}, error() {}, debug() {} },
  });
  try {
    approvals.registerRun('guest-token', {
      role: 'guest',
      chatId: 'oc_test',
      chatType: 'group',
      cwd: dir,
      scope: 'oc_test',
      attachmentDir: attDir,
      guest: { openId: 'ou_g', name: '访客' },
      roundAllowed: new Set(),
      onPendingChange: () => {},
    });
    const before = channel.sent.length;
    const ownRes = await post(guard.url, '/guard', {
      token: 'guest-token',
      tool: 'read',
      input: { path: own },
    });
    assert.equal(ownRes.decision, 'allow');
    assert.equal(channel.sent.length, before);

    const globRes = await post(guard.url, '/guard', {
      token: 'guest-token',
      tool: 'glob',
      input: { pattern: '*', path: attDir },
    });
    assert.equal(globRes.decision, 'allow');

    const req = post(guard.url, '/guard', {
      token: 'guest-token',
      tool: 'read',
      input: { path: other },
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
