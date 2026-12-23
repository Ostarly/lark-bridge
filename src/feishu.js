import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAX_OUTPUT = 4 * 1024 * 1024;
export const DOC_CONTENT_LIMIT = 20_000;
export const MESSAGE_CONTENT_LIMIT = 20_000;

const PUBLIC_LINK_VALUES = new Set([
  'tenant_readable',
  'tenant_editable',
  'anyone_readable',
  'anyone_editable',
  'partner_tenant_readable',
  'partner_tenant_editable',
]);

function truncate(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}\n…（内容过长，已截断）` : s;
}

export function resolveLarkCliPath(config) {
  const configured = config.larkCli || process.env.LARK_CLI_PATH;
  if (configured) return configured;
  for (const p of ['/opt/homebrew/bin/lark-cli', '/usr/local/bin/lark-cli']) {
    if (existsSync(p)) return p;
  }
  return 'lark-cli';
}

/** 跑一条 lark-cli 命令（以本人 user 身份由调用方显式传 --as user）。 */
export function runLarkCli(cliPath, args, { timeoutMs = 60_000, signal } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cliPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 2000).unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      finish({ code: null, stdout, stderr, error: err.message });
    });
    child.on('close', (code, closeSignal) => {
      let json;
      try {
        json = JSON.parse(stdout.trim());
      } catch {
        json = undefined;
      }
      finish({ code, signal: closeSignal, stdout, stderr, json });
    });
  });
}

function parseJsonText(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    if (start >= 0) {
      try {
        return JSON.parse(trimmed.slice(start));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

function errorFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (typeof payload.error === 'string' && payload.error) return payload.error;
  if (payload.error && typeof payload.error === 'object') {
    if (typeof payload.error.message === 'string' && payload.error.message) {
      return payload.error.message;
    }
    if (Array.isArray(payload.error.missing_scopes) && payload.error.missing_scopes.length) {
      return `缺少飞书权限 scope：${payload.error.missing_scopes.join('、')}`;
    }
  }
  if (payload.ok === false && typeof payload.message === 'string' && payload.message) {
    return payload.message;
  }
  return null;
}

function larkError(res) {
  if (res.error) return res.error;
  if (res.json && res.json.ok === false) {
    return errorFromPayload(res.json) || 'lark-cli 返回失败';
  }
  if (res.code !== 0) {
    const parsed = parseJsonText(res.stderr) ?? parseJsonText(res.stdout);
    const message = errorFromPayload(parsed);
    if (message) return message;
    const lines = String(res.stderr || res.stdout || '')
      .trim()
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && line !== '}' && line !== ']');
    return (lines.at(-1) || `exit ${res.code}`).slice(0, 300);
  }
  return null;
}

/** 从文本里解析飞书云文档链接（docx/doc/docs/wiki/sheets/base/file/slides/...）。 */
export function parseFeishuDocUrl(input) {
  const text = String(input ?? '').trim();
  if (!text) return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!/(^|\.)(feishu\.cn|larksuite\.com)$/i.test(url.hostname)) return null;
  const m = url.pathname.match(
    /\/(docx|doc|docs|wiki|sheets|base|file|slides|mindnotes|minutes)\/([A-Za-z0-9_-]+)/,
  );
  if (!m) return null;
  return { url: url.toString(), type: m[1], token: m[2] };
}

function containsString(value, needle) {
  if (typeof value === 'string') return value === needle;
  if (Array.isArray(value)) return value.some((v) => containsString(v, needle));
  if (value && typeof value === 'object') {
    return Object.values(value).some((v) => containsString(v, needle));
  }
  return false;
}

function findPublicLinkValue(value) {
  if (typeof value === 'string') return PUBLIC_LINK_VALUES.has(value) ? value : undefined;
  if (Array.isArray(value)) {
    for (const v of value) {
      const hit = findPublicLinkValue(v);
      if (hit) return hit;
    }
    return undefined;
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) {
      const hit = findPublicLinkValue(v);
      if (hit) return hit;
    }
  }
  return undefined;
}

/**
 * 判断文档是否“已向当前群开放”：
 * - 协作者中出现该群 chat_id，或
 * - 链接分享为组织内可读/公开可读（等）。
 * 返回 { shared, reason, errors }。权限查询失败时 shared=false（交由本人授权兜底）。
 */
export async function checkDocSharedWithGroup({ cliPath, url, chatId, log }) {
  const errors = [];
  const member = await runLarkCli(cliPath, [
    'drive',
    '+member-list',
    '--token',
    url,
    '--as',
    'user',
    '--json',
  ]);
  const memberErr = larkError(member);
  if (memberErr) {
    errors.push(`member-list: ${memberErr}`);
  } else if (chatId && containsString(member.json?.data ?? member.json, chatId)) {
    return { shared: true, reason: '群协作者', errors };
  }

  const setting = await runLarkCli(cliPath, [
    'drive',
    '+permission-get-setting',
    '--token',
    url,
    '--as',
    'user',
    '--json',
  ]);
  const settingErr = larkError(setting);
  if (settingErr) {
    errors.push(`permission-get-setting: ${settingErr}`);
  } else {
    const hit = findPublicLinkValue(setting.json?.data ?? setting.json);
    if (hit) return { shared: true, reason: `链接分享(${hit})`, errors };
  }

  if (errors.length > 0) log?.warn('文档分享状态查询失败，按未共享处理', { url, errors });
  return { shared: false, reason: '未发现群协作者或公开链接分享', errors };
}

const DOC_KINDS = {
  docx: 'docx',
  doc: 'doc',
  docs: 'doc',
  wiki: 'wiki',
  sheet: 'sheet',
  sheets: 'sheet',
  base: 'bitable',
  bitable: 'bitable',
  slides: 'slides',
  mindnote: 'mindnote',
  mindnotes: 'mindnote',
  minutes: 'minutes',
  file: 'file',
};

function canonicalDocKind(type) {
  return DOC_KINDS[String(type ?? '').toLowerCase()] || '';
}

function safeUrl(url) {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function canonicalUrl(inputUrl, typePath, token) {
  const u = safeUrl(inputUrl);
  return u ? `${u.protocol}//${u.host}/${typePath}/${token}` : token;
}

