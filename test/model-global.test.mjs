import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { createBridge } from '../src/bridge.js';

async function waitFor(check, timeoutMs = 2000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('全局默认模型：设为全局后新会话与访客继承，单会话覆盖仍优先', async (t) => {
  const handlers = {};
  const saved = {};
  const requests = [];
  const channel = {
    on(h) {
      Object.assign(handlers, h);
    },
    async updateCard() {},
    async getChatInfo() {
      return { name: '测试群' };
    },
    async stream(_, input) {
      await input.card.producer({ messageId: 'm', async update() {} });
    },
  };
  const bridge = createBridge({
    channel,
    config: { ownerOpenId: 'owner', workspace: tmpdir(), guest: { openAllGroups: true } },
    approvals: { registerRun() {}, finishRun() {} },
    access: { isGroupEnabled: () => true },
    store: {
      get: (key) => saved[key],
      patch: (key, patch) => {
        saved[key] = { ...saved[key], ...patch };
      },
    },
    agent: {
      type: 'claude',
      label: 'local',
      modelLabel: 'gateway/a',
      listModels: () => ['gateway/a', 'gateway/b'].map((model) => ({ model })),
      runTask({ model }) {
        requests.push(model);
        return { done: Promise.resolve({ code: 0 }) };
      },
    },
  });
  await bridge.init();
  t.after(() => bridge.shutdown());

  const setGlobal = await handlers.cardAction({
    chatId: 'oc_new',
    operator: { openId: 'owner' },
    action: { value: { cmd: 'lark_dsh_model', model: 'gateway/b', global: true } },
  });
  assert.equal(setGlobal.toast.type, 'success');
  assert.equal(saved.__global__.model, 'gateway/b');
  assert.ok(JSON.stringify(setGlobal.card.data).includes('全局默认'));

  handlers.message({
    messageId: 'om-1',
    chatType: 'p2p',
    chatId: 'oc_new',
    senderId: 'owner',
    senderName: '本人',
    content: '新会话',
    resources: [],
  });
  await waitFor(() => requests.length === 1);
  assert.equal(requests[0], 'gateway/b');

  const scoped = await handlers.cardAction({
    chatId: 'oc_new',
    operator: { openId: 'owner' },
    action: { value: { cmd: 'lark_dsh_model', scope: 'oc_new', model: 'gateway/a' } },
  });
  assert.equal(scoped.toast.type, 'success');
  assert.equal(saved.oc_new.model, 'gateway/a');
  assert.ok(JSON.stringify(scoped.card.data).includes('设为全局默认'));

  handlers.message({
    messageId: 'om-2',
    chatType: 'p2p',
    chatId: 'oc_new',
    senderId: 'owner',
    senderName: '本人',
    content: '已有覆盖的会话',
    resources: [],
  });
  await waitFor(() => requests.length === 2);
  assert.equal(requests[1], 'gateway/a');

  handlers.message({
    messageId: 'om-3',
    chatType: 'group',
    chatId: 'oc_group',
    senderId: 'ou_guest',
    senderName: '访客',
    content: '访客提问',
    resources: [],
  });
  await waitFor(() => requests.length === 3);
  assert.equal(requests[2], 'gateway/b');
});
