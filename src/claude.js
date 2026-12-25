import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runJsonlProcess } from './agent-process.js';
import { findExecutable, shellQuote } from './agent-utils.js';

const BIN_DIR = fileURLToPath(new URL('../bin', import.meta.url));
const HOOK_SCRIPT = join(BIN_DIR, 'lark-bridge-hook');
const MCP_SERVER = join(BIN_DIR, 'lark-bridge-mcp');
const GUEST_TOOLS = 'Read,Glob,Grep,WebSearch,WebFetch,TodoWrite,Skill';

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function extractTextContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          if (typeof item.text === 'string') return item.text;
          if (typeof item.content === 'string') return item.content;
          return JSON.stringify(item);
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object') return JSON.stringify(content);
  return '';
}

function usageFrom(usage = {}) {
  return {
    inputTokens: Number(usage.input_tokens ?? usage.inputTokens) || 0,
    outputTokens: Number(usage.output_tokens ?? usage.outputTokens) || 0,
    cacheReadTokens: Number(usage.cache_read_input_tokens ?? usage.cacheReadInputTokens) || 0,
    cacheWriteTokens: Number(usage.cache_creation_input_tokens ?? usage.cacheCreationInputTokens) || 0,
    reasoningTokens: 0,
  };
}

/** 把 Claude Code stream-json 事件转换为桥的通用事件。 */
export function createClaudeTranslator() {
  let sawTextDelta = false;
  let actualModel;
  return function translate(evt) {
    const out = [];
    if (!evt || typeof evt !== 'object') return out;
    if (evt.type === 'system') {
      if (evt.subtype === 'init') {
        if (typeof evt.model === 'string') actualModel = evt.model;
        if (evt.session_id) out.push({ type: 'session', sessionId: evt.session_id, cwd: evt.cwd });
        out.push({ type: 'status', phase: 'turn_start' });
      }
      return out;
    }
    if (evt.type === 'stream_event') {
      const event = evt.event;
      if (event?.type === 'content_block_delta') {
        const delta = event.delta;
        if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
          sawTextDelta = true;
          out.push({ type: 'text', text: delta.text, append: true });
        }
      }
      return out;
    }
    if (evt.type === 'assistant') {
      const content = evt.message?.content;
      if (Array.isArray(content)) {
        for (const item of content) {
          if (item?.type === 'tool_use') {
            out.push({
              type: 'tool_call',
              callId: item.id,
              tool: item.name,
              input: item.input,
            });
          } else if (item?.type === 'text' && !sawTextDelta && item.text) {
            out.push({ type: 'text', text: item.text });
          }
        }
      }
      return out;
    }
    if (evt.type === 'user') {
      const content = evt.message?.content;
      if (Array.isArray(content)) {
        for (const item of content) {
          if (item?.type === 'tool_result') {
            const text = extractTextContent(item.content);
            out.push({
              type: 'tool_result',
              callId: item.tool_use_id,
              status: item.is_error ? 'error' : 'completed',
              result: item.is_error ? undefined : text,
              error: item.is_error ? text : undefined,
            });
          }
        }
      }
      return out;
    }
    if (evt.type === 'result') {
      if (evt.session_id) out.push({ type: 'session', sessionId: evt.session_id });
      const modelUsage = Object.fromEntries(Object.entries(evt.modelUsage ?? {}).map(
        ([model, tokens]) => [model, usageFrom(tokens ?? {})],
      ));
      const parts = Object.values(modelUsage);
      const totals = usageFrom();
      for (const part of parts) {
        for (const key of Object.keys(totals)) totals[key] += part[key];
      }
      const hasModelUsage = parts.length > 0 && Object.keys(totals).some((key) => totals[key] > 0);
      const hasUsage = Boolean(
        evt.usage && Object.keys(evt.usage).some((key) => key.endsWith('_tokens')),
      );
      // Claude Code 的 usage 与 modelUsage 口径并不总是一致；有按模型明细时以明细为准计费。
      const usage = hasModelUsage ? totals : hasUsage ? usageFrom(evt.usage) : usageFrom();
      const incomplete = !hasModelUsage && !hasUsage;
      out.push({ type: 'status', phase: 'step_end', usage, modelUsage, model: actualModel, incomplete });
      // Claude Code 的 total_cost_usd 对非 Anthropic 模型会按 Opus 档兜底计价；
      // 费用统一改用 Magpie /v1/models 单价 × token usage（与 DSH 同一口径）。
      if (evt.is_error) {
        out.push({
          type: 'final',
          sessionId: evt.session_id,
          text: typeof evt.result === 'string' ? evt.result : '',
          reason: { kind: 'error', error: { message: evt.result || 'Claude 运行失败' } },
        });
      } else {
        out.push({
          type: 'final',
          sessionId: evt.session_id,
          text: typeof evt.result === 'string' ? evt.result : '',
          reason: { kind: 'completed' },
        });
      }
      return out;
    }
    return out;
  };
}

