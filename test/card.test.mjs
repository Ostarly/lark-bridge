import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CARD_TEXT_LIMIT,
  applyDshEvent,
  applyExit,
  applyTimeout,
  createRunState,
  formatDuration,
  renderCard,
  renderStaleCard,
  summaryText,
} from '../src/card.js';

const TOOL_CALL_EVENT = {
  type: 'tool_call',
  callId: 'c1',
  tool: 'bash',
  input: { command: 'pwd' },
};

test('运行中顶部蓝色+计时，完成后绿色+总用时，文本不重复', () => {
  const state = createRunState({ cwd: '/tmp', model: 'magpie/x' });
  applyDshEvent(state, { type: 'session', sessionId: 'session-abc', cwd: '/tmp' });
  const initial = renderCard(state);
  assert.equal(initial.header.template, 'blue');
  assert.equal(initial.header.icon.token, 'time_outlined');
  assert.equal(initial.header.icon.color, 'blue');
  assert.equal(initial.header.title.content, 'DSH · 正在启动');
  assert.equal(initial.header.subtitle, undefined);
  assert.match(initial.header.text_tag_list[0].text.content, /^\d+s$/);
  assert.equal(initial.header.text_tag_list[0].color, 'blue');
  assert.equal(initial.config.streaming_mode, true);

  applyDshEvent(state, { type: 'thinking', text: '先看看目录' });
  applyDshEvent(state, TOOL_CALL_EVENT);
  const runningCard = renderCard(state);
  assert.equal(runningCard.header.template, 'blue');
  assert.ok(JSON.stringify(runningCard).includes('bash'));
  assert.ok(JSON.stringify(runningCard).includes('本轮执行详情 · 1 步'));

  applyDshEvent(state, { type: 'tool_result', callId: 'c1', status: 'completed', result: '/tmp\n' });
  applyDshEvent(state, { type: 'text', text: 'hi' });
  applyDshEvent(state, { type: 'status', phase: 'step_end', usage: { inputTokens: 1, outputTokens: 2 } });
  applyDshEvent(state, {
    type: 'final',
    sessionId: 'session-abc',
    reason: { kind: 'completed' },
    text: 'hi',
  });

  const doneCard = renderCard(state);
  assert.equal(doneCard.header.template, 'green');
  assert.equal(doneCard.header.icon.token, 'done_outlined');
  assert.equal(doneCard.header.title.content, 'DSH · 已完成');
  assert.equal(doneCard.header.text_tag_list[0].color, 'green');
  assert.ok(doneCard.header.text_tag_list[0].text.content.length > 0);
  assert.equal(doneCard.header.subtitle, undefined);
  assert.equal(doneCard.config.streaming_mode, false);
  assert.equal(summaryText(state), 'hi');
  const textCount = doneCard.body.elements.filter(
    (e) => e.tag === 'markdown' && e.content === 'hi',
  ).length;
  assert.equal(textCount, 1);
  const last = doneCard.body.elements[doneCard.body.elements.length - 1];
  assert.equal(last.tag, 'collapsible_panel');
  assert.ok(last.header.title.content.includes('本轮执行详情 · 1 步'));
  const panelText = JSON.stringify(last);
  assert.ok(panelText.includes('bash'));
  assert.ok(panelText.includes('/tmp'));
});

test('/stop 杀掉进程后顶部灰色+任务已中止', () => {
  const state = createRunState();
  applyDshEvent(state, { type: 'text', text: 'partial' });
  applyExit(state, { code: null, signal: 'SIGTERM', stderrTail: '' }, { stopping: true });
  assert.equal(state.terminal, 'interrupted');
  const card = renderCard(state);
  assert.equal(card.header.template, 'grey');
  assert.equal(card.header.icon.token, 'stop_outlined');
  assert.equal(card.header.title.content, 'DSH · 任务已中止');
  assert.equal(card.header.text_tag_list[0].color, 'neutral');
  assert.ok(JSON.stringify(card).includes('任务已中止'));
  assert.equal(card.config.streaming_mode, false);
});

