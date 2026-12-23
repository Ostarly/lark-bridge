import { normalizeLimits, cardFits } from './limits.js';
import {
  parseMarkdownBlocks,
  splitMarkdownBlock,
  tableToMarkdownList,
} from './markdown.js';

export class DeliveryPlanError extends Error {
  constructor(message, code = 'plan_failed') {
    super(message);
    this.name = 'DeliveryPlanError';
    this.code = code;
  }
}

const MAX_PAGES = 100;
const DRAFT_META = { pageNumber: 999, pageCount: 999 };

function sourceOf(blocks) {
  return blocks.map((block) => block.text).join('\n\n');
}

/**
 * 把原始 Markdown 装入完整卡片。renderPage 必须是纯同步函数；
 * 分页只改变排版，不调用模型，不丢弃正文。
 */
export function planMarkdownPages({
  markdown,
  renderPage,
  limits,
  degradeTables = false,
  maxPages = MAX_PAGES,
}) {
  const cfg = normalizeLimits(limits);
  let blocks = parseMarkdownBlocks(markdown);
  if (degradeTables) {
    blocks = blocks.map((block) => block.kind === 'table'
      ? { kind: 'list', text: tableToMarkdownList(block.text) }
      : block);
  }
  if (blocks.length === 0) return { pages: [] };

  const fitsPage = (pageBlocks, meta, last) => cardFits(
    renderPage({ blocks: pageBlocks, ...meta, last }),
    cfg,
  );

  const fitsAlone = (block) => fitsPage([block], DRAFT_META, true) && fitsPage([block], DRAFT_META, false);

  const ensureFit = (block, depth = 0) => {
    if (fitsAlone(block)) return [block];
    if (depth > 24) throw new DeliveryPlanError('内容拆分深度超限', 'split_depth');
    if (block.kind === 'table') {
      const lines = block.text.split('\n');
      if (lines.length <= 3) {
        const list = { kind: 'list', text: tableToMarkdownList(block.text) };
        if (list.text !== block.text) return ensureFit(list, depth + 1);
        // 单行表格转列表仍不缩小，交给普通文本切分。
        return splitTextBlock(block, depth);
      }
    }
    const parts = splitMarkdownBlock(block);
    if (!parts || parts.length < 2) {
      throw new DeliveryPlanError('单个内容块超出卡片限制且无法安全拆分', 'unbreakable_block');
    }
    const before = block.text.length;
    const progressed = parts.every((part) => part.text.length < before);
    if (!progressed) throw new DeliveryPlanError('内容块拆分未缩小', 'no_progress');
    return parts.flatMap((part) => ensureFit(part, depth + 1));
  };

  function splitTextBlock(block, depth) {
    const text = block.text;
    if (text.length < 2) {
      throw new DeliveryPlanError('单个内容块超出卡片限制且无法安全拆分', 'unbreakable_block');
    }
    const middle = Math.floor(text.length / 2);
    let splitAt = -1;
    for (let offset = 0; offset < text.length; offset += 1) {
      const candidates = [middle + offset, middle - offset];
      for (const pos of candidates) {
        if (pos <= 0 || pos >= text.length) continue;
        if (/[\uD800-\uDBFF]/.test(text[pos - 1]) && /[\uDC00-\uDFFF]/.test(text[pos])) continue;
        if (/[\n，。；！？、,.;!?\s]/.test(text[pos - 1]) || /[\n，。；！？、,.;!?\s]/.test(text[pos])) {
          splitAt = pos;
          break;
        }
      }
      if (splitAt > 0) break;
    }
    if (splitAt <= 0) {
      for (let pos = middle; pos > 0 && pos < text.length; pos += 1) {
        if (/[\uD800-\uDBFF]/.test(text[pos - 1]) && /[\uDC00-\uDFFF]/.test(text[pos])) continue;
        splitAt = pos;
        break;
      }
    }
    if (splitAt <= 0) throw new DeliveryPlanError('单个内容块超出卡片限制且无法安全拆分', 'unbreakable_block');
    const left = { ...block, kind: 'paragraph', text: text.slice(0, splitAt).trimEnd() };
    const right = { ...block, kind: 'paragraph', text: text.slice(splitAt).trimStart() };
    if (!left.text || !right.text) {
      throw new DeliveryPlanError('单个内容块超出卡片限制且无法安全拆分', 'unbreakable_block');
    }
    return [...ensureFit(left, depth + 1), ...ensureFit(right, depth + 1)];
  }

  const pieces = blocks.flatMap((block) => ensureFit(block));
  if (pieces.length > maxPages * 20) {
    throw new DeliveryPlanError('内容块数量异常，停止分页', 'too_many_pieces');
  }

  const drafts = [];
  let current = [];
  for (let index = 0; index < pieces.length; index += 1) {
    const piece = pieces[index];
    const isFinal = index === pieces.length - 1;
    if (current.length > 0) {
      const candidateFits = fitsPage([...current, piece], DRAFT_META, isFinal);
      if (candidateFits) {
        current.push(piece);
        if (isFinal) drafts.push({ blocks: current, last: true });
        continue;
      }
      drafts.push({ blocks: current, last: false });
      current = [];
      if (drafts.length >= maxPages) {
        throw new DeliveryPlanError('分页数量超出上限', 'too_many_pages');
      }
    }
    if (!fitsAlone(piece)) {
      throw new DeliveryPlanError('分片无法独立放入卡片', 'split_failed');
    }
    current = [piece];
    if (isFinal) drafts.push({ blocks: current, last: true });
  }
  if (current.length > 0 && drafts.at(-1)?.last !== true) {
    drafts.push({ blocks: current, last: true });
  }
  if (drafts.length > maxPages) throw new DeliveryPlanError('分页数量超出上限', 'too_many_pages');

  const pages = drafts.map((draft, index) => {
    const meta = { pageNumber: index + 1, pageCount: drafts.length };
    const card = renderPage({ blocks: draft.blocks, ...meta, last: draft.last });
    if (!cardFits(card, cfg)) {
      throw new DeliveryPlanError('最终分页超出卡片预算', 'final_page_overflow');
    }
    return {
      card,
      markdown: sourceOf(draft.blocks),
      blocks: draft.blocks,
      pageNumber: meta.pageNumber,
      pageCount: meta.pageCount,
      last: draft.last,
      bytes: Buffer.byteLength(JSON.stringify(card), 'utf8'),
    };
  });
  return { pages };
}