export function prepareClaudeAgent({ config, stateDir }) {
  const userConfigDir = config.claude?.configDir || join(homedir(), '.claude');
  const userSettings = readJson(join(userConfigDir, 'settings.json')) || {};
  const userEnv = {};
  if (userSettings.env && typeof userSettings.env === 'object') {
    for (const [key, value] of Object.entries(userSettings.env)) {
      if (typeof value === 'string') userEnv[key] = value;
    }
  }
  const configuredModel = config.claude?.model;
  const model = configuredModel || userSettings.model || 'default';
  const pickerOptions = Array.isArray(userSettings?.modelPicker?.options)
    ? userSettings.modelPicker.options
    : [];
  const modelChoices = pickerOptions
    .filter((item) => item && typeof item.model === 'string' && item.model.trim())
    .map((item) => ({
      model: item.model.trim(),
      label:
        typeof item.label === 'string' && item.label.trim() ? item.label.trim() : item.model.trim(),
    }));
  const executable = findExecutable({
    configured: config.claude?.executable,
    name: 'claude',
    envNames: ['CLAUDE_BIN', 'CLAUDE_CLI_PATH'],
    candidates: [
      join(homedir(), '.local', 'bin', 'claude'),
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
    ],
  });

  const guestCwd = join(stateDir, 'guest-cwd');
  const guestConfigDir = join(stateDir, 'claude-guest');
  mkdirSync(guestCwd, { recursive: true });
  mkdirSync(guestConfigDir, { recursive: true });
  chmodSync(guestConfigDir, 0o700);
  const hookCommand = `${shellQuote(process.execPath)} ${shellQuote(HOOK_SCRIPT)}`;
  const guestSettings = {
    ...(model !== 'default' ? { model } : {}),
    hooks: {
      PreToolUse: [
        {
          matcher: '*',
          hooks: [{ type: 'command', command: hookCommand, timeout: 300 }],
        },
      ],
    },
  };
  const guestSettingsPath = join(guestConfigDir, 'settings.json');
  writeFileSync(guestSettingsPath, `${JSON.stringify(guestSettings, null, 2)}\n`, { mode: 0o600 });
  chmodSync(guestSettingsPath, 0o600);

  const mcpConfig = {
    mcpServers: {
      lark_bridge: {
        command: process.execPath,
        args: [MCP_SERVER],
      },
    },
  };

  function runTask(opts) {
    const {
      task,
      cwd,
      sessionId,
      role,
      guard,
      runEnv,
      pathPrepend,
      onEvent,
      onStderr,
      log,
      model: modelOverride,
    } = opts;
    const guest = role === 'guest';
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
    const taskOnly = runEnv?.LARK_BRIDGE_TASK_ONLY === '1';
    if (taskOnly) {
      const web = runEnv.LARK_BRIDGE_COLLAB_WEB === '1' ? 'WebSearch,WebFetch' : '';
      args.push('--permission-mode', 'dontAsk', '--tools', web, '--strict-mcp-config',
        '--allowedTools', 'mcp__lark_bridge');
    } else if (guest) {
      args.push('--permission-mode', 'dontAsk', '--tools', GUEST_TOOLS, '--strict-mcp-config');
    } else {
      args.push('--permission-mode', 'bypassPermissions');
    }
    if (runEnv?.LARK_BRIDGE_NO_ORCA === '1') {
      args.push('--disallowedTools', 'Skill(orchestration)', 'Bash(orca:*)', 'Bash(orca)');
    }
    args.push('--mcp-config', JSON.stringify(mcpConfig));
    const requestedModel = modelOverride || configuredModel;
    const activeModel = requestedModel && requestedModel !== 'default' ? requestedModel : undefined;
    if (activeModel) args.push('--model', activeModel);
    if (sessionId) args.push('--resume', sessionId);

    const env = { ...process.env };
    env.LARK_BRIDGE_AGENT = 'claude';
    if (guest || taskOnly) {
      Object.assign(env, userEnv);
      env.CLAUDE_CONFIG_DIR = guestConfigDir;
    } else if (config.claude?.configDir) {
      env.CLAUDE_CONFIG_DIR = userConfigDir;
    }
    if (guard) {
      env.LARK_DSH_GUARD_ROLE = guard.role;
      env.LARK_DSH_GUARD_URL = guard.url;
      env.LARK_DSH_GUARD_TOKEN = guard.token;
    }
    env.MCP_TIMEOUT = env.MCP_TIMEOUT || '60000';
    env.MCP_TOOL_TIMEOUT = '600000';
    env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT = '0';
    if (runEnv && typeof runEnv === 'object') Object.assign(env, runEnv);
    if (pathPrepend) env.PATH = env.PATH ? `${pathPrepend}:${env.PATH}` : pathPrepend;

    const translate = createClaudeTranslator();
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
      label: 'claude',
    });
  }

  return {
    type: 'claude',
    label: 'Claude',
    provider: 'claude',
    model,
    modelLabel: model,
    supportsModelSwitch: true,
    listModels: () => modelChoices,
    ownerPermissionLabel: 'bypassPermissions（本人全量）',
    guestCwd,
    cmdHint: executable,
    executable,
    runTask,
  };
}
