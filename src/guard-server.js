import { createServer } from 'node:http';
import { resolveLarkCliPath } from './feishu.js';
import { errorMessage, log as defaultLog } from './log.js';
import { listRecentNotices } from './notices.js';
import { auditSearchResults } from './outbound-audit.js';
import { sendJson } from './guard/shared.js';
import { handleGuard } from './guard/policy.js';
import { handlePlugin } from './guard/plugins.js';
import { handleAttachment } from './guard/attachments.js';
import { readDocument, updateDocument } from './guard/documents.js';
import { readMessage, searchMessages } from './guard/messages.js';

const MAX_BODY_BYTES = 256 * 1024;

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

/**
 * 本地 127.0.0.1 HTTP 服务：给桥专用 DSH 里的 guard 插件回调。
 * 只接受携带本次 run token 的请求；token 在 spawn 时通过环境变量注入。
 */
export async function startGuardServer({
  approvals,
  config,
  log = defaultLog,
  channel,
  stateDir,
  outboundAudit = auditSearchResults,
  pluginRegistry,
}) {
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

      // 协作能力只由本地已登记的运行上下文分配，不能回落到普通访客工具或个人审批。
      if (run.chatType === 'collab') {
        const result = pathname === '/plugin/tool' && run.delegated
          ? await run.delegated.invoke(body.tool, body.args || {})
          : { ok: false, decision: 'deny', error: '当前协作未授权该操作' };
        sendJson(res, 200, result);
        return;
      }
      if (run.taskOnly && pathname !== '/plugin/tool') {
        sendJson(res, 200, { ok: false, decision: 'deny', error: '当前仅允许使用任务工具' });
        return;
      }

      const request = { res, run, body, log };
      switch (pathname) {
        case '/plugin/tool':
          return await handlePlugin({ ...request, pluginRegistry });
        case '/attachment':
          return await handleAttachment({ ...request, approvals, channel, config });
        case '/guard':
          return await handleGuard({ ...request, approvals, config });
        case '/feishu/doc':
          return await readDocument({ ...request, approvals, config, cliPath });
        case '/feishu/doc/update':
          return await updateDocument({ ...request, approvals, config, cliPath });
        case '/feishu/messages':
          return await searchMessages({ ...request, approvals, outboundAudit, cliPath });
        case '/feishu/message':
          return await readMessage({ ...request, approvals, outboundAudit, cliPath });
      }

      if (pathname === '/notices') {
        const notices = stateDir
          ? listRecentNotices(stateDir, run.chatId, { limit: body.limit })
          : [];
        sendJson(res, 200, { ok: true, notices });
        return;
      }

      if (pathname === '/relay/ask') {
        if (run.role !== 'owner') {
          sendJson(res, 200, { ok: false, error: '仅本人发起的任务可以请求 bot 协作' });
          return;
        }
        if (typeof run.relayAsk !== 'function') {
          sendJson(res, 200, { ok: false, error: '当前运行不支持 bot 协作' });
          return;
        }
        const asks = Array.isArray(body.asks) ? body.asks : [];
        const result = await run.relayAsk(asks, body.timeoutSec);
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/peers') {
        if (run.role !== 'owner') {
          sendJson(res, 200, { ok: false, error: '仅本人发起的任务可以查看可协作 bot' });
          return;
        }
        if (typeof run.listPeers !== 'function') {
          sendJson(res, 200, { ok: false, error: '当前运行不支持 bot 协作' });
          return;
        }
        const peers = await run.listPeers();
        const list = Array.isArray(peers)
          ? peers.map((item) => ({ name: item.name, openId: item.openId }))
          : [];
        sendJson(res, 200, { ok: true, peers: list });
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

  // /relay/ask 可能等待数分钟；本地 run token 鉴权的短连接服务器不设 requestTimeout。
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;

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
