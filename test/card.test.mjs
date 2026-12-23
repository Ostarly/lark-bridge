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
  renderCardPages,
  renderStaleCard,
  summaryText,
} from '../src/card.js';

const TOOL_CALL_EVENT = {
  type: 'tool_call',
  callId: 'c1',
  tool: 'bash',
  input: { command: 'pwd' },
};

test('任务卡只展示最终答复，进行中保留停止，错误保留提示，计费数据不丢失', () => {
  const state = createRunState({ taskOnly: true, agentLabel: '任务助手', model: 'dev-model', pricing: null, stopId: 'stop' });
  applyDshEvent(state, { type: 'text', text: '中间步骤' });
  applyDshEvent(state, { ...TOOL_CALL_EVENT, tool: 'task_query' });
  const running = JSON.stringify(renderCard(state));
  assert.doesNotMatch(running, /中间步骤|本轮执行|费用|dev-model|task_query/);
  assert.match(running, /停止/);
  applyDshEvent(state, { type: 'final', reason: { kind: 'completed' }, text: '已创建测试任务' });
  const done = JSON.stringify(renderCard(state));
  assert.doesNotMatch(done, /中间步骤|本轮执行|费用|dev-model|task_query|停止/);
  assert.match(done, /已创建测试任务/);
  assert.equal(state.model, 'dev-model');
  assert.equal(state.tools.length, 1);
  const failed = JSON.stringify(renderCard({ ...state, terminal: 'error', error: '操作未确认' }));
  assert.match(failed, /操作未确认/);
  assert.doesNotMatch(failed, /中间步骤|已创建测试任务/);
});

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
  assert.ok(JSON.stringify(runningCard).includes('本轮执行 · 1 步'));
  assert.ok(!JSON.stringify(runningCard).includes('bash'));
  assert.ok(!JSON.stringify(runningCard).includes('pwd'));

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
  assert.equal(last.tag, 'markdown');
  assert.equal(last.content, '本轮执行 · 1 步，全部完成');
  const cardText = JSON.stringify(doneCard);
  assert.ok(!cardText.includes('bash'));
  assert.ok(!cardText.includes('pwd'));
  assert.ok(!cardText.includes('/tmp'));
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

