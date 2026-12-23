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
  assert.ok(JSON.stringify(scoped.card.data).includes('模型已切换'));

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

test('本群默认模型：覆盖全局默认，新话题与访客继承，单会话覆盖优先', async (t) => {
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

  // 全局默认 b
  await handlers.cardAction({
    chatId: 'oc_dm',
    operator: { openId: 'owner' },
    action: { value: { cmd: 'lark_dsh_model', model: 'gateway/b', global: true } },
  });

  // 群 ab 设本群默认 a
  const setGroup = await handlers.cardAction({
    chatId: 'oc_group_a',
    operator: { openId: 'owner' },
    action: {
      value: {
        cmd: 'lark_dsh_model',
        model: 'gateway/a',
        group: true,
        scope: 'oc_group_a:om_root',
      },
    },
  });
  assert.equal(setGroup.toast.type, 'success');
  assert.equal(saved['__group__:oc_group_a'].model, 'gateway/a');
  assert.ok(JSON.stringify(setGroup.card.data).includes('本群默认'));

  // 群 a 新话题（owner）继承本群默认 a
  handlers.message({
    messageId: 'om_g1',
    chatType: 'group',
    chatId: 'oc_group_a',
    senderId: 'owner',
    senderName: '本人',
    content: '群默认测试',
    resources: [],
  });
  await waitFor(() => requests.length === 1);
  assert.equal(requests[0], 'gateway/a');

  // 群 a 访客也继承本群默认 a
  handlers.message({
    messageId: 'om_g2',
    chatType: 'group',
    chatId: 'oc_group_a',
    senderId: 'ou_guest',
    senderName: '访客',
    content: '访客提问',
    resources: [],
  });
  await waitFor(() => requests.length === 2);
  assert.equal(requests[1], 'gateway/a');

  // 群 b 仍跟随全局默认 b
  handlers.message({
    messageId: 'om_g3',
    chatType: 'group',
    chatId: 'oc_group_b',
    senderId: 'owner',
    senderName: '本人',
    content: '其它群',
    resources: [],
  });
  await waitFor(() => requests.length === 3);
  assert.equal(requests[2], 'gateway/b');

  // 群 a 单会话覆盖 b，优先于本群默认
  const scoped = await handlers.cardAction({
    chatId: 'oc_group_a',
    operator: { openId: 'owner' },
    action: {
      value: {
        cmd: 'lark_dsh_model',
        target: 'session',
        model: 'gateway/b',
        scope: 'oc_group_a:om_root',
      },
    },
  });
  assert.equal(scoped.toast.type, 'success');
  assert.ok(JSON.stringify(scoped.card.data).includes('模型已切换'));

  handlers.message({
    messageId: 'om_g4',
    chatType: 'group',
    chatId: 'oc_group_a',
    rootId: 'om_root',
    senderId: 'owner',
    senderName: '本人',
    content: '同话题覆盖',
    resources: [],
  });
  await waitFor(() => requests.length === 4);
  assert.equal(requests[3], 'gateway/b');
});


test('模型设置：先选范围再选模型，设默认不隐式覆盖会话，且可恢复跟随默认', async (t) => {
  const handlers = {};
  const saved = {};
  const requests = [];
  const cards = [];
  const channel = {
    on(h) {
      Object.assign(handlers, h);
    },
    async send(_chatId, payload) {
      if (payload.card) cards.push(payload.card);
      return { messageId: 'card' };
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
      supportsModelSwitch: true,
      modelLabel: 'gateway/a',
      listModels: () => ['gateway/a', 'gateway/b', 'gateway/c'].map((model) => ({ model })),
      runTask({ model }) {
        requests.push(model);
        return { done: Promise.resolve({ code: 0 }) };
      },
    },
  });
  await bridge.init();
  t.after(() => bridge.shutdown());
  const click = (value, chatId = 'oc_group') =>
    handlers.cardAction({
      chatId,
      messageId: 'card',
      operator: { openId: 'owner' },
      action: { value },
    });
  const sendTopic = async (messageId, content, rootId = messageId) => {
    const before = requests.length;
    handlers.message({
      chatType: 'group',
      chatId: 'oc_group',
      messageId,
      rootId,
      senderId: 'owner',
      senderName: '本人',
      content,
      resources: [],
    });
    await waitFor(() => requests.length > before);
  };

  // 菜单卡片先展示设置范围
  handlers.message({
    chatType: 'group',
    chatId: 'oc_group',
    messageId: 'om_menu',
    senderId: 'owner',
    senderName: '本人',
    content: '/model',
    resources: [],
  });
  await waitFor(() => cards.length === 1);
  const menuJson = JSON.stringify(cards[0]);
  assert.ok(menuJson.includes('选择当前会话模型'));
  assert.ok(menuJson.includes('设置本群默认'));
  assert.ok(menuJson.includes('设置全局默认'));

  // 选择本群默认 -> 选择模型 -> 只写本群默认，不写当前话题覆盖
  const pick = await click({ cmd: 'lark_dsh_model_pick', target: 'group', scope: 'oc_group:om_menu' });
  assert.equal(pick.toast.type, 'info');
  assert.ok(JSON.stringify(pick.card.data).includes('gateway/b'));
  const setGroup = await click({
    cmd: 'lark_dsh_model',
    target: 'group',
    model: 'gateway/b',
    scope: 'oc_group:om_menu',
  });
  assert.equal(setGroup.toast.type, 'success');
  assert.equal(saved['__group__:oc_group'].model, 'gateway/b');
  assert.equal(saved['oc_group:om_menu'], undefined);

  // 话题 A 未覆盖时跟随本群默认
  requests.length = 0;
  await sendTopic('om_a', 'topic a');
  assert.equal(requests[0], 'gateway/b');

  // 这个话题单独选 gateway/c
  await click({
    cmd: 'lark_dsh_model',
    target: 'session',
    model: 'gateway/c',
    scope: 'oc_group:om_a',
  });
  assert.equal(saved['oc_group:om_a'].model, 'gateway/c');

  // 本群默认改成 gateway/a：已单独覆盖的话题 A 保持 c，新话题跟随 a
  await click({
    cmd: 'lark_dsh_model',
    target: 'group',
    model: 'gateway/a',
    scope: 'oc_group:om_menu',
  });
  requests.length = 0;
  await sendTopic('om_a', 'same topic', 'om_a');
  await sendTopic('om_b', 'new topic');
  assert.deepEqual(requests, ['gateway/c', 'gateway/a']);

  // 恢复话题会话跟随默认
  const resetSession = await click({
    cmd: 'lark_dsh_model_reset',
    target: 'session',
    scope: 'oc_group:om_a',
  });
  assert.equal(resetSession.toast.type, 'success');
  assert.equal(saved['oc_group:om_a'].model, null);
  requests.length = 0;
  await sendTopic('om_a', 'after reset', 'om_a');
  assert.equal(requests[0], 'gateway/a');

  // 恢复本群默认跟随全局
  const resetGroup = await click({
    cmd: 'lark_dsh_model_reset',
    target: 'group',
    scope: 'oc_group:om_menu',
  });
  assert.equal(resetGroup.toast.type, 'success');
  assert.equal(saved['__group__:oc_group'].model, null);
});