test('非零退出且没有 final 时顶部红色+展示错误', () => {
  const state = createRunState();
  applyExit(state, { code: 1, signal: null, stderrTail: 'dsh: boom' }, { stopping: false });
  assert.equal(state.terminal, 'error');
  const card = renderCard(state);
  assert.equal(card.header.template, 'red');
  assert.equal(card.header.icon.token, 'warning_outlined');
  assert.equal(card.header.title.content, 'DSH · 出错了');
  assert.ok(JSON.stringify(card).includes('boom'));
});

test('final 带 error reason 时顶部红色', () => {
  const state = createRunState();
  applyDshEvent(state, {
    type: 'final',
    sessionId: 's1',
    reason: { kind: 'error', error: { code: 'E_TEST', message: '模型报错' } },
    text: '',
  });
  assert.equal(state.terminal, 'error');
  const card = renderCard(state);
  assert.equal(card.header.template, 'red');
  assert.ok(JSON.stringify(card).includes('模型报错'));
});

test('超长文本在卡片里截断并提示', () => {
  const state = createRunState();
  applyDshEvent(state, { type: 'text', text: 'a'.repeat(CARD_TEXT_LIMIT + 100) });
  const cardText = JSON.stringify(renderCard(state));
  assert.ok(cardText.includes('卡片已截断'));
});

test('群聊时副标题展示群名', () => {
  const state = createRunState({ cwd: '/tmp', subtitle: '测试群名称' });
  const card = renderCard(state);
  assert.equal(card.header.subtitle.tag, 'plain_text');
  assert.equal(card.header.subtitle.content, '测试群名称');
});

test('访客卡片带访客只读标签，等待授权时显示橙色状态', () => {
  const state = createRunState({ cwd: '/tmp', guest: true });
  const card = renderCard(state);
  assert.equal(card.header.text_tag_list.some((t) => t.text.content === '访客只读'), true);

  state.approvalPending = { title: '读取本地文件', detail: '{"path":"/tmp/a.txt"}' };
  const pending = renderCard(state);
  assert.equal(pending.header.template, 'orange');
  assert.ok(pending.header.title.content.includes('等待本人授权'));
  assert.ok(JSON.stringify(pending).includes('等待本人授权'));

  const ownerCard = renderCard(createRunState({ cwd: '/tmp' }));
  assert.equal(ownerCard.header.text_tag_list.some((t) => t.text.content === '访客只读'), false);
});

test('底部展示累计费用与停止按钮', () => {
  const pricing = {
    prompt: 0.00000015,
    completion: 0.0000006,
    cacheRead: 0.000000003,
    cacheWrite: 0.00000015,
  };
  const state = createRunState({ cwd: '/tmp', pricing, stopId: 'stop-1' });
  applyDshEvent(state, {
    type: 'status',
    phase: 'step_end',
    usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 5000 },
  });
  applyDshEvent(state, {
    type: 'status',
    phase: 'step_end',
    usage: { inputTokens: 200, outputTokens: 50, cacheReadTokens: 6000 },
  });
  const card = renderCard(state);
  const serialized = JSON.stringify(card);
  assert.ok(serialized.includes('$0.000303'));
  const last = card.body.elements[card.body.elements.length - 1];
  assert.equal(last.tag, 'button');
  assert.equal(last.text.content, '停止');
  assert.equal(last.behaviors[0].value.cmd, 'lark_dsh_stop');
  assert.equal(last.behaviors[0].value.id, 'stop-1');

  applyDshEvent(state, {
    type: 'final',
    sessionId: 's1',
    reason: { kind: 'completed' },
    text: 'done',
  });
  const done = renderCard(state);
  assert.ok(JSON.stringify(done).includes('$0.000303'));
  assert.equal(done.body.elements.some((e) => e.tag === 'button'), false);
  assert.ok(
    JSON.stringify(done.body.elements[done.body.elements.length - 1]).includes('本次费用'),
  );
});

