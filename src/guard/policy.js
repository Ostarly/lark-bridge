import { isAbsolute, relative, resolve } from 'node:path';
import { evaluateGuestReadRisk } from '../guest-risk.js';
import { expandPath, sendJson, truncate } from './shared.js';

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

export function isAutoApprovedGuest(run, config) {
  if (run?.role !== 'guest') return false;
  const openId = run.guest?.openId;
  if (!openId) return false;
  const rules = config?.guest?.autoApprove;
  if (!Array.isArray(rules) || rules.length === 0) return false;
  return rules.some((item) => item?.chatId === run.chatId && item?.openId === openId);
}

export async function handleGuard({ res, run, body, approvals, config, log }) {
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
}
