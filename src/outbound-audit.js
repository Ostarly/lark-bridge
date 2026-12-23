import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { errorMessage } from './log.js';

const MASK_PATTERNS = [
  {
    re: /\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    replace: '[已脱敏-密钥]',
  },
  {
    re: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
    replace: '$1[已脱敏]',
  },
  {
    re: /((?:密码|口令|password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|密钥|验证码)\s*[:=：]\s*)([^\s，。；;]{4,})/gi,
    replace: '$1[已脱敏]',
  },
  {
    re: /\b\d{17}[\dXx]\b/g,
    replace: '[已脱敏-证件号]',
  },
  {
    re: /\b1[3-9]\d{9}\b/g,
    replace: '[已脱敏-手机号]',
  },
  {
    re: /\b\d{16,19}\b/g,
    replace: '[已脱敏-卡号]',
  },
];

/** 确定性脱敏：密钥、凭据、证件号、手机号、银行卡号。 */
export function maskSensitiveText(text) {
  let out = String(text ?? '');
  let count = 0;
  for (const pattern of MASK_PATTERNS) {
    out = out.replace(pattern.re, (...args) => {
      count += 1;
      const groups = args.slice(0, -2);
      return pattern.replace.replace(/\$(\d)/g, (_, n) => groups[Number(n)] ?? '');
    });
  }
  return { text: out, count };
}

const MAX_AUDIT_CHARS = 30_000;

/** 搜索结果按行拆分；其它内容（如单条完整消息）整体作为一项，保留全部正文不被丢弃。 */
function parseItems(content) {
  const raw = String(content ?? '');
  const lines = raw
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim());
  if (lines.length > 0 && lines.every((line) => /^-\s*\[/.test(line))) {
    return { items: lines };
  }
  const text = raw.trim();
  return { items: text ? [text] : [] };
}

function readAuditConfig(override) {
  if (override && typeof override === 'object') {
    return {
      base: String(override.base || '').replace(/\/+$/, ''),
      authToken: override.authToken,
      apiKey: override.apiKey,
      model: override.model || 'claude-haiku-4-5-20251001',
    };
  }
  let env = {};
  try {
    const settings = JSON.parse(readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf8'));
    if (settings && typeof settings.env === 'object' && settings.env) env = settings.env;
  } catch {
    env = {};
  }
  const base = String(env.ANTHROPIC_BASE_URL || process.env.ANTHROPIC_BASE_URL || '').replace(/\/+$/, '');
  const authToken = env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_AUTH_TOKEN;
  const apiKey = env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY;
  const model =
    env.ANTHROPIC_SMALL_FAST_MODEL ||
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL ||
    process.env.ANTHROPIC_SMALL_FAST_MODEL ||
    'claude-haiku-4-5-20251001';
  return { base, authToken, apiKey, model };
}

function extractJsonObject(text) {
  const raw = String(text ?? '').trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function callAuditModel({
  requestText,
  query,
  items,
  fetchImpl,
  config,
  timeoutMs = 15_000,
}) {
  const cfg = readAuditConfig(config);
  if (!cfg.base || (!cfg.authToken && !cfg.apiKey)) {
    return { ok: false, error: '审计模型未配置' };
  }
  const lines = items.map((item, index) => `[${index}] ${item}`).join('\n');
  if (lines.length > MAX_AUDIT_CHARS) {
    return { ok: false, error: '待审计内容过长，无法完整审计' };
  }
  const payload = {
    model: cfg.model,
    max_tokens: 1200,
    temperature: 0,
    system:
      '你是企业飞书消息的出口审计器。只输出 JSON，不要输出解释或 Markdown。' +
      '判断每条搜索结果是否包含与当前访客任务无关的敏感信息：人事薪资、合同、财务、法务、账号凭据、身份证/银行卡/手机号、私人聊天、绩效晋升等。',
    messages: [
      {
        role: 'user',
        content: [
          `访客当前任务：${String(requestText ?? '').slice(0, 2000)}`,
          `搜索词：${String(query ?? '').slice(0, 200)}`,
          '待审计结果（每行前缀 [序号]）：',
          lines,
          '',
          '输出 JSON：{"items":[{"index":0,"decision":"pass"|"ask","reason":"简短原因"}]}',
          '规则：与任务相关且无敏感信息 → pass；含与任务无关的敏感信息、或你不确定是否适合给访客看 → ask。',
        ].join('\n'),
      },
    ],
  };
  const headers = { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' };
  if (cfg.authToken) headers.authorization = `Bearer ${cfg.authToken}`;
  if (cfg.apiKey) headers['x-api-key'] = cfg.apiKey;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(`${cfg.base}/v1/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, error: `审计接口 HTTP ${res.status}` };
    const data = await res.json();
    const text = Array.isArray(data?.content)
      ? data.content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n')
      : '';
    const parsed = extractJsonObject(text);
    if (!parsed || !Array.isArray(parsed.items)) {
      return { ok: false, error: '审计输出格式异常' };
    }
    const byIndex = new Map();
    for (const entry of parsed.items) {
      if (entry && Number.isInteger(entry.index)) {
        byIndex.set(entry.index, {
          decision: entry.decision === 'pass' ? 'pass' : 'ask',
          reason: typeof entry.reason === 'string' ? entry.reason.slice(0, 200) : '',
        });
      }
    }
    if (byIndex.size !== items.length || items.some((_, index) => !byIndex.has(index))) {
      return { ok: false, error: '审计结果条目不完整' };
    }
    return { ok: true, items: byIndex };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 飞书消息（搜索结果或完整消息）的出口审计。
 * 返回 { decision: 'pass'|'ask', content, passContent, masked, flagged, reason }。
 * 返回的 content 一定是经过脱敏且完整送审的版本；审计失败、内容过长或不确定时一律 decision='ask'（fail closed）。
 */
export async function auditSearchResults({
  content,
  requestText = '',
  query = '',
  log,
  fetchImpl = fetch,
  auditConfig,
}) {
  const parsed = parseItems(content);
  if (parsed.items.length === 0) {
    return {
      decision: 'pass',
      content: String(content ?? ''),
      passContent: String(content ?? ''),
      masked: false,
      flagged: [],
      reason: '',
    };
  }
  let maskedCount = 0;
  const maskedItems = parsed.items.map((item) => {
    const masked = maskSensitiveText(item);
    maskedCount += masked.count;
    return masked.text;
  });
  const maskedContent = maskedItems.join('\n');
  const audit = await callAuditModel({
    requestText,
    query,
    items: maskedItems,
    fetchImpl,
    config: auditConfig,
  });
  if (!audit.ok) {
    log?.warn('消息搜索出口审计失败，转本人授权', { error: audit.error });
    return {
      decision: 'ask',
      content: maskedContent,
      passContent: '',
      masked: maskedCount > 0,
      flagged: [],
      reason: `出口审计不可用：${audit.error}`,
    };
  }
  const flagged = [];
  const passLines = [];
  maskedItems.forEach((item, index) => {
    const verdict = audit.items.get(index);
    if (verdict?.decision === 'pass') {
      passLines.push(item);
    } else {
      flagged.push({
        index,
        reason: verdict?.reason || '可能含敏感信息',
        preview: item.slice(0, 160),
      });
    }
  });
  return {
    decision: flagged.length > 0 ? 'ask' : 'pass',
    content: maskedContent,
    passContent: passLines.join('\n'),
    masked: maskedCount > 0,
    flagged,
    reason: flagged.length > 0 ? flagged.map((f) => f.reason).filter(Boolean).slice(0, 3).join('；') : '',
  };
}
