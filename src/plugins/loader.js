import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPluginRegistry } from './registry.js';

const DEFAULT_PLUGINS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugins');
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const GUEST_TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const EXECUTABLE_PATH_KEYS = new Set([
  'executable',
  'exe',
  'command',
  'cmd',
  'bin',
  'binary',
  'script',
  'entry',
  'entrypath',
  'entrypoint',
  'module',
  'modulepath',
  'plugin',
  'pluginpath',
  'pluginfile',
  'plugindir',
  'program',
  'loader',
  'import',
]);

function logIssue(log, id, phase) {
  try {
    log?.warn?.('插件配置异常', { id, phase });
  } catch {
    // 日志失败不影响加载流程。
  }
}

function hasExecutablePathConfig(value, depth = 0) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 8) return false;
  for (const [key, child] of Object.entries(value)) {
    if (EXECUTABLE_PATH_KEYS.has(key.toLowerCase())) return true;
    if (hasExecutablePathConfig(child, depth + 1)) return true;
  }
  return false;
}

function isRealDirectory(path) {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function normalizeGuestTools(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const tools = [];
  for (const name of raw) {
    if (typeof name !== 'string' || !GUEST_TOOL_NAME_RE.test(name) || seen.has(name)) continue;
    seen.add(name);
    tools.push(name);
  }
  return tools;
}

function readPluginConfig(stateDir, id, log) {
  const pluginStateDir = join(stateDir, 'plugins', id);
  const configPath = join(pluginStateDir, 'config.json');
  let stat;
  try {
    stat = lstatSync(configPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true, enabled: false, pluginStateDir };
    logIssue(log, id, 'config');
    return { ok: false, pluginStateDir };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    logIssue(log, id, 'config');
    return { ok: false, pluginStateDir };
  }
  let text;
  try {
    text = readFileSync(configPath, 'utf8');
  } catch {
    logIssue(log, id, 'config');
    return { ok: false, pluginStateDir };
  }
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    logIssue(log, id, 'config');
    return { ok: false, pluginStateDir };
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    logIssue(log, id, 'config');
    return { ok: false, pluginStateDir };
  }
  if (config.enabled !== true) return { ok: true, enabled: false, config, pluginStateDir };
  if (hasExecutablePathConfig(config)) {
    logIssue(log, id, 'config');
    return { ok: false, pluginStateDir };
  }
  return { ok: true, enabled: true, config, pluginStateDir };
}

/**
 * 仅从受信仓库 plugins/<id>/plugin.mjs 发现插件；软链与非法 id 忽略；
 * 配置按 profile 读 <stateDir>/plugins/<id>/config.json，默认关闭。
 */
export function discoverPluginEntries({
  pluginsRoot = DEFAULT_PLUGINS_ROOT,
  stateDir,
  rootDir,
  profile = 'default',
  appId,
  channel,
  log,
  taskConfig,
} = {}) {
  if (!isRealDirectory(pluginsRoot)) return [];
  let dirents;
  try {
    dirents = readdirSync(pluginsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  dirents.sort((a, b) => a.name.localeCompare(b.name));
  const entries = [];
  for (const dirent of dirents) {
    const id = dirent.name;
    if (!PLUGIN_ID_RE.test(id)) continue;
    if (dirent.isSymbolicLink() || !dirent.isDirectory()) continue;
    const pluginDir = join(pluginsRoot, id);
    if (!isRealDirectory(pluginDir)) continue;
    const pluginFile = join(pluginDir, 'plugin.mjs');
    try {
      const stat = lstatSync(pluginFile);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
    } catch {
      continue;
    }
    const configInfo = id === 'task-assistant' && taskConfig ? taskConfig : readPluginConfig(stateDir, id, log);
    if (!configInfo.ok || !configInfo.enabled) continue;
    const { config, pluginStateDir } = configInfo;
    const entry = {
      id,
      enabled: true,
      guestTools: [],
      load: async () => {
        mkdirSync(pluginStateDir, { recursive: true });
        const mod = await import(pathToFileURL(pluginFile).href);
        if (!mod || typeof mod.createPlugin !== 'function') {
          throw new Error('invalid plugin export');
        }
        entry.guestTools = normalizeGuestTools(mod.guestTools);
        const instance = await mod.createPlugin({
          config,
          profile,
          appId,
          stateDir: pluginStateDir,
          rootDir,
          channel,
          log,
        });
        if (!instance || typeof instance !== 'object') {
          throw new Error('invalid plugin instance');
        }
        return instance;
      },
    };
    entries.push(entry);
  }
  return entries;
}

export function createPlugins(opts = {}) {
  const task = opts.stateDir ? readPluginConfig(opts.stateDir, 'task-assistant', opts.log) : { ok: true };
  const entries = discoverPluginEntries({ ...opts, taskConfig: task });
  const registry = createPluginRegistry({
    entries,
    log: opts.log,
    ...(opts.stopTimeoutMs ? { stopTimeoutMs: opts.stopTimeoutMs } : {}),
  });
  // 即使插件启动失败，仍需识别已配置的群，不能降级到通用工具。
  registry.taskConfigured = (chatId) => !task.ok || Boolean(task.config?.groups?.[chatId]);
  registry.taskExpected = task.enabled === true || !task.ok;
  registry.taskGroups = Object.keys(task.config?.groups ?? {}).filter((id) => task.config.groups[id]?.enabled === true);
  return registry;
}

export default createPlugins;
