const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const TABLE_DELIMITER_RE = /^ {0,3}\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const HEADING_RE = /^ {0,3}(#{1,6})\s+/;
const HR_RE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const LIST_RE = /^ {0,3}(?:[-*+]|\d+[.)])\s+/;
const PROTECTED_RE = /`[^`\n]+`|\[[^\]\n]*\]\([^)\n]*\)|https?:\/\/[^\s<>()]+/g;

function isTableStart(lines, index) {
  if (index + 1 >= lines.length || !lines[index].includes('|')) return false;
  return TABLE_DELIMITER_RE.test(lines[index + 1]);
}

function isSpecialStart(lines, index) {
  const line = lines[index];
  return FENCE_RE.test(line) || HEADING_RE.test(line) || HR_RE.test(line) ||
    LIST_RE.test(line) || isTableStart(lines, index);
}

/** 将 Markdown 拆成保留语义的块；围栏代码中的管道和标题不参与结构识别。 */
export function parseMarkdownBlocks(source) {
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    if (!lines[i].trim()) {
      i += 1;
      continue;
    }
    const line = lines[i];
    const fence = line.match(FENCE_RE);
    if (fence) {
      const marker = fence[1];
      const close = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}\\s*$`);
      let end = i + 1;
      while (end < lines.length && !close.test(lines[end])) end += 1;
      const hasClose = end < lines.length;
      blocks.push({
        kind: 'code',
        lang: line.slice(marker.length).trim(),
        text: lines.slice(i, hasClose ? end + 1 : end).join('\n'),
      });
      i = hasClose ? end + 1 : end;
      continue;
    }
    if (isTableStart(lines, i)) {
      let end = i + 2;
      while (end < lines.length && lines[end].trim() && lines[end].includes('|')) end += 1;
      blocks.push({ kind: 'table', text: lines.slice(i, end).join('\n') });
      i = end;
      continue;
    }
    const heading = line.match(HEADING_RE);
    if (heading) {
      blocks.push({ kind: 'heading', level: heading[1].length, text: line });
      i += 1;
      continue;
    }
    if (HR_RE.test(line)) {
      blocks.push({ kind: 'rule', text: line });
      i += 1;
      continue;
    }
    if (LIST_RE.test(line)) {
      let end = i + 1;
      while (end < lines.length && lines[end].trim()) {
        if (isSpecialStart(lines, end) && !LIST_RE.test(lines[end])) break;
        if (!/^\s+/.test(lines[end]) && !LIST_RE.test(lines[end])) break;
        end += 1;
      }
      blocks.push({ kind: 'list', text: lines.slice(i, end).join('\n') });
      i = end;
      continue;
    }
    let end = i + 1;
    while (end < lines.length && lines[end].trim() && !isSpecialStart(lines, end)) end += 1;
    blocks.push({ kind: 'paragraph', text: lines.slice(i, end).join('\n') });
    i = end;
  }
  return blocks;
}

export function countMarkdownTables(markdown) {
  // 只解析 Markdown 原文中的结构，Fence 内文本不参与表格计数。
  let count = 0;
  let inFence = null;
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (inFence) {
      if (line.trim().startsWith(inFence[0].repeat(inFence.length))) inFence = null;
      continue;
    }
    const fence = line.match(FENCE_RE);
    if (fence) {
      inFence = fence[1];
      continue;
    }
    if (isTableStart(lines, i)) {
      count += 1;
      i += 1;
      while (i + 1 < lines.length && lines[i + 1].trim() && lines[i + 1].includes('|')) i += 1;
    }
  }
  return count;
}

function protectRanges(text) {
  const ranges = [];
  PROTECTED_RE.lastIndex = 0;
  let match;
  while ((match = PROTECTED_RE.exec(text))) {
    ranges.push([match.index, match.index + match[0].length]);
  }
  return ranges;
}

function insideProtected(index, ranges) {
  return ranges.find(([start, end]) => index > start && index < end) || null;
}

/** 切分文本但不切断 Markdown 链接、裸 URL、行内代码或代理对。link_atom 表示不可再拆。 */
export function splitTextSafely(text, maxChars = 3000) {
  const source = String(text ?? '');
  if (source.length <= maxChars) return [source];
  const ranges = protectRanges(source);
  const mid = Math.min(source.length - 1, Math.max(1, maxChars));
  let cut = -1;
  for (let distance = 0; distance <= Math.min(source.length, 400); distance += 1) {
    for (const candidate of distance === 0 ? [mid] : [mid + distance, mid - distance]) {
      if (candidate <= 0 || candidate >= source.length || candidate > maxChars) continue;
      if (insideProtected(candidate, ranges)) continue;
      const prev = source[candidate - 1];
      const next = source[candidate];
      if (/[\uD800-\uDBFF]/.test(prev) && /[\uDC00-\uDFFF]/.test(next)) continue;
      if (/[\n，。；！？、,.;!?\s]/.test(prev) || /[\n，。；！？、,.;!?\s]/.test(next)) {
        cut = candidate;
        break;
      }
    }
    if (cut > 0) break;
  }
  if (cut <= 0) {
    for (let candidate = mid; candidate >= 1; candidate -= 1) {
      if (insideProtected(candidate, ranges)) continue;
      if (/[\uD800-\uDBFF]/.test(source[candidate - 1]) && /[\uDC00-\uDFFF]/.test(source[candidate])) continue;
      cut = candidate;
      break;
    }
  }
  if (cut <= 0) {
    const [start, end] = ranges[0] || [0, 0];
    if (start === 0 && end >= source.length) return [source];
    cut = mid;
  }
  const head = source.slice(0, cut).trimEnd();
  const tail = source.slice(cut).trimStart();
  if (!head || !tail) return [source];
  return [head, ...splitTextSafely(tail, maxChars)];
}