test('费用单价不可用时显示暂不可用；未启用时不显示', () => {
  const unavailable = createRunState({ cwd: '/tmp', pricing: null });
  assert.ok(JSON.stringify(renderCard(unavailable)).includes('暂不可用'));
  const disabled = createRunState({ cwd: '/tmp' });
  assert.equal(JSON.stringify(renderCard(disabled)).includes('本次费用'), false);
});

test('停止请求后到达的 error 事件仍显示任务已中止', () => {
  const state = createRunState();
  state.stopping = true;
  applyDshEvent(state, { type: 'error', message: 'flush on a closed handle' });
  assert.equal(state.terminal, 'interrupted');
  assert.equal(state.error, null);
  const card = renderCard(state);
  assert.equal(card.header.title.content, 'DSH · 任务已中止');
  assert.equal(card.header.template, 'grey');
  assert.ok(JSON.stringify(card).includes('任务已中止'));
});

test('停止请求后 final error 与非零退出不会变成出错', () => {
  const state = createRunState();
  state.stopping = true;
  applyDshEvent(state, {
    type: 'final',
    sessionId: 's1',
    reason: { kind: 'error', error: { message: 'flush on a closed handle' } },
    text: '',
  });
  assert.equal(state.terminal, 'interrupted');
  applyExit(state, { code: 1, signal: null, stderrTail: 'dsh: error' }, { stopping: true });
  assert.equal(state.terminal, 'interrupted');
  assert.equal(state.error, null);
  assert.ok(JSON.stringify(renderCard(state)).includes('任务已中止'));
});

test('停止过程中显示正在停止并隐藏停止按钮', () => {
  const state = createRunState({ stopId: 'stop-x' });
  state.stopping = true;
  const card = renderCard(state);
  assert.equal(card.header.title.content, 'DSH · 正在停止');
  assert.equal(card.body.elements.some((e) => e.tag === 'button'), false);
  assert.ok(JSON.stringify(card).includes('正在停止'));
});

test('停止请求后若任务实际正常完成则保持已完成', () => {
  const state = createRunState();
  state.stopping = true;
  applyDshEvent(state, {
    type: 'final',
    sessionId: 's',
    reason: { kind: 'completed' },
    text: 'ok',
  });
  assert.equal(state.terminal, 'done');
});

test('formatDuration', () => {
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(999), '0s');
  assert.equal(formatDuration(65_000), '1m 5s');
  assert.equal(formatDuration(3_661_000), '1h 1m 1s');
});

test('工具汇总按顺序列出且无工具时不出折叠栏', () => {
  const state = createRunState();
  applyDshEvent(state, TOOL_CALL_EVENT);
  applyDshEvent(state, { type: 'tool_result', callId: 'c1', status: 'error', error: 'boom' });
  applyDshEvent(state, { type: 'tool_call', callId: 'c2', tool: 'read', input: { path: '/tmp/a.txt' } });
  const card = renderCard(state);
  const panel = card.body.elements.find((e) => e.tag === 'collapsible_panel');
  assert.ok(panel);
  const body = panel.elements[0].content;
  assert.ok(body.includes('1. ⚠️ **bash** pwd'));
  assert.ok(body.includes('boom'));
  assert.ok(body.includes('2. ⏳ **read** /tmp/a.txt'));

  const textOnly = createRunState();
  applyDshEvent(textOnly, { type: 'text', text: 'hello' });
  const textCard = renderCard(textOnly);
  assert.equal(textCard.body.elements.some((e) => e.tag === 'collapsible_panel'), false);
});

