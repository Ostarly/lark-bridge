import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ApprovalManager } from '../src/approvals.js';
import { startGuardServer } from '../src/guard-server.js';
import { appendNotice, listRecentNotices } from '../src/notices.js';

test('notices：按聊天保存、新→旧返回、条数上限与 7 天过期', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-notices-'));
  try {
    const now = 1_800_000_000_000;
    for (let i = 1; i <= 25; i += 1) {
      appendNotice(dir, {
        chatId: 'oc_a',
        jobId: 'daily',
        jobName: '每日通报',
        text: `第 ${i} 条`,
        sentAt: now - (25 - i) * 1000,
      });
    }
    appendNotice(dir, { chatId: 'oc_b', jobId: 'x', jobName: '其它群', text: '别的群', sentAt: now });

    const latest = listRecentNotices(dir, 'oc_a', { now, limit: 3 });
    assert.deepEqual(latest.map((n) => n.text), ['第 25 条', '第 24 条', '第 23 条']);
    assert.equal(listRecentNotices(dir, 'oc_a', { now, limit: 99 }).length, 3);
    assert.equal(listRecentNotices(dir, 'oc_b', { now })[0].text, '别的群');

    // 写入第 26 条后仍只保留最近 20 条
    appendNotice(dir, { chatId: 'oc_a', jobId: 'daily', jobName: '每日通报', text: '第 26 条', sentAt: now });
    const all = listRecentNotices(dir, 'oc_a', { now, limit: 3 });
    assert.equal(all[0].text, '第 26 条');

    // 8 天后全部过期
    const later = now + 8 * 24 * 60 * 60 * 1000;
    assert.deepEqual(listRecentNotices(dir, 'oc_a', { now: later }), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('guard /notices：只返回当前聊天最近的通报', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-notices-'));
  const now = Date.now();
  const approvals = new ApprovalManager({
    channel: { send: async () => ({ messageId: 'm' }), updateCard: async () => {} },
    getOwnerId: () => 'ou_owner',
  });
  approvals.registerRun('guest-token', {
    role: 'guest',
    chatId: 'oc_a',
    guest: { openId: 'ou_guest', name: '访客' },
    roundAllowed: new Set(),
    onPendingChange: () => {},
  });
  appendNotice(dir, { chatId: 'oc_a', jobId: 'daily', jobName: '每日通报', text: '通报正文', sentAt: now });
  appendNotice(dir, { chatId: 'oc_b', jobId: 'daily', jobName: '每日通报', text: '别的群', sentAt: now });
  const guard = await startGuardServer({
    approvals,
    config: {},
    stateDir: dir,
    log: { info() {}, warn() {}, error() {}, debug() {} },
  });
  try {
    const res = await fetch(`${guard.url}/notices`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'guest-token', limit: 3 }),
    }).then((r) => r.json());
    assert.equal(res.ok, true);
    assert.equal(res.notices.length, 1);
    assert.equal(res.notices[0].text, '通报正文');
  } finally {
    await guard.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('notices：超长正文截断', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-notices-'));
  try {
    appendNotice(dir, {
      chatId: 'oc_a',
      jobId: 'j',
      jobName: '任务',
      text: 'x'.repeat(20_000),
      sentAt: 1000,
    });
    const [n] = listRecentNotices(dir, 'oc_a', { now: 1000 });
    assert.equal(n.text.length, 12_001);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
