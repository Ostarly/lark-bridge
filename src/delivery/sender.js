import { chunkText } from './markdown.js';

export function deliveryErrorText(err) {
  if (!err) return '';
  if (typeof err === 'string') return err;
  const parts = [];
  for (const key of ['code', 'status', 'message']) {
    if (err[key] !== undefined && err[key] !== null) parts.push(String(err[key]));
  }
  if (err.response?.data) {
    try { parts.push(JSON.stringify(err.response.data)); } catch { /* 摘要仍可分类 */ }
  }
  return parts.join(' ');
}

/** 区分确定性格式失败、限流、权限和结果未知，决定是否能安全重发。 */
export function classifyDeliveryError(err) {
  const text = deliveryErrorText(err);
  const code = String(err?.code ?? err?.response?.data?.code ?? '');
  if (code === '230020' || /frequency limit|rate limit|\b429\b/i.test(text)) return 'rate_limit';
  if (code === '230099' && !/11310|table number over limit/i.test(text)) return 'format';
  if (/11310|table number over limit|表格.*(数量|超限)/i.test(text)) return 'table_limit';
  if (code === '230025' || /length of the message content|content.*(limit|too long)|请求体.*(大小|限制)/i.test(text)) {
    return 'content_limit';
  }
  if (/401|403|permission|unauthorized|forbidden|权限|无权/i.test(text)) return 'permission';
  if (/ECONNRESET|ETIMEDOUT|socket hang up|fetch failed|timed?\s*out|timeout|超时|aborted/i.test(text)) {
    return 'unknown';
  }
  return 'format';
}

async function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendWithRetry({ send, sleep, log, retryDelayMs, label }) {
  let attempts = 0;
  while (true) {
    try {
      const result = await send();
      return { ok: true, result, attempts };
    } catch (err) {
      const kind = classifyDeliveryError(err);
      attempts += 1;
      if (kind === 'rate_limit' && attempts <= 2) {
        log?.warn?.('发送触发限流，将有限重试', { label, attempts });
        await sleep(retryDelayMs * attempts);
        continue;
      }
      return { ok: false, kind, error: err, attempts };
    }
  }
}

async function sendTextFallback({ channel, chatId, sendOpts, markdown, sleep, log, retryDelayMs, pageNumber }) {
  let chunks;
  try {
    chunks = chunkText(markdown, 3000, 110000);
  } catch (err) {
    return { ok: false, kind: 'content_limit', error: err, chunksSent: 0 };
  }
  let sent = 0;
  for (let index = 0; index < chunks.length; index += 1) {
    const prefix = index === 0 && pageNumber > 2
      ? `（第 ${pageNumber} 部分起为纯文本续接）\n`
      : '';
    const result = await sendWithRetry({
      sleep,
      log,
      retryDelayMs,
      label: `fallback:${pageNumber}:${index + 1}`,
      send: () => channel.send(chatId, { text: `${prefix}${chunks[index]}` }, sendOpts),
    });
    if (!result.ok) {
      return { ok: false, kind: result.kind, error: result.error, chunksSent: sent };
    }
    sent += 1;
  }
  return { ok: true, chunksSent: sent };
}

/**
 * 顺序发送原主卡之后的完整卡片。第一页已由主卡确认；失败只处理当前
 * 及尚未发送的页面。未知回执不自动重发，避免重复刷屏。
 */
export async function deliverCardPages({
  channel,
  chatId,
  sendOpts,
  pages = [],
  log,
  sleep = wait,
  retryDelayMs = 250,
}) {
  const errors = [];
  let deliveredPages = 0;
  let fallbackUsed = false;
  for (let index = 0; index < pages.length; index += 1) {
    const page = pages[index];
    const result = await sendWithRetry({
      sleep,
      log,
      retryDelayMs,
      label: `card:${page.pageNumber}`,
      send: () => channel.send(chatId, { card: page.card }, sendOpts),
    });
    if (result.ok) {
      deliveredPages += 1;
      continue;
    }
    errors.push(`第 ${page.pageNumber} 部分发送失败：${deliveryErrorText(result.error)}`);
    const deterministic = ['table_limit', 'content_limit', 'format'].includes(result.kind);
    if (!deterministic) {
      log?.warn?.('卡片投递结果未知或权限受限，未自动重发', { page: page.pageNumber, kind: result.kind });
      return {
        delivered: false,
        fallbackUsed,
        deliveredPages,
        status: result.kind === 'unknown' ? 'unknown' : 'failed',
        errors,
      };
    }
    const remainingMarkdown = pages.slice(index).map((item) => item.markdown).join('\n\n');
    log?.warn?.('卡片被飞书拒绝，降级为原话题纯文本续接', {
      page: page.pageNumber,
      kind: result.kind,
      remainingPages: pages.length - index,
    });
    const fallback = await sendTextFallback({
      channel,
      chatId,
      sendOpts,
      markdown: remainingMarkdown,
      sleep,
      log,
      retryDelayMs,
      pageNumber: page.pageNumber,
    });
    if (fallback.ok) {
      deliveredPages = pages.length;
      fallbackUsed = true;
      return { delivered: true, fallbackUsed, deliveredPages, status: 'delivered_fallback', errors };
    }
    errors.push(`第 ${page.pageNumber} 部分起的纯文本续接失败：${deliveryErrorText(fallback.error)}`);
    return {
      delivered: false,
      fallbackUsed,
      deliveredPages,
      status: fallback.kind === 'unknown' ? 'unknown' : 'failed',
      errors,
    };
  }
  return {
    delivered: true,
    fallbackUsed,
    deliveredPages,
    status: 'delivered',
    errors,
  };
}

export async function deliverFallbackText({ channel, chatId, sendOpts, markdown, log, sleep = wait, retryDelayMs = 250 }) {
  let chunks;
  try {
    chunks = chunkText(markdown, 3000, 110000);
  } catch (err) {
    return { delivered: false, status: 'failed', errors: [deliveryErrorText(err)] };
  }
  let sent = 0;
  for (let index = 0; index < chunks.length; index += 1) {
    const result = await sendWithRetry({
      sleep,
      log,
      retryDelayMs,
      label: `fallback-only:${index + 1}`,
      send: () => channel.send(chatId, { text: chunks[index] }, sendOpts),
    });
    if (!result.ok) {
      return {
        delivered: false,
        status: result.kind === 'unknown' ? 'unknown' : 'failed',
        errors: [`纯文本补充发送失败：${deliveryErrorText(result.error)}`],
        chunksSent: sent,
      };
    }
    sent += 1;
  }
  return { delivered: true, status: 'delivered_fallback', errors: [], chunksSent: sent };
}
