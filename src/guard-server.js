import { createServer } from 'node:http';
import {
  checkDocSharedWithGroup,
  fetchDocContent,
  parseFeishuDocUrl,
  resolveLarkCliPath,
  searchFeishuMessages,
} from './feishu.js';
import { errorMessage, log as defaultLog } from './log.js';

const GUEST_AUTO_ALLOW = new Set([
  'web_search',
  'web_fetch',
  'skill',
  'todo_write',
  'feishu_read_doc',
  'feishu_search_messages',
]);
const GUEST_APPROVAL_TOOLS = new Set(['read', 'read_image', 'glob', 'grep']);
const GUEST_ALLOWED_TOOLS = new Set([...GUEST_AUTO_ALLOW, ...GUEST_APPROVAL_TOOLS]);

const MAX_BODY_BYTES = 256 * 1024;

function truncate(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function toolTitle(tool) {
  if (tool === 'read') return '读取本地文件';
  if (tool === 'read_image') return '读取本地图片';
  if (tool === 'glob') return '搜索本地文件（glob）';
  if (tool === 'grep') return '搜索本地文件内容（grep）';
  return `使用工具 ${tool}`;
}

function summarizeArgs(input) {
  if (input === undefined || input === null) return '';
  if (typeof input === 'string') return truncate(input, 500);
  try {
    return truncate(JSON.stringify(input), 500);
  } catch {
    return String(input).slice(0, 500);
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
  });
  res.end(data);
}

/**
 * 本地 127.0.0.1 HTTP 服务：给桥专用 DSH 里的 guard 插件回调。
 * 只接受携带本次 run token 的请求；token 在 spawn 时通过环境变量注入。
 */
export async function startGuardServer({ approvals, config, log = defaultLog }) {
  const cliPath = resolveLarkCliPath(config);

  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST') {
        sendJson(res, 404, { error: 'not found' });
        return;
      }
      const { pathname } = new URL(req.url, 'http://127.0.0.1');
      const body = await readBody(req);
      const run = typeof body.token === 'string' ? approvals.getRun(body.token) : undefined;
      if (!run) {
        sendJson(res, 200, { decision: 'deny', reason: '无效的会话授权', ok: false, error: '无效的会话授权' });
        return;
      }

      if (pathname === '/guard') {
        const tool = typeof body.tool === 'string' ? body.tool : '';
        if (run.role !== 'guest') {
          sendJson(res, 200, { decision: 'allow' });
          return;
        }
        if (!GUEST_ALLOWED_TOOLS.has(tool)) {
          log.warn('访客尝试使用未允许的工具', { tool, scope: run.scope });
          sendJson(res, 200, { decision: 'deny', reason: `访客只读模式：不允许使用工具 ${tool}` });
          return;
        }
        if (GUEST_AUTO_ALLOW.has(tool)) {
          sendJson(res, 200, { decision: 'allow' });
          return;
        }
        if (run.roundAllowed?.has('tool')) {
          sendJson(res, 200, { decision: 'allow' });
          return;
        }
        const decision = await approvals.request({
          token: body.token,
          kind: 'tool',
          title: toolTitle(tool),
          detail: summarizeArgs(body.input),
        });
        if (decision === 'deny') {
          log.info('访客读请求被拒绝', { tool, scope: run.scope });
          sendJson(res, 200, { decision: 'deny', reason: '本人未授权本次访问' });
          return;
        }
        sendJson(res, 200, { decision: 'allow' });
        return;
      }

      if (pathname === '/feishu/doc') {
        const doc = parseFeishuDocUrl(body.url);
        if (!doc) {
          sendJson(res, 200, { ok: false, error: '不是有效的飞书文档链接（支持 docx/docs/wiki/sheets/base 等）' });
          return;
        }
        if (run.role === 'guest' && !run.roundAllowed?.has('doc')) {
          const share = await checkDocSharedWithGroup({
            cliPath,
            url: doc.url,
            chatId: run.chatId,
            log,
          });
          if (share.shared) {
            log.info('文档已向群开放，免授权读取', { url: doc.url, reason: share.reason, scope: run.scope });
          } else {
            const decision = await approvals.request({
              token: body.token,
              kind: 'doc',
              title: '读取飞书文档',
              detail: doc.url,
            });
            if (decision === 'deny') {
              log.info('访客文档访问被拒绝', { url: doc.url, scope: run.scope });
              sendJson(res, 200, { ok: false, error: '本人未授权访问该文档' });
              return;
            }
          }
        }
        const result = await fetchDocContent({ cliPath, url: doc.url, log });
        if (!result.ok) {
          sendJson(res, 200, { ok: false, error: `读取文档失败：${result.error}` });
          return;
        }
        sendJson(res, 200, { ok: true, content: result.content });
        return;
      }

      if (pathname === '/feishu/messages') {
        const query = typeof body.query === 'string' ? body.query.trim() : '';
        if (!query) {
          sendJson(res, 200, { ok: false, error: '搜索关键词不能为空' });
          return;
        }
        const limit = Math.min(20, Math.max(1, Number.parseInt(String(body.limit ?? 10), 10) || 10));
        if (run.role === 'guest' && !run.roundAllowed?.has('messages')) {
          const decision = await approvals.request({
            token: body.token,
            kind: 'messages',
            title: '搜索本人飞书消息',
            detail: `关键词：${truncate(query, 200)}`,
          });
          if (decision === 'deny') {
            log.info('访客消息检索被拒绝', { scope: run.scope });
            sendJson(res, 200, { ok: false, error: '本人未授权访问飞书消息' });
            return;
          }
        }
        const result = await searchFeishuMessages({ cliPath, query, limit, log });
        if (!result.ok) {
          sendJson(res, 200, { ok: false, error: `搜索飞书消息失败：${result.error}` });
          return;
        }
        sendJson(res, 200, { ok: true, content: result.content });
        return;
      }

      sendJson(res, 404, { error: 'not found' });
    } catch (err) {
      log.error('guard 请求异常', { error: errorMessage(err) });
      try {
        sendJson(res, 500, { ok: false, error: '内部错误' });
      } catch {
        // ignore
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}`;

  return {
    url,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}
