import { errorMessage } from './log.js';

const DEFAULT_BASE = 'https://open.feishu.cn';
const MAX_REPLACEMENTS = 100;
const MAX_TITLE_LEN = 500;
const MAX_NEW_TEXT_LEN = 20_000;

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
  if (!block || typeof block !== 'object') return null;
  for (const [key, value] of Object.entries(block)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.elements)) {
      return { key, container: value };
    }
  }
  return null;
}

function plainTextOf(elements) {
  return elements
    .map((el) => (el && typeof el.text_run?.content === 'string' ? el.text_run.content : ''))
    .join('');
}

/**
 * 在单个块的 text elements 上做精确原文替换。
 * 优先在同一个 text_run 内替换（保留原有样式）；跨 run 命中时退化为合并成一个 run。
 */
export function replaceInElements(elements, replacements) {
  let next = (Array.isArray(elements) ? elements : []).map((el) => {
    if (el && el.text_run && typeof el.text_run === 'object') {
      return { ...el, text_run: { ...el.text_run } };
    }
    return el;
  });
  let changed = false;
  const hits = [];
  for (const { old_text: oldText, new_text: newText } of replacements) {
    let count = 0;
    for (const el of next) {
      if (typeof el?.text_run?.content === 'string' && el.text_run.content.includes(oldText)) {
        const parts = el.text_run.content.split(oldText);
        count += parts.length - 1;
        el.text_run.content = parts.join(newText);
      }
    }
    if (count === 0) {
      const plain = plainTextOf(next);
      if (plain.includes(oldText)) {
        const parts = plain.split(oldText);
        count += parts.length - 1;
        const firstRun = next.find((el) => el?.text_run);
        const style = firstRun?.text_run?.text_element_style;
        next = [
          {
            text_run: {
              content: parts.join(newText),
              ...(style ? { text_element_style: { ...style } } : {}),
            },
          },
        ];
      }
    }
    if (count > 0) {
      changed = true;
      hits.push({ old_text: oldText, new_text: newText, count });
    }
  }
  return { changed, elements: next, hits };
}

export function normalizeUpdateInput({ title, replacements }) {
  const cleanTitle = typeof title === 'string' ? title.trim() : '';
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
  for (const item of list) {
    const oldText = typeof item?.old_text === 'string' ? item.old_text : '';
    const newText = typeof item?.new_text === 'string' ? item.new_text : '';
    if (!oldText) return { ok: false, error: 'replacements 里的 old_text 不能为空' };
    if (newText.length > MAX_NEW_TEXT_LEN) {
      return { ok: false, error: 'new_text 过长' };
    }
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
  let pageToken = '';
  for (let page = 0; page < 40; page += 1) {
    const url = `${base}/open-apis/docx/v1/documents/${docToken}/blocks?page_size=500${
      pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ''
    }`;
    const r = await apiJson(url, { token });
    if (!r.ok) return { ok: false, error: r.error };
    const items = Array.isArray(r.data?.items) ? r.data.items : [];
    blocks.push(...items);
    if (!r.data?.has_more || !r.data?.page_token) break;
    pageToken = r.data.page_token;
  }
  return { ok: true, blocks };
}

/**
 * 修改飞书云文档：文本替换 + 可选改标题。
 * 返回 { ok, docToken, titleUpdated, updatedBlocks, notFound, errors } 或 { ok:false, error }。
 */
export async function updateFeishuDoc({ appId, appSecret, domain, doc, title, replacements, log }) {
  if (!appId || !appSecret) return { ok: false, error: '飞书应用凭据未配置' };
  const base = apiBase(domain);
  const tk = await apiJson(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    body: { app_id: appId, app_secret: appSecret },
  });
  if (!tk.ok) return { ok: false, error: `获取 tenant token 失败：${tk.error}` };
  const token = tk.data?.tenant_access_token;
  if (!token) return { ok: false, error: '获取 tenant token 失败' };

  const resolved = await resolveDocxToken({ base, token, doc, log });
  if (!resolved.ok) return resolved;
  const docToken = resolved.docToken;

  let titleUpdated = false;
  if (title) {
    const r = await apiJson(`${base}/open-apis/docx/v1/documents/${docToken}`, {
      method: 'PATCH',
      token,
      body: { title },
    });
    if (!r.ok) return { ok: false, error: `修改标题失败：${r.error}` };
    titleUpdated = true;
  }

  const updatedBlocks = [];
  const notFound = [];
  const errors = [];
  if (replacements.length > 0) {
    const fetched = await fetchAllBlocks({ base, token, docToken });
    if (!fetched.ok) return { ok: false, error: `读取文档块失败：${fetched.error}` };
    const remaining = new Set(replacements.map((r) => r.old_text));
    for (const block of fetched.blocks) {
      const found = findTextContainer(block);
      if (!found) continue;
      const result = replaceInElements(found.container.elements, replacements);
      if (!result.changed) continue;
      for (const hit of result.hits) remaining.delete(hit.old_text);
      const r = await apiJson(
        `${base}/open-apis/docx/v1/documents/${docToken}/blocks/${block.block_id}?document_revision_id=-1`,
        {
          method: 'PATCH',
          token,
          body: { update_text_elements: { elements: result.elements } },
        },
      );
      if (!r.ok) {
        errors.push(`块 ${block.block_id} 更新失败：${r.error}`);
        continue;
      }
      updatedBlocks.push(block.block_id);
    }
    notFound.push(...remaining);
  }

  if (updatedBlocks.length === 0 && errors.length === 0 && !titleUpdated) {
    return {
      ok: false,
      error: `文档里没找到要替换的原文：${notFound.join('；') || '（无）'}`,
      notFound,
    };
  }
  return { ok: true, docToken, titleUpdated, updatedBlocks, notFound, errors };
}
