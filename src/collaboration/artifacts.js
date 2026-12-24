import { createHash } from 'node:crypto';
import {
  copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync,
} from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { basename, extname, join, relative, resolve } from 'node:path';
import { CollabError } from './errors.js';

function safeSegment(value, label) {
  const text = String(value ?? '').trim();
  if (!text || /[/\\]|\.\./.test(text)) {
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
    teamId, projectId, workItemId, attemptId, artifacts = [], fallbackText = null,
  } = {}) {
    const base = join(
      this.rootDir,
      safeSegment(teamId, 'teamId'),
      safeSegment(projectId, 'projectId'),
      safeSegment(workItemId, 'workItemId'),
      safeSegment(attemptId, 'attemptId'),
    );
    mkdirSync(base, { recursive: true });
    let items = Array.isArray(artifacts) ? artifacts.filter(Boolean) : [];
    if (items.length === 0 && typeof fallbackText === 'string' && fallbackText.trim()) {
      items = [{ kind: 'output', name: 'result.md', content: fallbackText }];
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
      if (typeof item.sourcePath === 'string' && item.sourcePath.trim()) {
        copyFileSync(resolve(item.sourcePath), location);
      } else if (typeof item.content === 'string' || Buffer.isBuffer(item.content)) {
        writeFileSync(location, item.content);
      } else {
        throw new CollabError('成果缺少 content 或 sourcePath', 'invalid_artifact');
      }
      const data = readFileSync(location);
      frozen.push({
        kind,
        name: fileName,
        location,
        version: Number.isInteger(item.version) && item.version > 0 ? item.version : undefined,
        checksum: `sha256:${sha256(data)}`,
        size: data.length,
        metadata: item.metadata && typeof item.metadata === 'object' ? item.metadata : {},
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
