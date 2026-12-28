const tool = {
  name: 'notice_read',
  description: '读取本群公告',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

export function createPlugin({ config }) {
  const allowed = run => run.role === 'owner' && config.groups?.[run.chatId]?.enabled === true;
  return {
    toolsForRun: run => allowed(run) ? [tool] : [],
    handleTool(run, name) {
      if (name !== tool.name || !allowed(run) || run.signal?.aborted) return { ok: false };
      const text = config.groups[run.chatId].text;
      return typeof text === 'string' && text.trim() ? { ok: true, text } : { ok: false };
    },
  };
}
