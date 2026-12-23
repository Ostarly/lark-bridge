/** 从飞书交互卡片 JSON 中提取人类可读文本（标题、正文、按钮等）。 */
export function extractCardText(node, out = [], seen = new Set()) {
  if (node == null) return out;
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') {
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) extractCardText(child, out, seen);
    return out;
  }
  if (typeof node !== 'object') return out;
  const tag = node.tag;
  if (
    typeof tag === 'string' &&
    (tag === 'plain_text' || tag === 'lark_md' || tag === 'markdown') &&
    typeof node.content === 'string'
  ) {
    const text = node.content.trim();
    if (text && !seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
    return out;
  }
  if (node.header && typeof node.header === 'object') {
    if (node.header.title) extractCardText(node.header.title, out, seen);
    if (node.header.subtitle) extractCardText(node.header.subtitle, out, seen);
  }
  if (node.text) extractCardText(node.text, out, seen);
  if (node.label) extractCardText(node.label, out, seen);
  if (node.placeholder) extractCardText(node.placeholder, out, seen);
  if (Array.isArray(node.options)) {
    for (const option of node.options) {
      if (option?.text) extractCardText(option.text, out, seen);
    }
  }
  if (Array.isArray(node.elements)) {
    for (const element of node.elements) extractCardText(element, out, seen);
  }
  if (Array.isArray(node.fields)) {
    for (const field of node.fields) extractCardText(field, out, seen);
  }
  if (Array.isArray(node.actions)) {
    for (const action of node.actions) extractCardText(action, out, seen);
  }
  if (Array.isArray(node.columns)) {
    for (const column of node.columns) extractCardText(column, out, seen);
  }
  if (node.body) extractCardText(node.body, out, seen);
  return out;
}

function contentFromRawItem(item) {
  const rawContent = String(item?.body?.content ?? '').trim();
  if (!rawContent) return '';
  try {
    const parsed = JSON.parse(rawContent);
    if (typeof parsed === 'string') return parsed.trim();
    if (parsed && typeof parsed === 'object') {
      if (typeof parsed.text === 'string' && !parsed.tag && !parsed.elements) return parsed.text.trim();
      const pieces = extractCardText(parsed);
      if (pieces.length > 0) return pieces.join('\n');
    }
  } catch {
    // 非 JSON 正文按普通文本处理。
  }
  return rawContent;
}

/**
 * 读取被回复/引用消息的真实内容。
 * 普通消息直接使用 SDK 归一化后的内容；交互卡片再调用 fetchRawMessage 解析卡片 JSON，
 * 避免只拿到被归一化成的 "[interactive card]" 占位文本。
 */
export async function fetchQuotedMessage({ channel, messageId, maxLen = 8000 }) {
  if (!messageId || !channel) return undefined;
  let normalized;
  if (typeof channel.fetchMessage === 'function') {
    try {
      const message = await channel.fetchMessage(messageId);
      if (message?.messageId === messageId) normalized = message;
    } catch {
      normalized = undefined;
    }
  }
  let content = String(normalized?.content ?? '').trim();
  const sender =
    normalized?.senderName || (normalized?.senderIsBot ? '机器人' : normalized ? '用户' : '');
  if ((!content || content === '[interactive card]') && typeof channel.fetchRawMessage === 'function') {
    try {
      const items = await channel.fetchRawMessage(messageId);
      const list = Array.isArray(items) ? items : [];
      const item = list.find((entry) => entry?.message_id === messageId);
      const fromRaw = contentFromRawItem(item);
      if (fromRaw) content = fromRaw;
    } catch {
      // 读取原始消息失败时保留归一化结果或按无内容处理。
    }
  }
  if (!content || content === '[interactive card]') return undefined;
  return {
    sender: sender || '一条消息',
    content: content.length > maxLen ? `${content.slice(0, maxLen)}…` : content,
  };
}
