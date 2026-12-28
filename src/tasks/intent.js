// 路由只接收本条可信消息。冲突或识别失败不能回退到通用工具。
const blocked = Object.freeze({ id: '', label: '插件', tools: [], unavailable: '插件路由不可用或存在冲突。' });

export function selectRoute(routes, run, saved = {}) {
  if (!run) return null;
  let selected = null;
  for (const { id, policy, settings } of routes) {
    if (settings.ok && !settings.config?.groups?.[run.chatId]) continue;
    try {
      const previous = saved.taskOnly === true && (saved.pluginId === id ||
        (saved.pluginId === undefined && policy.legacyTaskOnly === true));
      const match = policy.match(run, previous);
      if (!match) continue;
      if (selected) return blocked;
      const tools = match.direct === undefined ? match.tools : [match.direct];
      if (!Array.isArray(tools) || !tools.length || tools.some(name => typeof name !== 'string' || !name.trim())) {
        return blocked;
      }
      if (policy.prompt !== undefined && typeof policy.prompt !== 'function') return blocked;
      selected = {
        id, label: policy.label, prompt: policy.prompt, unavailable: policy.unavailable,
        direct: match.direct, tools,
      };
    } catch {
      return blocked;
    }
  }
  return selected;
}

export function unavailableRegistry(routes) {
  return {
    routeForRun: (run, saved) => selectRoute(routes, run, saved),
    start: async () => false, stop: async () => {},
  };
}