function splitTableCells(line) {
  let text = line.trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1);
  const cells = [];
  let cell = '';
  let escaped = false;
  for (const ch of text) {
    if (escaped) {
      cell += ch;
      escaped = false;
    } else if (ch === '\\') {
      cell += ch;
      escaped = true;
    } else if (ch === '|') {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += ch;
    }
  }
  cells.push(cell.trim());
  return cells;
}

export function tableToMarkdownList(text) {
  const lines = String(text ?? '').split('\n');
  if (lines.length < 2) return text;
  const headers = splitTableCells(lines[0]);
  const rows = lines.slice(2);
  if (rows.length === 0) return headers.join(' · ');
  return rows.map((row) => {
    const cells = splitTableCells(row);
    const fields = headers.map((header, i) => `${header || `列${i + 1}`}：${cells[i] ?? ''}`);
    return `- ${fields.join('；')}`;
  }).join('\n');
}

function splitCodeBlock(block) {
  const lines = block.text.split('\n');
  const fence = block.text.match(FENCE_RE)?.[1] || '```';
  const closed = lines.length > 1 && /^\s*([`~]{3,})\s*$/.test(lines.at(-1));
  const opening = lines[0];
  const body = lines.slice(1, closed ? -1 : undefined);
  if (body.length === 0) return null;
  let left;
  let right;
  if (body.length > 1) {
    const middle = Math.ceil(body.length / 2);
    left = body.slice(0, middle).join('\n');
    right = body.slice(middle).join('\n');
  } else {
    const split = splitCodeLine(body[0]);
    if (!split) return null;
    [left, right] = split;
  }
  return [
    { kind: 'code', lang: block.lang, text: `${opening}\n${left}\n${fence}` },
    { kind: 'code', lang: block.lang, text: `${opening}\n${right}\n${fence}` },
  ];
}

function splitCodeLine(line) {
  if (line.length < 2) return null;
  const mid = Math.floor(line.length / 2);
  for (let i = mid; i > 0 && i < line.length; i += 1) {
    if (/[\uD800-\uDBFF]/.test(line[i - 1]) && /[\uDC00-\uDFFF]/.test(line[i])) continue;
    return [line.slice(0, i), line.slice(i)];
  }
  return null;
}

function splitTableBlock(block) {
  const lines = block.text.split('\n');
  if (lines.length < 3) return null;
  const header = lines.slice(0, 2);
  const rows = lines.slice(2);
  if (rows.length > 1) {
    const middle = Math.ceil(rows.length / 2);
    return [
      { kind: 'table', text: [...header, ...rows.slice(0, middle)].join('\n') },
      { kind: 'table', text: [...header, ...rows.slice(middle)].join('\n') },
    ];
  }
  const list = { kind: 'list', text: tableToMarkdownList(block.text) };
  return list.text === block.text ? null : [list];
}

function splitListBlock(block) {
  const lines = block.text.split('\n');
  if (lines.length > 1) {
    const middle = Math.ceil(lines.length / 2);
    return [
      { kind: 'list', text: lines.slice(0, middle).join('\n') },
      { kind: 'list', text: lines.slice(middle).join('\n') },
    ];
  }
  const prefix = lines[0].match(/^(\s*(?:[-*+]|\d+[.)])\s+)/)?.[1] || '';
  const content = lines[0].slice(prefix.length);
  const chunks = splitTextSafely(content, Math.max(20, Math.floor(content.length / 2)));
  if (chunks.length < 2) return null;
  return chunks.map((chunk, index) => ({
    kind: index === 0 ? 'list' : 'paragraph',
    text: index === 0 ? `${prefix}${chunk}` : chunk,
  }));
}

/** 把一个超限块二等分；链接等不可拆原子返回 null。 */
export function splitMarkdownBlock(block) {
  if (block.kind === 'code') return splitCodeBlock(block);
  if (block.kind === 'table') return splitTableBlock(block);
  if (block.kind === 'list') return splitListBlock(block);
  const chunks = splitTextSafely(block.text, Math.max(20, Math.floor(block.text.length / 2)));
  if (chunks.length < 2) return null;
  const [head, ...rest] = chunks;
  return [
    { ...block, kind: block.kind === 'heading' ? 'paragraph' : block.kind, text: head },
    { ...block, kind: block.kind === 'heading' ? 'paragraph' : block.kind, text: rest.join('\n') },
  ];
}

export function chunkText(text, maxChars = 3000, maxBytes = 140000) {
  const chunks = [];
  let rest = String(text ?? '');
  while (rest.length > 0) {
    if (rest.length <= maxChars && Buffer.byteLength(rest, 'utf8') <= maxBytes) {
      chunks.push(rest);
      break;
    }
    const [head, ...tails] = splitTextSafely(rest, Math.min(maxChars, Math.max(1, rest.length - 1)));
    if (!head || head === rest || Buffer.byteLength(head, 'utf8') > maxBytes) {
      // 超过纯文本上限的单个原子内容也必须给出明确失败，不能静默切 URL。
      throw new Error('内容超出纯文本消息限制，无法安全拆分');
    }
    chunks.push(head);
    rest = tails.join('\n');
  }
  return chunks;
}
