import assert from 'node:assert/strict';
import test from 'node:test';
import { ApprovalManager } from '../src/approvals.js';
import { startGuardServer } from '../src/guard-server.js';

class FakeChannel {
  constructor() {
    this.sent = [];
  }
  send(to, input, opts) {
    this.sent.push({ to, input, opts });
    return Promise.resolve({ messageId: `m${this.sent.length}` });
  }
  updateCard() {
    return Promise.resolve();
  }
}

async function post(base, path, body) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

test('guard /relay/ask 与 /peers：传给当前 run 的处理函数，访客拒绝', async () => {
  const channel = new FakeChannel();
  const approvals = new ApprovalManager({
    channel,
    getOwnerId: () => 'ou_owner',
    timeoutMs: 500,
  });
  const guard = await startGuardServer({
    approvals,
    config: { larkCli: '/bin/true' },
    channel,
    log: { info() {}, warn() {}, error() {}, debug() {} },
  });
  try {
    const calls = [];
    approvals.registerRun('owner-token', {
      role: 'owner',
      relayAsk: async (asks, timeoutSec) => {
        calls.push({ asks, timeoutSec });
        return {
          ok: true,
          results: asks.map((ask) => ({ peer: ask.peer, ok: true, answer: `答:${ask.message}` })),
        };
      },
      listPeers: async () => [{ name: 'bot2', openId: 'ou_bot2' }],
    });
    approvals.registerRun('guest-token', {
      role: 'guest',
      relayAsk: async () => ({ ok: true, results: [] }),
      listPeers: async () => [],
    });

    const peers = await post(guard.url, '/peers', { token: 'owner-token' });
    assert.equal(peers.ok, true);
    assert.deepEqual(peers.peers, [{ name: 'bot2', openId: 'ou_bot2' }]);

    const asks = [{ peer: 'bot2', message: '验证' }];
    const res = await post(guard.url, '/relay/ask', {
      token: 'owner-token',
      asks,
      timeoutSec: 30,
    });
    assert.equal(res.ok, true);
    assert.equal(res.results[0].answer, '答:验证');
    assert.deepEqual(calls, [{ asks, timeoutSec: 30 }]);

    const guestPeers = await post(guard.url, '/peers', { token: 'guest-token' });
    assert.equal(guestPeers.ok, false);
    assert.ok(guestPeers.error.includes('仅本人'));
    const guestAsk = await post(guard.url, '/relay/ask', { token: 'guest-token', asks });
    assert.equal(guestAsk.ok, false);
    assert.ok(guestAsk.error.includes('仅本人'));

    // 未注册 relayAsk 的 run（例如测试/旧 run）返回结构化错误而不是崩
    approvals.registerRun('owner-no-handler', { role: 'owner' });
    const noHandler = await post(guard.url, '/relay/ask', { token: 'owner-no-handler', asks });
    assert.equal(noHandler.ok, false);
    assert.ok(noHandler.error.includes('不支持'));
  } finally {
    await guard.close();
  }
});
