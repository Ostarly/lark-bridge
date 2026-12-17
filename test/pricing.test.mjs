import assert from 'node:assert/strict';
import test from 'node:test';
import { computeCost, formatUsd, parseProviderConfig } from '../src/pricing.js';

test('parseProviderConfig 提取 baseURL 与 apiKeyEnv', () => {
  const yaml = `llm-pi-ai:
  providers:
    magpie:
      displayName: Magpie
      apiKeyEnv: MAGPIE_GATEWAY_KEY
      api: openai-completions
      baseURL: http://127.0.0.1:3425/v1
      models:
        - id: foo
    other:
      baseURL: http://x/v1
`;
  assert.deepEqual(parseProviderConfig(yaml, 'magpie'), {
    baseURL: 'http://127.0.0.1:3425/v1',
    apiKeyEnv: 'MAGPIE_GATEWAY_KEY',
  });
  assert.equal(parseProviderConfig(yaml, 'missing'), null);
});

test('computeCost 按互不重叠的 token 字段与单价计算', () => {
  const pricing = { prompt: 1e-7, completion: 6e-7, cacheRead: 3e-9, cacheWrite: 2e-7 };
  const cost = computeCost(
    { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 5000, cacheWriteTokens: 10 },
    pricing,
  );
  const expected = 1000 * 1e-7 + 100 * 6e-7 + 5000 * 3e-9 + 10 * 2e-7;
  assert.ok(Math.abs(cost - expected) < 1e-15);
});

test('formatUsd', () => {
  assert.equal(formatUsd(0), '$0.000000');
  assert.equal(formatUsd(0.0000004), '<$0.000001');
  assert.equal(formatUsd(0.000303), '$0.000303');
});