function cliData(res) {
  return res.json?.data ?? res.json ?? {};
}

function asList(value) {
  return Array.isArray(value) ? value : [];
}

async function readDocx({ cliPath, url, kind, token, runCli }) {
  const docRef = canonicalUrl(url, kind === 'doc' ? 'doc' : 'docx', token);
  const res = await runCli(cliPath, [
    'docs',
    '+fetch',
    '--doc',
    docRef,
    '--as',
    'user',
    '--doc-format',
    'markdown',
    '--scope',
    'full',
  ]);
  const err = larkError(res);
  if (err) return { ok: false, error: err };
  const content = res.json?.data?.document?.content ?? res.json?.data?.content ?? res.stdout ?? '';
  return {
    ok: true,
    content: typeof content === 'string' ? content : JSON.stringify(content, null, 2),
  };
}

async function readSheet({ cliPath, url, token, runCli }) {
  const locator = token ? ['--spreadsheet-token', token] : ['--url', url];
  const infoRes = await runCli(cliPath, [
    'sheets',
    '+workbook-info',
    ...locator,
    '--as',
    'user',
    '--json',
  ]);
  const infoErr = larkError(infoRes);
  if (infoErr) return { ok: false, error: infoErr };
  const info = cliData(infoRes);
  const allSheets = asList(info.sheets).filter((sheet) => sheet && sheet.sheet_id);
  let sheets = allSheets.filter(
    (sheet) => !sheet.resource_type || sheet.resource_type === 'sheet',
  );
  if (!sheets.length) sheets = allSheets;
  if (!sheets.length) return { ok: false, error: '表格没有可读取的子表' };

  const u = safeUrl(url);
  const wantedSheet = u?.searchParams.get('sheet') || u?.searchParams.get('sheetId') || '';
  const wantedRange = u?.searchParams.get('range') || '';
  let selected = sheets;
  if (wantedSheet) {
    const hit = sheets.find(
      (sheet) => sheet.sheet_id === wantedSheet || sheet.sheet_name === wantedSheet,
    );
    if (hit) {
      selected = [hit];
    } else {
      selected = sheets.filter((sheet) => !sheet.is_hidden);
    }
  } else {
    selected = sheets.filter((sheet) => !sheet.is_hidden);
    if (!selected.length) selected = sheets;
  }

  const parts = [];
  for (const sheet of selected) {
    const args = [
      'sheets',
      '+csv-get',
      ...locator,
      '--sheet-id',
      sheet.sheet_id,
      '--as',
      'user',
      '--json',
    ];
    if (wantedRange && selected.length === 1) args.push('--range', wantedRange);
    const res = await runCli(cliPath, args);
    const err = larkError(res);
    if (err) return { ok: false, error: err };
    const data = cliData(res);
    const csv = data.annotated_csv ?? data.csv ?? '';
    const title = sheet.sheet_name || sheet.sheet_id;
    const suffix = data.has_more ? '\n…（该子表内容过长，仅返回部分）' : '';
    parts.push(`## ${title}\n${csv || '（空表）'}${suffix}`);
  }
  return { ok: true, content: parts.join('\n\n') };
}

