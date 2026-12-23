import { errorMessage } from './log.js';

const DEFAULT_BASE = 'https://open.feishu.cn';
const MAX_REPLACEMENTS = 100;
const MAX_TITLE_LEN = 500;
const MAX_NEW_TEXT_LEN = 20_000;
const MAX_BLOCK_PAGES = 40;

function apiBase(domain) {
  return domain === 'lark' ? 'https://open.larksuite.com' : DEFAULT_BASE;
}

async function apiJson(url, { method = 'GET', token, body } = {}) {
  const headers = { 'content-type': 'application/json; charset=utf-8' };
  if (token) headers.authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    return { ok: false, error: `请求失败：${errorMessage(err)}` };
  }
  let data;
  try {
    data = await res.json();
  } catch {
    return { ok: false, error: `HTTP ${res.status}（响应不是 JSON）` };
  }
  if (!res.ok || (typeof data?.code === 'number' && data.code !== 0)) {
    const code = data?.code ?? res.status;
    const msg = data?.msg || `HTTP ${res.status}`;
    return { ok: false, error: `飞书接口报错 ${code}：${msg}` };
  }
  return { ok: true, data: data?.data ?? data };
}

/** 找块里承载文本元素的字段（text / heading1 / bullet ...）。 */
export function findTextContainer(block) {
  if (!block || typeof block !== 'object' || block.block_type === 1 || block.page) return null;
  for (const [key, value] of Object.entries(block)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.elements)) {
      return { key, container: value };
    }
  }
  return null;
}

function isTextRun(el) {
  return Boolean(el && el.text_run && typeof el.text_run === 'object' && typeof el.text_run.content === 'string');
}

function makeRun(run, content) {
  return { ...run, text_run: { ...run.text_run, content } };
}

/**
 * 在一段连续的 text_run 内替换。支持跨 run 匹配，同时保留：
 * - 未命中文本及其中间/前后的非文本元素（如 mention、链接等）；
 * - 未命中 run 的原有样式；
 * - 跨 run 命中时，新文本继承命中起点所在 run 的样式。
 */
function replaceInRunSegment(runs, replacements) {
  const contents = runs.map((el) => el.text_run.content);
  const full = contents.join('');
  // 每个起点只留最长候选。必须保留重叠起点：前一个候选可能被更早的匹配淘汰。
  const byStart = new Map();
  for (const [idx, { old_text: oldText, new_text: newText }] of replacements.entries()) {
    if (!oldText) continue;
    for (let at = full.indexOf(oldText); at >= 0; at = full.indexOf(oldText, at + 1)) {
      const end = at + oldText.length;
      if (!byStart.has(at) || byStart.get(at).end < end) {
        byStart.set(at, { start: at, end, new_text: newText, idx });
      }
    }
  }
  if (!byStart.size) return { elements: runs, counts: new Map() };
  const matches = [];
  for (let at = 0; at < full.length;) {
    const match = byStart.get(at);
    if (match) matches.push(match);
    at = match ? match.end : at + 1;
  }

  let offset = 0;
  let firstMatch = 0;
  const counts = new Map();
  const out = [];
  for (let i = 0; i < runs.length; i += 1) {
    const run = runs[i];
    const content = contents[i];
    const runStart = offset;
    offset += content.length;
    const runEnd = offset;
    let cursor = runStart;
    let touched = false;
    const pieces = [];
    while (firstMatch < matches.length && matches[firstMatch].end <= runStart) firstMatch++;
    for (let j = firstMatch; j < matches.length && matches[j].start < runEnd; j++) {
      const match = matches[j];
      touched = true;
      if (match.start >= runStart && match.start < runEnd) {
        if (match.start > cursor) {
          pieces.push(content.slice(cursor - runStart, match.start - runStart));
        }
        if (match.new_text) pieces.push(match.new_text);
        cursor = Math.min(match.end, runEnd);
        counts.set(match.idx, (counts.get(match.idx) || 0) + 1);
      } else {
        cursor = Math.max(cursor, Math.min(match.end, runEnd));
      }
    }
    if (!touched) {
      out.push(run);
    } else {
      if (cursor < runEnd) pieces.push(content.slice(cursor - runStart));
      const merged = pieces.join('');
      if (merged) out.push(makeRun(run, merged));
    }
  }
  return { elements: out, counts };
}

/**
 * 在单个块的 text elements 上做精确原文替换。
 * 文本以非 text_run 元素（例如 mention）为边界分段处理，避免误删非文本元素；
 * 跨 run 命中时只替换命中的字符范围，保留其它 run 及未命中文字的原有样式。
 * 同一批 replacements 都基于原始文本匹配，不会让上一条替换产生的新文本参与下一条匹配。
 */
