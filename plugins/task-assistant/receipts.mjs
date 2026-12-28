import { resolveLarkCliPath, runLarkCli } from '../../src/feishu.js';
import { requestTask } from './api.mjs';
import { readAssociations } from './observations.mjs';

const taskLink = /\[([^\]\n]+)\]\(https:\/\/applink\.feishu\.cn\/client\/todo\/detail\?guid=([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?:&suite_entity_num=t\d+)?\)/gi;

function creationLinks(text) {
  return typeof text === 'string' && /已创建|创建成功|已成功创建/.test(text) ? [...text.matchAll(taskLink)] : [];
}

function cardLinks(item, appId) {
  if (item.sender?.sender_type !== 'app' || item.sender.id !== appId || item.msg_type !== 'interactive') return [];
  let card;
  try { card = JSON.parse(item.body.content); } catch { return null; }
  if (!/ · 已(?:完成|处理)$/.test(card?.header?.title?.content)) return [];
  if (!Array.isArray(card.body?.elements)) return null;
  return creationLinks(card.body.elements.filter(e => e?.tag === 'markdown').map(e => e.content).join('\n'));
}

function reader(run, canSend, runCli = runLarkCli) {
  const cli = resolveLarkCliPath({});
  return async (args, params) => {
    if (!canSend()) throw new Error('disabled');
    const { code, json } = await runCli(cli, [...args, '--as', 'user', '--params', JSON.stringify(params)],
      { signal: run.signal, timeoutMs: 8000 });
    if (!canSend() || code !== 0 || json?.ok !== true || !json.data) throw new Error('unverified');
    return json.data;
  };
}

function messageSender(items, run) {
  const sender = items.find(item => !item.deleted && item.chat_id === run.chatId &&
    item.message_id === run.messageId && item.sender?.sender_type === 'user')?.sender.id;
  if (!/^ou_[\w-]+$/.test(sender)) throw new Error('unverified');
  return sender;
}

function addCandidates(receipts, matches, known, evidence) {
  let complete = true;
  for (const [, title, guid] of matches) {
    if (known.has(guid)) continue;
    if (receipts.size >= 12 && !receipts.has(guid)) { complete = false; continue; }
    if (!receipts.has(guid)) receipts.set(guid, []);
    receipts.get(guid).push({ ...evidence, title });
  }
  return complete;
}

// 只有第一次关联校验标题和同一张回执的时间窗。后续允许改名，创建人和创建时间必须不变。
async function readPersonal(read, run, association, links, canSend) {
  const { taskGuid: guid, creatorId, candidates } = association;
  const { task } = await read(['task', 'tasks', 'get'], { task_guid: guid, user_id_type: 'open_id' });
  const created = Number(task?.created_at);
  if (task?.guid !== guid || task.creator?.type !== 'user' || task.creator.id !== creatorId ||
      !Array.isArray(task.members) || !Number.isSafeInteger(created) || created <= 0) throw new Error('unverified');
  if (candidates) {
    const match = candidates.find(({ title, start, end }) => task.summary === title &&
      start > 0 && start <= created && created <= end && Number.isFinite(end));
    if (!match) throw new Error('unverified');
    association.createdAt = created;
    if (match.receiptId && match.messageId && canSend()) await links.save({ taskGuid: guid, creatorId, createdAt: created,
      rootId: run.rootId, threadId: run.threadId, messageId: match.messageId, receiptId: match.receiptId }, canSend);
  } else if (created !== association.createdAt) throw new Error('unverified');
  // 不同应用的 open_id 不能直接互用，只有本人具有已核验的映射。
  const members = task.members.filter(m => m.type === 'user').map(m => ({
    type: 'user', role: m.role, id: m.id === creatorId ? run.senderId : null,
  }));
  association.unresolvedOwners = members.filter(m => m.role === 'assignee' && !m.id).length;
  return { code: 0, data: { task: { ...task, members } } };
}

// 普通轮可通过个人授权创建。回复仅提供候选，逐条核实真实入站消息和飞书任务。
export async function recordReply(run, reply, links, canSend, runCli) {
  const matches = creationLinks(reply.text);
  if (!matches.length) return;
  const read = reader(run, canSend, runCli);
  const { items } = await read(['api', 'GET', `/open-apis/im/v1/messages/${encodeURIComponent(run.messageId)}`], {});
  const creatorId = messageSender(items, run);
  const receipts = new Map();
  let complete = addCandidates(receipts, matches, new Set(), { start: reply.startedAt, end: reply.finishedAt,
    messageId: run.messageId, receiptId: reply.messageId });
  const associations = Object.fromEntries([...receipts].map(([taskGuid, candidates]) =>
    [taskGuid, { taskGuid, candidates, creatorId }]));
  const lookup = guid => readPersonal(read, run, associations[guid], links, canSend);
  for await (const { result } of readAssociations({ associations }, lookup, canSend)) {
    if (result.status === 'rejected') complete = false;
  }
  if (!complete) throw new Error('unverified');
}

export async function queryScope(chat, run, { appId, channel }, canSend, runCli, links) {
  const scope = { chat, request: guid => requestTask(channel, guid), partial: false };
  if (run.role !== 'owner' || run.pluginId !== 'task-assistant') return scope;
  const associations = { ...chat?.associations };
  const known = new Set(Object.values(associations).map(a => a.taskGuid));
  const personal = new Map();
  const read = reader(run, canSend, runCli);
  try {
    for (const row of await links.list()) {
      // JSON 还保存了取消、反馈和催办状态，优先级高于只用于定位的索引。
      if (known.has(row.taskGuid)) continue;
      known.add(row.taskGuid);
      if (row.source === 'personal') personal.set(row.taskGuid, row);
      else associations[`indexed:${row.taskGuid}`] = row;
    }
  } catch { scope.partial = true; }
  if (/^omt_[\w-]+$/.test(run.threadId) && run.rootId && run.rootId !== run.messageId) {
    try {
      const page = await read(['api', 'GET', '/open-apis/im/v1/messages'], {
        container_id_type: 'thread', container_id: run.threadId, sort_type: 'ByCreateTimeDesc',
        page_size: 50, card_msg_content_type: 'user_card_content',
      });
      const items = page.items.filter(item => !item.deleted && item.chat_id === run.chatId &&
        item.thread_id === run.threadId && item.root_id === run.rootId);
      const creatorId = messageSender(items, run);
      if (page.has_more) scope.partial = true;
      const receipts = new Map();
      for (const item of items) {
        const matches = cardLinks(item, appId);
        if (!matches) { scope.partial = true; continue; }
        if (!matches.length) continue;
        const parent = items.find(m => m.message_id === item.parent_id && m.sender?.sender_type === 'user' &&
          m.sender.id === creatorId);
        if (!addCandidates(receipts, matches, known, { receiptId: item.message_id, messageId: parent?.message_id,
          start: Number(item.create_time), end: Number(item.update_time) })) scope.partial = true;
      }
      for (const [taskGuid, candidates] of receipts) personal.set(taskGuid, { taskGuid, creatorId, candidates });
    } catch { scope.partial = true; }
  }
  for (const [guid, row] of personal) {
    row.receipt = true;
    associations[`receipt:${guid}`] = row;
  }
  return {
    chat: { ...chat, associations }, partial: scope.partial,
    request: guid => personal.has(guid)
      ? readPersonal(read, run, personal.get(guid), links, canSend)
      : scope.request(guid),
  };
}
