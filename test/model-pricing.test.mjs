import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as prices from '../src/pricing.js';
import { createClaudeTranslator } from '../src/claude.js';
import { applyDshEvent, createRunState, renderCard } from '../src/card.js';
import { buildTaskResult } from '../src/tasks/result.js';
import { createBridge } from '../src/bridge.js';

const rates = {
  'gateway/a': { prompt: 1e-6, completion: 2e-6, cacheRead: 0, cacheWrite: 1e-6 },
  'gateway/b': { prompt: 3e-6, completion: 4e-6, cacheRead: 1e-6, cacheWrite: 5e-6 },
};
const lookup = (model) => rates[model] ?? null;

function translateResult(modelUsage) {
  const state = createRunState({ model: 'gateway/a', pricing: rates['gateway/a'] });
  state.priceForModel = lookup;
  const events = createClaudeTranslator()({
    type: 'result', result: 'OK', total_cost_usd: 999,
    usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 50, cache_creation_input_tokens: 10 },
    modelUsage,
  });
  for (const event of events) applyDshEvent(state, event);
  return { card: JSON.stringify(renderCard(state)), result: buildTaskResult({ state }) };
}

test('按模型明细和缓存读写汇总，不重复计入总量或 CLI 费用', () => {
  const { card, result } = translateResult({
    'gateway/a': { inputTokens: 500, outputTokens: 250 },
    'gateway/b': { inputTokens: 500, outputTokens: 250, cacheReadInputTokens: 50, cacheCreationInputTokens: 10 },
  });
  assert.equal(result.usage.tokens.inputTokens, 1000);
  assert.equal(result.usage.tokens.cacheWriteTokens, 10);
  assert.equal(prices.formatUsd(result.usage.costUsd), '$0.003600');
  assert.match(card, /本次预估费用：\$0\.003600/);
  assert.ok(card.includes('gateway/a') && card.includes('gateway/b'));
});

test('部分模型无法查价时总费用不可用，不借用主模型价格', () => {
  const { card, result } = translateResult({
    'gateway/a': { inputTokens: 500, outputTokens: 250 },
    unknown: { inputTokens: 500, outputTokens: 250, cacheReadInputTokens: 50, cacheCreationInputTokens: 10 },
  });
  assert.equal(result.usage.costUsd, null);
  assert.match(card, /暂不可用/);
});

test('供应商目录并发合并、上下文后缀、小时刷新及快照隔离', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-price-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'settings.yaml'), 'providers:\n  local:\n    baseURL: https://mock.invalid/v1\n');
  let clock = 0;
  let calls = 0;
  const snapshot = prices.createPricingCatalog({ dshHome: dir, provider: 'local', now: () => clock,
    fetchImpl: async (url) => {
      assert.equal(url, 'https://mock.invalid/v1/models');
      calls++;
      if (calls === 3) throw Error('offline');
      return { ok: true, json: async () => ({ data: [
        { id: 'gateway/a', pricing: { prompt: calls, completion: '2' } },
        { id: 'gateway/b', pricing: { prompt: 3, completion: '4' } },
        { id: 'invalid', pricing: { prompt: null, completion: 5 } },
      ] }) };
    },
  });
  const [first, same] = await Promise.all([snapshot(), snapshot()]);
  assert.equal(calls, 1);
  assert.equal(first('gateway/a[1m]').prompt, 1);
  assert.equal(same('gateway/b').prompt, 3);
  assert.equal(same('a'), null);
  assert.equal(same('invalid'), null);
  clock = 3599999;
  assert.equal((await snapshot())('gateway/a').prompt, 1);
  clock++;
  assert.equal((await snapshot())('gateway/a').prompt, 2);
  assert.equal(first('gateway/a').prompt, 1);
  clock *= 2;
  assert.equal((await snapshot())('gateway/a'), null);
  clock += 60000;
  assert.equal((await snapshot())('gateway/a').prompt, 4);
});

