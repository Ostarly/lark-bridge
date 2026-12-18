import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * 从 DSH 的 settings.yaml 里取指定模型供应商的 baseURL / apiKeyEnv。
 * 只识别 llm-pi-ai.providers.<provider> 下的简单标量字段。
 */
export function parseProviderConfig(settingsText, provider) {
  const lines = String(settingsText ?? '').split('\n');
  let start = -1;
  let indent = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^(\s*)([A-Za-z0-9_.-]+):\s*(?:#.*)?$/);
    if (!m || m[2] !== provider) continue;
    const before = lines.slice(Math.max(0, i - 4), i).join('\n');
    if (!/^\s*providers:\s*$/m.test(before)) continue;
    start = i;
    indent = m[1].length;
    break;
  }
  if (start < 0) return null;
  const out = {};
  for (let j = start + 1; j < lines.length; j += 1) {
    const raw = lines[j];
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const ind = raw.length - raw.trimStart().length;
    if (ind <= indent) break;
    const m = raw.trim().match(/^(baseURL|apiKeyEnv):\s*(.+?)\s*(?:#.*)?$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  if (!out.baseURL) return null;
  return { baseURL: out.baseURL, apiKeyEnv: out.apiKeyEnv };
}

function envValue(envText, name) {
  if (!envText || !name) return undefined;
  for (const raw of envText.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m || m[1] !== name) continue;
    return m[2].trim().replace(/^["']|["']$/g, '');
  }
  return undefined;
}

function toPrice(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export function parseModelPricing(entry) {
  const p = entry?.pricing;
  if (!p) return null;
  const prompt = toPrice(p.prompt);
  const completion = toPrice(p.completion);
  if (prompt === undefined || completion === undefined) return null;
  const cacheRead = toPrice(p.input_cache_read ?? p.cache_read) ?? 0;
  const cacheWrite = toPrice(p.input_cache_write ?? p.cache_write) ?? prompt;
  return { currency: 'USD', prompt, completion, cacheRead, cacheWrite };
}

/**
 * 从 Magpie 网关的 /v1/models 读取当前模型的 pricing（每 token 单价，USD 约定）。
 * 读不到返回 null，卡片会显示“暂不可用”，不影响主流程。
 */
export async function fetchModelPricing({ dshHome, provider, model, fetchImpl = fetch, log }) {
  try {
    // DSH 启动后会把 dsh-home/settings.yaml 导入并改名为 .imported；这里兼容两种位置。
    const settingsCandidates = [
      join(dshHome, 'settings.yaml'),
      join(dshHome, 'settings.yaml.imported'),
      join(homedir(), '.dsh', 'settings.yaml'),
    ];
    let settingsText;
    for (const candidate of settingsCandidates) {
      try {
        settingsText = readFileSync(candidate, 'utf8');
        break;
      } catch {
        // try next candidate
      }
    }
    if (!settingsText) {
      log?.warn('未找到 DSH settings.yaml，无法获取单价', { dshHome });
      return null;
    }
    const cfg = parseProviderConfig(settingsText, provider);
    if (!cfg?.baseURL) {
      log?.warn('未找到模型供应商配置，无法获取单价', { provider });
      return null;
    }
    let apiKey = cfg.apiKeyEnv ? process.env[cfg.apiKeyEnv] : undefined;
    if (!apiKey && cfg.apiKeyEnv) {
      for (const envPath of [join(dshHome, '.env'), join(homedir(), '.dsh', '.env')]) {
        try {
          const value = envValue(readFileSync(envPath, 'utf8'), cfg.apiKeyEnv);
          if (value) {
            apiKey = value;
            break;
          }
        } catch {
          // 没有 .env 时忽略，部分网关不需要 key。
        }
      }
    }
    const url = cfg.baseURL.replace(/\/+$/, '') + '/models';
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const res = await fetchImpl(url, { headers });
    if (!res.ok) {
      log?.warn('获取模型单价失败', { url, status: res.status });
      return null;
    }
    const data = await res.json();
    const entry = (data?.data ?? []).find((m) => m?.id === model);
    const pricing = parseModelPricing(entry);
    if (!pricing) {
      if (!entry?.pricing) log?.warn('模型未返回单价', { model });
      else log?.warn('模型单价字段不完整', { model, pricingKeys: Object.keys(entry.pricing) });
      return null;
    }
    return pricing;
  } catch (err) {
    log?.warn('获取模型单价异常', { error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/** 累计用量（DSH 的 inputTokens 是不含缓存的输入，token 字段互不重叠）。 */
export function computeCost(usage, pricing) {
  if (!usage || !pricing) return 0;
  const input = Number(usage.inputTokens) || 0;
  const output = Number(usage.outputTokens) || 0;
  const cacheRead = Number(usage.cacheReadTokens) || 0;
  const cacheWrite = Number(usage.cacheWriteTokens) || 0;
  return (
    input * pricing.prompt +
    output * pricing.completion +
    cacheRead * pricing.cacheRead +
    cacheWrite * (pricing.cacheWrite ?? pricing.prompt)
  );
}

export function formatUsd(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '$0.000000';
  if (n < 0.000001) return '<$0.000001';
  return '$' + n.toFixed(6);
}