test('超长预览按实际容量截断并提示，终态改为完整分页', () => {
  const state = createRunState();
  applyDshEvent(state, { type: 'text', text: '中'.repeat(CARD_TEXT_LIMIT) });
  const cardText = JSON.stringify(renderCard(state));
  assert.ok(cardText.includes('卡片已截断'));
  applyDshEvent(state, { type: 'final', reason: { kind: 'completed' }, text: '中'.repeat(CARD_TEXT_LIMIT) });
  const pages = renderCardPages(state);
  assert.ok(pages.length > 1);
  assert.ok(pages.every((page) => page.card.header.text_tag_list.some((tag) => /\d+ \/ \d+/.test(tag.text.content))));
  assert.ok(JSON.stringify(pages.map((p) => p.card)).includes('中'.repeat(100)));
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

test('工具汇总只展示总步数和失败步骤，不泄露命令、路径、结果或原始错误', () => {
  const state = createRunState();
  applyDshEvent(state, TOOL_CALL_EVENT);
  applyDshEvent(state, {
    type: 'tool_result',
    callId: 'c1',
    status: 'error',
    error: 'curl -H "Authorization: Bearer sk-secret" https://example.invalid/?token=abc',
  });
  applyDshEvent(state, {
    type: 'tool_call',
    callId: 'c2',
    tool: 'read',
    input: { path: '/Users/presenec/Documents/private/plan.txt' },
  });
  applyDshEvent(state, {
    type: 'tool_result',
    callId: 'c2',
    status: 'completed',
    result: '本地文档内容：机密信息',
  });
  applyDshEvent(state, {
    type: 'tool_call',
    callId: 'c3',
    tool: 'mcp__lark_bridge__feishu_read_doc',
    input: { url: 'https://example.feishu.cn/docx/secret-token' },
  });
  applyDshEvent(state, { type: 'tool_result', callId: 'c3', status: 'completed', result: '文档正文' });
  const card = renderCard(state);
  const summary = card.body.elements.at(-1);
  assert.equal(summary.tag, 'collapsible_panel');
  assert.equal(summary.expanded, false);
  assert.equal(summary.header.title.content, '⚠️ 本轮执行 · 3 步，1 步失败');
  assert.equal(summary.elements[0].content, '⚠️ 第 1 步：执行命令失败');
  const json = JSON.stringify(card);
  for (const raw of [
    'bash',
    'pwd',
    'sk-secret',
    'token=abc',
    '/Users/presenec',
    'plan.txt',
    '本地文档内容',
    'example.feishu.cn',
    '文档正文',
  ]) {
    assert.ok(!json.includes(raw), `卡片不应包含原始信息：${raw}`);
  }
  const success = createRunState();
  applyDshEvent(success, TOOL_CALL_EVENT);
  applyDshEvent(success, { type: 'tool_result', callId: 'c1', status: 'completed', result: 'ok' });
  applyDshEvent(success, { type: 'final', sessionId: 's', reason: { kind: 'completed' }, text: 'ok' });
  const successSummary = renderCard(success).body.elements.at(-1);
  assert.equal(successSummary.tag, 'markdown');
  assert.equal(successSummary.content, '本轮执行 · 1 步，全部完成');
});

test('失败摘要只展示安全分类和失败条数上限', () => {
  const state = createRunState();
  const calls = [
    ['bash', 'Command timed out after 30000ms', '执行命令失败（超时）'],
    ['read', 'EACCES: permission denied, open /tmp/secret', '读取文件失败（权限不足）'],
    ['mcp__lark_bridge__feishu_read_doc', 'upstream error', '读取飞书文档失败'],
    ['custom_tool', 'boom', '调用工具失败'],
  ];
  calls.forEach(([tool, error], index) => {
    applyDshEvent(state, { type: 'tool_call', callId: `c${index}`, tool, input: {} });
    applyDshEvent(state, { type: 'tool_result', callId: `c${index}`, status: 'error', error });
  });
  const panel = renderCard(state).body.elements.at(-1);
  assert.equal(panel.tag, 'collapsible_panel');
  assert.equal(panel.expanded, false);
  assert.equal(panel.header.title.content, '⚠️ 本轮执行 · 4 步，4 步失败');
  const lines = panel.elements[0].content.split('\n');
  assert.deepEqual(lines, [
    '⚠️ 第 1 步：执行命令失败（超时）',
    '⚠️ 第 2 步：读取文件失败（权限不足）',
    '⚠️ 第 3 步：读取飞书文档失败',
    '⚠️ 第 4 步：调用工具失败',
  ]);

  const many = createRunState();
  for (let i = 0; i < 12; i += 1) {
    applyDshEvent(many, { type: 'tool_call', callId: `m${i}`, tool: 'bash', input: { command: 'secret' } });
    applyDshEvent(many, { type: 'tool_result', callId: `m${i}`, status: 'error', error: 'failed' });
  }
  const manyPanel = renderCard(many).body.elements.at(-1);
  assert.equal(manyPanel.header.title.content, '⚠️ 本轮执行 · 12 步，12 步失败');
  const manyLines = manyPanel.elements[0].content.split('\n');
  assert.equal(manyLines.length, 11);
  assert.equal(manyLines.at(-1), '⚠️ 另有 2 步失败未列出');
});

test('无工具时不展示执行摘要', () => {
  const textOnly = createRunState();
  applyDshEvent(textOnly, { type: 'text', text: 'hello' });
  const textCard = renderCard(textOnly);
  assert.equal(textCard.body.elements.some((e) => e.tag === 'collapsible_panel'), false);
  assert.ok(!JSON.stringify(textCard).includes('本轮执行'));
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
