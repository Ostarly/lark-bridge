import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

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

function larkError(res) {
  if (res.error) return res.error;
  if (res.json && res.json.ok === false) {
    return res.json.error?.message || 'lark-cli 返回失败';
  }
  if (res.code !== 0) {
    const tail = (res.stderr || res.stdout || '').trim().split('\n').pop() || `exit ${res.code}`;
    return tail.slice(0, 300);
  }
  return null;
}

/** 从文本里解析飞书云文档链接（docx/docs/wiki/sheets/base/file/slides/...）。 */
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
    /\/(docx|docs|wiki|sheets|base|file|slides|mindnotes|minutes)\/([A-Za-z0-9_-]+)/,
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

/** 以本人 user 身份读取云文档正文（markdown 形态）。 */
export async function fetchDocContent({ cliPath, url, maxChars = DOC_CONTENT_LIMIT, log }) {
  const res = await runLarkCli(cliPath, [
    'docs',
    '+fetch',
    '--doc',
    url,
    '--as',
    'user',
    '--doc-format',
    'markdown',
    '--scope',
    'full',
  ]);
  const err = larkError(res);
  if (err) {
    log?.warn('读取文档失败', { url, error: err });
    return { ok: false, error: err };
  }
  const content = res.json?.data?.document?.content ?? res.stdout;
  return { ok: true, content: truncate(content, maxChars) };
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
    const content =
      typeof item.content === 'string'
        ? item.content
        : item.content?.text ?? item.body?.content ?? item.summary ?? '';
    lines.push(
      `- [${chat}] ${sender}${time ? ` (${time})` : ''}: ${truncate(String(content).replace(/\s+/g, ' '), 400)}`,
    );
  }
  return lines.join('\n');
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
  const content = pretty || truncate(JSON.stringify(data ?? res.stdout, null, 2), MESSAGE_CONTENT_LIMIT);
  return { ok: true, content: truncate(content, MESSAGE_CONTENT_LIMIT) };
}
