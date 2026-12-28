import { statSync } from 'node:fs';
import { basename } from 'node:path';
import { errorMessage } from '../log.js';
import { formatBytes } from '../media.js';
import { expandPath, sendJson, truncate } from './shared.js';

export async function handleAttachment({ res, run, body, approvals, channel, config, log }) {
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
      prepared.push({ ...item, fullPath });
    } catch {
      errors.push(`文件不存在或无法读取：${item.input}`);
    }
  }
  const groupDelivery = run.chatType === 'group' && prepared.length > 0;
  if (groupDelivery && run.roundDenied) {
    sendJson(res, 200, { ok: false, error: '本人已拒绝本轮发送' });
    return;
  }
  const directOwnerReply = run.directOwnerMessageId && run.sendOpts?.replyInThread === true &&
    run.sendOpts.replyTo === run.directOwnerMessageId;
  if (groupDelivery && !directOwnerReply && !run.roundAllowed?.has('attachment')) {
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
}