export function replaceInElements(elements, replacements) {
  const next = (Array.isArray(elements) ? elements : []).map((el) => {
    if (isTextRun(el)) {
      return { ...el, text_run: { ...el.text_run } };
    }
    return el;
  });
  const countsByReplacement = new Map();
  const rebuilt = [];
  let i = 0;
  while (i < next.length) {
    if (!isTextRun(next[i])) {
      rebuilt.push(next[i]);
      i += 1;
      continue;
    }
    let j = i;
    while (j < next.length && isTextRun(next[j])) j += 1;
    const replaced = replaceInRunSegment(next.slice(i, j), replacements);
    for (const [idx, count] of replaced.counts) {
      countsByReplacement.set(idx, (countsByReplacement.get(idx) || 0) + count);
    }
    rebuilt.push(...replaced.elements);
    i = j;
  }
  const hits = [];
  replacements.forEach(({ old_text: oldText, new_text: newText }, idx) => {
    const count = countsByReplacement.get(idx) || 0;
    if (count > 0) hits.push({ old_text: oldText, new_text: newText, count });
  });
  return { changed: hits.length > 0, elements: rebuilt, hits };
}

export function normalizeUpdateInput({ title, replacements }) {
  if (title !== undefined && typeof title !== 'string') return { ok: false, error: 'title 必须是字符串' };
  const cleanTitle = title?.trim() || '';
  if (cleanTitle.length > MAX_TITLE_LEN) {
    return { ok: false, error: `标题过长（最多 ${MAX_TITLE_LEN} 字）` };
  }
  if (replacements !== undefined && !Array.isArray(replacements)) {
    return { ok: false, error: 'replacements 必须是数组' };
  }
  const list = replacements ?? [];
  if (list.length > MAX_REPLACEMENTS) {
    return { ok: false, error: `一次最多 ${MAX_REPLACEMENTS} 组替换` };
  }
  const clean = [];
  const seenOld = new Map();
  for (const item of list) {
    if (typeof item?.old_text !== 'string' || typeof item?.new_text !== 'string') {
      return { ok: false, error: 'replacements 里每项都必须包含字符串 old_text 和 new_text' };
    }
    const oldText = item.old_text;
    const newText = item.new_text;
    if (!oldText) return { ok: false, error: 'replacements 里的 old_text 不能为空' };
    if (newText.length > MAX_NEW_TEXT_LEN) {
      return { ok: false, error: 'new_text 过长' };
    }
    if (seenOld.has(oldText)) {
      if (seenOld.get(oldText) !== newText) {
        const preview = oldText.length > 40 ? `${oldText.slice(0, 40)}…` : oldText;
        return { ok: false, error: `替换指令冲突：同一原文「${preview}」对应了不同的新文本` };
      }
      continue;
    }
    seenOld.set(oldText, newText);
    clean.push({ old_text: oldText, new_text: newText });
  }
  if (!cleanTitle && clean.length === 0) {
    return { ok: false, error: '没有要修改的内容（title 和 replacements 至少填一个）' };
  }
  return { ok: true, title: cleanTitle, replacements: clean };
}

async function resolveDocxToken({ base, token, doc, log }) {
  if (doc.type === 'docx' || doc.type === 'doc' || doc.type === 'docs') {
    return { ok: true, docToken: doc.token };
  }
  if (doc.type === 'wiki') {
    const node = await apiJson(`${base}/open-apis/wiki/v2/spaces/get_node?token=${encodeURIComponent(doc.token)}`, {
      token,
    });
    if (!node.ok) return { ok: false, error: `解析 wiki 节点失败：${node.error}` };
    const objType = node.data?.node?.obj_type;
    const objToken = node.data?.node?.obj_token;
    if (objType !== 'docx') {
      return { ok: false, error: `仅支持修改 docx 文档（当前 wiki 节点类型：${objType || '未知'}）` };
    }
    if (!objToken) return { ok: false, error: 'wiki 节点缺少 obj_token' };
    return { ok: true, docToken: objToken };
  }
  log?.info?.('不支持的文档类型', { type: doc.type });
  return { ok: false, error: `仅支持修改 docx/wiki 文档（当前链接类型：${doc.type}）` };
}

