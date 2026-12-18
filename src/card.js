import { computeCost, formatUsd } from './pricing.js';

const TOOL_SUMMARY_LIMIT = 8000;
const TOOL_INPUT_SUMMARY_LIMIT = 120;
const TOOL_RESULT_SUMMARY_LIMIT = 300;

export const CARD_TEXT_LIMIT = 12000;

export function createRunState({
  cwd,
  model,
  subtitle,
  guest = false,
  peer = false,
  pricing,
  stopId,
  agentLabel = 'DSH',
} = {}) {
  return {
    cwd,
    model,
    agentLabel,
    subtitle,
    guest,
    peer,
    pricing,
    reportedCostUsd: undefined,
    stopId,
    approvalPending: null,
    peerPending: null, // 等待其它 bot 回复时的名字列表
    sessionId: undefined,
    phase: 'starting', // starting | thinking | tool_running | generating
    thinking: [],
    tools: [],
    blocks: [], // { kind: 'text', content } | { kind: 'tool', callId }
    usage: null,
    usageTotals: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    },
    finalText: '',
    terminal: null, // null | 'done' | 'interrupted' | 'timeout' | 'error'
    stopping: false,
    timeoutKind: null, // null | 'idle' | 'maxTurn'
    timeoutText: null,
    error: null,
    completionNote: null,
    startedAt: Date.now(),
    finishedAt: undefined,
  };
}

function markTerminal(state, terminal) {
  state.terminal = terminal;
  if (!state.finishedAt) state.finishedAt = Date.now();
}

function appendTextBlock(state, text, { append = false } = {}) {
  if (typeof text !== 'string' || !text) return;
  const last = state.blocks[state.blocks.length - 1];
  if (append && last && last.kind === 'text') {
    last.content += text;
  } else if (last && last.kind === 'text') {
    last.content = last.content ? `${last.content}\n\n${text}` : text;
  } else {
    state.blocks.push({ kind: 'text', content: text });
  }
}

/** 把 DSH headless --json 的一条事件合入渲染状态。 */
export function applyDshEvent(state, evt) {
  if (!evt || typeof evt !== 'object') return;
  if (state.terminal === 'timeout') return;
  switch (evt.type) {
    case 'session':
      if (evt.sessionId) state.sessionId = evt.sessionId;
      if (evt.cwd) state.cwd = evt.cwd;
      return;
    case 'status':
      if (evt.phase === 'turn_start' || evt.phase === 'step_start') state.phase = 'thinking';
      else if (evt.phase === 'step_end' && evt.usage) {
        state.usage = evt.usage;
        // 每个 step 是一次独立的模型调用；费用需要按 step 累加。
        for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
          const n = Number(evt.usage[key]);
          if (Number.isFinite(n) && n > 0) state.usageTotals[key] = (state.usageTotals[key] || 0) + n;
        }
      }
      return;
    case 'thinking':
      if (evt.text) {
        state.thinking.push(evt.text);
        state.phase = 'thinking';
      }
      return;
    case 'text':
      if (evt.text) {
        // Claude 的 stream-json 会逐 token 发 text_delta；append 表示同一段文本的连续增量，
        // 不能像完整消息块那样插入空行。
        appendTextBlock(state, evt.text, { append: evt.append === true });
        state.phase = 'generating';
      }
      return;
    case 'tool_call':
      state.tools.push({
        callId: evt.callId,
        tool: evt.tool,
        input: evt.input,
        status: 'running',
        result: undefined,
        error: undefined,
      });
      state.blocks.push({ kind: 'tool', callId: evt.callId });
      state.phase = 'tool_running';
      return;
    case 'tool_result': {
      const tool = state.tools.find((t) => t.callId === evt.callId);
      if (tool) {
        tool.status = evt.status === 'error' ? 'error' : 'completed';
        tool.result = evt.result;
        tool.error = evt.error;
      }
      state.phase = 'generating';
      return;
    }
    case 'final': {
      if (evt.sessionId) state.sessionId = evt.sessionId;
      state.finalText = typeof evt.text === 'string' ? evt.text : '';
      const last = [...state.blocks].reverse().find((b) => b.kind === 'text');
      if (state.finalText.trim() && (!last || last.content.trim() !== state.finalText.trim())) {
        appendTextBlock(state, state.finalText);
      }
      const kind = evt.reason?.kind;
      if (state.stopping && kind !== 'completed') {
        // 用户已经点了停止：服务端收尾时可能回传 error/cancelled，不应显示成“出错”。
        state.error = null;
        markTerminal(state, 'interrupted');
      } else if (kind === 'error') {
        state.error = evt.reason?.error?.message || evt.reason?.message || `${state.agentLabel || 'DSH'} 运行失败`;
        markTerminal(state, 'error');
      } else if (kind === 'interrupted' || kind === 'cancelled' || kind === 'aborted') {
        markTerminal(state, 'interrupted');
      } else {
        markTerminal(state, 'done');
        if (kind && kind !== 'completed') state.completionNote = `结束原因：${kind}`;
      }
      return;
    }
    case 'error':
      if (state.stopping) {
        state.error = null;
        markTerminal(state, 'interrupted');
      } else {
        state.error = evt.message || `${state.agentLabel || 'DSH'} 运行失败`;
        markTerminal(state, 'error');
      }
      return;
    case 'cost': {
      const usd = Number(evt.usd);
      if (Number.isFinite(usd) && usd >= 0) state.reportedCostUsd = usd;
      return;
    }
    default:
      return;
  }
}

