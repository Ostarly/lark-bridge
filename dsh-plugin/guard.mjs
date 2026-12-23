import { defineTool } from '@deepseek-ai/dsh-tools';
import { request as httpRequest } from 'node:http';

export const name = 'lark-dsh-guard';
export const inject = ['tools'];

const AUTO_ALLOW = new Set([
  'web_search',
  'web_fetch',
  'skill',
  'todo_write',
  'feishu_read_doc',
  'feishu_search_messages',
  'feishu_update_doc',
  'get_recent_notices',
]);
const APPROVAL_TOOLS = new Set(['read', 'read_image', 'glob', 'grep']);

function role() {
  return process.env.LARK_DSH_GUARD_ROLE;
}

function postLong(path, payload, signal) {
  const base = process.env.LARK_DSH_GUARD_URL;
  const token = process.env.LARK_DSH_GUARD_TOKEN;
  if (!base || !token) return Promise.reject(new Error('guard 未配置'));
  const url = new URL(base);
  const body = JSON.stringify({ token, ...payload });
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port || 80,
        path,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          try {
            if (res.statusCode && res.statusCode >= 400) {
              reject(new Error(`guard HTTP ${res.statusCode}`));
            } else {
              resolve(data ? JSON.parse(data) : {});
            }
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('error', reject);
    if (signal) {
      if (signal.aborted) {
        req.destroy(new Error('aborted'));
        return;
      }
      signal.addEventListener('abort', () => req.destroy(new Error('aborted')), { once: true });
    }
    req.end(body);
  });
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
      name: 'get_recent_notices',
      description:
        '查看当前聊天最近由定时任务自动推送的通报/报告（默认最近 3 条，7 天内）。当用户说「这个/它/刚才那个」等指代、而消息里没有引用上文时，先调用它补齐上下文再回答；正常问题不需要调用。',
      parameters: {
        limit: { type: 'number', description: '返回条数（默认 3，最大 3）' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute(args, exec) {
        try {
          const r = await post('/notices', { limit: args?.limit }, exec.signal);
          if (!r.ok) return `无法读取最近通报：${r.error || '未知错误'}`;
          const list = Array.isArray(r.notices) ? r.notices : [];
          if (list.length === 0) return '当前聊天最近 7 天没有定时任务推送的通报。';
          return list
            .map((notice) => {
              const time = notice?.sentAt
                ? new Date(notice.sentAt).toLocaleString('zh-CN', {
                    timeZone: 'Asia/Shanghai',
                    hour12: false,
                  })
                : '未知时间';
              const title = notice?.jobName || notice?.jobId || '定时任务';
              return `【${time} · ${title}】\n${notice?.text || ''}`;
            })
            .join('\n\n');
        } catch (err) {
          return `无法读取最近通报：${err.message}`;
        }
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'feishu_update_doc',
      description:
        '修改飞书/Lark 云文档（docx/wiki）内的文本：按原有原文精确匹配替换（replacements），可选修改标题。适合审校后直接改错字/措辞；不支持增删块、改图片等结构改动。访客只能修改自己发来或已对本群开放的文档，其它文档需本人授权。',
      parameters: {
        url: { type: 'string', required: true, description: '飞书文档 URL' },
        title: { type: 'string', description: '可选：新的文档标题' },
        replacements: {
          type: 'array',
          description: '文本替换列表：old_text 必须是文档中现有原文，new_text 是替换后的内容',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              old_text: { type: 'string', required: true, description: '文档中现有原文' },
              new_text: { type: 'string', required: true, description: '替换后的新文本' },
            },
          },
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute(args, exec) {
        try {
          const r = await post(
            '/feishu/doc/update',
            { url: args.url, title: args.title, replacements: args.replacements },
            exec.signal,
          );
          if (!r.ok) return `无法修改文档：${r.error || '未知错误'}`;
          const parts = [];
          if (r.titleUpdated) parts.push('标题已更新');
          const blocks = Array.isArray(r.updatedBlocks) ? r.updatedBlocks : [];
          if (blocks.length > 0) parts.push(`已更新 ${blocks.length} 个文本块`);
          const notFound = Array.isArray(r.notFound) ? r.notFound : [];
          if (notFound.length > 0) parts.push(`未找到原文：${notFound.join('；')}`);
          const errors = Array.isArray(r.errors) ? r.errors : [];
          if (errors.length > 0) parts.push(`部分失败：${errors.join('；')}`);
          return parts.length > 0 ? parts.join('；') : '已更新文档';
        } catch (err) {
          return `无法修改文档：${err.message}`;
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

  ctx.tools.register(
    defineTool({
      name: 'list_peers',
      description:
        '列出本群可协作的其它 bot 名称（仅本人发起的任务可用）。需要其它 bot 验证或分担工作时，先用它确认名字，再调用 ask_peer。',
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute(_args, exec) {
        try {
          const r = await post('/peers', {}, exec.signal);
          if (!r.ok) return `获取可协作 bot 失败：${r.error || '未知错误'}`;
          const names = (Array.isArray(r.peers) ? r.peers : [])
            .map((item) => item?.name)
            .filter(Boolean);
          return names.length ? names.join('\n') : '本群没有可协作的 bot。';
        } catch (err) {
          return `获取可协作 bot 失败：${err.message}`;
        }
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'ask_peer',
      description:
        '向一个或多个其它 bot 请求协作并等待回答（仅本人发起的任务可用）。asks 为 { peer, message } 列表，可并行分发多个任务；peer 必须来自 list_peers / 群内可协作 bot 列表，message 简洁（约 1500 字以内）。',
      parameters: {
        asks: {
          type: 'array',
          required: true,
          description: '要请求的协作任务列表',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              peer: { type: 'string', required: true, description: '目标 bot 名称' },
              message: { type: 'string', required: true, description: '要对方验证或处理的任务' },
            },
          },
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute(args, exec) {
        try {
          const r = await postLong('/relay/ask', { asks: args.asks }, exec.signal);
          const list = Array.isArray(r.results) ? r.results : [];
          if (list.length > 0) {
            return list
              .map((item) =>
                item.ok
                  ? `【${item.peer}】\n${item.answer || '（没有返回内容）'}`
                  : `【${item.peer}】失败：${item.error || '未知错误'}`,
              )
              .join('\n\n');
          }
          return `协作请求失败：${r.error || '未知错误'}`;
        } catch (err) {
          return `协作请求失败：${err.message}`;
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
      const r = await post('/guard', { tool, input: exec.arguments ?? null, native: true }, exec.signal);
      if (r.decision === 'allow') return next();
      return { kind: 'deny', reason: r.reason || '本人未授权本次访问' };
    } catch (err) {
      if (exec.signal?.aborted) return { kind: 'cancel' };
      return { kind: 'deny', reason: `授权检查失败，已拒绝：${err.message}` };
    }
  });
}
