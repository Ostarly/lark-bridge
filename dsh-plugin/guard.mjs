import { writeSync } from 'node:fs';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { request as httpRequest } from 'node:http';
import {
  TOOL_SPECS,
  toDshParameters,
  formatNotice,
  formatDocUpdateResult,
  formatAttachmentResult,
  formatPeersResult,
  formatAskPeersResult,
  resolvePluginGuardEnv,
  resolvePluginTools,
  invokePluginTool,
} from './lark-dsh-guard-shared.mjs';

export const name = 'lark-dsh-guard';
export const inject = ['tools'];

const AUTO_ALLOW = new Set([
  'web_search',
  'web_fetch',
  'skill',
  'todo_write',
  'feishu_read_doc',
  'feishu_search_messages',
  'feishu_read_message',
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
  const registeredPluginTools = new Set();
  const taskOnly = process.env.LARK_BRIDGE_TASK_ONLY === '1';
  const collabWeb = process.env.LARK_BRIDGE_COLLAB_WEB === '1';
  function register(name, execute) {
    ctx.tools.register(
      defineTool({
        name,
        description: TOOL_SPECS[name].description,
        parameters: toDshParameters(TOOL_SPECS[name]),
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: String(value) }],
        },
        execute,
      }),
    );
  }

  register('feishu_read_doc', async (args, exec) => {
    try {
      const r = await post('/feishu/doc', { url: args.url }, exec.signal);
      if (!r.ok) return `无法读取文档：${r.error || '未知错误'}`;
      return r.content || '（文档内容为空）';
    } catch (err) {
      return `无法读取文档：${err.message}`;
    }
  });

  register('feishu_search_messages', async (args, exec) => {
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
  });

  register('feishu_read_message', async (args, exec) => {
    try {
      const r = await post(
        '/feishu/message',
        { messageId: args.message_id ?? args.messageId },
        exec.signal,
      );
      if (!r.ok) return `无法读取消息：${r.error || '未知错误'}`;
      return r.content || '（消息内容为空）';
    } catch (err) {
      return `无法读取消息：${err.message}`;
    }
  });

  register('get_recent_notices', async (args, exec) => {
    try {
      const r = await post('/notices', { limit: args?.limit }, exec.signal);
      if (!r.ok) return `无法读取最近通报：${r.error || '未知错误'}`;
      const list = Array.isArray(r.notices) ? r.notices : [];
      if (list.length === 0) return '当前聊天最近 7 天没有定时任务推送的通报。';
      return list.map(formatNotice).join('\n\n');
    } catch (err) {
      return `无法读取最近通报：${err.message}`;
    }
  });

  register('feishu_update_doc', async (args, exec) => {
    try {
      const r = await post(
        '/feishu/doc/update',
        { url: args.url, title: args.title, replacements: args.replacements },
        exec.signal,
      );
      if (!r.ok) return `无法修改文档：${r.error || '未知错误'}`;
      return formatDocUpdateResult(r);
    } catch (err) {
      return `无法修改文档：${err.message}`;
    }
  });

  register('send_attachment', async (args, exec) => {
    try {
      const r = await post(
        '/attachment',
        { images: args.images ?? [], files: args.files ?? [], caption: args.caption ?? '' },
        exec.signal,
      );
      return formatAttachmentResult(r);
    } catch (err) {
      return `发送失败：${err.message}`;
    }
  });

  register('list_peers', async (_args, exec) => {
    try {
      const r = await post('/peers', {}, exec.signal);
      return formatPeersResult(r);
    } catch (err) {
      return `获取可协作 bot 失败：${err.message}`;
    }
  });

  register('ask_peer', async (args, exec) => {
    try {
      const r = await postLong('/relay/ask', { asks: args.asks }, exec.signal);
      return formatAskPeersResult(r);
    } catch (err) {
      return `协作请求失败：${err.message}`;
    }
  });

  // 按本轮环境动态注册插件工具：owner 或明确受信当轮 guest 且 guard URL/token 有效时注册。
  // 单个工具转换/注册失败隔离，保证其他工具与 pre-execute 守卫仍安装。
  try {
    const pluginGuard = resolvePluginGuardEnv(process.env);
    const pluginTools = pluginGuard ? resolvePluginTools(process.env) : [];
    for (const tool of pluginTools) {
      try {
        const schema = tool.inputSchema;
        const parameters = toDshParameters({
          properties: schema.properties ?? {},
          required: Array.isArray(schema.required) ? schema.required : [],
        });
        const spec = defineTool({
          name: tool.name,
          description: tool.description,
          parameters,
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: String(value) }],
          },
          execute: async (args, exec) => {
            const r = await invokePluginTool({
              guardUrl: pluginGuard.guardUrl,
              guardToken: pluginGuard.guardToken,
              tool: tool.name,
              args,
              signal: exec?.signal,
            });
            return r.text;
          },
        });
        ctx.tools.register(spec);
        registeredPluginTools.add(tool.name);
      } catch {
        // 忽略该动态工具失败。
      }
    }
  } catch {
    // 插件工具环境异常不阻断 pre-execute 守卫安装。
  }

  ctx.on('tools/pre-execute', async (exec, next) => {
    if (taskOnly) {
      if (exec.signal?.aborted) return { kind: 'cancel' };
      if (collabWeb && (exec.name === 'web_search' || exec.name === 'web_fetch')) return next();
      if (!registeredPluginTools.has(exec.name)) return { kind: 'deny', reason: '本轮只允许使用任务工具' };
      return next();
    }
    if (process.env.LARK_BRIDGE_NO_ORCA === '1') {
      const args = exec.arguments || {};
      if ((exec.name === 'skill' && (args.name || args.skill) === 'orchestration') ||
          (/^(shell|bash|exec|terminal)$/.test(exec.name) && /(?:^|[\s;/|&])orca(?:\s|$)/.test(args.command || args.cmd || ''))) {
        return { kind: 'deny', reason: '飞书团队协作请使用 Bridge' };
      }
    }
    if (role() !== 'guest') return next();
    if (exec.signal?.aborted) return { kind: 'cancel' };
    const tool = exec.name;
    if (AUTO_ALLOW.has(tool)) return next();
    if (registeredPluginTools.has(tool)) return next();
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
  // 使用独立管道，不能用模型输出或 stderr 代替守卫安装确认。
  if (process.env.LARK_DSH_READY_FD === '3') {
    writeSync(3, JSON.stringify({ ready: true, tools: [...registeredPluginTools] }) + '\n');
  }
}