/** DSH 进程退出后补齐终止状态（例如被 /stop 杀掉或异常退出）。 */
export function applyExit(state, exit, { stopping = false, timeoutKind = null, label } = {}) {
  const agentLabel = label || state.agentLabel || 'DSH';
  if (timeoutKind || state.terminal === 'timeout') {
    if (state.terminal !== 'done') {
      state.timeoutKind = state.timeoutKind || timeoutKind || 'idle';
      state.error = null;
      state.completionNote = null;
      markTerminal(state, 'timeout');
    }
    return;
  }
  if (stopping) {
    // 停止优先：除非任务已经正常完成，否则一律归为“任务已中止”，不要被关停时的错误覆盖。
    if (state.terminal !== 'done') {
      state.error = null;
      state.completionNote = null;
      markTerminal(state, 'interrupted');
    }
    return;
  }
  if (!state.terminal) {
    if (exit?.spawnError) {
      state.error = `启动 ${agentLabel} 失败：${exit.spawnError}`;
      markTerminal(state, 'error');
    } else if (exit?.code !== 0) {
      const last = String(exit?.stderrTail || '').trim().split('\n').pop() || '';
      state.error = `${agentLabel} 退出码 ${exit?.code ?? '未知'}${last ? `：${last.slice(0, 300)}` : ''}`;
      markTerminal(state, 'error');
    } else {
      markTerminal(state, 'done');
    }
  } else if (state.terminal === 'done' && typeof exit?.code === 'number' && exit.code !== 0) {
    state.error = `${agentLabel} 退出码 ${exit.code}`;
    markTerminal(state, 'error');
    state.finishedAt = Date.now();
  }
}

/** 超时终止：由桥的 watchdog 调用，后续 error/非零退出不应覆盖。 */
export function applyTimeout(state, { kind = 'idle', text } = {}) {
  if (state.terminal) return false;
  state.timeoutKind = kind;
  state.timeoutText = text || (kind === 'maxTurn' ? '整轮超时' : '空闲超时');
  state.error = null;
  state.completionNote = null;
  markTerminal(state, 'timeout');
  return true;
}

function markdown(content, extra = {}) {
  return { tag: 'markdown', content, ...extra };
}

function note(content) {
  return { tag: 'markdown', content, text_size: 'notation' };
}

