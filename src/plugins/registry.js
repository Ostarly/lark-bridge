import { MAX_PLUGIN_TOOL_BYTES, toolListBytes } from './tool-list.js';

/**
 * 最小通用插件注册表（纯本地，无配置/I/O 依赖）。
 *
 * entries: [{ id, enabled, load }]
 *   - enabled === false 的条目不调用 load。
 *   - load 为异步工厂，接收 { id, log }，返回插件实例：
 *     { start?(), abort?(), stop?(),
 *       toolsForRun?(runCtx) -> [{ name, ... }],
 *       handleTool?(runCtx, toolName, args) }
 *
 * 工具只对可信的直接群用户入站下发和调用：
 *   runCtx 必须满足 source=user、chatType=group，且 chatId/senderId/messageId 非空。
 * 插件负责按当轮身份/群筛选工具；注册表在调用时重新向插件核准，不读 args 中的身份字段。
 */

const DEFAULT_STOP_TIMEOUT_MS = 5000;

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isTrustedDirectGroupUser(runCtx) {
  return Boolean(
    runCtx &&
      typeof runCtx === 'object' &&
      !Array.isArray(runCtx) &&
      runCtx.source === 'user' &&
      runCtx.chatType === 'group' &&
      isNonEmptyString(runCtx.chatId) &&
      isNonEmptyString(runCtx.senderId) &&
      isNonEmptyString(runCtx.messageId),
  );
}

function isTrustedDirectGroupGuest(runCtx) {
  return isTrustedDirectGroupUser(runCtx) && runCtx.role === 'guest';
}

const GUEST_TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export function normalizeGuestToolNames(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const names = [];
  for (const name of raw) {
    if (typeof name !== 'string' || !GUEST_TOOL_NAME_RE.test(name) || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

function normalizeTools(rawTools) {
  if (!Array.isArray(rawTools)) return [];
  return rawTools.filter(
    (item) => item && typeof item === 'object' && isNonEmptyString(item.name),
  );
}

function waitBounded(promises, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(fail('stop_timeout', 'plugin stop timed out'));
    }, timeoutMs);
    Promise.allSettled(promises).then(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    });
  });
}