function tableList(data) {
  if (Array.isArray(data)) return data;
  return asList(data.tables ?? data.items ?? data.data?.tables ?? data.data?.items);
}

async function readBase({ cliPath, url, token, runCli }) {
  const listRes = await runCli(cliPath, [
    'base',
    '+table-list',
    '--base-token',
    token,
    '--as',
    'user',
    '--json',
  ]);
  const listErr = larkError(listRes);
  if (listErr) return { ok: false, error: listErr };
  const tables = tableList(cliData(listRes)).filter((table) => table && (table.table_id || table.id));
  if (!tables.length) return { ok: false, error: '多维表格没有可读取的数据表' };

  const u = safeUrl(url);
  const wantedTable = u?.searchParams.get('table') || '';
  const viewId = u?.searchParams.get('view') || '';
  let selected = tables;
  if (wantedTable) {
    const hit = tables.filter(
      (table) =>
        table.table_id === wantedTable ||
        table.id === wantedTable ||
        table.name === wantedTable ||
        table.table_name === wantedTable,
    );
    if (hit.length) selected = hit;
  }

  const parts = [];
  for (const table of selected) {
    const tableId = table.table_id || table.id;
    const args = [
      'base',
      '+record-list',
      '--base-token',
      token,
      '--table-id',
      tableId,
      '--limit',
      '200',
      '--as',
      'user',
      '--json',
    ];
    if (viewId) args.push('--view-id', viewId);
    const res = await runCli(cliPath, args);
    const err = larkError(res);
    if (err) return { ok: false, error: err };
    const data = cliData(res);
    const title = table.name || table.table_name || tableId;
    parts.push(`## ${title}\n\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\``);
  }
  return { ok: true, content: parts.join('\n\n') };
}

async function readSlides({ cliPath, url, runCli }) {
  const res = await runCli(cliPath, [
    'slides',
    '+xml-get',
    '--presentation',
    url,
    '--as',
    'user',
    '--json',
  ]);
  const err = larkError(res);
  if (err) return { ok: false, error: err };
  const data = cliData(res);
  const content =
    data.xml_presentation?.content ??
    data.xmlPresentation?.content ??
    data.slide?.content ??
    data.content ??
    data.xml;
  if (!content) return { ok: false, error: '演示文稿未返回内容' };
  return {
    ok: true,
    content: typeof content === 'string' ? content : JSON.stringify(content, null, 2),
  };
}

function richText(items) {
  if (typeof items === 'string') return items;
  if (!Array.isArray(items)) return '';
  return items
    .map((item) => {
      if (typeof item === 'string') return item;
      if (!item || typeof item !== 'object') return '';
      return item.text?.content ?? item.content ?? item.text ?? '';
    })
    .join('');
}

