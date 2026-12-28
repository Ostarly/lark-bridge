import { resolveLarkCliPath, runLarkCli } from '../../src/feishu.js';
import { requestTask } from './api.mjs';

const taskLink = /\[([^\]\n]+)\]\(https:\/\/applink\.feishu\.cn\/client\/todo\/detail\?guid=([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?:&suite_entity_num=t\d+)?\)/gi;

function creationLinks(item, appId) {
  if (item.sender?.sender_type !== 'app' || item.sender.id !== appId || item.msg_type !== 'interactive') return [];
  let card;
  try { card = JSON.parse(item.body.content); } catch { return null; }
  if (!/ · 已(?:完成|处理)$/.test(card?.header?.title?.content)) return [];
  if (!Array.isArray(card.body?.elements)) return null;
  const text = card.body.elements.filter(e => e?.tag === 'markdown').map(e => e.content).join('\n');
  if (!/已创建|创建成功|已成功创建/.test(text)) return [];
  return text.matchAll(taskLink);
}

// 仅为本次手动查询构造临时视图，绝不写回 store 或接受模型提供的链接。
export async function queryScope(chat, run, { appId, channel }, canSend, runCli = runLarkCli) {
  const scope = { chat, request: guid => requestTask(channel, guid), partial: false };
  if (run.role !== 'owner' || run.pluginId !== 'task-assistant' || !/^omt_[\w-]+$/.test(run.threadId) ||
      !run.rootId || run.rootId === run.messageId) return scope;
  const cli = resolveLarkCliPath({});
  async function read(args, params) {
    if (!canSend()) throw new Error('disabled');
    const { code, json } = await runCli(cli, [...args, '--as', 'user', '--params', JSON.stringify(params)],
      { signal: run.signal, timeoutMs: 8000 });
    if (!canSend() || code !== 0 || json?.ok !== true || !json.data) throw new Error('unverified');
    return json.data;
  }

  const receipts = new Map();
  const known = new Set(Object.values(chat?.associations ?? {}).map(a => a.taskGuid));
  let sender;
  try {
    const page = await read(['api', 'GET', '/open-apis/im/v1/messages'], {
      container_id_type: 'thread', container_id: run.threadId, sort_type: 'ByCreateTimeDesc',
      page_size: 50, card_msg_content_type: 'user_card_content',
    });
    const items = page.items.filter(item => !item.deleted && item.chat_id === run.chatId &&
      item.thread_id === run.threadId && item.root_id === run.rootId);
    sender = items.find(item => item.message_id === run.messageId && item.sender?.sender_type === 'user')?.sender.id;
    if (!/^ou_[\w-]+$/.test(sender)) return { ...scope, partial: true };
    scope.partial = page.has_more === true;
    for (const item of items) {
      const links = creationLinks(item, appId);
      if (!links) { scope.partial = true; continue; }
      for (const [, title, guid] of links) {
        if (known.has(guid)) continue;
        if (receipts.size >= 12 && !receipts.has(guid)) { scope.partial = true; continue; }
        if (!receipts.has(guid)) receipts.set(guid, []);
        receipts.get(guid).push({ title, start: Number(item.create_time), end: Number(item.update_time) });
      }
    }
  } catch {
    return { ...scope, partial: true };
  }
  if (!receipts.size) return scope;
  const associations = { ...chat?.associations };
  for (const guid of receipts.keys()) associations[`receipt:${guid}`] = { taskGuid: guid, receipt: true };
  return {
    chat: { ...chat, associations }, partial: scope.partial,
    async request(guid) {
      const candidates = receipts.get(guid);
      if (!candidates) return scope.request(guid);
      const { task } = await read(['task', 'tasks', 'get'], { task_guid: guid, user_id_type: 'open_id' });
      const created = Number(task?.created_at);
      if (task?.guid !== guid || task.creator?.type !== 'user' || task.creator.id !== sender ||
          !Array.isArray(task.members) || !candidates.some(({ title, start, end }) =>
            task.summary === title && start > 0 && start <= created && created <= end && Number.isFinite(end))) {
        throw new Error('unverified');
      }
      const association = associations[`receipt:${guid}`];
      association.createdAt = created;
      // CLI 与群机器人可能不是同一应用。只用当前消息对应的用户映射本人。
      const members = task.members.filter(m => m.type === 'user').map(m => ({
        type: 'user', role: m.role, id: m.id === sender ? run.senderId : null,
      }));
      association.unresolvedOwners = members.filter(m => m.role === 'assignee' && !m.id).length;
      return { code: 0, data: { task: { ...task, members } } };
    },
  };
}