export function createPluginRegistry({
  entries = [],
  restricted = new Set(),
  log,
  stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS,
  startTimeoutMs = 10_000,
} = {}) {
  const logger = {
    info(...args) {
      log?.info?.(...args);
    },
    warn(...args) {
      log?.warn?.(...args);
    },
    error(...args) {
      log?.error?.(...args);
    },
  };
  const startupLimit = Number.isFinite(startTimeoutMs) && startTimeoutMs > 0 ? startTimeoutMs : 10_000;
  const timeoutMs =
    Number.isFinite(stopTimeoutMs) && stopTimeoutMs > 0
      ? stopTimeoutMs
      : DEFAULT_STOP_TIMEOUT_MS;
  const logPhase = (id, phase, level = 'error') => {
    // 只记录插件 id 和阶段，绝不打原始异常文本（可能含凭据）。
    const entry = { id, phase };
    if (level === 'warn') logger.warn('plugin lifecycle', entry);
    else logger.error('plugin lifecycle', entry);
  };

  const createPlugin = (id, entry, state) => ({
    id,
    entry,
    state,
    instance: null,
    abortPromise: null,
    cleanupPromise: null,
    startSettledPromise: null,
    stopFailed: false,
    timedOut: false,
    startup: null,
  });

  const seenIds = new Set();
  const plugins = (Array.isArray(entries) ? entries : []).map((entry, index) => {
    const id = typeof entry?.id === 'string' ? entry.id.trim() : '';
    if (!id || seenIds.has(id)) {
      logPhase(id || `entry-${index}`, 'entry');
      return createPlugin(id || `entry-${index}`, entry, 'failed');
    }
    seenIds.add(id);
    if (entry.enabled !== true) return createPlugin(id, entry, 'disabled');
    if (typeof entry.load !== 'function') {
      logPhase(id, 'load');
      return createPlugin(id, entry, 'failed');
    }
    return createPlugin(id, entry, 'idle');
  });

  let lifecycle = 'idle'; // idle | starting | running | stopping | stopped
  let startPromise = null;
  let stopPromise = null;

  const isStopRequested = () => lifecycle === 'stopping' || lifecycle === 'stopped';

  const available = () => lifecycle === 'running' || lifecycle === 'starting';

  function activePlugins() {
    if (!available()) return [];
    return plugins.filter(
      (plugin) => plugin.state === 'running' && plugin.instance && typeof plugin.instance === 'object',
    );
  }

  // 即时通知：只调用一次 abort；抛错只记 id/阶段，不阻塞后续最终清理。
  function notifyAbort(plugin) {
    if (plugin.abortPromise) return plugin.abortPromise;
    const instance = plugin.instance;
    if (!instance || typeof instance !== 'object' || typeof instance.abort !== 'function') {
      plugin.abortPromise = Promise.resolve();
      return plugin.abortPromise;
    }
    plugin.abortPromise = (async () => {
      try {
        await instance.abort();
      } catch {
        logPhase(plugin.id, 'abort', 'warn');
      }
    })();
    return plugin.abortPromise;
  }

  // 最终清理：等本实例 start 落定 + abort 落定后，只调用一次 stop。
  function cleanupPlugin(plugin) {
    if (plugin.cleanupPromise) return plugin.cleanupPromise;
    const instance = plugin.instance;
    if (!instance || typeof instance !== 'object') {
      plugin.cleanupPromise = Promise.resolve();
      return plugin.cleanupPromise;
    }
    plugin.cleanupPromise = (async () => {
      if (plugin.startSettledPromise) await plugin.startSettledPromise;
      await notifyAbort(plugin);
      if (typeof instance.stop === 'function') {
        try {
          await instance.stop();
        } catch {
          plugin.stopFailed = true;
          logPhase(plugin.id, 'stop', 'warn');
        }
      }
    })();
    return plugin.cleanupPromise;
  }

  function collectTools(runCtx, guest) {
    const plugins = activePlugins().filter(({ id }) => runCtx.pluginId != null
      ? runCtx.pluginId === id : !restricted.has(id));
    const conflicts = new Set();
    const byName = new Map();
    const allowed = new Map();
    const declared = new Set();
    if (guest) {
      // 静态冲突不能随某个插件本轮是否可见而切换处理者。
      for (const plugin of plugins) {
        const names = new Set(normalizeGuestToolNames(plugin.entry.guestTools));
        allowed.set(plugin, names);
        for (const name of names) {
          if (declared.has(name)) conflicts.add(name);
          declared.add(name);
        }
      }
    }
    let bytes = 2; // 空数组，后续仅累计数组内容及组间逗号。
    const seen = new Set();
    for (const plugin of plugins) {
      if (guest && !allowed.get(plugin).size) continue;
      try {
        if (typeof plugin.instance.toolsForRun !== 'function') continue;
        const tools = normalizeTools(plugin.instance.toolsForRun(runCtx))
          .filter(tool => !guest || allowed.get(plugin).has(tool.name));
        if (!tools.length) continue;
        // 先处理重名，避免被跳过的插件与其他插件同名时改派调用。
        for (const { name } of tools) {
          if (seen.has(name)) conflicts.add(name);
          seen.add(name);
        }
        const next = bytes + toolListBytes(tools) - 2 + (bytes > 2 ? 1 : 0);
        if (next > MAX_PLUGIN_TOOL_BYTES) {
          logPhase(plugin.id, 'tool_size', 'warn');
          continue;
        }
        bytes = next;
        for (const tool of tools) byName.set(tool.name, { plugin, tool });
      } catch {
        logPhase(plugin.id, 'tools');
      }
    }
    for (const name of conflicts) byName.delete(name);
    return { byName, conflicts };
  }

  function toolsForRun(runCtx) {
    if (!isTrustedDirectGroupUser(runCtx) || !available()) return [];
    return [...collectTools(runCtx, runCtx.role === 'guest').byName.values()].map(({ tool }) => tool);
  }

  function guestToolsForRun(runCtx) {
    return isTrustedDirectGroupGuest(runCtx) ? toolsForRun(runCtx) : [];
  }

  async function handleGuestTool(runCtx, toolName, args) {
    if (!isTrustedDirectGroupGuest(runCtx)) throw fail('untrusted_run', 'expected guest');
    return handleTool(runCtx, toolName, args);
  }

  async function handleTool(runCtx, toolName, args) {
    if (!isTrustedDirectGroupUser(runCtx)) throw fail('untrusted_run', 'untrusted direct group user run context');
    if (!available() || runCtx.signal?.aborted) throw fail('plugin_unavailable', 'plugin unavailable');
    if (!isNonEmptyString(toolName)) throw fail('unknown_tool', 'tool name is required');
    const { byName, conflicts } = collectTools(runCtx, runCtx.role === 'guest');
    if (conflicts.has(toolName)) throw fail('tool_conflict', `conflicting plugins expose tool: ${toolName}`);
    const plugin = byName.get(toolName)?.plugin;
    if (!plugin) throw fail('unknown_tool', `unknown or unavailable tool: ${toolName}`);
    if (!available() || plugin.state !== 'running') throw fail('plugin_unavailable', 'plugin unavailable');
    if (typeof plugin.instance.handleTool !== 'function') throw fail('handler_missing', 'missing handler');
    return plugin.instance.handleTool(runCtx, toolName, args);
  }

  async function invokeStart(plugin, instance) {
    let resolveSettled;
    plugin.startSettledPromise = new Promise((resolve) => {
      resolveSettled = resolve;
    });
    plugin.state = 'starting';
    let ok = true;
    try {
      if (typeof instance.start === 'function') {
        await instance.start({ id: plugin.id, log: logger });
      }
    } catch {
      ok = false;
      logPhase(plugin.id, 'start');
    } finally {
      resolveSettled();
    }
    return ok;
  }

  async function loadAndStart(plugin) {
    plugin.state = 'loading';
    try {
      const instance = await plugin.entry.load({ id: plugin.id, log: logger });
      if (!instance || typeof instance !== 'object') throw new Error('invalid plugin instance');
      plugin.instance = instance;
    } catch {
      plugin.state = isStopRequested() ? 'stopped' : 'failed';
      logPhase(plugin.id, 'load');
      return;
    }
    const ok = !isStopRequested() && !plugin.timedOut && await invokeStart(plugin, plugin.instance);
    if (ok && !isStopRequested() && !plugin.timedOut) {
      plugin.state = 'running';
      return;
    }
    plugin.state = isStopRequested() ? 'stopping' : 'failed';
    await cleanupPlugin(plugin);
    plugin.state = isStopRequested() ? 'stopped' : 'failed';
  }

  async function startOne(plugin) {
    if (plugin.state !== 'idle') return;
    plugin.startup = loadAndStart(plugin);
    let timer;
    try {
      await Promise.race([plugin.startup, new Promise(resolve => {
        timer = setTimeout(() => {
          plugin.timedOut = true;
          plugin.state = 'failed';
          logPhase(plugin.id, 'start_timeout');
          if (plugin.instance) notifyAbort(plugin);
          resolve();
        }, startupLimit);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function runStart() {
    await Promise.all(plugins.map(startOne));
    if (isStopRequested()) return false;
    lifecycle = 'running';
    return true;
  }

  function start() {
    if (lifecycle === 'running') return Promise.resolve(true);
    if (isStopRequested()) return Promise.resolve(false);
    if (startPromise) return startPromise;
    lifecycle = 'starting';
    startPromise = runStart();
    return startPromise;
  }

  function stop() {
    if (stopPromise) return stopPromise;
    if (lifecycle === 'stopped') return Promise.resolve(true);
    lifecycle = 'stopping';

    // 先同步拒绝新调用（lifecycle 已切换），立即通知已有实例 abort；
    // 最终 stop 由 cleanupPlugin 等本实例 start settle 与 abort 落定后再执行一次。
    for (const plugin of plugins) {
      if (!plugin.instance) continue;
      if (
        plugin.state === 'starting' ||
        plugin.state === 'running' ||
        plugin.state === 'failed' ||
        plugin.state === 'stopping'
      ) {
        plugin.state = 'stopping';
        notifyAbort(plugin);
        cleanupPlugin(plugin);
      }
    }

    const waits = [];
    if (startPromise) waits.push(startPromise);
    for (const plugin of plugins) {
      if (plugin.startup) waits.push(plugin.startup);
      if (plugin.cleanupPromise) waits.push(plugin.cleanupPromise);
    }

    stopPromise = waitBounded(waits, timeoutMs).then(
      () => {
        for (const plugin of plugins) {
          if (plugin.state === 'stopping') plugin.state = 'stopped';
        }
        lifecycle = 'stopped';
        if (plugins.some((plugin) => plugin.stopFailed)) {
          throw fail('stop_failed', 'plugin stop failed');
        }
        return true;
      },
      () => {
        // 超时明确失败；新调用仍被拒绝；晚到实例仍走不启动、只清理路径。
        lifecycle = 'stopped';
        throw fail('stop_timeout', 'plugin stop timed out');
      },
    );
    return stopPromise;
  }

  async function onOwnerReply(run, reply) {
    if (!isTrustedDirectGroupUser(run) || run.role !== 'owner' || run.pluginId || !reply.text) return;
    await Promise.all(activePlugins().map(async ({ id, instance }) => {
      try {
        await instance.onOwnerReply?.(run, reply);
      } catch {
        logPhase(id, 'owner_reply', 'warn');
      }
    }));
  }

  const running = (id) => activePlugins().some((plugin) => plugin.id === id);
  function healthIssues() {
    return plugins.filter(plugin => plugin.state === 'failed').map(plugin =>
      `插件 ${plugin.id} ${plugin.timedOut ? '启动超时' : '启动失败'}`);
  }
  return { start, stop, onOwnerReply, toolsForRun, handleTool, guestToolsForRun, handleGuestTool, running, healthIssues };
}
