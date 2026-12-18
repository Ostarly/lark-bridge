import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runJsonlProcess } from './agent-process.js';
import { findExecutable, shellQuote } from './agent-utils.js';
import { parseModelPricing } from './pricing.js';

const BIN_DIR = fileURLToPath(new URL('../bin', import.meta.url));
const HOOK_SCRIPT = join(BIN_DIR, 'lark-bridge-hook');
const MCP_SERVER = join(BIN_DIR, 'lark-bridge-mcp');
const MCP_ENV_VARS = [
  'LARK_DSH_GUARD_ROLE',
  'LARK_DSH_GUARD_URL',
  'LARK_DSH_GUARD_TOKEN',
  'LARK_BRIDGE_CWD',
  'LARK_BRIDGE_RUN_URL',
  'LARK_BRIDGE_RUN_TOKEN',
  'LARK_BRIDGE_BIN',
  'LARK_BRIDGE_PROFILE',
  'LARK_BRIDGE_AGENT',
];

const TOP_LEVEL_KEYS = new Set([
  'model_provider',
  'model',
  'model_reasoning_effort',
  'model_reasoning_summary',
  'model_verbosity',
  'model_catalog_json',
  'personality',
  'openai_base_url',
  'chatgpt_base_url',
  'forced_login_method',
  'service_tier',
]);