function formatMindnote(data) {
  const nodes = Array.isArray(data?.nodes)
    ? data.nodes
    : Array.isArray(data?.items)
      ? data.items
      : Array.isArray(data)
        ? data
        : null;
  if (!nodes) return JSON.stringify(data, null, 2);
  const idOf = (node) => node.node_id ?? node.nodeId ?? node.id;
  const parentOf = (node) => node.parent_id ?? node.parentId;
  const ids = new Set(nodes.map(idOf).filter(Boolean));
  const children = new Map();
  const roots = [];
  for (const node of nodes) {
    const parent = parentOf(node);
    if (parent && ids.has(parent) && parent !== idOf(node)) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(node);
    } else {
      roots.push(node);
    }
  }
  if (!roots.length) roots.push(...nodes);
  const lines = [];
  const seen = new Set();
  const visit = (node, depth) => {
    const id = idOf(node);
    if (id && seen.has(id)) return;
    if (id) seen.add(id);
    const text = richText(node.texts);
    const notes = richText(node.notes);
    if (text || notes) {
      lines.push(`${'  '.repeat(depth)}- ${text}${notes ? `（备注：${notes}）` : ''}`);
    }
    for (const child of children.get(id) ?? []) visit(child, depth + 1);
  };
  for (const node of roots) visit(node, 0);
  for (const node of nodes) if (!seen.has(idOf(node))) visit(node, 0);
  return lines.length ? lines.join('\n') : JSON.stringify(data, null, 2);
}

async function readMindnote({ cliPath, token, runCli }) {
  const res = await runCli(cliPath, [
    'mindnotes',
    'nodes',
    'list',
    '--mindnote-id',
    token,
    '--as',
    'user',
    '--json',
  ]);
  const err = larkError(res);
  if (err) return { ok: false, error: err };
  return { ok: true, content: formatMindnote(cliData(res)) };
}

