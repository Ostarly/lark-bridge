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

  ctx.tools.register(
    defineTool({
      name: 'send_attachment',
      description:
        '把本机图片/文件发送到当前飞书聊天（群聊会发在当前话题）。传入本机已存在的绝对路径；支持多张图片/多个文件，可带一段说明。',
      parameters: {
        images: {
          type: 'array',
          items: { type: 'string' },
          description: '要发送的图片绝对路径列表',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: '要发送的文件绝对路径列表',
        },
        caption: { type: 'string', description: '可选说明文字（先于附件发送）' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute(args, exec) {
        try {
          const r = await post(
            '/attachment',
            { images: args.images ?? [], files: args.files ?? [], caption: args.caption ?? '' },
            exec.signal,
          );
          if (!r.ok) {
            const errors = Array.isArray(r.errors) && r.errors.length > 0 ? `（${r.errors.join('；')}）` : '';
            return `发送失败：${r.error || '未知错误'}${errors}`;
          }
          const count = Array.isArray(r.sent) ? r.sent.length : 0;
          const extra =
            Array.isArray(r.errors) && r.errors.length > 0
              ? `；部分项失败：${r.errors.join('；')}`
              : '';
          return `已发送 ${count} 项${extra}`;
        } catch (err) {
          return `发送失败：${err.message}`;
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
