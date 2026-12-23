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

function normalizeGuestToolNames(raw) {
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
  log,
  stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS,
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

  function activePlugins() {
    if (lifecycle !== 'running') return [];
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

  function collectTools(runCtx) {
    if (!isTrustedDirectGroupUser(runCtx)) return { tools: [], byName: new Map(), conflicts: new Set() };
    const entries = [];
    for (const plugin of activePlugins()) {
      if (typeof plugin.instance.toolsForRun !== 'function') continue;
      try {
        entries.push({ plugin, tools: normalizeTools(plugin.instance.toolsForRun(runCtx)) });
      } catch {
        logPhase(plugin.id, 'tools');
      }
    }
    const counts = new Map();
    for (const entry of entries) {
      for (const tool of entry.tools) {
        counts.set(tool.name, (counts.get(tool.name) || 0) + 1);
      }
    }
    const tools = [];
    const byName = new Map();
    const conflicts = new Set();
    for (const entry of entries) {
      for (const tool of entry.tools) {
        if (counts.get(tool.name) === 1) {
          byName.set(tool.name, entry.plugin);
          tools.push(tool);
        } else {
          conflicts.add(tool.name);
        }
      }
    }
    return { tools, byName, conflicts };
  }

  function toolsForRun(runCtx) {
    if (!isTrustedDirectGroupUser(runCtx) || lifecycle !== 'running') return [];
    return collectTools(runCtx).tools;
  }

  function collectGuestTools(runCtx) {
    if (!isTrustedDirectGroupGuest(runCtx)) {
      return { tools: [], byName: new Map(), conflicts: new Set() };
    }
    const staticCounts = new Map();
    for (const plugin of activePlugins()) {
      for (const name of normalizeGuestToolNames(plugin.entry?.guestTools)) {
        staticCounts.set(name, (staticCounts.get(name) || 0) + 1);
      }
    }
    const staticConflicts = new Set(
      [...staticCounts.entries()].filter(([, count]) => count > 1).map(([name]) => name),
    );
    const entries = [];
    for (const plugin of activePlugins()) {
      const whitelist = new Set(
        normalizeGuestToolNames(plugin.entry?.guestTools).filter(
          (name) => !staticConflicts.has(name),
        ),
      );
      if (whitelist.size === 0) continue;
      if (typeof plugin.instance.toolsForRun !== 'function') continue;
      try {
        const tools = normalizeTools(plugin.instance.toolsForRun(runCtx)).filter((tool) =>
          whitelist.has(tool.name),
        );
        if (tools.length > 0) entries.push({ plugin, tools });
      } catch {
        logPhase(plugin.id, 'tools');
      }
    }
    const counts = new Map();
    for (const entry of entries) {
      for (const tool of entry.tools) {
        counts.set(tool.name, (counts.get(tool.name) || 0) + 1);
      }
    }
    const tools = [];
    const byName = new Map();
    const conflicts = new Set(staticConflicts);
    for (const entry of entries) {
      for (const tool of entry.tools) {
        if (counts.get(tool.name) === 1) {
          byName.set(tool.name, entry.plugin);
          tools.push(tool);
        } else {
          conflicts.add(tool.name);
        }
      }
    }
    return { tools, byName, conflicts };
  }

  function guestToolsForRun(runCtx) {
    if (!isTrustedDirectGroupGuest(runCtx) || lifecycle !== 'running') return [];
    return collectGuestTools(runCtx).tools;
  }

  async function handleGuestTool(runCtx, toolName, args) {
    if (!isTrustedDirectGroupGuest(runCtx)) {
      throw fail('untrusted_run', 'untrusted direct group guest run context');
    }
    if (lifecycle !== 'running') {
      throw fail('plugin_unavailable', 'plugin registry is not running');
    }
    if (!isNonEmptyString(toolName)) {
      throw fail('unknown_tool', 'tool name is required');
    }
    const { byName, conflicts } = collectGuestTools(runCtx);
    if (conflicts.has(toolName)) {
      throw fail('tool_conflict', `conflicting plugins expose tool: ${toolName}`);
    }
    const plugin = byName.get(toolName);
    if (!plugin) {
      throw fail('unknown_tool', `unknown or unavailable tool: ${toolName}`);
    }
    if (plugin.state !== 'running' || lifecycle !== 'running') {
      throw fail('plugin_unavailable', `plugin unavailable: ${plugin.id}`);
    }
    if (typeof plugin.instance.handleTool !== 'function') {
      throw fail('handler_missing', `plugin has no handleTool: ${plugin.id}`);
    }
    return plugin.instance.handleTool(runCtx, toolName, args);
  }

  async function handleTool(runCtx, toolName, args) {
    if (!isTrustedDirectGroupUser(runCtx)) {
      throw fail('untrusted_run', 'untrusted direct group user run context');
    }
    if (runCtx.role === 'guest') {
      return handleGuestTool(runCtx, toolName, args);
    }
    if (lifecycle !== 'running') {
      throw fail('plugin_unavailable', 'plugin registry is not running');
    }
    if (!isNonEmptyString(toolName)) {
      throw fail('unknown_tool', 'tool name is required');
    }
    const { byName, conflicts } = collectTools(runCtx);
    if (conflicts.has(toolName)) {
      throw fail('tool_conflict', `conflicting plugins expose tool: ${toolName}`);
    }
    const plugin = byName.get(toolName);
    if (!plugin) {
      throw fail('unknown_tool', `unknown or unavailable tool: ${toolName}`);
    }
    if (plugin.state !== 'running' || lifecycle !== 'running') {
      throw fail('plugin_unavailable', `plugin unavailable: ${plugin.id}`);
    }
    if (typeof plugin.instance.handleTool !== 'function') {
      throw fail('handler_missing', `plugin has no handleTool: ${plugin.id}`);
    }
    // 身份只来自受信 runCtx；args 原样传给插件，不能覆盖 runCtx。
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

  async function runStart() {
    for (const plugin of plugins) {
      if (plugin.state !== 'idle') continue;
      if (isStopRequested()) {
        plugin.state = 'stopped';
        continue;
      }
      plugin.state = 'loading';
      let instance;
      try {
        instance = await plugin.entry.load({ id: plugin.id, log: logger });
        if (!instance || typeof instance !== 'object') {
          throw new Error('plugin load must return an object');
        }
      } catch {
        plugin.state = isStopRequested() ? 'stopped' : 'failed';
        logPhase(plugin.id, 'load');
        continue;
      }
      plugin.instance = instance;
      // 工厂晚到但 stop 已请求：清理晚到实例，不调用 start。
      if (isStopRequested()) {
        plugin.state = 'stopping';
        await cleanupPlugin(plugin);
        plugin.state = 'stopped';
        continue;
      }
      const ok = await invokeStart(plugin, instance);
      if (!ok || isStopRequested()) {
        const stopping = isStopRequested();
        plugin.state = stopping ? 'stopping' : 'failed';
        await cleanupPlugin(plugin);
        plugin.state = stopping ? 'stopped' : 'failed';
        continue;
      }
      plugin.state = 'running';
    }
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

  const running = (id) => activePlugins().some((plugin) => plugin.id === id);
  return { start, stop, toolsForRun, handleTool, guestToolsForRun, handleGuestTool, running };
}
