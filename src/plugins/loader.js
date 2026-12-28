import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPluginRegistry, normalizeGuestToolNames } from './registry.js';
import { selectRoute, unavailableRegistry } from '../tasks/intent.js';
import { policies } from '../../plugins/routes/index.js';

const DEFAULT_PLUGINS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugins');
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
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
  configs = new Map(),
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
    const configInfo = configs.get(id) ?? readPluginConfig(stateDir, id, log);
    configs.set(id, configInfo);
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
        entry.guestTools = normalizeGuestToolNames(mod.guestTools);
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

// 自检也覆盖配置已启用、但源码目录或入口缺失的插件。此处只读配置。
function collectMissingConfigs(stateDir, configs, log) {
  if (!stateDir) return;
  const root = join(stateDir, 'plugins');
  if (!isRealDirectory(root)) return;
  let dirs;
  try {
    dirs = readdirSync(root, { withFileTypes: true });
  } catch {
    logIssue(log, 'plugins', 'config_directory');
    return;
  }
  for (const dir of dirs) {
    const id = dir.name;
    if (!dir.isDirectory() || !PLUGIN_ID_RE.test(id) || configs.has(id)) continue;
    configs.set(id, readPluginConfig(stateDir, id, log));
  }
}

export function createPlugins(opts = {}) {
  const configs = new Map();
  const routes = [];
  for (const [id, policy] of Object.entries(opts.policies ?? policies)) {
    const settings = opts.stateDir ? readPluginConfig(opts.stateDir, id, opts.log) : { ok: true };
    configs.set(id, settings);
    routes.push({ id, policy, settings });
  }
  const entries = discoverPluginEntries({ ...opts, configs });
  collectMissingConfigs(opts.stateDir, configs, opts.log);
  const registry = createPluginRegistry({
    entries, log: opts.log, stopTimeoutMs: opts.stopTimeoutMs, startTimeoutMs: opts.startTimeoutMs,
    restricted: new Set(routes.map(route => route.id)),
  });
  const failures = registry.healthIssues;
  registry.routeForRun = (run, saved) => selectRoute(routes, run, saved);
  registry.healthIssues = ownerId => {
    const issues = failures();
    for (const [id, config] of configs) {
      if (!config.ok) issues.push(`插件 ${id} 配置异常`);
      else if (config.enabled && !entries.some(entry => entry.id === id)) issues.push(`插件 ${id} 缺少入口`);
    }
    for (const { id, policy, settings } of routes) {
      if (!policy.probe || !registry.running(id)) continue;
      for (const [chatId, group] of Object.entries(settings.config?.groups ?? {})) {
        if (group?.enabled !== true) continue;
        const run = {
          source: 'user', role: 'owner', chatType: 'group', chatId, pluginId: id,
          senderId: ownerId, messageId: 'startup-check', text: policy.probe.text,
        };
        const route = selectRoute(routes, run);
        const tools = registry.toolsForRun(run);
        if (route?.id !== id || !route.tools.includes(policy.probe.tool) ||
            !tools.some(tool => tool.name === policy.probe.tool)) {
          issues.push(`${policy.label}群绑定或工具注册异常`);
          break;
        }
      }
    }
    return issues;
  };
  return registry;
}

export function disabledPlugins() {
  return unavailableRegistry(Object.entries(policies).map(([id, policy]) => ({ id, policy, settings: { ok: false } })));
}

export default createPlugins;