function truncate(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function flatten(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function stringify(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function statusOf(state) {
  if (state.terminal === 'error') {
    return { text: '出错了', template: 'red', icon: 'warning_outlined', iconColor: 'red', tagColor: 'red' };
  }
  if (state.terminal === 'interrupted') {
    return { text: '任务已中止', template: 'grey', icon: 'stop_outlined', iconColor: 'grey', tagColor: 'neutral' };
  }
  if (state.terminal === 'timeout') {
    return { text: '已超时', template: 'orange', icon: 'time_outlined', iconColor: 'orange', tagColor: 'orange' };
  }
  if (state.terminal === 'done') {
    return { text: '已完成', template: 'green', icon: 'done_outlined', iconColor: 'green', tagColor: 'green' };
  }
  if (state.stopping) {
    return { text: '正在停止', template: 'grey', icon: 'stop_outlined', iconColor: 'grey', tagColor: 'neutral' };
  }
  if (state.approvalPending) {
    return { text: '等待本人授权', template: 'orange', icon: 'time_outlined', iconColor: 'orange', tagColor: 'orange' };
  }
  if (state.peerPending) {
    return { text: '等待 bot 协作', template: 'blue', icon: 'time_outlined', iconColor: 'blue', tagColor: 'blue' };
  }
  if (state.phase === 'tool_running') {
    return { text: '正在调用工具', template: 'blue', icon: 'time_outlined', iconColor: 'blue', tagColor: 'blue' };
  }
  if (state.phase === 'generating') {
    return { text: '正在生成', template: 'blue', icon: 'time_outlined', iconColor: 'blue', tagColor: 'blue' };
  }
  if (state.phase === 'thinking') {
    return { text: '正在思考', template: 'blue', icon: 'time_outlined', iconColor: 'blue', tagColor: 'blue' };
  }
  return { text: '正在启动', template: 'blue', icon: 'time_outlined', iconColor: 'blue', tagColor: 'blue' };
}

function cardHeader(state) {
  const s = statusOf(state);
  const elapsed = formatDuration((state.finishedAt ?? Date.now()) - state.startedAt);
  return {
    template: s.template,
    icon: { tag: 'standard_icon', token: s.icon, color: s.iconColor },
    title: { tag: 'plain_text', content: `${state.agentLabel || 'DSH'} · ${s.text}` },
    text_tag_list: [
      {
        tag: 'text_tag',
        text: { tag: 'plain_text', content: elapsed },
        color: s.tagColor,
      },
      ...(state.guest
        ? [
            {
              tag: 'text_tag',
              text: { tag: 'plain_text', content: '访客只读' },
              color: 'orange',
            },
          ]
        : []),
      ...(state.peer
        ? [
            {
              tag: 'text_tag',
              text: { tag: 'plain_text', content: '协作' },
              color: 'blue',
            },
          ]
        : []),
    ],
    ...(state.subtitle ? { subtitle: { tag: 'plain_text', content: state.subtitle } } : {}),
    padding: '12px 16px 12px 16px',
  };
}

function collapsiblePanel({ title, expanded, border, body }) {
  return {
    tag: 'collapsible_panel',
    expanded,
    header: {
      title: { tag: 'markdown', content: title },
      vertical_align: 'center',
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
      icon_position: 'follow_text',
      icon_expanded_angle: -180,
    },
    border: { color: border, corner_radius: '5px' },
    vertical_spacing: '8px',
    padding: '8px 8px 8px 8px',
    elements: [markdown(truncate(body, 12000), { text_size: 'notation' })],
  };
}

function summarizeInput(input) {
  if (input === undefined || input === null) return '';
  let text;
  if (typeof input === 'string') {
    text = input;
  } else if (typeof input === 'object') {
    const pick =
      input.command ??
      input.query ??
      input.pattern ??
      input.path ??
      input.file_path ??
      input.url ??
      input.description;
    text = typeof pick === 'string' ? pick : JSON.stringify(input);
  } else {
    text = String(input);
  }
  return truncate(flatten(text), TOOL_INPUT_SUMMARY_LIMIT);
}

function toolsSummaryPanel(state) {
  if (state.tools.length === 0) return [];
  const lines = [];
  let used = 0;
  let omitted = 0;
  for (let i = 0; i < state.tools.length; i += 1) {
    const tool = state.tools[i];
    const icon = tool.status === 'error' ? '⚠️' : tool.status === 'running' ? '⏳' : '✅';
    const summary = summarizeInput(tool.input);
    let line = `${i + 1}. ${icon} **${tool.tool || 'tool'}**${summary ? ` ${summary}` : ''}`;
    if (tool.status === 'error' && tool.error !== undefined) {
      line += `\n   ${truncate(flatten(tool.error), TOOL_RESULT_SUMMARY_LIMIT)}`;
    } else if (tool.result !== undefined && tool.result !== '') {
      line += `\n   ${truncate(flatten(tool.result), TOOL_RESULT_SUMMARY_LIMIT)}`;
    }
    if (used + line.length > TOOL_SUMMARY_LIMIT) {
      omitted = state.tools.length - i;
      break;
    }
    lines.push(line);
    used += line.length;
  }
  if (omitted > 0) lines.push(`_… 其余 ${omitted} 个工具调用已省略_`);
  return [
    collapsiblePanel({
      title: `本轮执行详情 · ${state.tools.length} 步`,
      expanded: false,
      border: 'grey',
      body: lines.join('\n'),
    }),
  ];
}

function blockElements(state) {
  const out = [];
  let textBudget = CARD_TEXT_LIMIT;
  let truncatedNoted = false;
  for (const block of state.blocks) {
    if (block.kind !== 'text') continue;
    if (!block.content.trim()) continue;
    if (textBudget <= 0) {
      if (!truncatedNoted) {
        out.push(note('_… 内容过长，卡片已截断；完整回复见后续消息_'));
        truncatedNoted = true;
      }
      continue;
    }
    if (block.content.length > textBudget) {
      out.push(markdown(`${block.content.slice(0, textBudget)}…`));
      textBudget = 0;
      if (!truncatedNoted) {
        out.push(note('_… 内容过长，卡片已截断；完整回复见后续消息_'));
        truncatedNoted = true;
      }
      continue;
    }
    out.push(markdown(block.content));
    textBudget -= block.content.length;
  }
  return out;
}

function placeholder(state) {
  if (state.terminal === 'error') return `⚠️ 出错了：${state.error || '未知错误'}`;
  if (state.terminal === 'timeout') return `⏱ ${state.timeoutText || '已超时'}`;
  if (state.terminal === 'interrupted') return '_⏹ 任务已中止_';
  if (state.stopping) return '⏹ 正在停止…';
  if (state.peerPending) return '🤝 等待其他 bot 回复…';
  if (state.phase === 'tool_running') return '🧰 正在调用工具…';
  if (state.phase === 'generating') return '✍️ 正在生成…';
  if (state.phase === 'thinking') return '🧠 正在思考…';
  return `⏳ 正在启动 ${state.agentLabel || 'DSH'}…`;
}

function lastText(state) {
  const texts = state.blocks.filter((b) => b.kind === 'text');
  return texts.length > 0 ? texts[texts.length - 1].content : '';
}

export function summaryText(state) {
  if (state.terminal === 'interrupted') return '任务已中止';
  if (state.terminal === 'timeout') return '已超时';
  if (state.terminal === 'error') return '出错了';
  if (state.terminal === 'done') {
    const t = (state.finalText || lastText(state) || '').replace(/\s+/g, ' ').trim();
    if (!t) return '已完成';
    return t.length > 48 ? `${t.slice(0, 48)}…` : t;
  }
  return statusOf(state).text;
}

export function renderCard(state) {
  const running = !state.terminal;
  const body = [];
  body.push(...blockElements(state));
  if (running && state.approvalPending) {
    const p = state.approvalPending;
    body.push(
      note(
        `🔐 等待本人授权：${truncate(p.title || '访问请求', 80)}${
          p.detail ? `（${truncate(p.detail, 160)}）` : ''
        }`,
      ),
    );
  }
  if (running && state.peerPending?.length) {
    body.push(note(`🤝 等待 bot 协作：${truncate(state.peerPending.join('、'), 200)}`));
  }

  const hasText = state.blocks.some((b) => b.kind === 'text' && b.content.trim());
  const hasTools = state.tools.length > 0;
  if (!hasText && !hasTools) {
    body.push(note(state.terminal === 'done' ? '_（未返回内容）_' : placeholder(state)));
  } else if (state.terminal === 'error') {
    body.push(note(`⚠️ 出错了：${state.error || '未知错误'}`));
  } else if (state.terminal === 'interrupted') {
    body.push(note('_⏹ 任务已中止_'));
  } else if (state.terminal === 'timeout') {
    body.push(note(`⏱ ${state.timeoutText || '已超时'}`));
  } else if (state.terminal === 'done' && state.completionNote) {
    body.push(note(state.completionNote));
  } else if (running && !hasText) {
    body.push(note(placeholder(state)));
  }

  body.push(...toolsSummaryPanel(state));
  if (state.reportedCostUsd !== undefined && state.reportedCostUsd !== null) {
    body.push(note(`💰 本次费用：${formatUsd(state.reportedCostUsd)}`));
  } else if (state.pricing !== undefined) {
    if (state.pricing === null) {
      body.push(note('💰 本次费用：暂不可用（未取到模型单价）'));
    } else {
      const cost = computeCost(state.usageTotals, state.pricing);
      body.push(note(`💰 本次费用：${formatUsd(cost)}`));
    }
  }
  if (running && state.stopId && !state.stopping && !state.timeoutKind) {
    body.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '停止' },
      type: 'danger',
      behaviors: [{ type: 'callback', value: { cmd: 'lark_dsh_stop', id: state.stopId } }],
    });
  }
  if (body.length === 0) body.push(note(`⏳ 正在启动 ${state.agentLabel || 'DSH'}…`));

  return {
    schema: '2.0',
    header: cardHeader(state),
    config: {
      streaming_mode: running,
      summary: { content: summaryText(state) },
    },
    body: { elements: body },
  };
}

/** 桥重启后把遗留卡片标为已中止（此时没有完整 run 状态）。 */
export function renderStaleCard({ label = 'DSH', reason = '桥重启，任务已中止' } = {}) {
  return {
    schema: '2.0',
    header: {
      template: 'grey',
      icon: { tag: 'standard_icon', token: 'stop_outlined', color: 'grey' },
      title: { tag: 'plain_text', content: `${label} · 任务已中止` },
      text_tag_list: [],
      padding: '12px 16px 12px 16px',
    },
    config: { streaming_mode: false, summary: { content: '任务已中止' } },
    body: { elements: [note(`_⏹ ${reason}_`)] },
  };
}