async function readMinutes({ cliPath, token, runCli }) {
  const dir = mkdtempSync(join(tmpdir(), 'lark-bridge-minutes-'));
  try {
    const res = await runCli(cliPath, [
      'minutes',
      '+detail',
      '--minute-tokens',
      token,
      '--summary',
      '--todo',
      '--chapter',
      '--keyword',
      '--transcript',
      '--output-dir',
      dir,
      '--overwrite',
      '--as',
      'user',
      '--json',
    ]);
    const err = larkError(res);
    if (err) return { ok: false, error: err };
    const data = cliData(res);
    const minutes = Array.isArray(data.minutes) ? data.minutes : [data];
    const parts = [];
    for (const minute of minutes) {
      if (!minute || typeof minute !== 'object') continue;
      const artifacts = minute.artifacts ?? minute;
      const lines = [`# ${minute.title || token}`];
      for (const [key, label] of [
        ['summary', '总结'],
        ['chapters', '章节'],
        ['todos', '待办'],
        ['keywords', '关键词'],
      ]) {
        const value = artifacts[key];
        if (value === undefined || value === null || value === '') continue;
        const text =
          typeof value === 'string'
            ? value
            : Array.isArray(value) && key === 'keywords'
              ? value.join('、')
              : JSON.stringify(value, null, 2);
        lines.push(`## ${label}\n${text}`);
      }
      const transcriptFile = artifacts.transcript_file;
      if (transcriptFile) {
        try {
          lines.push(`## 逐字稿\n${readFileSync(transcriptFile, 'utf8')}`);
        } catch {
          // 逐字稿文件缺失时保留其它产物
        }
      } else if (typeof artifacts.transcript === 'string' && artifacts.transcript) {
        lines.push(`## 逐字稿\n${artifacts.transcript}`);
      }
      parts.push(lines.join('\n\n'));
    }
    return { ok: true, content: parts.join('\n\n---\n\n') || JSON.stringify(data, null, 2) };
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
}

async function readFileDoc({ cliPath, url, runCli }) {
  const dir = mkdtempSync(join(tmpdir(), 'lark-bridge-file-'));
  try {
    const listRes = await runCli(cliPath, [
      'drive',
      '+preview',
      '--url',
      url,
      '--list-only',
      '--as',
      'user',
      '--json',
    ]);
    const listErr = larkError(listRes);
    if (listErr) return { ok: false, error: listErr };
    const listData = cliData(listRes);
    const candidates = asList(listData.candidates);
    const chosen =
      candidates.find((c) => c?.downloadable && c.type === 'text') ||
      candidates.find((c) => c?.downloadable && c.type === 'html') ||
      candidates.find((c) => c?.downloadable && c.type === 'source_file');
    if (!chosen) {
      const available = candidates.map((c) => `${c.type || '?'}:${c.status || '?'}`).join('、');
      return { ok: false, error: `该文件没有可用文本预览${available ? `（候选：${available}）` : ''}` };
    }
    const outPath = join(dir, 'preview');
    const res = await runCli(cliPath, [
      'drive',
      '+preview',
      '--url',
      url,
      '--type',
      chosen.type,
      '--output',
      outPath,
      '--if-exists',
      'overwrite',
      '--as',
      'user',
      '--json',
    ]);
    const err = larkError(res);
    if (err) return { ok: false, error: err };
    const data = cliData(res);
    const actualPath = data.output_path || data.outputPath || outPath;
    let content;
    try {
      content = readFileSync(actualPath, 'utf8');
    } catch {
      content = JSON.stringify(data, null, 2);
    }
    if (content.includes('\u0000')) {
      return { ok: false, error: '该文件是二进制格式，无法按文本读取' };
    }
    return { ok: true, content };
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
}

/** 以本人 user 身份读取飞书云文档正文；按链接 / 知识库底层类型分流。 */
export async function fetchDocContent({
  cliPath,
  url,
  maxChars = DOC_CONTENT_LIMIT,
  log,
  runCli = runLarkCli,
}) {
  const fail = (error) => {
    log?.warn('读取文档失败', { url, error });
    return { ok: false, error };
  };
  const doc = parseFeishuDocUrl(url);
  if (!doc) return fail('不是有效的飞书文档链接');
  let kind = canonicalDocKind(doc.type);
  let token = doc.token;
  const originalUrl = doc.url;

  if (kind === 'wiki') {
    const res = await runCli(cliPath, [
      'wiki',
      '+node-get',
      '--node-token',
      originalUrl,
      '--as',
      'user',
      '--json',
    ]);
    const err = larkError(res);
    if (err) return fail(err);
    const raw = cliData(res);
    const node = raw.node ?? raw;
    const objType = node.obj_type ?? node.objType;
    const objToken = node.obj_token ?? node.objToken;
    kind = canonicalDocKind(objType);
    if (!kind || !objToken) {
      return fail(`知识库节点未返回可读取的文档类型：${objType || '未知'}`);
    }
    token = objToken;
  }

  let result;
  if (kind === 'docx' || kind === 'doc') {
    result = await readDocx({ cliPath, url: originalUrl, kind, token, runCli });
  } else if (kind === 'sheet') {
    result = await readSheet({ cliPath, url: originalUrl, token, runCli });
  } else if (kind === 'bitable') {
    result = await readBase({ cliPath, url: originalUrl, token, runCli });
  } else if (kind === 'slides') {
    result = await readSlides({ cliPath, url: originalUrl, runCli });
  } else if (kind === 'mindnote') {
    result = await readMindnote({ cliPath, token, runCli });
  } else if (kind === 'minutes') {
    result = await readMinutes({ cliPath, token, runCli });
  } else if (kind === 'file') {
    result = await readFileDoc({ cliPath, url: originalUrl, runCli });
  } else {
    result = { ok: false, error: `暂不支持的飞书文档类型：${doc.type}` };
  }
  if (!result.ok) return fail(result.error);
  return { ok: true, content: truncate(result.content, maxChars) };
}

function messageContent(item) {
  return typeof item?.content === 'string'
    ? item.content
    : item?.content?.text ?? item?.body?.content ?? item?.summary ?? '';
}

function messageLinkMeta(item) {
  const link = item.message_app_link;
  if (item.deleted || typeof link !== 'string') return '';
  if (!/^https:\/\/applink\.(feishu\.cn|larksuite\.com)\/[^\s\]]+$/.test(link)) return '';
  return `[message_app_link=${link}]`;
}

function truncateMessage(content) {
  // 截断点落在原链内时整段省略，避免丢失定位参数后跳到错误的消息。
  let end = MESSAGE_CONTENT_LIMIT;
  if (content.length > end) {
    const start = content.lastIndexOf('[message_app_link=', end);
    if (start >= 0 && content.indexOf(']', start) >= end) end = start;
  }
  return truncate(content, end);
}

function formatSearchResult(data) {
  const items =
    (Array.isArray(data?.items) && data.items) ||
    (Array.isArray(data?.messages) && data.messages) ||
    (Array.isArray(data?.data?.items) && data.data.items) ||
    null;
  if (!items || items.length === 0) return null;
  const lines = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const sender = item.sender?.name || item.sender_name || item.sender?.id || '';
    const chat = item.chat_name || item.chat?.name || item.chat_id || '';
    const time = item.create_time || item.createTime || '';
    const messageId = item.message_id || item.messageId || '';
    const content = messageContent(item);
    const meta = [messageId && `[message_id=${messageId}]`, messageLinkMeta(item)].filter(Boolean).join(' ');
    lines.push(
      `- [${chat}] ${sender}${time ? ` (${time})` : ''}${meta ? ` ${meta}` : ''}: ${truncate(String(content).replace(/\s+/g, ' '), 400)}`,
    );
  }
  return lines.join('\n');
}

