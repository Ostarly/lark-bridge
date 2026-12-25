import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, writeFileSync,
} from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { basename, extname, join, relative, resolve } from 'node:path';
import { isSensitivePath } from '../guest-risk.js';
import { CollabError } from './errors.js';

function safeSegment(value, label) {
  const text = String(value ?? '').trim();
  if (!text || text === '.' || /[/\\]|\.\./.test(text)) {
    throw new CollabError(`${label} 路径片段无效`, 'invalid_artifact');
  }
  return text.replace(/[^A-Za-z0-9._-]/g, '_');
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function isInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/') && !rel.startsWith('\\'));
}

export const safeDraftName = name => typeof name === 'string' && /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,99}\.(txt|md|json|csv)$/iu.test(name) && !isSensitivePath(name);

// 正式协议是一行「交付文件：文件名」。旧版只识别明确标注的主交付件，不按目录、后缀或修改时间猜测。
export function declaredFile(text) {
  if (typeof text !== 'string') return null;
  const lines = text.trim().replaceAll('**', '').split(/\r?\n/);
  // 纯文本正文中出现文件名、示例命令或“已写入”不等于指定它为交付件。
  if (/^#\s/.test(lines[0])) return null;
  const names = new Set();
  for (const [i, line] of lines.entries()) {
    const marker = line.match(/^[-#\s]*(?:主交付|权威交付文件|(?:唯一)?(?:最终|冻结|正式)?交付(?:文件|件))(?:（[^）]*）)?(?:[：:\s]+(.*)|$)$/);
    const ref = marker ? marker[1] || lines[i + 1]?.replace(/^[-\s]+/, '') :
      line.match(/(?:已写入|已保存至|已保存到|以唯一冻结交付件)\s*(`[^`]+`|[^`\s，。；：]+\.(?:md|txt|json|csv)\b)/i)?.[1];
    if (!ref && !marker) continue;
    if (!ref) throw new CollabError('未指定主交付文件', 'invalid_artifact');
    const quoted = [...ref.matchAll(/`([^`]+)`/g)];
    if (quoted.length) {
      for (const match of quoted) names.add(match[1]);
    } else names.add(ref.trim());
  }
  if (names.size > 1) throw new CollabError('声明了多个主交付文件', 'invalid_artifact');
  return [...names][0] || null;
}

export function readDraft(root, projectId, workItemId, attemptId, file) {
  const dir = join(realpathSync(root), ...[projectId, workItemId, attemptId].map(id => safeSegment(id, '工作区')));
  if (realpathSync(dir) !== dir || !safeDraftName(file)) throw new CollabError('交付文件路径无效', 'invalid_artifact');
  const path = join(dir, file);
  if (!lstatSync(path).isFile()) throw new CollabError('交付件不是普通文件', 'invalid_artifact');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 200000) throw new CollabError('交付文件不可读或过大', 'invalid_artifact');
    const data = readFileSync(fd);
    if (data.length !== stat.size || !isUtf8(data) || data.includes(0) || !data.toString().trim()) throw new CollabError('交付文件为空或非文本', 'invalid_artifact');
    return data;
  } finally { closeSync(fd); }
}

// 在同一份字节上校验和解码，不能让截断内容或替代字符进入审查/交付。
export function readFrozenText(artifacts, limit = 200_000) {
  let remaining = limit;
  return artifacts.map(({ location, checksum, kind, version }) => {
    if (statSync(location).size > remaining) throw new CollabError('冻结成果超过全文审查上限', 'artifact_too_large');
    const data = readFileSync(location);
    remaining -= data.length;
    if (remaining < 0 || !isUtf8(data) || data.includes(0)) throw new CollabError('需要可完整读取的文本成果', 'invalid_artifact');
    if (`sha256:${sha256(data)}` !== checksum) throw new CollabError('冻结成果校验和变化', 'artifact_checksum_mismatch');
    return { kind, version, text: data.toString('utf8') };
  });
}

/** 冻结成果到受控目录：写入独立版本路径、计算校验和，后续审查只读该冻结版本。 */
export class ArtifactStore {
  constructor({ rootDir } = {}) {
    if (!rootDir || typeof rootDir !== 'string') {
      throw new CollabError('ArtifactStore 需要 rootDir', 'invalid_config');
    }
    this.rootDir = resolve(rootDir);
  }

  freeze({
    teamId, projectId, workItemId, attemptId, artifacts = [], fallbackText = null, workRoot, leaseGeneration, literalText = false,
  } = {}) {
    const base = join(
      this.rootDir,
      safeSegment(teamId, 'teamId'),
      safeSegment(projectId, 'projectId'),
      safeSegment(workItemId, 'workItemId'),
      safeSegment(attemptId, 'attemptId'),
      ...(leaseGeneration > 1 ? [`lease-${safeSegment(leaseGeneration, '租约')}`] : []),
    );
    mkdirSync(base, { recursive: true });
    let items = Array.isArray(artifacts) ? artifacts.filter(Boolean) : [];
    if (items.length === 0 && typeof fallbackText === 'string' && fallbackText.trim()) {
      const file = workRoot && !literalText && declaredFile(fallbackText);
      items = file ? [{ kind: 'output', name: file, sourcePath: file }] :
        [{ kind: 'output', name: 'result.md', content: fallbackText }];
    }
    if (items.length === 0) {
      throw new CollabError('执行结果没有可冻结成果', 'empty_artifact');
    }
    const usedNames = new Set();
    const frozen = [];
    items.forEach((item, index) => {
      const kind = safeSegment(item.kind || 'output', 'artifact.kind');
      let fileName;
      if (typeof item.name === 'string' && item.name.trim()) {
        const cleanName = basename(item.name.trim()).replace(/[^A-Za-z0-9._-]/g, '_');
        fileName = cleanName && cleanName !== '.' && cleanName !== '..' ? cleanName : `${kind}-${index}`;
      } else {
        const sourceExt = typeof item.sourcePath === 'string' ? extname(item.sourcePath) : '';
        fileName = `${kind}-${index}${sourceExt || '.txt'}`;
      }
      if (usedNames.has(fileName)) fileName = `${kind}-${index}-${fileName}`;
      usedNames.add(fileName);
      const location = join(base, fileName);
      if (!isInside(base, location)) throw new CollabError('成果路径越界', 'invalid_artifact');
      let source = item.content;
      let metadata = item.metadata && typeof item.metadata === 'object' ? item.metadata : {};
      if (item.sourcePath != null) {
        const name = basename(item.sourcePath);
        if (workRoot) {
          if (item.sourcePath !== name && item.sourcePath !== join(workRoot, projectId, workItemId, attemptId, name)) {
            throw new CollabError('成果路径越界', 'invalid_artifact');
          }
          source = readDraft(workRoot, projectId, workItemId, attemptId, name);
        } else source = readFileSync(resolve(item.sourcePath));
        metadata = { ...metadata, sourceName: name };
      }
      if (typeof source !== 'string' && !Buffer.isBuffer(source)) {
        throw new CollabError('成果缺少 content 或 sourcePath', 'invalid_artifact');
      }
      const checksum = `sha256:${sha256(source)}`;
      writeFileSync(location, source, { mode: 0o600, flag: 'wx' });
      this.verify(location, checksum);
      frozen.push({
        kind,
        name: fileName,
        location,
        version: Number.isInteger(item.version) && item.version > 0 ? item.version : undefined,
        checksum,
        size: Buffer.byteLength(source),
        metadata,
      });
    });
    return frozen;
  }

  verify(location, checksum) {
    let stat;
    try {
      stat = statSync(location);
    } catch {
      throw new CollabError(`成果不可读：${location}`, 'artifact_unreadable');
    }
    if (!stat.isFile()) throw new CollabError(`成果不是文件：${location}`, 'artifact_unreadable');
    const actual = `sha256:${sha256(readFileSync(location))}`;
    if (checksum && actual !== checksum) {
      throw new CollabError(`成果校验和变化：${location}`, 'artifact_checksum_mismatch');
    }
    return actual;
  }

  readText(location, maxBytes = 200_000) {
    const data = readFileSync(location);
    if (data.length > maxBytes) {
      return `${data.subarray(0, maxBytes).toString('utf8')}\n…（已截断）`;
    }
    return data.toString('utf8');
  }
}
