import { countMarkdownTables } from './markdown.js';

export const DEFAULT_LIMITS = Object.freeze({
  maxCardBytes: 24000,
  maxElements: 160,
  maxTablesPerCard: 4,
  maxNativeTables: 4,
  maxMarkdownTablesPerComponent: 3,
});

export function normalizeLimits(overrides = {}) {
  const out = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(DEFAULT_LIMITS)) {
    if (Number.isFinite(overrides[key])) out[key] = overrides[key];
  }
  return out;
}

export function cardBytes(card) {
  return Buffer.byteLength(JSON.stringify(card), 'utf8');
}

/** 统计整卡预算；Markdown 表格与原生表格分开计数，Fence 内文本不计表。 */
export function inspectCard(card) {
  let elements = 0;
  let nativeTables = 0;
  let markdownTables = 0;
  let maxMarkdownTablesInComponent = 0;
  const walk = (value) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (typeof value.tag === 'string') {
      elements += 1;
      if (value.tag === 'table') nativeTables += 1;
      if (value.tag === 'markdown' && typeof value.content === 'string') {
        const count = countMarkdownTables(value.content);
        markdownTables += count;
        if (count > maxMarkdownTablesInComponent) maxMarkdownTablesInComponent = count;
      }
    }
    for (const child of Object.values(value)) walk(child);
  };
  walk(card);
  return {
    bytes: cardBytes(card),
    elements,
    nativeTables,
    markdownTables,
    maxMarkdownTablesInComponent,
  };
}

export function fitsLimits(card, limits = DEFAULT_LIMITS) {
  const stats = inspectCard(card);
  const cfg = normalizeLimits(limits);
  return {
    ok: stats.bytes <= cfg.maxCardBytes &&
      stats.elements <= cfg.maxElements &&
      stats.nativeTables <= cfg.maxNativeTables &&
      stats.markdownTables <= cfg.maxTablesPerCard &&
      stats.maxMarkdownTablesInComponent <= cfg.maxMarkdownTablesPerComponent,
    stats,
  };
}

export function cardFits(card, limits) {
  return fitsLimits(card, limits).ok;
}
