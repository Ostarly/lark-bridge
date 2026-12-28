import { validPluginTools } from '../plugins/tool-list.js';
import { sendJson } from './shared.js';

function isTrustedPluginContext(pluginContext) {
  return Boolean(
    pluginContext &&
      typeof pluginContext === 'object' &&
      pluginContext.source === 'user' &&
      pluginContext.chatType === 'group' &&
      typeof pluginContext.chatId === 'string' &&
      pluginContext.chatId.trim() &&
      typeof pluginContext.senderId === 'string' &&
      pluginContext.senderId.trim() &&
      typeof pluginContext.messageId === 'string' &&
      pluginContext.messageId.trim(),
  );
}

function pluginToolName(item) {
  if (typeof item === 'string') return item;
  return item && typeof item.name === 'string' ? item.name : '';
}

function listHasPluginTool(list, tool) {
  return (
    Array.isArray(list) &&
    list.some((item) => {
      const name = pluginToolName(item);
      return name !== '' && name === tool;
    })
  );
}


const SAFE_PLUGIN_ERROR_CODES = new Set([
  'tool_conflict',
  'plugin_unavailable',
  'unknown_tool',
  'handler_missing',
  'untrusted_run',
]);

export async function handlePlugin({ res, run, body, pluginRegistry, log }) {
  const tool = typeof body.tool === 'string' ? body.tool.trim() : '';
  const args = body.args;
  if (
    run.pluginSignal?.aborted || res.destroyed ||
    !tool ||
    !pluginRegistry ||
    !isTrustedPluginContext(run.pluginContext)
  ) {
    sendJson(res, 200, { ok: false, error: '工具不可用或未授权' });
    return;
  }
  const distributed = validPluginTools(run.pluginTools);
  if (!listHasPluginTool(distributed, tool)) {
    sendJson(res, 200, { ok: false, error: '工具不可用或未授权' });
    return;
  }
  // 工具调用方超时断开时，正在排队的操作也必须停止。
  const connection = new AbortController();
  const disconnect = () => connection.abort();
  const signal = run.pluginSignal ? AbortSignal.any([run.pluginSignal, connection.signal]) : connection.signal;
  let invoke = null;
  if (run.role === 'owner' && run.pluginContext.role === 'owner') {
    if (typeof pluginRegistry.handleTool !== 'function') {
      sendJson(res, 200, { ok: false, error: '工具不可用或未授权' });
      return;
    }
    if (typeof pluginRegistry.toolsForRun === 'function') {
      let currentRaw;
      try {
        currentRaw = pluginRegistry.toolsForRun(run.pluginContext);
      } catch {
        log.warn('插件工具授权检查失败', { tool: tool.slice(0, 64) });
        sendJson(res, 200, { ok: false, error: '工具不可用或未授权' });
        return;
      }
      const current = validPluginTools(currentRaw);
      if (!listHasPluginTool(current, tool)) {
        sendJson(res, 200, { ok: false, error: '工具不可用或未授权' });
        return;
      }
    }
    invoke = () => pluginRegistry.handleTool(Object.freeze({ ...run.pluginContext, signal }), tool, args);
  } else if (run.role === 'guest' && run.pluginContext.role === 'guest') {
    let accessOk = false;
    try {
      accessOk =
        typeof run.guestAccessCheck === 'function' && run.guestAccessCheck() === true;
    } catch {
      accessOk = false;
    }
    const guestHandler =
      typeof pluginRegistry.handleGuestTool === 'function'
        ? pluginRegistry.handleGuestTool
        : null;
    if (
      !accessOk ||
      run.pluginContext.source !== 'user' ||
      run.pluginContext.chatType !== 'group' ||
      run.chatId !== run.pluginContext.chatId ||
      typeof pluginRegistry.guestToolsForRun !== 'function' ||
      typeof guestHandler !== 'function'
    ) {
      sendJson(res, 200, { ok: false, error: '工具不可用或未授权' });
      return;
    }
    let currentRaw;
    try {
      currentRaw = pluginRegistry.guestToolsForRun(run.pluginContext);
    } catch {
      log.warn('插件工具授权检查失败', { tool: tool.slice(0, 64) });
      sendJson(res, 200, { ok: false, error: '工具不可用或未授权' });
      return;
    }
    const current = validPluginTools(currentRaw);
    if (!listHasPluginTool(current, tool)) {
      sendJson(res, 200, { ok: false, error: '工具不可用或未授权' });
      return;
    }
    const guestPluginContext = Object.freeze({
      ...run.pluginContext, signal,
      guestAccessCheck: () => {
        try {
          return typeof run.guestAccessCheck === 'function' && run.guestAccessCheck() === true;
        } catch {
          return false;
        }
      },
    });
    invoke = () => guestHandler.call(pluginRegistry, guestPluginContext, tool, args);
  } else {
    sendJson(res, 200, { ok: false, error: '工具不可用或未授权' });
    return;
  }
  res.once?.('close', disconnect);
  try {
    const result = await invoke();
    sendJson(res, 200, { ok: true, result: result === undefined ? null : result });
  } catch (err) {
    const code = err && typeof err.code === 'string' ? err.code : '';
    let error = '插件工具调用失败';
    if (code === 'tool_conflict') error = '工具冲突';
    else if (SAFE_PLUGIN_ERROR_CODES.has(code)) {
      error = '工具不可用或未授权';
    }
    // 不记录插件抛出的任意 err.code 原文，只记录固定阶段与白名单错误码。
    const safeCode = SAFE_PLUGIN_ERROR_CODES.has(code) ? code : 'error';
    log.warn('插件工具调用失败', { tool: tool.slice(0, 64), code: safeCode });
    sendJson(res, 200, { ok: false, error });
  } finally {
    res.off?.('close', disconnect);
  }
}
