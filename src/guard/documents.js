import { checkDocSharedWithGroup, fetchDocContent, parseFeishuDocUrl } from '../feishu.js';
import { normalizeUpdateInput, updateFeishuDoc } from '../feishu-doc-write.js';
import { isAutoApprovedGuest } from './policy.js';
import { sendJson, truncate } from './shared.js';

/** 访客在自己消息里发出的飞书文档链接：只读查看免本人授权。 */
function isOwnDocLink(doc, run) {
  const text = String(run?.requestText || '');
  if (!text) return false;
  if (text.includes(doc.url) || text.includes(doc.token)) return true;
  // 正文里的链接可能被截断/带额外参数，按路径里的 type/token 片段再匹配一次。
  return text.includes(`/${doc.type}/${doc.token}`);
}

async function authorizeDocument({ res, run, body, approvals, config, cliPath, log }, doc, input) {
  const editing = Boolean(input);
  const kind = editing ? 'doc_edit' : 'doc';
  if (run.role !== 'guest' || run.roundAllowed?.has(kind) || isAutoApprovedGuest(run, config)) return true;
  if (isOwnDocLink(doc, run)) {
    log.info(editing ? '访客修改自己发送的文档链接，免授权' : '访客自己发送的文档链接，免授权读取',
      { url: doc.url, scope: run.scope });
    return true;
  }
  const share = await checkDocSharedWithGroup({ cliPath, url: doc.url, chatId: run.chatId, log });
  if (share.shared) {
    log.info(editing ? '文档已向群开放，免授权修改' : '文档已向群开放，免授权读取',
      { url: doc.url, reason: share.reason, scope: run.scope });
    return true;
  }
  const detail = editing ? truncate([
    doc.url,
    input.title ? `改标题：${input.title}` : '',
    input.replacements.length ? `替换 ${input.replacements.length} 处文本` : '',
  ].filter(Boolean).join('；'), 500) : doc.url;
  const decision = await approvals.request({
    token: body.token, kind, title: editing ? '修改飞书文档' : '读取飞书文档', detail,
  });
  if (decision !== 'deny') return true;
  log.info(editing ? '访客文档修改被拒绝' : '访客文档访问被拒绝', { url: doc.url, scope: run.scope });
  sendJson(res, 200, { ok: false, error: editing ? '本人未授权修改该文档' : '本人未授权访问该文档' });
  return false;
}

export async function readDocument(request) {
  const { res, body, cliPath, log } = request;
  const doc = parseFeishuDocUrl(body.url);
  if (!doc) {
    sendJson(res, 200, { ok: false, error: '不是有效的飞书文档链接（支持 docx/docs/wiki/sheets/base 等）' });
    return;
  }
  if (!await authorizeDocument(request, doc)) return;
  const result = await fetchDocContent({ cliPath, url: doc.url, log });
  if (!result.ok) {
    sendJson(res, 200, { ok: false, error: `读取文档失败：${result.error}` });
    return;
  }
  sendJson(res, 200, { ok: true, content: result.content });
}

export async function updateDocument(request) {
  const { res, run, body, config, log } = request;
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
  if (!await authorizeDocument(request, doc, input)) return;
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
}