function readText(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** 从用户 config.toml 提取模型/provider 相关配置（保留 provider 内的凭据，但绝不写日志）。 */
export function extractCodexConfig(text) {
  const lines = String(text ?? '').split('\n');
  const top = [];
  const sections = [];
  let current = { header: null, lines: [] };
  for (const line of lines) {
    const m = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (m) {
      if (current.header) sections.push(current);
      else top.push(...current.lines);
      current = { header: m[1], lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.header) sections.push(current);
  else top.push(...current.lines);

  const selectedTop = top.filter((line) => {
    const m = /^\s*([A-Za-z0-9_.-]+)\s*=/.exec(line);
    return m && TOP_LEVEL_KEYS.has(m[1]);
  });
  const providerLine = selectedTop.find((line) => /^\s*model_provider\s*=/.test(line)) || '';
  const providerMatch = /^\s*model_provider\s*=\s*["']([^"']+)["']/.exec(providerLine);
  const provider = providerMatch ? providerMatch[1] : null;
  const providerSections = provider
    ? sections.filter(
        (section) =>
          section.header === `model_providers.${provider}` ||
          section.header.startsWith(`model_providers.${provider}.`),
      )
    : [];
  return { top: selectedTop, provider, providerSections };
}

function usageFrom(evt) {
  const usage = evt?.usage ?? {};
  const totalInput = Number(usage.input_tokens) || 0;
  const cached = Number(usage.cached_input_tokens) || 0;
  return {
    inputTokens: Math.max(0, totalInput - cached),
    outputTokens: Number(usage.output_tokens) || 0,
    cacheReadTokens: cached,
    cacheWriteTokens: Number(usage.cache_write_input_tokens) || 0,
    reasoningTokens: Number(usage.reasoning_output_tokens) || 0,
  };
}

function valueToText(value) {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** 把 Codex exec --json 事件转换为桥的通用事件。 */
export function createCodexTranslator() {
  let sessionId = null;
  let lastMessage = '';
  const startedCallIds = new Set();
  return function translate(evt) {
    const out = [];
    if (!evt || typeof evt !== 'object') return out;
    if (evt.type === 'thread.started') {
      if (evt.thread_id) {
        sessionId = evt.thread_id;
        out.push({ type: 'session', sessionId });
      }
      return out;
    }
    if (evt.type === 'turn.started') {
      out.push({ type: 'status', phase: 'turn_start' });
      return out;
    }
    if (evt.type === 'item.started' || evt.type === 'item.completed') {
      const item = evt.item || {};
      const completed = evt.type === 'item.completed';
      if (item.type === 'agent_message') {
        if (completed && typeof item.text === 'string') {
          lastMessage = item.text;
          out.push({ type: 'text', text: item.text });
        }
        return out;
      }
      if (item.type === 'error' || item.type === 'reasoning') return out;
      const id = item.id || `item_${item.type}`;
      if (item.type === 'command_execution') {
        if (!startedCallIds.has(id)) {
          startedCallIds.add(id);
          out.push({
            type: 'tool_call',
            callId: id,
            tool: 'Bash',
            input: { command: item.command || '' },
          });
        }
        if (completed) {
          const failed =
            item.status === 'failed' ||
            item.status === 'error' ||
            (typeof item.exit_code === 'number' && item.exit_code !== 0);
          out.push({
            type: 'tool_result',
            callId: id,
            status: failed ? 'error' : 'completed',
            result: failed ? undefined : valueToText(item.aggregated_output),
            error: failed
              ? valueToText(item.aggregated_output) || `Bash 退出码 ${item.exit_code ?? '未知'}`
              : undefined,
          });
        }
        return out;
      }
      if (item.type === 'mcp_tool_call') {
        const tool = item.tool || item.name || 'mcp_tool';
        const server = item.server || item.server_name || '';
        const label = server ? `mcp:${server}/${tool}` : tool;
        if (!startedCallIds.has(id)) {
          startedCallIds.add(id);
          out.push({
            type: 'tool_call',
            callId: id,
            tool: label,
            input: item.arguments ?? item.input ?? {},
          });
        }
        if (completed) {
          const err = item.error || (item.is_error ? item.result : undefined);
          out.push({
            type: 'tool_result',
            callId: id,
            status: err ? 'error' : 'completed',
            result: err ? undefined : valueToText(item.result),
            error: err ? valueToText(err) : undefined,
          });
        }
        return out;
      }
      if (item.type === 'file_change') {
        if (!startedCallIds.has(id)) {
          startedCallIds.add(id);
          out.push({
            type: 'tool_call',
            callId: id,
            tool: 'apply_patch',
            input: item.changes ?? item,
          });
        }
        if (completed) {
          out.push({
            type: 'tool_result',
            callId: id,
            status: item.status === 'failed' ? 'error' : 'completed',
            result: item.status === 'failed' ? undefined : valueToText(item.changes),
            error: item.status === 'failed' ? 'apply_patch 失败' : undefined,
          });
        }
        return out;
      }
      if (item.type === 'web_search') {
        if (!startedCallIds.has(id)) {
          startedCallIds.add(id);
          out.push({
            type: 'tool_call',
            callId: id,
            tool: 'web_search',
            input: { query: item.query || '' },
          });
        }
        if (completed) {
          out.push({
            type: 'tool_result',
            callId: id,
            status: 'completed',
            result: valueToText(item.results ?? item.result ?? ''),
          });
        }
        return out;
      }
      return out;
    }
    if (evt.type === 'turn.completed') {
      out.push({ type: 'status', phase: 'step_end', usage: usageFrom(evt) });
      out.push({
        type: 'final',
        sessionId,
        text: lastMessage,
        reason: { kind: 'completed' },
      });
      return out;
    }
    if (evt.type === 'turn.failed') {
      const message =
        evt.error?.message || evt.message || (typeof evt.error === 'string' ? evt.error : '') || 'Codex 运行失败';
      out.push({ type: 'final', sessionId, text: lastMessage, reason: { kind: 'error', error: { message } } });
      return out;
    }
    if (evt.type === 'error') {
      const message = evt.message || evt.error?.message || 'Codex 运行失败';
      out.push({ type: 'final', sessionId, text: lastMessage, reason: { kind: 'error', error: { message } } });
    }
    return out;
  };
}

function parseTomlScalar(raw) {
  const value = String(raw ?? '').trim().replace(/\s+#.*$/, '');
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  return value;
}

function sectionValue(lines, key) {
  const re = new RegExp(`^\\s*${key}\\s*=\\s*(.+)$`);
  for (const line of lines) {
    const m = re.exec(line);
    if (m) return parseTomlScalar(m[1]);
  }
  return undefined;
}

/** 复用 Codex 用户配置里的 provider 设置，从 /v1/models 读取该模型的单价（只返回价格，不打印 key）。 */
export async function fetchCodexModelPricing({
  codexHome,
  provider,
  model,
  log,
  fetchImpl = fetch,
} = {}) {
  try {
    const text = readText(join(codexHome, 'config.toml'));
    const extracted = extractCodexConfig(text);
    const providerName = provider || extracted.provider;
    if (!providerName) return null;
    const primary = extracted.providerSections.find(
      (section) => section.header === `model_providers.${providerName}`,
    );
    if (!primary) return null;
    const baseURL = sectionValue(primary.lines, 'base_url');
    if (!baseURL) return null;
    let token = sectionValue(primary.lines, 'experimental_bearer_token');
    if (!token) {
      const envKey = sectionValue(primary.lines, 'env_key');
      if (envKey) token = process.env[envKey];
    }
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    const url = `${String(baseURL).replace(/\/+$/, '')}/models`;
    const signal =
      typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(12000) : undefined;
    const res = await fetchImpl(url, { headers, signal });
    if (!res.ok) {
      log?.warn('获取 Codex 模型单价失败', { model, status: res.status });
      return null;
    }
    const data = await res.json();
    const entry = (data?.data ?? []).find((item) => item?.id === model);
    const pricing = parseModelPricing(entry);
    if (!pricing) {
      log?.warn('Codex 模型未返回单价', { model });
      return null;
    }
    return pricing;
  } catch (err) {
    log?.warn('获取 Codex 模型单价异常', {
      model,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export function prepareCodexAgent({ config, stateDir }) {
  const ownerHome =
    config.codex?.home || process.env.CODEX_HOME || join(homedir(), '.codex');
  const userConfig = readText(join(ownerHome, 'config.toml'));
  const extracted = extractCodexConfig(userConfig);
  const configuredModel = config.codex?.model;
  const topModelLine = extracted.top.find((line) => /^\s*model\s*=/.test(line)) || '';
  const topModelMatch = /^\s*model\s*=\s*["']([^"']+)["']/.exec(topModelLine);
  const model = configuredModel || topModelMatch?.[1] || 'default';
  const executable = findExecutable({
    configured: config.codex?.executable,
    name: 'codex',
    envNames: ['CODEX_BIN', 'CODEX_CLI_PATH'],
    candidates: [
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
      join(homedir(), '.local', 'bin', 'codex'),
    ],
  });

  const guestCwd = join(stateDir, 'guest-cwd');
  const guestHome = join(stateDir, 'codex-guest');
  mkdirSync(guestCwd, { recursive: true });
  mkdirSync(guestHome, { recursive: true });
  chmodSync(guestHome, 0o700);

  const userAuth = join(ownerHome, 'auth.json');
  const guestAuth = join(guestHome, 'auth.json');
  if (!existsSync(guestAuth) && existsSync(userAuth)) {
    try {
      symlinkSync(userAuth, guestAuth);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }

  const hookCommand = `${shellQuote(process.execPath)} ${shellQuote(HOOK_SCRIPT)}`;
  const hooks = {
    hooks: {
      PreToolUse: [
        {
          matcher: '*',
          hooks: [{ type: 'command', command: hookCommand, timeout: 300 }],
        },
      ],
    },
  };
  const hooksPath = join(guestHome, 'hooks.json');
  writeFileSync(hooksPath, `${JSON.stringify(hooks, null, 2)}\n`, { mode: 0o600 });
  chmodSync(hooksPath, 0o600);

  const generatedTop = extracted.top.filter((line) => {
    if (configuredModel && /^\s*model\s*=/.test(line)) return false;
    return true;
  });
  if (configuredModel) generatedTop.push(`model = ${JSON.stringify(configuredModel)}`);
  const lines = ['# generated by lark-bridge for guest Codex runs — do not edit by hand', ...generatedTop];
  for (const section of extracted.providerSections) {
    lines.push('', `[${section.header}]`, ...section.lines.filter((line) => line.trim() !== ''));
  }
  lines.push(
    '',
    '[mcp_servers.lark_bridge]',
    `command = ${JSON.stringify(process.execPath)}`,
    `args = [${JSON.stringify(MCP_SERVER)}]`,
    `env_vars = [${MCP_ENV_VARS.map((name) => JSON.stringify(name)).join(', ')}]`,
    'default_tools_approval_mode = "approve"',
    'tool_timeout_sec = 600',
    'startup_timeout_sec = 30',
    '',
  );
  const guestConfigPath = join(guestHome, 'config.toml');
  writeFileSync(guestConfigPath, `${lines.join('\n')}`, { mode: 0o600 });
  chmodSync(guestConfigPath, 0o600);

  const mcpArgs = [
    '-c',
    `mcp_servers.lark_bridge.command=${JSON.stringify(process.execPath)}`,
    '-c',
    `mcp_servers.lark_bridge.args=[${JSON.stringify(MCP_SERVER)}]`,
    '-c',
    `mcp_servers.lark_bridge.env_vars=[${MCP_ENV_VARS.map((name) => JSON.stringify(name)).join(', ')}]`,
    '-c',
    'mcp_servers.lark_bridge.default_tools_approval_mode="approve"',
    '-c',
    'mcp_servers.lark_bridge.tool_timeout_sec=600',
  ];

  function runTask(opts) {
    const { task, cwd, sessionId, role, guard, runEnv, pathPrepend, onEvent, onStderr, log } = opts;
    const guest = role === 'guest';
    const args = ['exec'];
    if (sessionId) args.push('resume');
    if (guest) {
      args.push(
        '--json',
        '--skip-git-repo-check',
        '--dangerously-bypass-hook-trust',
        '--sandbox',
        'read-only',
        '-c',
        'approval_policy="never"',
      );
    } else {
      args.push('--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox');
      args.push(...mcpArgs);
      if (configuredModel) args.push('-m', configuredModel);
    }
    if (sessionId) args.push(sessionId);
    args.push('-');

    const env = { ...process.env };
    env.LARK_BRIDGE_AGENT = 'codex';
    env.CODEX_HOME = guest ? guestHome : ownerHome;
    if (guard) {
      env.LARK_DSH_GUARD_ROLE = guard.role;
      env.LARK_DSH_GUARD_URL = guard.url;
      env.LARK_DSH_GUARD_TOKEN = guard.token;
    }
    if (runEnv && typeof runEnv === 'object') Object.assign(env, runEnv);
    if (pathPrepend) env.PATH = env.PATH ? `${pathPrepend}:${env.PATH}` : pathPrepend;

    const translate = createCodexTranslator();
    return runJsonlProcess({
      executable,
      args,
      cwd,
      env,
      task,
      onEvent: (raw) => {
        for (const evt of translate(raw)) onEvent?.(evt);
      },
      onStderr,
      log,
      label: 'codex',
    });
  }

  return {
    type: 'codex',
    label: 'Codex',
    provider: 'codex',
    model,
    modelLabel: model,
    ownerPermissionLabel: 'danger-full-access（本人全量）',
    guestCwd,
    cmdHint: executable,
    executable,
    ownerHome,
    codexProvider: extracted.provider || null,
    runTask,
  };
}