test('超时后顶部橙色+已超时，后续 error/非零退出不覆盖', () => {
  const state = createRunState();
  applyDshEvent(state, { type: 'thinking', text: '先看看' });
  assert.equal(
    applyTimeout(state, { kind: 'idle', text: '空闲超时（30 分钟无输出）' }),
    true,
  );
  // 超时后到达的事件/退出码不应覆盖终态
  applyDshEvent(state, { type: 'error', message: 'flush on a closed handle' });
  applyDshEvent(state, {
    type: 'final',
    sessionId: 's',
    reason: { kind: 'completed' },
    text: 'late',
  });
  applyExit(state, { code: 1, signal: null, stderrTail: 'dsh: error' }, { timeoutKind: 'idle' });
  assert.equal(state.terminal, 'timeout');
  assert.equal(state.error, null);
  const card = renderCard(state);
  assert.equal(card.header.template, 'orange');
  assert.equal(card.header.icon.token, 'time_outlined');
  assert.equal(card.header.title.content, 'DSH · 已超时');
  assert.ok(JSON.stringify(card).includes('空闲超时（30 分钟无输出）'));
  assert.equal(card.config.streaming_mode, false);
  assert.equal(card.body.elements.some((e) => e.tag === 'button'), false);
  assert.equal(summaryText(state), '已超时');
});

test('已完成状态不会被 applyTimeout 覆盖', () => {
  const state = createRunState();
  applyDshEvent(state, {
    type: 'final',
    sessionId: 's',
    reason: { kind: 'completed' },
    text: 'ok',
  });
  assert.equal(applyTimeout(state, { kind: 'maxTurn' }), false);
  assert.equal(state.terminal, 'done');
  assert.equal(state.timeoutKind, null);
});

test('renderStaleCard：桥重启遗留卡片', () => {
  const card = renderStaleCard({ label: 'DSH', reason: '桥重启，任务已中止' });
  assert.equal(card.schema, '2.0');
  assert.equal(card.header.title.content, 'DSH · 任务已中止');
  assert.equal(card.config.streaming_mode, false);
  assert.ok(JSON.stringify(card).includes('桥重启，任务已中止'));
});

test('协作卡片：协作标签与等待 bot 状态', () => {
  const state = createRunState({ peer: true, stopId: 'stop-peer' });
  let card = renderCard(state);
  assert.ok(card.header.text_tag_list.some((tag) => tag.text.content === '协作'));
  state.peerPending = ['bot2', 'bot3'];
  card = renderCard(state);
  assert.equal(card.header.title.content, 'DSH · 等待 bot 协作');
  assert.equal(card.header.template, 'blue');
  assert.ok(JSON.stringify(card).includes('等待 bot 协作：bot2、bot3'));
  assert.equal(summaryText(state), '等待 bot 协作');
  state.peerPending = null;
  assert.equal(renderCard(state).header.title.content, 'DSH · 正在启动');
});

test('多 agent 卡片：agent 标签与 Magpie 费用', () => {
  const pricing = { currency: 'USD', prompt: 1e-6, completion: 2e-6, cacheRead: 0, cacheWrite: 1e-6 };
  const state = createRunState({ agentLabel: 'Claude', stopId: 'stop-claude', pricing });
  let card = renderCard(state);
  assert.equal(card.header.title.content, 'Claude · 正在启动');
  assert.ok(JSON.stringify(card).includes('正在启动 Claude'));
  applyDshEvent(state, {
    type: 'status',
    phase: 'step_end',
    usage: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 },
  });
  card = renderCard(state);
  assert.ok(JSON.stringify(card).includes('本次费用：$0.002000'));

  const peer = createRunState({ agentLabel: 'Codex' });
  applyExit(peer, { code: 2, stderrTail: 'boom' }, { label: 'Codex' });
  assert.ok(peer.error.includes('Codex 退出码 2'));
  const pc = renderCard(peer);
  assert.equal(pc.header.title.content, 'Codex · 出错了');
});

test('Claude 流式增量：连续 text_delta 不插入空行，完整消息块仍分段', () => {
  const state = createRunState({ agentLabel: 'Claude', stopId: 's' });
  for (const ch of ['咋', '啦', '？']) {
    applyDshEvent(state, { type: 'text', text: ch, append: true });
  }
  assert.equal(state.blocks.length, 1);
  assert.equal(state.blocks[0].content, '咋啦？');

  applyDshEvent(state, { type: 'text', text: '第二段' });
  assert.equal(state.blocks.length, 1);
  assert.equal(state.blocks[0].content, '咋啦？\n\n第二段');
});
