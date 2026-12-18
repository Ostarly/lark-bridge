import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { extname, join } from 'node:path';

const MIME_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'application/json': '.json',
  'application/zip': '.zip',
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
  'video/mp4': '.mp4',
};

export function safeSegment(value, fallback = 'x') {
  const clean = String(value ?? '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+/, '')
    .slice(0, 80);
  return clean || fallback;
}

export function mediaScopeDir(mediaRoot, scope) {
  const slug = safeSegment(scope, 'scope');
  const hash = createHash('sha256').update(String(scope)).digest('hex').slice(0, 8);
  return join(mediaRoot, `${slug}-${hash}`);
}

export function sanitizeFileName(name, fallback = 'attachment') {
  let base = String(name ?? '').split(/[\\/]/).pop() ?? '';
  base = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
    .replace(/^\.+/, '');
  if (!base) base = fallback;
  if (base.length > 120) {
    const ext = extname(base).slice(0, 20);
    base = `${base.slice(0, 120 - ext.length)}${ext}`;
  }
  return base;
}

function extForContentType(contentType) {
  const mime = String(contentType ?? '').split(';')[0].trim().toLowerCase();
  return MIME_EXT[mime] || '';
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)}MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${n}B`;
}

/**
 * 下载一条消息里的图片/文件附件到 profile 的 media 目录。
 * 单项大小/总量/数量超限或下载失败都只记录 errors，不抛异常。
 */
export async function downloadInboundAttachments({
  channel,
  msg,
  scope,
  mediaRoot,
  limits,
  log,
}) {
  const resources = Array.isArray(msg?.resources) ? msg.resources : [];
  if (resources.length === 0) return { dir: null, files: [], errors: [] };

  const maxInbound = Math.max(0, Number(limits?.maxInboundMb) || 0) * 1024 * 1024;
  const maxTotal = Math.max(0, Number(limits?.maxTotalMb) || 0) * 1024 * 1024;
  const maxPerMessage = Math.max(1, Number(limits?.maxPerMessage) || 10);
  const dir = join(mediaScopeDir(mediaRoot, scope), safeSegment(msg.messageId, 'msg'));
  mkdirSync(dir, { recursive: true });

  const files = [];
  const errors = [];
  let total = 0;
  const count = Math.min(resources.length, maxPerMessage);
  if (resources.length > maxPerMessage) {
    errors.push(`附件数量超过 ${maxPerMessage} 个，已忽略多余部分`);
  }

  for (let i = 0; i < count; i += 1) {
    const resource = resources[i];
    const sdkType = resource.type === 'image' ? 'image' : 'file';
    const partPath = join(dir, `.download-${i}.part`);
    try {
      const result = await channel.downloadResourceToFile(
        msg.messageId,
        resource.fileKey,
        sdkType,
        partPath,
      );
      let size = Number(result?.bytesWritten);
      if (!Number.isFinite(size) && existsSync(partPath)) size = statSync(partPath).size;
      if (maxInbound > 0 && size > maxInbound) {
        unlinkSync(partPath);
        errors.push(
          `${resource.fileName || `${resource.type || '附件'} #${i + 1}`} 超过大小限制（${formatBytes(maxInbound)}）`,
        );
        continue;
      }
      if (maxTotal > 0 && total + size > maxTotal) {
        unlinkSync(partPath);
        errors.push(`附件总量超过限制（${formatBytes(maxTotal)}）`);
        continue;
      }
      const typeExt = extForContentType(result?.contentType);
      const originalName = resource.fileName ? sanitizeFileName(resource.fileName, `attachment-${i + 1}`) : '';
      let baseName = originalName;
      if (!baseName) {
        baseName = `attachment-${i + 1}${typeExt || (resource.type === 'image' ? '.png' : '.bin')}`;
      } else if (!extname(baseName)) {
        baseName += typeExt || (resource.type === 'image' ? '.png' : '.bin');
      }
      const finalPath = join(dir, `${i + 1}-${baseName}`);
      renameSync(partPath, finalPath);
      total += size;
      files.push({
        type: resource.type || 'file',
        name: resource.fileName || baseName,
        path: finalPath,
        size,
      });
    } catch (err) {
      try {
        if (existsSync(partPath)) unlinkSync(partPath);
      } catch {
        // ignore
      }
      const message = err instanceof Error ? err.message : String(err);
      errors.push(`${resource.fileName || `附件 #${i + 1}`} 下载失败：${message}`);
      log?.warn('附件下载失败', { messageId: msg?.messageId, error: message });
    }
  }
  return { dir, files, errors };
}

/** 清理超过 TTL 的附件目录；返回删除的目录数。 */
export function cleanupOldMedia(mediaRoot, ttlDays, { now = Date.now() } = {}) {
  const ttl = Number(ttlDays);
  if (!Number.isFinite(ttl) || ttl <= 0 || !existsSync(mediaRoot)) return 0;
  const cutoff = now - ttl * 24 * 60 * 60 * 1000;
  let removed = 0;
  let scopeNames = [];
  try {
    scopeNames = readdirSync(mediaRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return 0;
  }
  for (const scopeName of scopeNames) {
    const scopeDir = join(mediaRoot, scopeName);
    let messageNames = [];
    try {
      messageNames = readdirSync(scopeDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      continue;
    }
    for (const messageName of messageNames) {
      const dir = join(scopeDir, messageName);
      try {
        if (statSync(dir).mtimeMs < cutoff) {
          rmSync(dir, { recursive: true, force: true });
          removed += 1;
        }
      } catch {
        // 并发删除/无权限时忽略。
      }
    }
    try {
      if (readdirSync(scopeDir).length === 0) rmSync(scopeDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  return removed;
}
