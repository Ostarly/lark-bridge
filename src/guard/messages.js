import { readFeishuMessage, searchFeishuMessages } from '../feishu.js';
import { errorMessage } from '../log.js';
import { maskSensitiveText } from '../outbound-audit.js';
import { sendJson, truncate } from './shared.js';

async function auditAndSendGuestMessages({ approvals, outboundAudit, log, res, run, token, content, query, title }) {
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

export async function searchMessages({ res, run, body, approvals, outboundAudit, cliPath, log }) {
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
    approvals, outboundAudit, log,
    res,
    run,
    token: body.token,
    content: result.content,
    query,
    title: '搜索本人飞书消息（含敏感内容）',
  });
}

export async function readMessage({ res, run, body, approvals, outboundAudit, cliPath, log }) {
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
    approvals, outboundAudit, log,
    res,
    run,
    token: body.token,
    content: result.content,
    query: messageId,
    title: '读取本人飞书消息（含敏感内容）',
  });
}