async function fetchAllBlocks({ base, token, docToken }) {
  const blocks = [];
  const cursors = new Set();
  const blockIds = new Set();
  let pageToken = '';
  for (let page = 0; page < MAX_BLOCK_PAGES; page += 1) {
    const url = `${base}/open-apis/docx/v1/documents/${docToken}/blocks?page_size=500${
      pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ''
    }`;
    const r = await apiJson(url, { token });
    if (!r.ok) return { ok: false, error: r.error };
    const { items, has_more: hasMore, page_token: next } = r.data ?? {};
    if (!Array.isArray(items) || typeof hasMore !== 'boolean') {
      return { ok: false, error: '分页响应缺少有效的 items 或 has_more，文档未完整读取' };
    }
    for (const block of items) {
      const id = block?.block_id;
      if (typeof id !== 'string' || !id.trim() || blockIds.has(id)) {
        return { ok: false, error: '文档块 ID 缺失或重复，文档未完整读取' };
      }
      blockIds.add(id);
      if (id !== docToken) blocks.push(block);
    }
    if (!hasMore) return { ok: true, blocks };
    if (typeof next !== 'string' || !next.trim() || cursors.has(next)) {
      return { ok: false, error: '分页游标缺失或重复，文档未完整读取' };
    }
    cursors.add(next);
    pageToken = next;
  }
  return { ok: false, error: `文档块超过 ${MAX_BLOCK_PAGES} 页上限，未完整读取` };
}

/**
 * 修改飞书云文档：文本替换 + 可选改标题。
 * 返回 { ok, status, docToken, titleUpdated, updatedBlocks, notFound, errors } 或 { ok:false, status:'failed', error }。
 */
export async function updateFeishuDoc({ appId, appSecret, domain, doc, title, replacements, log }) {
  const input = normalizeUpdateInput({ title, replacements });
  if (!input.ok) return { ...input, status: 'failed' };
  if (!appId || !appSecret) return { ok: false, status: 'failed', error: '飞书应用凭据未配置' };
  const base = apiBase(domain);
  const tk = await apiJson(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    body: { app_id: appId, app_secret: appSecret },
  });
  if (!tk.ok) return { ok: false, status: 'failed', error: `获取 tenant token 失败：${tk.error}` };
  const token = tk.data?.tenant_access_token;
  if (!token) return { ok: false, status: 'failed', error: '获取 tenant token 失败' };

  const resolved = await resolveDocxToken({ base, token, doc, log });
  if (!resolved.ok) return { ...resolved, status: 'failed' };
  const docToken = resolved.docToken;

  const updatedBlocks = [];
  const errors = [];
  const remaining = new Set(input.replacements.map((r) => r.old_text));
  const plan = [];
  const failed = (error, notFound = []) => ({
    ok: false, status: 'failed', error, docToken, titleUpdated: false, updatedBlocks, notFound,
    errors: errors.length ? errors : [error],
  });

  // 在写标题前完成所有分页和正文匹配。页面根块只允许 title 写入。
  if (remaining.size) {
    const fetched = await fetchAllBlocks({ base, token, docToken });
    if (!fetched.ok) return failed(`读取文档块失败：${fetched.error}`);
    for (const block of fetched.blocks) {
      const found = findTextContainer(block);
      if (!found) continue;
      const result = replaceInElements(found.container.elements, input.replacements);
      if (!result.changed) continue;
      for (const hit of result.hits) remaining.delete(hit.old_text);
      plan.push({ id: block.block_id, elements: result.elements });
    }
  }
  const notFound = [...remaining];
  const patch = (id, elements) => apiJson(
    `${base}/open-apis/docx/v1/documents/${docToken}/blocks/${id}?document_revision_id=-1`,
    { method: 'PATCH', token, body: { update_text_elements: { elements } } },
  );
  if (input.title) {
    const result = await patch(docToken, [{ text_run: { content: input.title } }]);
    if (!result.ok) return failed(`修改标题失败：${result.error}`, notFound);
  }
  for (const { id, elements } of plan) {
    const result = await patch(id, elements);
    if (result.ok) updatedBlocks.push(id);
    else errors.push(`块 ${id} 更新失败：${result.error}`);
  }
  const titleUpdated = Boolean(input.title);
  if (!titleUpdated && !updatedBlocks.length) {
    const error = errors.length
      ? `文档更新失败：${errors.join('；')}`
      : `文档里没找到要替换的原文：${notFound.join('；')}`;
    return failed(error, notFound);
  }
  const status = errors.length || notFound.length ? 'partial' : 'success';
  return { ok: true, status, docToken, titleUpdated, updatedBlocks, notFound, errors };
}
