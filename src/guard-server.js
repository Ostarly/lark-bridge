import { statSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import {
  checkDocSharedWithGroup,
  fetchDocContent,
  parseFeishuDocUrl,
  resolveLarkCliPath,
  searchFeishuMessages,
  readFeishuMessage,
} from './feishu.js';
import { normalizeUpdateInput, updateFeishuDoc } from './feishu-doc-write.js';
import { evaluateGuestReadRisk } from './guest-risk.js';
import { errorMessage, log as defaultLog } from './log.js';
import { formatBytes } from './media.js';
import { listRecentNotices } from './notices.js';
import { auditSearchResults, maskSensitiveText } from './outbound-audit.js';
import { validatePluginTools } from '../dsh-plugin/lark-dsh-guard-shared.mjs';

const GUEST_AUTO_ALLOW = new Set([
  'web_search',
  'web_fetch',
  'skill',
  'todo_write',
  'feishu_read_doc',
  'feishu_search_messages',
  'feishu_update_doc',
  'get_recent_notices',
]);
const GUEST_APPROVAL_TOOLS = new Set(['read', 'read_image', 'glob', 'grep']);
const GUEST_ALLOWED_TOOLS = new Set([...GUEST_AUTO_ALLOW, ...GUEST_APPROVAL_TOOLS]);

const MAX_BODY_BYTES = 256 * 1024;
const MAX_PLUGIN_TOOL_BYTES = 64 * 1024;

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

function validPluginTools(list) {
  const valid = validatePluginTools(Array.isArray(list) ? list : []);
  if (valid.length === 0) return [];
  try {
    const serialized = JSON.stringify(valid);
    if (
      typeof serialized !== 'string' ||
      Buffer.byteLength(serialized, 'utf8') > MAX_PLUGIN_TOOL_BYTES
    ) {
      return [];
    }
    return valid;
  } catch {
    return [];
  }
}

const SAFE_PLUGIN_ERROR_CODES = new Set([
  'tool_conflict',
  'plugin_unavailable',
  'unknown_tool',
  'handler_missing',
  'untrusted_run',
]);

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

function isPathInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function expandPath(input, base) {
  let p = String(input ?? '').trim();
  if (p === '~') p = homedir();
  else if (p.startsWith('~/')) p = join(homedir(), p.slice(2));
  return resolve(base, p);
}

/** 只认短的直接发送指令；不从长任务、转述或工具的 caption 中提取授权。 */
function requestedAttachment(run, item) {
  const request = run.directAttachmentRequest;
  if (!request || request.length > 160 || /[\r\n]/.test(request)) return false;
  const text = request.trim().replace(/[。！!]$/, '').trim().replace(/^(?:麻烦|请)?(?:帮我)?\s*(?:把|将)?\s*/, '');
  const name = basename(item.fullPath);
  const send = '(?:发送?|传)(?:给我|到这里|到本群|到当前话题|回来|过来)';
  const match = text.match(new RegExp(`^(.+?)\\s*${send}(?:一份|一下)?$`))
    || text.match(new RegExp(`^${send}\\s*(?:一份|一张)?(.+)$`));
  if (!match) return false;
  const target = match[1].trim();
  if (target === name || target === item.fullPath) return true;
  if (!Number.isFinite(run.startedAt) || !(item.createdAt >= run.startedAt)) return false;
  if (/^(?:最新的?\s*)?(?:skill|技能|项目|代码|原型|文件)?\s*打包(?:成\s*zip)?$/i.test(target)) {
    return item.kind === 'file' && /\.(?:zip|tar\.gz|tgz|7z)$/i.test(name);
  }
  if (/^(?:截图|图片|这张图|图表)$/.test(target)) return /\.(?:png|jpe?g|webp|gif)$/i.test(name);
  return /^(?:这个|这份|该)?(?:文件|附件)$/.test(target) && item.kind === 'file';
}

function isOwnAttachmentRead(tool, input, run) {
  if (!run?.attachmentDir) return false;
  if (!['read', 'read_image', 'glob', 'grep'].includes(tool)) return false;
  const rawPath =
    typeof input === 'string'
      ? input
      : input && typeof input === 'object'
        ? (input.path ?? input.file_path ?? input.filePath ?? input.dir ?? input.directory)
        : undefined;
  if (typeof rawPath !== 'string' || !rawPath.trim()) return false;
  const fullPath = expandPath(rawPath, run.cwd || process.cwd());
  return isPathInside(run.attachmentDir, fullPath);
}

function isAutoApprovedGuest(run, config) {
  if (run?.role !== 'guest') return false;
  const openId = run.guest?.openId;
  if (!openId) return false;
  const rules = config?.guest?.autoApprove;
  if (!Array.isArray(rules) || rules.length === 0) return false;
  return rules.some((item) => item?.chatId === run.chatId && item?.openId === openId);
}

/** 访客在自己消息里发出的飞书文档链接：只读查看免本人授权。 */
function isOwnDocLink(doc, run) {
  const text = String(run?.requestText || '');
  if (!text) return false;
  if (text.includes(doc.url) || text.includes(doc.token)) return true;
  // 正文里的链接可能被截断/带额外参数，按路径里的 type/token 片段再匹配一次。
  return text.includes(`/${doc.type}/${doc.token}`);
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

  async function auditAndSendGuestMessages({ res, run, token, content, query, title }) {
    if (run.role !== 'guest') {
      sendJson(res, 200, { ok: true, content });
      return;
    }
    let audit;
    try {
      audit = await outboundAudit({
        content,
        requestText: run.requestText,
        query,
        log,
      });
    } catch (err) {
      const masked = maskSensitiveText(content);
      audit = {
        decision: 'ask',
        content: masked.text,
        passContent: '',
        masked: masked.count > 0,
        flagged: [],
        reason: `出口审计异常：${errorMessage(err)}`,
      };
    }
    if (audit.decision === 'ask' && !run.roundAllowed?.has('messages')) {
      const flaggedSummary =
        Array.isArray(audit.flagged) && audit.flagged.length > 0
          ? `命中 ${audit.flagged.length} 条：${audit.flagged
              .map((item) => `#${item.index + 1} ${item.reason}`)
              .join('；')}`
          : '';
      const detail = truncate(
        [`关键词：${query}`, audit.reason || '', flaggedSummary].filter(Boolean).join('；'),
        500,
      );
      const decision = await approvals.request({
        token,
        kind: 'messages',
        title,
        detail,
      });
      if (decision === 'deny') {
        log.info('访客敏感消息访问被拒绝', {
          scope: run.scope,
          flagged: audit.flagged?.length ?? 0,
        });
        sendJson(res, 200, {
          ok: true,
          content: audit.passContent || '（已过滤：消息涉及未授权的敏感信息）',
        });
        return;
      }
    }
    let out = typeof audit.content === 'string' ? audit.content : content;
    const notes = [];
    if (audit.masked) notes.push('部分敏感信息已脱敏');
    if (audit.decision === 'ask') notes.push('经本人授权返回');
    if (notes.length > 0) out = `${out}\n\n（${notes.join('；')}）`;
    log.info('访客消息出口审计', {
      scope: run.scope,
      decision: audit.decision,
      masked: Boolean(audit.masked),
      flagged: audit.flagged?.length ?? 0,
    });
    sendJson(res, 200, { ok: true, content: out });
  }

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
      if (pathname === '/plugin/tool') {
        const tool = typeof body.tool === 'string' ? body.tool.trim() : '';
        const args = body.args;
        if (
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
          invoke = () => pluginRegistry.handleTool(run.pluginContext, tool, args);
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
            ...run.pluginContext,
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
        }
        return;
      }

      if (pathname === '/attachment') {
        if (run.role !== 'owner') {
          sendJson(res, 200, { ok: false, error: '仅本人可以发送附件' });
          return;
        }
        if (!channel) {
          sendJson(res, 200, { ok: false, error: '附件服务不可用' });
          return;
        }
        const images = Array.isArray(body.images)
          ? body.images.filter((x) => typeof x === 'string' && x.trim())
          : [];
        const files = Array.isArray(body.files)
          ? body.files.filter((x) => typeof x === 'string' && x.trim())
          : [];
        const limits = config.attachments ?? {};
        const maxCount = Math.max(1, Number(limits.maxPerMessage) || 10);
        if (images.length + files.length > maxCount) {
          sendJson(res, 200, { ok: false, error: `一次最多发送 ${maxCount} 个附件` });
          return;
        }
        const caption = typeof body.caption === 'string' ? body.caption.trim().slice(0, 2000) : '';
        if (images.length + files.length === 0 && !caption) {
          sendJson(res, 200, { ok: false, error: '没有要发送的附件' });
          return;
        }
        const maxBytes = Math.max(0, Number(limits.maxOutboundMb ?? 50)) * 1024 * 1024;
        const baseDir = run.cwd || config.workspace || process.cwd();
        const items = [
          ...images.map((input) => ({ kind: 'image', input })),
          ...files.map((input) => ({ kind: 'file', input })),
        ];
        const prepared = [];
        const errors = [];
        for (const item of items) {
          const fullPath = expandPath(item.input, baseDir);
          try {
            const stat = statSync(fullPath);
            if (!stat.isFile()) {
              errors.push(`${item.input} 不是文件`);
              continue;
            }
            if (maxBytes > 0 && stat.size > maxBytes) {
              errors.push(`${basename(fullPath)} 超过大小限制（${formatBytes(maxBytes)}）`);
              continue;
            }
            prepared.push({ ...item, fullPath, createdAt: stat.birthtimeMs });
          } catch {
            errors.push(`文件不存在或无法读取：${item.input}`);
          }
        }
        const groupDelivery = run.chatType === 'group' && prepared.length > 0;
        if (groupDelivery && run.roundDenied) {
          sendJson(res, 200, { ok: false, error: '本人已拒绝本轮发送' });
          return;
        }
        if (groupDelivery && run.sendOpts?.replyInThread && run.sendOpts.replyTo &&
            items.length === 1 && requestedAttachment(run, prepared[0])) {
          // 在首次 await 前消费；不能把一次明确请求扩大为整轮放行。
          run.directAttachmentRequest = undefined;
        } else if (groupDelivery && !run.roundAllowed?.has('attachment')) {
          const names = prepared.map((item) => basename(item.fullPath)).join('、');
          const imageCount = prepared.filter((item) => item.kind === 'image').length;
          const fileCount = prepared.filter((item) => item.kind === 'file').length;
          const detail = truncate(
            [
              `图片 ${imageCount} 个，文件 ${fileCount} 个`,
              names ? `附件：${names}` : '',
              caption ? `说明：${caption}` : '',
            ]
              .filter(Boolean)
              .join('；'),
            500,
          );
          const decision = await approvals.request({
            token: body.token,
            kind: 'attachment',
            title: '在群内发送文件',
            detail,
            force: true,
          });
          if (decision === 'deny') {
            log.info('群内发送文件未授权', {
              scope: run.scope,
              images: imageCount,
              files: fileCount,
            });
            sendJson(res, 200, { ok: false, error: '本人未授权在群内发送文件' });
            return;
          }
        }
        const sent = [];
        if (caption && (prepared.length > 0 || items.length === 0)) {
          try {
            const result = await channel.send(run.chatId, { text: caption }, run.sendOpts ?? {});
            sent.push({ kind: 'caption', messageId: result?.messageId });
          } catch (err) {
            errors.push(`发送说明失败：${errorMessage(err)}`);
          }
        }
        for (const item of prepared) {
          try {
            const input =
              item.kind === 'image'
                ? { image: { source: item.fullPath } }
                : { file: { source: item.fullPath, fileName: basename(item.fullPath) } };
            const result = await channel.send(run.chatId, input, run.sendOpts ?? {});
            sent.push({
              kind: item.kind,
              name: basename(item.fullPath),
              messageId: result?.messageId,
            });
          } catch (err) {
            errors.push(`${basename(item.fullPath)} 发送失败：${errorMessage(err)}`);
          }
        }
        log.info('发送附件', {
          scope: run.scope,
          images: images.length,
          files: files.length,
          sent: sent.length,
          errors: errors.length,
        });
        sendJson(res, 200, { ok: errors.length === 0, sent, errors });
        return;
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
        if (isAutoApprovedGuest(run, config)) {
          log.info('访客免审放行', { tool, scope: run.scope });
          sendJson(res, 200, { decision: 'allow' });
          return;
        }
        if (GUEST_AUTO_ALLOW.has(tool)) {
          sendJson(res, 200, { decision: 'allow' });
          return;
        }
        if (isOwnAttachmentRead(tool, body.input, run)) {
          sendJson(res, 200, { decision: 'allow' });
          return;
        }
        const risk = evaluateGuestReadRisk({
          tool,
          input: body.input,
          baseCwd: run.cwd || config.workspace,
          workspace: config.workspace,
          native: Boolean(body.native),
        });
        if (risk.low) {
          log.info('访客低风险读取自动放行', { tool, scope: run.scope });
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
        if (run.role === 'guest' && !run.roundAllowed?.has('doc') && !isAutoApprovedGuest(run, config)) {
          if (isOwnDocLink(doc, run)) {
            log.info('访客自己发送的文档链接，免授权读取', { url: doc.url, scope: run.scope });
          } else {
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
        }
        const result = await fetchDocContent({ cliPath, url: doc.url, log });
        if (!result.ok) {
          sendJson(res, 200, { ok: false, error: `读取文档失败：${result.error}` });
          return;
        }
        sendJson(res, 200, { ok: true, content: result.content });
        return;
      }

      if (pathname === '/feishu/doc/update') {
        const doc = parseFeishuDocUrl(body.url);
        if (!doc) {
          sendJson(res, 200, { ok: false, error: '不是有效的飞书文档链接（支持 docx/wiki）' });
          return;
        }
        const input = normalizeUpdateInput({ title: body.title, replacements: body.replacements });
        if (!input.ok) {
          sendJson(res, 200, { ok: false, error: input.error });
          return;
        }
        if (run.role === 'guest' && !run.roundAllowed?.has('doc_edit') && !isAutoApprovedGuest(run, config)) {
          if (isOwnDocLink(doc, run)) {
            log.info('访客修改自己发送的文档链接，免授权', { url: doc.url, scope: run.scope });
          } else {
            const share = await checkDocSharedWithGroup({
              cliPath,
              url: doc.url,
              chatId: run.chatId,
              log,
            });
            if (share.shared) {
              log.info('文档已向群开放，免授权修改', { url: doc.url, reason: share.reason, scope: run.scope });
            } else {
              const detail = truncate(
                [
                  doc.url,
                  input.title ? `改标题：${input.title}` : '',
                  input.replacements.length ? `替换 ${input.replacements.length} 处文本` : '',
                ]
                  .filter(Boolean)
                  .join('；'),
                500,
              );
              const decision = await approvals.request({
                token: body.token,
                kind: 'doc_edit',
                title: '修改飞书文档',
                detail,
              });
              if (decision === 'deny') {
                log.info('访客文档修改被拒绝', { url: doc.url, scope: run.scope });
                sendJson(res, 200, { ok: false, error: '本人未授权修改该文档' });
                return;
              }
            }
          }
        }
        const result = await updateFeishuDoc({
          appId: config.appId,
          appSecret: config.appSecret,
          domain: config.domain,
          doc,
          title: input.title,
          replacements: input.replacements,
          log,
        });
        if (!result.ok) {
          sendJson(res, 200, {
            ok: false,
            status: result.status || 'failed',
            error: result.error,
            docToken: result.docToken,
            titleUpdated: Boolean(result.titleUpdated),
            updatedBlocks: result.updatedBlocks || [],
            notFound: result.notFound || [],
            errors: result.errors || [],
          });
          return;
        }
        log.info('修改飞书文档', {
          url: doc.url,
          scope: run.scope,
          role: run.role,
          blocks: result.updatedBlocks.length,
          titleUpdated: result.titleUpdated,
          notFound: result.notFound.length,
          errors: result.errors.length,
        });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/feishu/messages') {
        const query = typeof body.query === 'string' ? body.query.trim() : '';
        if (!query) {
          sendJson(res, 200, { ok: false, error: '搜索关键词不能为空' });
          return;
        }
        const limit = Math.min(20, Math.max(1, Number.parseInt(String(body.limit ?? 10), 10) || 10));
        const result = await searchFeishuMessages({ cliPath, query, limit, log });
        if (!result.ok) {
          sendJson(res, 200, { ok: false, error: `搜索飞书消息失败：${result.error}` });
          return;
        }
        await auditAndSendGuestMessages({
          res,
          run,
          token: body.token,
          content: result.content,
          query,
          title: '搜索本人飞书消息（含敏感内容）',
        });
        return;
      }

      if (pathname === '/feishu/message') {
        const messageId = String(body.messageId ?? body.message_id ?? '').trim();
        if (!messageId) {
          sendJson(res, 200, { ok: false, error: 'messageId 不能为空' });
          return;
        }
        const result = await readFeishuMessage({ cliPath, messageId, log });
        if (!result.ok) {
          sendJson(res, 200, { ok: false, error: `读取飞书消息失败：${result.error}` });
          return;
        }
        await auditAndSendGuestMessages({
          res,
          run,
          token: body.token,
          content: result.content,
          query: messageId,
          title: '读取本人飞书消息（含敏感内容）',
        });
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
