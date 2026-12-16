import { defineTool } from '@deepseek-ai/dsh-tools';

export const name = 'lark-dsh-guard';
export const inject = ['tools'];

const AUTO_ALLOW = new Set([
  'web_search',
  'web_fetch',
  'skill',
  'todo_write',
  'feishu_read_doc',
  'feishu_search_messages',
]);
const APPROVAL_TOOLS = new Set(['read', 'read_image', 'glob', 'grep']);

function role() {
  return process.env.LARK_DSH_GUARD_ROLE;
}

async function post(path, payload, signal) {
  const base = process.env.LARK_DSH_GUARD_URL;
  const token = process.env.LARK_DSH_GUARD_TOKEN;
  if (!base || !token) throw new Error('guard 未配置');
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, ...payload }),
    signal,
  });
  if (!res.ok) throw new Error(`guard HTTP ${res.status}`);
  return res.json();
}

export function apply(ctx) {
  ctx.tools.register(
    defineTool({
      name: 'feishu_read_doc',
      description:
        '读取飞书/Lark 云文档内容。传入文档 URL（docx/wiki/sheets 等）。读取他人私有文档可能需要本人授权；已对本群聊开放的文档免授权。只读，不会修改文档。',
      parameters: {
        url: { type: 'string', required: true, description: '飞书文档 URL' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute(args, exec) {
        try {
          const r = await post('/feishu/doc', { url: args.url }, exec.signal);
          if (!r.ok) return `无法读取文档：${r.error || '未知错误'}`;
          return r.content || '（文档内容为空）';
        } catch (err) {
          return `无法读取文档：${err.message}`;
        }
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'feishu_search_messages',
      description:
        '以本人身份按关键词搜索飞书消息。访问本人飞书消息需要本人授权；被拒绝时会返回未授权。只读，不会发送消息。',
      parameters: {
        query: { type: 'string', required: true, description: '搜索关键词' },
        limit: { type: 'number', description: '返回条数（默认 10，最大 20）' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute(args, exec) {
        try {
          const r = await post(
            '/feishu/messages',
            { query: args.query, limit: args.limit },
            exec.signal,
          );
          if (!r.ok) return `无法搜索消息：${r.error || '未知错误'}`;
          return r.content || '（没有找到消息）';
        } catch (err) {
          return `无法搜索消息：${err.message}`;
        }
      },
    }),
  );

  ctx.on('tools/pre-execute', async (exec, next) => {
    if (role() !== 'guest') return next();
    if (exec.signal?.aborted) return { kind: 'cancel' };
    const tool = exec.name;
    if (AUTO_ALLOW.has(tool)) return next();
    if (!APPROVAL_TOOLS.has(tool)) {
      return { kind: 'deny', reason: `访客只读模式：不允许使用工具 ${tool}` };
    }
    try {
      const r = await post('/guard', { tool, input: exec.arguments ?? null }, exec.signal);
      if (r.decision === 'allow') return next();
      return { kind: 'deny', reason: r.reason || '本人未授权本次访问' };
    } catch (err) {
      if (exec.signal?.aborted) return { kind: 'cancel' };
      return { kind: 'deny', reason: `授权检查失败，已拒绝：${err.message}` };
    }
  });
}
