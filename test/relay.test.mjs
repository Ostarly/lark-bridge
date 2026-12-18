import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  chunkRelayBody,
  ensureRelaySecret,
  hashRelayBody,
  makeRelayMessage,
  normalizeRelayBody,
  parseRelayMessage,
  signRelayMeta,
  validateRelayRequest,
} from '../src/relay.js';

const SECRET = 'ab'.repeat(32);
const BASE_META = {
  v: 1,
  type: 'request',
  token: 'a'.repeat(32),
  fromAppId: 'cli_bot1',
  fromBotName: 'bot1',
  requester: { openId: 'ou_owner', name: '本人' },
  chain: ['cli_bot1'],
  exp: Date.now() + 60_000,
};

test('relay：正文归一化、签名与验签', () => {
  const body = '帮我看  a   b\t\tc\n\n第二行';
  const made = makeRelayMessage(SECRET, BASE_META, body);
  assert.ok(made.text.endsWith(made.marker));
  assert.ok(!made.text.includes('⟦lb-relay:v1:'));
  assert.ok([...made.text].some((ch) => ch.codePointAt(0) === 0x200b));
  assert.ok(
    ![...made.text].some((ch) => ch.codePointAt(0) >= 0xe0000 && ch.codePointAt(0) <= 0xe007f),
  );

  const parsed = parseRelayMessage(SECRET, `${made.text}  `);
  assert.equal(parsed.meta.type, 'request');
  assert.equal(parsed.meta.token, BASE_META.token);
  assert.equal(parsed.body, normalizeRelayBody(body));
  assert.equal(parsed.body, '帮我看 a b c\n\n第二行');

  // 正文被改 → hash 不匹配
  assert.equal(parseRelayMessage(SECRET, made.text.replace('帮我看', '帮你看')), null);
  // 密钥不对
  assert.equal(parseRelayMessage('cd'.repeat(32), made.text), null);
  // marker 后还有正文 → 拒绝
  assert.equal(parseRelayMessage(SECRET, `${made.text}\nextra`), null);
  // marker 不在末尾 → 拒绝
  assert.equal(parseRelayMessage(SECRET, `${made.marker}\nbody`), null);
  // 没有 marker
  assert.equal(parseRelayMessage(SECRET, 'hello'), null);

  // 模拟接收端 SDK 的空格折叠/trim 后仍能验签
  const sdkNormalized = made.text.replace(/[ \t]{2,}/g, ' ').trim();
  assert.equal(parseRelayMessage(SECRET, sdkNormalized).meta.token, BASE_META.token);

  // 旧的可见 marker 仍可解析（升级过渡期）
  const fullMeta = { ...BASE_META, bodyHash: hashRelayBody(body) };
  const visible = `${body}\n\n⟦lb-relay:v1:${signRelayMeta(SECRET, fullMeta)}⟧`;
  assert.equal(parseRelayMessage(SECRET, visible).body, normalizeRelayBody(body));

  // 旧的 Unicode tag marker 仍可解析（升级过渡期）
  const legacyMarker = `${String.fromCodePoint(0xe0001)}${[...signRelayMeta(SECRET, fullMeta)]
    .map((ch) => String.fromCodePoint(0xe0000 + ch.codePointAt(0)))
    .join('')}`;
  assert.equal(parseRelayMessage(SECRET, `${body} ${legacyMarker}`).body, normalizeRelayBody(body));
});

test('relay：validateRelayRequest 形状/过期/链/深度/来源校验', () => {
  const valid = { ...BASE_META, bodyHash: 'x' };
  assert.deepEqual(validateRelayRequest(valid, { now: Date.now(), maxDepth: 2, selfAppId: 'cli_bot2' }), {
    ok: true,
  });
  assert.equal(validateRelayRequest({ ...valid, exp: Date.now() - 1 }, { maxDepth: 2 }).ok, false);
  assert.equal(validateRelayRequest({ ...valid, type: 'reply' }, { maxDepth: 2 }).ok, false);
  assert.equal(validateRelayRequest({ ...valid, token: 'short' }, { maxDepth: 2 }).ok, false);
  assert.equal(validateRelayRequest({ ...valid, chain: [] }, { maxDepth: 2 }).ok, false);
  assert.equal(
    validateRelayRequest({ ...valid, chain: ['cli_a', 'cli_b'], fromAppId: 'cli_b' }, { maxDepth: 1 }).ok,
    false,
  );
  assert.equal(
    validateRelayRequest(valid, { maxDepth: 2, selfAppId: 'cli_bot1' }).ok,
    false,
  );
  assert.equal(validateRelayRequest({ ...valid, fromAppId: 'cli_other' }, { maxDepth: 2 }).ok, false);
  assert.equal(validateRelayRequest({ ...valid, requester: null }, { maxDepth: 2 }).ok, false);
  assert.equal(validateRelayRequest({ ...valid, fromBotName: '' }, { maxDepth: 2 }).ok, false);
});

test('relay：chunkRelayBody 与 ensureRelaySecret', () => {
  const text = 'a'.repeat(1500) + '中文'.repeat(800);
  const chunks = chunkRelayBody(text, 1500);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk.length <= 1500));
  assert.equal(chunks.join(''), text);
  const emoji = '😀'.repeat(10);
  assert.equal(chunkRelayBody(emoji, 3).join(''), emoji);

  const dir = mkdtempSync(join(tmpdir(), 'lb-relay-'));
  try {
    const file = join(dir, 'relay.secret');
    const a = ensureRelaySecret(file, { log: { info() {} } });
    assert.equal(a.length, 64);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(ensureRelaySecret(file), a);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
