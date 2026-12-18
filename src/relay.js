import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const MARKER_RE = /\u27E6lb-relay:v1:([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\u27E7/g;
// 用不可见的零宽字符承载签名（飞书移动端会把 Unicode tag 字符渲染成乱码方块）。
// 8 个零宽字符构成 3-bit 编码表，每个 token 字符（ASCII）编码为 3 个零宽字符。
const ZW_ALPHABET = ['​', '‌', '‍', '⁠', '⁡', '⁢', '⁣', '⁤'];
const ZW_SET = new Set(ZW_ALPHABET);
// 旧版 Unicode tag 编码：保留解码，兼容升级过渡期里还在路上的消息。
const HIDDEN_SENTINEL = String.fromCodePoint(0xE0001);
const TAG_BASE = 0xE0000;
const TAG_MIN = 0xE0020;
const TAG_MAX = 0xE007E;

function encodeHiddenRelayToken(token) {
  let out = '';
  for (const ch of String(token)) {
    const cp = ch.codePointAt(0);
    if (cp < 0x20 || cp > 0x7e) throw new Error('relay token 含非 ASCII 字符');
    out += ZW_ALPHABET[(cp >> 6) & 7] + ZW_ALPHABET[(cp >> 3) & 7] + ZW_ALPHABET[cp & 7];
  }
  return out;
}

function decodeZeroWidthRelayToken(source) {
  const trimmed = source.replace(/\s+$/u, '');
  let index = trimmed.length;
  while (index > 0 && ZW_SET.has(trimmed[index - 1])) index -= 1;
  const encoded = trimmed.slice(index);
  if (!encoded || encoded.length % 3 !== 0) return null;
  let token = '';
  for (let i = 0; i < encoded.length; i += 3) {
    const cp =
      (ZW_ALPHABET.indexOf(encoded[i]) << 6) |
      (ZW_ALPHABET.indexOf(encoded[i + 1]) << 3) |
      ZW_ALPHABET.indexOf(encoded[i + 2]);
    if (cp < 0x20 || cp > 0x7e) return null;
    token += String.fromCharCode(cp);
  }
  return { token, index };
}

function decodeHiddenRelayToken(source) {
  const index = source.lastIndexOf(HIDDEN_SENTINEL);
  if (index === -1) return null;
  const tail = source.slice(index + HIDDEN_SENTINEL.length).replace(/\s+$/u, '');
  if (!tail) return null;
  let token = '';
  for (const ch of tail) {
    const cp = ch.codePointAt(0);
    if (cp < TAG_MIN || cp > TAG_MAX) return null;
    token += String.fromCodePoint(cp - TAG_BASE);
  }
  return { token, index };
}

/**
 * 接收端 SDK 会把消息正文里的连续空格/制表符折叠并 trim；签名前用同一规则归一化正文，
 * 避免飞书归一化后 hash 不一致。
 */
export function normalizeRelayBody(text) {
  return String(text ?? '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export function hashRelayBody(text) {
  return createHash('sha256').update(normalizeRelayBody(text)).digest('base64url');
}

export function canonicalJson(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export function signRelayMeta(secret, meta) {
  const body = Buffer.from(canonicalJson(meta), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyRelayMeta(secret, token) {
  if (typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  let given;
  try {
    given = Buffer.from(sig, 'base64url');
  } catch {
    return null;
  }
  const expected = createHmac('sha256', secret).update(body).digest();
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const meta = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return meta && typeof meta === 'object' ? meta : null;
  } catch {
    return null;
  }
}

/** 生成“正文 + 末尾不可见签名 marker”的飞书 text 消息。 */
export function makeRelayMessage(secret, meta, body) {
  const fullMeta = { ...meta, bodyHash: hashRelayBody(body) };
  const token = signRelayMeta(secret, fullMeta);
  const marker = encodeHiddenRelayToken(token);
  return { text: `${body} ${marker}`, marker, meta: fullMeta };
}

/** 解析并验签：返回 { meta, body } 或 null。body 是去除 marker 并做接收端归一化后的正文。 */
export function parseRelayMessage(secret, text) {
  const source = String(text ?? '');
  const hidden = decodeZeroWidthRelayToken(source) || decodeHiddenRelayToken(source);
  if (hidden) {
    const meta = verifyRelayMeta(secret, hidden.token);
    if (!meta) return null;
    const rawBody = source.slice(0, hidden.index);
    if (meta.bodyHash !== hashRelayBody(rawBody)) return null;
    return { meta, body: normalizeRelayBody(rawBody) };
  }

  // 兼容旧版可见 marker（升级过渡期/已有消息）。
  let last = null;
  MARKER_RE.lastIndex = 0;
  let match;
  while ((match = MARKER_RE.exec(source))) last = match;
  if (!last) return null;
  if (source.slice(last.index + last[0].length).trim()) return null;
  const meta = verifyRelayMeta(secret, `${last[1]}.${last[2]}`);
  if (!meta) return null;
  const rawBody = source.slice(0, last.index);
  if (meta.bodyHash !== hashRelayBody(rawBody)) return null;
  return { meta, body: normalizeRelayBody(rawBody) };
}

export function validateRelayRequest(meta, { now = Date.now(), maxDepth = 2, selfAppId } = {}) {
  if (!meta || meta.v !== 1 || meta.type !== 'request') return { ok: false, reason: 'invalid type' };
  if (typeof meta.token !== 'string' || meta.token.length < 16) {
    return { ok: false, reason: 'invalid token' };
  }
  if (typeof meta.exp !== 'number' || meta.exp <= now) return { ok: false, reason: 'expired' };
  if (
    !Array.isArray(meta.chain) ||
    meta.chain.length === 0 ||
    meta.chain.some((id) => typeof id !== 'string' || !id)
  ) {
    return { ok: false, reason: 'invalid chain' };
  }
  if (meta.chain.length > maxDepth) return { ok: false, reason: 'depth exceeded' };
  if (selfAppId && meta.chain.includes(selfAppId)) return { ok: false, reason: 'cycle' };
  if (typeof meta.fromAppId !== 'string' || meta.fromAppId !== meta.chain[meta.chain.length - 1]) {
    return { ok: false, reason: 'invalid sender' };
  }
  if (!meta.requester || typeof meta.requester.openId !== 'string' || !meta.requester.openId) {
    return { ok: false, reason: 'invalid requester' };
  }
  if (typeof meta.fromBotName !== 'string' || !meta.fromBotName) {
    return { ok: false, reason: 'invalid bot name' };
  }
  return { ok: true };
}

/** 把正文按 JS 字符长度切块（避免飞书 text 3500 字符自动分片把 marker 拆开）。 */
export function chunkRelayBody(text, maxLen = 1500) {
  const source = String(text ?? '');
  if (!source) return [''];
  const out = [];
  let i = 0;
  while (i < source.length) {
    let end = Math.min(i + maxLen, source.length);
    if (
      end < source.length &&
      /[\uD800-\uDBFF]/.test(source[end - 1] ?? '') &&
      /[\uDC00-\uDFFF]/.test(source[end] ?? '')
    ) {
      end -= 1;
    }
    if (end <= i) end = Math.min(i + maxLen, source.length);
    out.push(source.slice(i, end));
    i = end;
  }
  return out;
}

export function ensureRelaySecret(file, { log } = {}) {
  try {
    if (existsSync(file)) {
      const existing = readFileSync(file, 'utf8').trim();
      if (existing) return existing;
    }
  } catch {
    // 继续尝试生成/写入。
  }
  mkdirSync(dirname(file), { recursive: true });
  const secret = randomBytes(32).toString('hex');
  writeFileSync(file, `${secret}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  log?.info?.('已生成 relay 共享密钥', { file });
  return secret;
}