test('同一会话使用模型按钮切换，执行参数与费用同时切换', async (t) => {
  const handlers = {};
  const saved = {};
  const cards = [];
  const requests = [];
  const channel = {
    on(h) { Object.assign(handlers, h); }, async updateCard() {},
    async stream(_, input) {
      await input.card.producer({ messageId: 'm', async update(card) {
        if (!card.config.streaming_mode) cards.push(JSON.stringify(card));
      } });
    },
  };
  const bridge = createBridge({
    channel, config: { ownerOpenId: 'owner', workspace: tmpdir() },
    approvals: { registerRun() {}, finishRun() {} },
    store: { get: (key) => saved[key], patch: (key, patch) => { saved[key] = { ...saved[key], ...patch }; } },
    pricing: rates['gateway/a'], pricingSnapshot: async () => lookup,
    agent: { type: 'claude', label: 'local', modelLabel: 'gateway/a',
      listModels: () => Object.keys(rates).map((model) => ({ model })),
      runTask({ model, onEvent }) {
        requests.push(model);
        onEvent({ type: 'status', phase: 'step_end', usage: { inputTokens: 1000, outputTokens: 500 } });
        return { done: Promise.resolve({ code: 0 }) };
      },
    },
  });
  await bridge.init();
  t.after(() => bridge.shutdown());
  for (const model of Object.keys(rates)) {
    await handlers.cardAction({ chatId: 'oc_local', operator: { openId: 'owner' },
      action: { value: { cmd: 'lark_dsh_model', scope: 'oc_local', model } } });
    handlers.message({ chatType: 'p2p', chatId: 'oc_local', senderId: 'owner', content: 'x', resources: [] });
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(requests, ['gateway/a', 'gateway/b']);
  assert.deepEqual(cards.map((card) => card.match(/\$[\d.]+/)[0]), ['$0.002000', '$0.005000']);
  assert.ok(cards[1].includes('gateway/b'));
});


test('usage 与 modelUsage 不一致时以 modelUsage 计费，两者都缺失才显示暂不可用', () => {
  for (const extra of [{}, { usage: {} }]) {
    const state = createRunState({ model: 'gateway/a', pricing: rates['gateway/a'] });
    state.priceForModel = lookup;
    for (const event of createClaudeTranslator()({ type: 'result', result: 'OK', ...extra })) {
      applyDshEvent(state, event);
    }
    assert.equal(buildTaskResult({ state }).usage.costUsd, null);
    assert.match(JSON.stringify(renderCard(state)), /暂不可用/);
  }
  // 当前 Claude Code 会返回两套不完全相等的 token 统计；以按模型明细为准。
  const state = createRunState({ model: 'gateway/a', pricing: rates['gateway/a'] });
  state.priceForModel = lookup;
  for (const event of createClaudeTranslator()({
    type: 'result', result: 'OK',
    usage: { input_tokens: 200, output_tokens: 50 },
    modelUsage: { 'gateway/b': { inputTokens: 100, outputTokens: 20 } },
  })) {
    applyDshEvent(state, event);
  }
  assert.equal(buildTaskResult({ state }).usage.tokens.inputTokens, 100);
  assert.equal(buildTaskResult({ state }).usage.tokens.outputTokens, 20);
  assert.equal(prices.formatUsd(buildTaskResult({ state }).usage.costUsd), '$0.000380');
  assert.match(JSON.stringify(renderCard(state)), /\$0\.000380/);
});

test('仅有明细或仅有实际模型和汇总用量时按实际模型计费', () => {
  for (const extra of [{ modelUsage: { 'gateway/b': { inputTokens: 1000 } } }, { usage: { input_tokens: 1000 } }]) {
    const state = createRunState({ model: 'gateway/a', pricing: rates['gateway/a'] });
    state.priceForModel = lookup;
    const translate = createClaudeTranslator();
    for (const raw of [{ type: 'system', subtype: 'init', model: 'gateway/b' }, { type: 'result', ...extra }]) {
      for (const event of translate(raw)) applyDshEvent(state, event);
    }
    assert.equal(buildTaskResult({ state }).usage.tokens.inputTokens, 1000);
    assert.equal(prices.formatUsd(buildTaskResult({ state }).usage.costUsd), '$0.003000');
  }
});


test('跨会话并行：切换模型与刷新目录不会改写在途任务，反序结束仍保持原快照', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-concurrent-price-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'settings.yaml'), 'providers:\n  local:\n    baseURL: https://mock.invalid/v1\n');
  let now = 0;
  let fetches = 0;
  const pricingSnapshot = prices.createPricingCatalog({ dshHome: dir, provider: 'local', now: () => now,
    fetchImpl: async () => {
      const version = ++fetches;
      return { ok: true, json: async () => ({ data: Object.entries(rates).map(([id, rate]) => ({
        id, pricing: { prompt: rate.prompt * version, completion: rate.completion * version },
      })) }) };
    },
  });
  const handlers = {};
  const sessions = new Map();
  const pending = [];
  const cards = [];
  const bridge = createBridge({
    config: { ownerOpenId: 'owner', workspace: dir }, pricingSnapshot,
    approvals: { registerRun() {}, finishRun() {} },
    store: { get: (key) => sessions.get(key), patch: (key, patch) => sessions.set(key, patch), clearSession() {} },
    channel: {
      on(h) { Object.assign(handlers, h); }, async updateCard() {},
      async stream(chat, input) {
        await input.card.producer({ messageId: chat, async update(card) {
          if (!card.config.streaming_mode) cards.push([chat, JSON.stringify(card)]);
        } });
      },
    },
    agent: { type: 'claude', label: 'mock', model: 'gateway/a', modelLabel: 'gateway/a',
      listModels: () => Object.keys(rates).map((model) => ({ model })),
      runTask({ model, onEvent }) {
        const done = new Promise((resolve) => pending.push({ model, finish() {
          const translate = createClaudeTranslator();
          const raw = { type: 'result', usage: { input_tokens: 1000, output_tokens: 500 }, result: 'ok' };
          for (const event of translate(raw)) onEvent(event);
          resolve({ code: 0 });
        } }));
        return { done, stop() {} };
      },
    },
  });
  await bridge.init();
  t.after(() => bridge.shutdown());
  async function select(chatId, model) {
    const response = await handlers.cardAction({ chatId, operator: { openId: 'owner' },
      action: { value: { cmd: 'lark_dsh_model', scope: `${chatId}:cron:local`, model } } });
    assert.equal(response.toast.type, 'success');
  }
  const run = (chatId) => bridge.runCronPrompt({ chatId, jobId: 'local', prompt: 'local' });
  const drain = () => new Promise((resolve) => setImmediate(resolve));
  await select('oc_one', 'gateway/a');
  const first = run('oc_one');
  await drain();
  await select('oc_one', 'gateway/b');
  await select('oc_two', 'gateway/b');
  now += 3_600_000;
  const second = run('oc_two');
  await drain();
  assert.deepEqual(pending.map((p) => p.model), ['gateway/a', 'gateway/b']);
  pending[1].finish();
  assert.equal(prices.formatUsd((await second).usage.costUsd), '$0.010000');
  pending[0].finish();
  assert.equal(prices.formatUsd((await first).usage.costUsd), '$0.002000');
  const next = run('oc_one');
  await drain();
  assert.equal(pending[2].model, 'gateway/b');
  pending[2].finish();
  assert.equal(prices.formatUsd((await next).usage.costUsd), '$0.010000');
  assert.equal(fetches, 2);
  assert.deepEqual(cards.map(([chat, card]) => [chat, card.match(/gateway\/[ab]/)[0], card.match(/\$[\d.]+/)[0]]), [
    ['oc_two', 'gateway/b', '$0.010000'], ['oc_one', 'gateway/a', '$0.002000'], ['oc_one', 'gateway/b', '$0.010000'],
  ]);
});

test('DSH 多步累计与同用量的 Claude 汇总一致', () => {
  const state = createRunState({ model: 'gateway/a', pricing: lookup('gateway/a') });
  state.priceForModel = lookup;
  for (let i = 0; i < 2; i++) {
    applyDshEvent(state, { type: 'status', phase: 'step_end', usage: {
      inputTokens: 500, outputTokens: 250, cacheReadTokens: 25, cacheWriteTokens: 5,
    } });
  }
  const { result } = translateResult(undefined);
  assert.equal(result.usage.costUsd, buildTaskResult({ state }).usage.costUsd);
  assert.equal(prices.formatUsd(result.usage.costUsd), '$0.002010');
});
