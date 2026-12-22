import { log, errorMessage } from './log.js';

const DEFAULT_TIMEOUT_MS = 120_000;

function shortId() {
  return Math.random().toString(36).slice(2, 8);
}

function truncate(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function maskId(id) {
  if (!id) return '?';
  return id.length > 10 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
}

function approvalCard({ id, run, title, detail, status, timeoutSec }) {
  const header = {
    pending: { template: 'orange', icon: 'warning_outlined', color: 'orange', text: '🔐 访问授权请求' },
    'allowed-once': { template: 'green', icon: 'done_outlined', color: 'green', text: '✅ 已允许（本次）' },
    'allowed-round': { template: 'green', icon: 'done_outlined', color: 'green', text: '✅ 已允许（本轮）' },
    denied: { template: 'red', icon: 'close_outlined', color: 'red', text: '❌ 已拒绝（本次）' },
    'denied-round': { template: 'red', icon: 'close_outlined', color: 'red', text: '❌ 已拒绝（本轮）' },
    timeout: { template: 'grey', icon: 'time_outlined', color: 'grey', text: '⌛ 已超时' },
  }[status];
  const requester = run.role === 'owner' ? '发起人' : '访客';
  const elements = [
    {
      tag: 'markdown',
      content: [
        `**${requester}**：${run.guest?.name || '未知'}（${maskId(run.guest?.openId)}）`,
        `**群聊**：${run.groupName || run.chatId}`,
        `**请求**：${truncate(run.requestText, 200)}`,
        `**操作**：${title}`,
        detail ? `**详情**：${truncate(detail, 400)}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    },
  ];
  if (status === 'pending') {
    elements.push({
      tag: 'markdown',
      text_size: 'notation',
      content: `编号：\`${id}\` · ${timeoutSec} 秒内未处理将自动拒绝。也可在私聊回复 \`/approve ${id}\` 或 \`/deny ${id} [round]\`。`,
    });
    elements.push({
      tag: 'markdown',
      text_size: 'notation',
      content: '允许本次 / 拒绝本次只作用于这一次；本轮都允许按访问类型（文件读取 / 飞书文档 / 消息搜索 / 群内发文件）分别生效；本轮拒绝会拒绝本轮后续所有访问请求，不再弹卡。',
    });
    elements.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '允许本次' },
      type: 'primary',
      behaviors: [
        { type: 'callback', value: { cmd: 'lark_dsh_approval', id, decision: 'once' } },
      ],
    });
    elements.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '本轮都允许' },
      type: 'default',
      behaviors: [
        { type: 'callback', value: { cmd: 'lark_dsh_approval', id, decision: 'round' } },
      ],
    });
    elements.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '拒绝本次' },
      type: 'danger',
      behaviors: [
        { type: 'callback', value: { cmd: 'lark_dsh_approval', id, decision: 'deny' } },
      ],
    });
    elements.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '本轮拒绝' },
      type: 'danger',
      behaviors: [
        { type: 'callback', value: { cmd: 'lark_dsh_approval', id, decision: 'deny-round' } },
      ],
    });
  } else {
    elements.push({
      tag: 'markdown',
      text_size: 'notation',
      content:
        status === 'allowed-once'
          ? '已授权本次访问。'
          : status === 'allowed-round'
            ? '已授权本轮剩余的同类型访问。'
            : status === 'denied-round'
              ? '已拒绝本轮后续所有访问请求，不再弹卡。'
              : status === 'timeout'
                ? '超时未处理，已自动拒绝。'
                : '已拒绝本次访问。',
    });
  }
  return {
    schema: '2.0',
    header: {
      template: header.template,
      icon: { tag: 'standard_icon', token: header.icon, color: header.color },
      title: { tag: 'plain_text', content: header.text },
    },
    config: { streaming_mode: false, summary: { content: '访问授权' } },
    body: { elements },
  };
}

/**
 * 访客数据访问的授权管理：
 * - runs: 每个 DSH run 一个 token（访客或本人）。
 * - request(): 本人自动放行；访客发授权卡到本人私聊并等待决定。
 * - 决定：once（本次）/ round（本轮同类型放行）/ deny（本次拒绝）/ deny-round（本轮后续全部拒绝）。
 */
export class ApprovalManager {
  constructor({ channel, getOwnerId, timeoutMs = DEFAULT_TIMEOUT_MS }) {
    this.channel = channel;
    this.getOwnerId = getOwnerId;
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
    this.runs = new Map();
    this.pending = new Map();
  }

