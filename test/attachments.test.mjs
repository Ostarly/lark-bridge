import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdirSync } from 'node:fs';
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
