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
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return undefined;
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
 * 从 Magpie 网关的 /v1/models 读取供应商价格目录（每 token 单价，USD 约定）。
 * 读不到返回 null，卡片会显示“暂不可用”，不影响主流程。
 */
async function fetchCatalog({ dshHome, provider, fetchImpl = fetch, log }) {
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
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(5000) });
    if (!res.ok) {
      log?.warn('获取模型单价失败', { url, status: res.status });
      return null;
    }
    const data = await res.json();
    const rates = new Map();
    for (const entry of data?.data ?? []) {
      const price = parseModelPricing(entry);
      if (price && typeof entry.id === 'string') rates.set(entry.id, Object.freeze(price));
    }
    if (!rates.size) return null;
    return (model) => rates.get(model) ?? rates.get(modelId(model)) ?? null;
  } catch (err) {
    log?.warn('获取模型单价异常', { error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

function modelId(model) {
  return String(model ?? '').trim().replace(/\[\d+[km]\]$/i, '');
}

export async function fetchModelPricing(options) {
  const lookup = await fetchCatalog(options);
  return lookup?.(options.model) ?? null;
}

/** 每个 profile/供应商独立缓存。刷新替换整个查价函数，已启动任务持有旧快照。 */
export function createPricingCatalog({ now = Date.now, ...options }) {
  let expires = 0;
  let lookup;
  let loading;
  return async function snapshot() {
    if (now() < expires) return lookup;
    loading ??= fetchCatalog(options).then((next) => {
      lookup = next ?? (() => null);
      expires = now() + (next ? 3_600_000 : 60_000);
      loading = undefined;
      return lookup;
    });
    return loading;
  };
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

/** 按本轮快照逐步计费。明细替代汇总，不叠加；缺价时不展示部分金额。 */
export function recordStepCost(state, { usage, modelUsage, model: actual, incomplete }) {
  if (incomplete) state.costUsd = null;
  const parts = Object.entries(modelUsage ?? {});
  if (!parts.length) parts.push([typeof actual === 'string' && actual ? actual : state.model, usage]);
  state.billingModels ??= new Set();
  for (const [model, tokens] of parts) {
    if (model) state.billingModels.add(model);
    const rate = state.priceForModel
      ? state.priceForModel(model)
      : modelId(model) === modelId(state.model) ? state.pricing : null;
    if (!rate || !tokens || state.costUsd === null) {
      state.costUsd = null;
      continue;
    }
    const total = (state.costUsd ?? 0) + computeCost(tokens, rate);
    state.costUsd = Number.isFinite(total) ? total : null;
  }
}

export function taskCostUsd(state) {
  if (state?.costUsd !== undefined) return state.costUsd;
  // 兼容没有逐步计费字段的旧状态。
  if (state?.priceForModel || !state?.pricing || !state.usageTotals) return null;
  const cost = computeCost(state.usageTotals, state.pricing);
  return Number.isFinite(cost) ? cost : null;
}

export function formatUsd(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '$0.000000';
  if (n < 0.000001) return '<$0.000001';
  return '$' + n.toFixed(6);
}