  registerRun(token, run) {
    this.runs.set(token, run);
  }

  getRun(token) {
    return this.runs.get(token);
  }

  finishRun(token) {
    const run = this.runs.get(token);
    this.runs.delete(token);
    for (const [id, p] of this.pending) {
      if (p.token === token) {
        this.pending.delete(id);
        clearTimeout(p.timer);
        p.resolve('deny');
        void this.updateCard(p, run, 'denied');
        run?.onPendingChange?.(null);
      }
    }
  }

  async request({ token, kind, title, detail, force = false }) {
    const run = this.runs.get(token);
    if (!run) return 'deny';
    if (run.role === 'owner' && !force) return 'once';
    if (run.roundDenied) return 'deny';
    if (run.roundAllowed?.has(kind)) return 'round';
    const ownerId = this.getOwnerId();
    if (!ownerId) return 'deny';

    const id = shortId();
    let resolveDecision;
    const decision = new Promise((resolve) => {
      resolveDecision = resolve;
    });
    const p = {
      id,
      token,
      kind,
      title,
      detail,
      run,
      card: null,
      cardMessageId: null,
      resolve: resolveDecision,
      timer: null,
    };
    this.pending.set(id, p);
    run.onPendingChange?.({ id, kind, title, detail });

    try {
      const card = approvalCard({
        id,
        run,
        title,
        detail,
        status: 'pending',
        timeoutSec: Math.round(this.timeoutMs / 1000),
      });
      p.card = card;
      const sent = await this.channel.send(ownerId, { card }, {});
      p.cardMessageId = sent.messageId;
    } catch (err) {
      log.error('发送授权卡失败', { error: errorMessage(err) });
      this.pending.delete(id);
      run.onPendingChange?.(null);
      return 'deny';
    }

    p.timer = setTimeout(() => {
      if (!this.pending.has(id)) return;
      this.pending.delete(id);
      run.onPendingChange?.(null);
      log.warn('授权超时', { id, tool: title });
      void this.updateCard(p, run, 'timeout');
      resolveDecision('deny');
    }, this.timeoutMs);
    p.timer.unref?.();

    return decision;
  }

  decide(id, decision, operatorId) {
    const ownerId = this.getOwnerId();
    if (!ownerId || operatorId !== ownerId) {
      return { ok: false, message: '只有本人可以审批' };
    }
    if (!['once', 'round', 'deny', 'deny-round'].includes(decision)) {
      return { ok: false, message: '无效的决定' };
    }
    const p = this.pending.get(id);
    if (!p) return { ok: false, message: '该授权已处理或已过期' };
    this.pending.delete(id);
    clearTimeout(p.timer);
    if (decision === 'round') p.run.roundAllowed?.add(p.kind);
    if (decision === 'deny-round') {
      p.run.roundDenied = true;
      p.run.roundAllowed?.clear();
      // 其它并发请求的授权卡也一并失效，避免已经点了本轮拒绝还继续弹卡。
      for (const [otherId, other] of [...this.pending]) {
        if (other.token !== p.token) continue;
        this.pending.delete(otherId);
        clearTimeout(other.timer);
        void this.updateCard(other, other.run, 'denied-round');
        other.resolve('deny');
      }
    }
    p.run.onPendingChange?.(null);
    log.info('授权决定', { id, decision, kind: p.kind, tool: p.title });
    const status =
      decision === 'once'
        ? 'allowed-once'
        : decision === 'round'
          ? 'allowed-round'
          : decision === 'deny-round'
            ? 'denied-round'
            : 'denied';
    void this.updateCard(p, p.run, status);
    p.resolve(decision === 'deny-round' ? 'deny' : decision);
    return {
      ok: true,
      message:
        decision === 'once'
          ? '已允许本次'
          : decision === 'round'
            ? '已允许本轮'
            : decision === 'deny-round'
              ? '已拒绝本轮'
              : '已拒绝本次',
    };
  }

  async updateCard(p, run, status) {
    if (!p.cardMessageId || !p.card) return;
    try {
      const card = approvalCard({
        id: p.id,
        run: run ?? p.run,
        title: p.title,
        detail: p.detail,
        status,
        timeoutSec: Math.round(this.timeoutMs / 1000),
      });
      await this.channel.updateCard(p.cardMessageId, card);
    } catch (err) {
      log.warn('更新授权卡失败', { error: errorMessage(err) });
    }
  }
}