function formatMessageBlock(item, indent = '') {
  const sender = item.sender?.name || item.sender_name || item.sender?.id || '未知发送人';
  const chat = item.chat_name || item.chat?.name || item.chat_id || '';
  const time = item.create_time || item.createTime || '';
  const messageId = item.message_id || item.messageId || '';
  const content = String(messageContent(item)).trim();
  const meta = [chat && `群聊：${chat}`, time && `时间：${time}`, messageId && `message_id：${messageId}`, messageLinkMeta(item)]
    .filter(Boolean)
    .join(' · ');
  const lines = [`${indent}【${sender}】${meta ? `\n${indent}${meta}` : ''}`];
  for (const line of (content || '（无文本内容）').split('\n')) {
    lines.push(`${indent}${line}`);
  }
  const replies = Array.isArray(item.thread_replies) ? item.thread_replies : [];
  if (replies.length > 0) {
    lines.push(`${indent}话题回复：`);
    for (const reply of replies) {
      if (reply && typeof reply === 'object') lines.push(formatMessageBlock(reply, `${indent}  `));
    }
  }
  if (item.thread_has_more) lines.push(`${indent}（话题回复未全部列出）`);
  if (item.thread_replies_error) lines.push(`${indent}（话题回复读取失败，未展开）`);
  return lines.join('\n');
}

export function formatMessageDetail(data) {
  const items =
    (Array.isArray(data?.messages) && data.messages) ||
    (Array.isArray(data?.items) && data.items) ||
    (Array.isArray(data?.data?.items) && data.data.items) ||
    null;
  if (!items || items.length === 0) return null;
  const blocks = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    blocks.push(formatMessageBlock(item));
  }
  return blocks.join('\n\n---\n\n');
}

/** 以本人 user 身份搜索飞书消息。 */
export async function searchFeishuMessages({ cliPath, query, limit = 10, log }) {
  const pageSize = Math.min(50, Math.max(1, Number.parseInt(String(limit), 10) || 10));
  const res = await runLarkCli(cliPath, [
    'im',
    '+messages-search',
    '--query',
    String(query),
    '--as',
    'user',
    '--page-size',
    String(pageSize),
    '--no-reactions',
    '--json',
  ]);
  const err = larkError(res);
  if (err) {
    log?.warn('搜索飞书消息失败', { error: err });
    return { ok: false, error: err };
  }
  const data = res.json?.data ?? res.json;
  const pretty = formatSearchResult(data);
  const content = pretty || JSON.stringify(data ?? res.stdout, null, 2);
  return { ok: true, content: truncateMessage(content) };
}

/** 按 message_id 读取完整消息正文（含展开的卡片文本、话题回复等）。 */
export async function readFeishuMessage({ cliPath, messageId, log }) {
  const id = String(messageId ?? '').trim();
  if (!id) return { ok: false, error: 'message_id 不能为空' };
  const res = await runLarkCli(cliPath, [
    'im',
    '+messages-mget',
    '--message-ids',
    id,
    '--as',
    'user',
    '--json',
  ]);
  const err = larkError(res);
  if (err) {
    log?.warn('读取飞书消息失败', { error: err, messageId: id });
    return { ok: false, error: err };
  }
  const data = res.json?.data ?? res.json;
  const pretty = formatMessageDetail(data);
  const content = pretty || JSON.stringify(data ?? res.stdout, null, 2);
  return { ok: true, content: truncateMessage(content) };
}
