import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { errorMessage } from '../log.js';
import { safeSegment } from '../media.js';
import { buildPeerScope, buildSendOpts, isBotSender } from '../routing.js';
import { chunkRelayBody, makeRelayMessage, parseRelayMessage, validateRelayRequest } from '../relay.js';

function maskId(id) {
  if (!id) return '?';
  return id.length > 10 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
}

export function normalizeIssueRef(ref) {
  if (!ref || typeof ref !== 'object') return null;
  if (typeof ref.id !== 'string' || !ref.id) return null;
  if (typeof ref.identifier !== 'string' || !ref.identifier) return null;
  return {
    id: ref.id,
    identifier: ref.identifier,
    url: typeof ref.url === 'string' ? ref.url : '',
  };
}

export function createRelayService({
  config,
  channel,
  access,
  relaySecret,
  rootDir,
  profile,
  log,
  onRelayTask,
}) {
  const relayCfg = config.relay ?? {};
  const enabled = Boolean(relayCfg.enabled && relaySecret);
  const relayPeersDir = rootDir ? join(rootDir, 'relay-peers') : null;
  const relayPending = new Map();
  const peerCache = new Map();
  const seenRelayRequests = new Map();

  const relayTimeoutDefaultMs = Math.max(1000, Number(relayCfg.timeoutMs) || 300_000);
  const relayMaxDepth = Math.max(1, Number(relayCfg.maxDepth) || 2);
  const relayMaxTaskChars = Math.max(1, Number(relayCfg.maxTaskChars) || 1500);
  const relayMaxResponseChars = Math.max(100, Number(relayCfg.maxResponseChars) || 12_000);
  const RELAY_REQUEST_TTL_MS = 5 * 60_000;
  const RELAY_REPLY_CHUNK_CHARS = 1500;

  function botName() {
    return channel.botIdentity?.name || profile || 'bot';
  }

  function readRegisteredPeerNames() {
    const names = new Set();
    if (!relayPeersDir) return names;
    try {
      if (!existsSync(relayPeersDir)) return names;
      for (const file of readdirSync(relayPeersDir)) {
        if (!file.endsWith('.json')) continue;
        try {
          const entry = JSON.parse(readFileSync(join(relayPeersDir, file), 'utf8'));
          if (entry?.botName) names.add(entry.botName);
        } catch {
          // 忽略损坏的注册项。
        }
      }
    } catch {
      // 读不到注册表就当作没有可协作的 bot。
    }
    return names;
  }

  async function registerRelayPeer() {
    if (!enabled || !relayPeersDir) return false;
    try {
      mkdirSync(relayPeersDir, { recursive: true });
      const entry = {
        profile: profile ?? 'default',
        appId: config.appId,
        botName: channel.botIdentity?.name ?? null,
        updatedAt: Date.now(),
      };
      writeFileSync(
        join(relayPeersDir, `${safeSegment(config.appId, 'app')}.json`),
        `${JSON.stringify(entry, null, 2)}\n`,
        { mode: 0o600 },
      );
      return true;
    } catch (err) {
      log.warn('写入 relay peer 注册表失败', { error: errorMessage(err) });
      return false;
    }
  }

  async function listPeersForChat(chatId) {
    if (!enabled || !channel.rawClient) return [];
    const cached = peerCache.get(chatId);
    if (cached && Date.now() - cached.at < 60_000) return cached.peers;
    let items = [];
    try {
      const res = await channel.rawClient.request({
        url: `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/bots`,
        method: 'GET',
      });
      items = res?.data?.items ?? res?.items ?? [];
    } catch (err) {
      log.warn('获取群内 bot 列表失败', { chatId, error: errorMessage(err) });
      return cached?.peers ?? [];
    }
    const ownOpenId = channel.botIdentity?.openId;
    const configured = relayCfg.peers;
    let allow;
    if (Array.isArray(configured)) {
      allow = configured.includes('*') ? null : new Set(configured);
    } else {
      allow = readRegisteredPeerNames();
    }
    const peers = [];
    const seen = new Set();
    for (const item of items) {
      if (!item || typeof item.bot_id !== 'string' || !item.bot_id) continue;
      if (ownOpenId && item.bot_id === ownOpenId) continue;
      const name = typeof item.bot_name === 'string' ? item.bot_name.trim() : '';
      if (!name) continue;
      if (allow !== null && !allow.has(name)) continue;
      if (seen.has(item.bot_id)) continue;
      seen.add(item.bot_id);
      peers.push({ name, openId: item.bot_id });
    }
    peerCache.set(chatId, { at: Date.now(), peers });
    return peers;
  }

  async function resolvePeer(chatId, peerName) {
    const peers = await listPeersForChat(chatId);
    const matches = peers.filter((item) => item.name === peerName);
    if (matches.length === 0) {
      const available = peers.map((item) => item.name).join('、');
      return {
        ok: false,
        error: `未找到可协作的 bot「${peerName}」${
          available
            ? `，可选：${available}`
            : '（本群没有已注册的桥 bot；检查其它 bot 是否用本桥启动并加入本群）'
        }`,
      };
    }
    if (matches.length > 1) {
      return { ok: false, error: `本群有多个同名 bot「${peerName}」，无法确定目标` };
    }
    return { ok: true, peer: matches[0] };
  }

  function settleRelayPending(token, result) {
    const pending = relayPending.get(token);
    if (!pending) return;
    relayPending.delete(token);
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.runCtx?.peerWaiters) {
      pending.runCtx.peerWaiters.delete(token);
      pending.runCtx.onPeerPendingChange?.();
    }
    if (!pending.settled) {
      pending.settled = true;
      pending.resolve?.(result);
    }
  }

  function cancelRelayPendingForRun(runToken) {
    for (const [token, pending] of [...relayPending.entries()]) {
      if (pending.runToken === runToken) {
        settleRelayPending(token, { ok: false, error: '任务已结束', peer: pending.peerName });
      }
    }
  }

  async function askPeers(runCtx, asks, timeoutSec) {
    if (runCtx.role !== 'owner') {
      return { ok: false, error: '仅本人发起的任务可以请求 bot 协作' };
    }
    if (!enabled) return { ok: false, error: 'bot 协作未启用（relay.enabled 或密钥缺失）' };
    if (runCtx.chatType !== 'group') return { ok: false, error: '仅群聊中可以请求 bot 协作' };
    if (!Array.isArray(asks) || asks.length === 0) return { ok: false, error: 'asks 不能为空' };
    if (asks.length > 10) return { ok: false, error: '一次最多请求 10 个协作任务' };
    const list = [];
    for (const item of asks) {
      const peer = typeof item?.peer === 'string' ? item.peer.trim() : '';
      const message = typeof item?.message === 'string' ? item.message.trim() : '';
      if (!peer || !message) return { ok: false, error: '每个任务都需要 peer 和 message' };
      if (message.length > relayMaxTaskChars) {
        return { ok: false, error: `单个协作任务不能超过 ${relayMaxTaskChars} 字` };
      }
      list.push({ peer, message });
    }
    const chain = [...(runCtx.relayChain ?? []), config.appId];
    if (chain.length > relayMaxDepth) {
      return { ok: false, error: `协作深度超过上限（${relayMaxDepth}）` };
    }
    let requestTimeoutMs = relayTimeoutDefaultMs;
    if (timeoutSec !== undefined) {
      const n = Number(timeoutSec);
      if (Number.isFinite(n) && n > 0) {
        requestTimeoutMs = Math.min(30 * 60_000, Math.max(1000, n * 1000));
      }
    }
    const requester = {
      openId: runCtx.requester?.openId || config.ownerOpenId || '',
      name: runCtx.requester?.name || '',
    };
    if (!requester.openId) return { ok: false, error: '缺少请求人信息，无法发起协作' };
    if (!runCtx.peerWaiters) runCtx.peerWaiters = new Map();
    const fromBotName = botName();
    const results = new Array(list.length).fill(null);
    const pendingPromises = [];
    for (let i = 0; i < list.length; i += 1) {
      const { peer: peerName, message } = list[i];
      let resolved;
      try {
        resolved = await resolvePeer(runCtx.chatId, peerName);
      } catch (err) {
        resolved = { ok: false, error: `查找 bot 失败：${errorMessage(err)}` };
      }
      if (!resolved.ok) {
        results[i] = { peer: peerName, ok: false, error: resolved.error };
        continue;
      }
      const peer = resolved.peer;
      const token = randomBytes(16).toString('hex');
      const parentIssue = normalizeIssueRef(runCtx.linear?.issueRef?.());
      const meta = {
        v: 1,
        type: 'request',
        token,
        fromAppId: config.appId,
        fromBotName,
        requester,
        chain,
        exp: Date.now() + RELAY_REQUEST_TTL_MS,
        ...(parentIssue ? { parentIssue } : {}),
      };
      let messageData;
      try {
        messageData = makeRelayMessage(relaySecret, meta, message);
      } catch (err) {
        results[i] = { peer: peer.name, ok: false, error: `构造请求失败：${errorMessage(err)}` };
        continue;
      }
      if (messageData.text.length > 3200) {
        results[i] = { peer: peer.name, ok: false, error: '协作任务太长，请缩短任务内容' };
        continue;
      }
      let resolveResult;
      const resultPromise = new Promise((resolve) => {
        resolveResult = resolve;
      });
      const pending = {
        token,
        chatId: runCtx.chatId,
        peerOpenId: peer.openId,
        peerName: peer.name,
        runToken: runCtx.token,
        runCtx,
        chunks: new Map(),
        total: null,
        endSeen: false,
        timer: null,
        settled: false,
        resolve: resolveResult,
      };
      relayPending.set(token, pending);
      runCtx.peerWaiters.set(token, peer.name);
      runCtx.onPeerPendingChange?.();
      pending.timer = setTimeout(() => {
        settleRelayPending(token, {
          ok: false,
          error: `等待 ${peer.name} 回复超时`,
          peer: peer.name,
        });
      }, requestTimeoutMs);
      pending.timer.unref?.();
      pendingPromises.push({ i, peer: peer.name, promise: resultPromise });
      try {
        await channel.send(
          runCtx.chatId,
          { text: messageData.text },
          {
            ...runCtx.sendOpts,
            mentions: [{ openId: peer.openId, name: peer.name }],
          },
        );
      } catch (err) {
        settleRelayPending(token, {
          ok: false,
          error: `发送协作请求失败：${errorMessage(err)}`,
          peer: peer.name,
        });
      }
    }
    const settled = await Promise.all(
      pendingPromises.map((item) =>
        item.promise.then((value) => ({ ...value, peer: item.peer, i: item.i })),
      ),
    );
    for (const entry of settled) {
      results[entry.i] = {
        peer: entry.peer,
        ok: Boolean(entry.ok),
        ...(entry.answer !== undefined ? { answer: entry.answer } : {}),
        ...(entry.error ? { error: entry.error } : {}),
        ...(entry.status ? { status: entry.status } : {}),
      };
    }
    return {
      ok: results.every((item) => item && item.ok),
      results: results.map((item) => item ?? { ok: false, error: '未知错误' }),
    };
  }

  function markRelayRequestSeen(token, exp) {
    const now = Date.now();
    for (const [key, value] of seenRelayRequests) {
      if (value < now) seenRelayRequests.delete(key);
    }
    if (seenRelayRequests.has(token)) return false;
    seenRelayRequests.set(token, exp);
    return true;
  }

  function handleRelayReply(msg, parsed) {
    const meta = parsed.meta;
    const pending = relayPending.get(String(meta.token || ''));
    if (!pending) {
      log.debug('忽略未知或过期的 bot 协作回复', { from: maskId(msg.senderId) });
      return;
    }
    if (pending.chatId !== msg.chatId) return;
    if (msg.senderId !== pending.peerOpenId) {
      log.warn('协作回复发送方不匹配，已忽略', {
        expected: maskId(pending.peerOpenId),
        actual: maskId(msg.senderId),
      });
      return;
    }
    const childIssue = normalizeIssueRef(meta.childIssue);
    if (childIssue) pending.runCtx.linear?.addChildIssue?.(childIssue);
    const total = Number(meta.total);
    const seq = Number(meta.seq);
    if (
      !Number.isInteger(total) ||
      total < 1 ||
      total > 200 ||
      !Number.isInteger(seq) ||
      seq < 1 ||
      seq > total
    ) {
      return;
    }
    if (pending.total !== null && pending.total !== total) return;
    pending.total = total;
    pending.chunks.set(seq, {
      answer: parsed.body,
      end: meta.end === true,
      status: meta.status || 'done',
    });
    if (meta.end === true) pending.endSeen = true;
    if (pending.chunks.size >= total && pending.endSeen) {
      const parts = [];
      let status = 'done';
      let complete = true;
      for (let i = 1; i <= total; i += 1) {
        const chunk = pending.chunks.get(i);
        if (!chunk) {
          complete = false;
          break;
        }
        parts.push(chunk.answer);
        if (chunk.status) status = chunk.status;
      }
      if (!complete) return;
      const answer = parts.join('');
      if (status === 'done') {
        settleRelayPending(pending.token, { ok: true, answer, status });
      } else {
        settleRelayPending(pending.token, {
          ok: false,
          error: answer || '协作任务未成功',
          status,
        });
      }
    }
  }

  async function handleRelayRequest(msg, parsed) {
    const meta = parsed.meta;
    const validation = validateRelayRequest(meta, {
      now: Date.now(),
      maxDepth: relayMaxDepth,
      selfAppId: config.appId,
    });
    if (!validation.ok) {
      log.debug('忽略无效 bot 协作请求', { reason: validation.reason, from: maskId(msg.senderId) });
      return;
    }
    if (!access.isGroupEnabled(msg.chatId)) {
      log.info('忽略 bot 协作请求：本群未开启访客/协作权限', { chatId: msg.chatId });
      return;
    }
    if (!markRelayRequestSeen(meta.token, meta.exp)) return;
    const task = parsed.body.trim();
    if (!task) return;
    let peers = [];
    try {
      peers = await listPeersForChat(msg.chatId);
    } catch {
      peers = [];
    }
    const requester = {
      openId: meta.requester.openId,
      name: meta.requester.name || '本人',
    };
    const ctx = {
      msg,
      scope: buildPeerScope(msg),
      chatId: msg.chatId,
      sendOpts: buildSendOpts(msg),
      isOwner: true,
      guest: false,
      senderId: requester.openId,
      senderName: requester.name,
      displaySenderName: requester.name,
      originalRequester: requester,
      taskText: task,
      peers,
      peer: {
        token: meta.token,
        fromAppId: meta.fromAppId,
        fromBotName: meta.fromBotName,
        fromBotOpenId: msg.senderId,
        chain: meta.chain,
        parentIssue: normalizeIssueRef(meta.parentIssue),
      },
    };
    log.info('收到 bot 协作请求', {
      scope: ctx.scope,
      from: meta.fromBotName,
      taskLen: task.length,
      depth: meta.chain.length,
    });
    await onRelayTask(ctx);
  }

  async function handleBotMessage(msg) {
    if (!enabled || !relaySecret) return;
    if (msg.chatType !== 'group') return;
    if (!isBotSender(msg)) return;
    const ownOpenId = channel.botIdentity?.openId;
    if (ownOpenId && msg.senderId === ownOpenId) return;
    const mentioned =
      msg.mentionedBot === true ||
      (Array.isArray(msg.mentions) && Boolean(ownOpenId) && msg.mentions.some((item) => item.openId === ownOpenId));
    if (!mentioned) return;
    const parsed = parseRelayMessage(relaySecret, msg.content ?? '');
    if (!parsed) {
      log.debug('忽略 bot 消息（非本桥协作协议）', { from: maskId(msg.senderId) });
      return;
    }
    if (parsed.meta.type === 'reply') {
      handleRelayReply(msg, parsed);
      return;
    }
    if (parsed.meta.type === 'request') {
      await handleRelayRequest(msg, parsed);
    }
  }

  async function sendRelayReply(ctx, state) {
    if (!ctx.peer || !enabled || !relaySecret) return;
    const status = state.terminal || 'error';
    const lastText = [...state.blocks].reverse().find((block) => block.kind === 'text' && block.content.trim());
    let answer;
    if (status === 'done') {
      answer = (state.finalText || '').trim() || lastText?.content?.trim() || '（没有返回内容）';
    } else if (status === 'error') {
      answer = `协作任务出错：${state.error || '未知错误'}`;
    } else if (status === 'timeout') {
      answer = `协作任务超时：${state.timeoutText || '已超时'}`;
    } else if (status === 'interrupted') {
      answer = '协作任务已中止';
    } else {
      answer = '协作任务未完成';
    }
    if (answer.length > relayMaxResponseChars) {
      answer = `${answer.slice(0, relayMaxResponseChars)}\n…（已截断，完整结果见协作 bot 的卡片）`;
    }
    const chunks = chunkRelayBody(answer, RELAY_REPLY_CHUNK_CHARS);
    for (let i = 0; i < chunks.length; i += 1) {
      const childIssue = normalizeIssueRef(ctx.linear?.issueRef?.());
      const meta = {
        v: 1,
        type: 'reply',
        token: ctx.peer.token,
        fromAppId: config.appId,
        fromBotName: botName(),
        seq: i + 1,
        total: chunks.length,
        end: i === chunks.length - 1,
        status,
        ...(childIssue ? { childIssue } : {}),
      };
      const message = makeRelayMessage(relaySecret, meta, chunks[i]);
      let sent = false;
      for (let attempt = 0; attempt < 2 && !sent; attempt += 1) {
        try {
          await channel.send(
            ctx.chatId,
            { text: message.text },
            {
              ...ctx.sendOpts,
              mentions: [{ openId: ctx.peer.fromBotOpenId, name: ctx.peer.fromBotName }],
            },
          );
          sent = true;
        } catch (err) {
          if (attempt === 1) {
            log.warn('发送协作回复失败', {
              chunk: i + 1,
              total: chunks.length,
              error: errorMessage(err),
            });
          } else {
            await new Promise((resolve) => setTimeout(resolve, 300));
          }
        }
      }
      if (!sent) break;
    }
  }


  return {
    enabled,
    registerRelayPeer,
    listPeersForChat,
    askPeers,
    handleBotMessage,
    sendRelayReply,
    cancelRelayPendingForRun,
  };
}
