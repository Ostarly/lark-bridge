function responseStatus(response) {
  if (!response || typeof response !== 'object') return NaN;
  return Number(response.status ?? response.statusCode ?? response.response?.status);
}

function responseCode(response) {
  if (!response || typeof response !== 'object') return undefined;
  return response.code ?? response.data?.code;
}

function isApiFailure(response) {
  if (!response || typeof response !== 'object') return true;
  const status = responseStatus(response);
  if (Number.isFinite(status) && status >= 400) return true;
  const code = responseCode(response);
  return code !== undefined && code !== null && code !== '' && Number(code) !== 0;
}

export function escapeDynamicText(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/@/g, '＠');
}

function safeMentionName(value) {
  return String(value ?? '').replace(/[<>&"]/g, '');
}

export function buildPlainText({ text, mentions = [] }) {
  if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'empty_text' };
  if (!Array.isArray(mentions) || mentions.length > 1) {
    return { ok: false, error: 'invalid_mentions' };
  }
  let prefix = '';
  if (mentions.length === 1) {
    const mention = mentions[0];
    if (
      !mention ||
      typeof mention !== 'object' ||
      typeof mention.openId !== 'string' ||
      !/^ou_[A-Za-z0-9_-]+$/.test(mention.openId)
    ) {
      return { ok: false, error: 'invalid_mention' };
    }
    const name = typeof mention.name === 'string' ? safeMentionName(mention.name) : '';
    prefix = `<at user_id="${mention.openId}">${name}</at> `;
  }
  return { ok: true, text: `${prefix}${escapeDynamicText(text)}` };
}

export function createThreadTransport({ channel, canSend }) {
  const allowed = () => (typeof canSend === 'function' ? Boolean(canSend()) : true);
  return async function sendThread({ chatId, rootId, text, mentions = [] }) {
    if (
      !channel ||
      !channel.rawClient ||
      typeof channel.rawClient.request !== 'function'
    ) {
      return { ok: false, error: 'transport_unavailable' };
    }
    if (typeof rootId !== 'string' || !/^om_[A-Za-z0-9_-]+$/.test(rootId)) {
      return { ok: false, error: 'invalid_root' };
    }
    if (typeof chatId !== 'string' || !chatId) {
      return { ok: false, error: 'invalid_chat' };
    }
    if (!allowed()) return { ok: false, error: 'disabled' };

    let rootResponse;
    try {
      rootResponse = await channel.rawClient.request({
        method: 'GET',
        url: `/open-apis/im/v1/messages/${encodeURIComponent(rootId)}`,
      });
    } catch {
      return { ok: false, error: 'root_lookup_failed' };
    }
    if (isApiFailure(rootResponse)) return { ok: false, error: 'root_lookup_failed' };
    const items = rootResponse?.data?.items;
    const rootItem = Array.isArray(items)
      ? items.find(
          (item) =>
            item &&
            typeof item === 'object' &&
            item.message_id === rootId &&
            item.chat_id === chatId,
        )
      : null;
    if (!rootItem) {
      return { ok: false, error: 'root_mismatch' };
    }
    if (rootItem.deleted === true) {
      return { ok: false, error: 'root_deleted' };
    }
    if (!allowed()) return { ok: false, error: 'disabled' };

    const built = buildPlainText({ text, mentions });
    if (!built.ok) return { ok: false, error: built.error };
    let replyResponse;
    try {
      replyResponse = await channel.rawClient.request({
        method: 'POST',
        url: `/open-apis/im/v1/messages/${encodeURIComponent(rootId)}/reply`,
        data: {
          msg_type: 'text',
          content: JSON.stringify({ text: built.text }),
          reply_in_thread: true,
        },
      });
    } catch {
      return { ok: false, error: 'reply_failed' };
    }
    if (isApiFailure(replyResponse)) return { ok: false, error: 'reply_failed' };
    const messageId = replyResponse?.data?.message_id ?? replyResponse?.message_id;
    if (typeof messageId !== 'string' || !messageId.trim()) {
      return { ok: false, error: 'reply_unconfirmed' };
    }
    return { ok: true, messageId: messageId.trim() };
  };
}
