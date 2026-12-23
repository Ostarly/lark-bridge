import assert from 'node:assert/strict';
import test from 'node:test';
import { createCardSession } from '../src/card-session.js';
import { applyDshEvent, createRunState, renderCard, renderCardPages } from '../src/card.js';
import { DEFAULT_LIMITS, cardFits, inspectCard } from '../src/delivery/limits.js';
import {
  chunkText,
  countMarkdownTables,
  parseMarkdownBlocks,
  splitTextSafely,
} from '../src/delivery/markdown.js';
import { DeliveryPlanError, planMarkdownPages } from '../src/delivery/planner.js';
import {
  classifyDeliveryError,
  deliverCardPages,
  deliverFallbackText,
} from '../src/delivery/sender.js';

const SILENT = { info() {}, warn() {}, error() {}, debug() {} };
const PRICING = { prompt: 0.000001, completion: 0.000001 };

function finishedState(text, extra = {}) {
  const state = createRunState({ pricing: PRICING, ...extra });
  applyDshEvent(state, { type: 'final', reason: { kind: 'completed' }, text });
  return state;
}

function cardsText(pages) {
  return pages.map((page) => JSON.stringify(page.card)).join('\n');
}

function tableBlock(index) {
  return `| 名称 | 数值 |\n| --- | --- |\n| 项目-${index} | ${index} |`;
}

test('Markdown 解析忽略代码围栏内的表格，并保留标题与表格块', () => {
  const markdown = [
    '# 标题',
    '',
    '| A | B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '```md',
    '| 假表 | 不算 |',
    '| --- | --- |',
    '| x | y |',
    '```',
    '',
    '结尾'
  ].join('\n');
  const blocks = parseMarkdownBlocks(markdown);
  assert.deepEqual(blocks.map((block) => block.kind), ['heading', 'table', 'code', 'paragraph']);
  assert.equal(countMarkdownTables(markdown), 1);
});

test('短文多表格即使不足 12000 字符，也会拆成多张完整卡片且内容不丢', () => {
  const parts = ['# 提现规则'];
  for (let i = 1; i <= 9; i += 1) parts.push(`## 第 ${i} 节\n\n${tableBlock(i)}\n\n说明-${i}`);
  const markdown = parts.join('\n\n');
  assert.ok(markdown.length < 12000, '必须小于旧固定字符阈值才能覆盖旧实现漏洞');
  const pages = renderCardPages(finishedState(markdown));
  assert.ok(pages.length >= 3);
  for (const page of pages) {
    assert.ok(cardFits(page.card, DEFAULT_LIMITS), `page ${page.pageNumber} 超限`);
    assert.ok(inspectCard(page.card).markdownTables <= DEFAULT_LIMITS.maxTablesPerCard);
  }
  const serialized = cardsText(pages);
  for (let i = 1; i <= 9; i += 1) {
    assert.match(serialized, new RegExp(`项目-${i}`));
    assert.match(serialized, new RegExp(`说明-${i}`));
  }
  assert.match(serialized, /1 \/ \d+/);
  assert.match(serialized, /下接第 2 部分/);
  assert.equal(pages.at(-1).card.body.elements.some((el) =>
    JSON.stringify(el).includes('本次') && JSON.stringify(el).includes('费用')), true);
  for (const page of pages.slice(0, -1)) {
    assert.equal(JSON.stringify(page.card).includes('本次预估费用'), false);
  }
});

test('长代码块按行拆分，每片保留语言和闭合围栏，行内容不重复不丢失', () => {
  const lines = Array.from({ length: 260 }, (_, i) => `const line_${i} = "${'x'.repeat(120)}";`);
  const markdown = `# 示例\n\n\`\`\`js\n${lines.join('\n')}\n\`\`\`\n\n结束标记`;
  const pages = renderCardPages(finishedState(markdown));
  assert.ok(pages.length > 1);
  const collected = [];
  for (const page of pages) {
    assert.ok(cardFits(page.card, DEFAULT_LIMITS));
    const fences = page.markdown.split('\n').filter((line) => line.trim().startsWith('```'));
    assert.equal(fences.length % 2, 0, '代码围栏必须配对');
    for (const line of page.markdown.split('\n')) {
      if (line.startsWith('const line_')) collected.push(line);
    }
  }
  assert.deepEqual(collected, lines);
  assert.ok(pages.every((page) => !page.markdown.includes('```js\nconst') || page.markdown.includes('\n```')));
  assert.match(cardsText(pages), /结束标记/);
});

test('超长表格按行拆页并重复表头，单行内容不丢失', () => {
  const rows = Array.from({ length: 180 }, (_, i) => `| 行-${i} | 值-${'中'.repeat(40)}-${i} |`);
  const markdown = `| 列一 | 列二 |\n| --- | --- |\n${rows.join('\n')}`;
  const pages = renderCardPages(finishedState(markdown));
  assert.ok(pages.length > 1);
  for (const page of pages) {
    if (!page.markdown.includes('| 列一 | 列二 |')) continue;
    assert.match(page.markdown, /\| 列一 \| 列二 \|/);
    assert.match(page.markdown, /\| --- \| --- \|/);
  }
  const serialized = cardsText(pages);
  for (let i = 0; i < rows.length; i += 1) {
    assert.ok(serialized.includes(`行-${i}`), `缺少行 ${i}`);
  }
});

test('拆分文本不切断 Markdown 链接、裸 URL 与代理对', () => {
  const link = '[文档原文](https://example.com/doc?token=abc&path=中文#frag)';
  const text = `${'前文'.repeat(20)} ${link} 后续 ${'a'.repeat(30)} 😀 ${'尾'.repeat(30)}`;
  const chunks = splitTextSafely(text, 65);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.some((chunk) => chunk.includes(link)));
  assert.equal(chunks.join('').replace(/\s+/g, ''), text.replace(/\s+/g, ''));

  const state = finishedState(`# 标题\n\n${'说明文字。'.repeat(110)} ${link} ${'结论。'.repeat(110)}`);
  const pages = renderCardPages(state);
  assert.ok(cardsText(pages).includes(link));
  assert.ok(pages.every((page) => cardFits(page.card, DEFAULT_LIMITS)));
});

test('无法安全拆分的超长原子内容给出明确规划错误，不静默截断', () => {
  const atom = `[长链接](https://example.com/?q=${'a'.repeat(26000)})`;
  assert.throws(
    () => planMarkdownPages({
      markdown: atom,
      renderPage: ({ blocks }) => ({
        schema: '2.0',
        config: { streaming_mode: false },
        body: { elements: blocks.map((block) => ({ tag: 'markdown', content: block.text })) },
      }),
    }),
    (err) => err instanceof DeliveryPlanError && err.code === 'unbreakable_block',
  );
  const cardState = finishedState(atom);
  const card = renderCard(cardState);
  assert.ok(JSON.stringify(card).includes('内容准备失败') || cardFits(card, DEFAULT_LIMITS));
  assert.ok(cardFits(card, DEFAULT_LIMITS));
});

test('运行中预览按实际容量裁剪而不是固定字符，并提示完成后自动分段', () => {
  const state = createRunState({ stopId: 'stop-1', pricing: PRICING });
  applyDshEvent(state, { type: 'text', text: `开头\n\n${'中文内容。'.repeat(9000)}` });
  const preview = renderCard(state);
  assert.ok(cardFits(preview, DEFAULT_LIMITS));
  assert.ok(JSON.stringify(preview).includes('自动分段发送'));
  assert.ok(JSON.stringify(preview).includes('停止'));
  const serialized = JSON.stringify(preview);
  assert.ok(serialized.length < 30000);
  assert.ok(!serialized.includes('undefined'));
});

test('关闭表格时可将表格降级为保留字段名的列表', () => {
  const markdown = '| 名称 | 数值 |\n| --- | --- |\n| 项目-A | 42 |\n| 项目-B | 7 |';
  const pages = renderCardPages(finishedState(markdown), { degradeTables: true });
  assert.equal(pages.length, 1);
  const serialized = JSON.stringify(pages[0].card);
  assert.match(serialized, /名称：项目-A；数值：42/);
  assert.match(serialized, /名称：项目-B；数值：7/);
  assert.equal(inspectCard(pages[0].card).markdownTables, 0);
});

test('单页短回复保持无页码、无续卡、无重复正文', () => {
  const pages = renderCardPages(finishedState('简短结论'));
  assert.equal(pages.length, 1);
  const card = pages[0].card;
  assert.equal(card.header.text_tag_list.some((tag) => /\d+ \/ \d+/.test(tag.text.content)), false);
  assert.equal(JSON.stringify(card).includes('下接第'), false);
  assert.equal(card.body.elements.filter((el) => el.tag === 'markdown' && el.content === '简短结论').length, 1);
  assert.equal(pages[0].markdown, '简短结论');
});

test('主卡只有最终更新接受且流 flush 完成才确认送达', async () => {
  const make = (overrides = {}) => ({
    async stream(_chatId, input) {
      await input.card.producer({
        messageId: 'om_card',
        async update(card) {
          if (overrides.syncThrow) throw new Error('sync down');
          if (overrides.terminalReject && !card.config?.streaming_mode) throw new Error('terminal down');
        },
      });
      if (overrides.flushThrow) throw new Error('flush down');
      return { messageId: 'om_card' };
    },
  });
  const ok = createCardSession({ channel: make(), chatId: 'c', sendOpts: {}, log: SILENT });
  await ok.run(renderCard(createRunState()), async ({ finish }) => {
    await finish(renderCard(createRunState()));
  });
  assert.equal(ok.delivered, true);
  assert.deepEqual(ok.errors, []);

  const rejected = createCardSession({
    channel: make({ terminalReject: true }), chatId: 'c', sendOpts: {}, log: SILENT,
  });
  await rejected.run(renderCard(createRunState()), async ({ finish }) => {
    await finish(renderCard(finishedState('终态')));
  });
  assert.equal(rejected.delivered, false);
  assert.ok(rejected.errors.some((e) => e.includes('terminal down')));

  const flushFailed = createCardSession({
    channel: make({ flushThrow: true }), chatId: 'c', sendOpts: {}, log: SILENT,
  });
  await flushFailed.run(renderCard(createRunState()), async ({ finish }) => {
    await finish(renderCard(finishedState('终态')));
  });
  assert.equal(flushFailed.delivered, false);
  assert.ok(flushFailed.errors.some((e) => e.includes('flush down')));
});

function pagesFixture() {
  return [2, 3, 4].map((n) => ({
    pageNumber: n,
    pageCount: 4,
    card: { schema: '2.0', marker: `page-${n}` },
    markdown: `正文-${n}-${'内容'.repeat(40)}`,
  }));
}

class SendRecorder {
  constructor(handler = null) {
    this.calls = [];
    this.handler = handler;
  }
  async send(chatId, input, opts) {
    const call = { chatId, input, opts };
    this.calls.push(call);
    if (this.handler) {
      const error = this.handler(this.calls.length, input, call);
      if (error) throw error;
    }
    return { messageId: `m-${this.calls.length}` };
  }
}

test('多卡按顺序发到原目标，失败只处理当前及后续页，不重发已确认前页', async () => {
  const pages = pagesFixture();
  const ok = new SendRecorder();
  const result = await deliverCardPages({
    channel: ok, chatId: 'oc_group', sendOpts: { replyTo: 'om_root', replyInThread: true },
    pages, log: SILENT, sleep: async () => {},
  });
  assert.equal(result.delivered, true);
  assert.equal(result.deliveredPages, 3);
  assert.deepEqual(ok.calls.map((call) => call.input.card.marker), ['page-2', 'page-3', 'page-4']);
  assert.ok(ok.calls.every((call) => call.chatId === 'oc_group' &&
    call.opts.replyTo === 'om_root' && call.opts.replyInThread === true));

  const tableFail = new SendRecorder((count, input) => {
    if (input.card?.marker === 'page-3') {
      return { code: 230099, message: 'ErrCode: 11310; card table number over limit' };
    }
    return null;
  });
  const degraded = await deliverCardPages({
    channel: tableFail, chatId: 'oc_group', sendOpts: {}, pages, log: SILENT, sleep: async () => {},
  });
  assert.equal(degraded.delivered, true);
  assert.equal(degraded.fallbackUsed, true);
  assert.equal(degraded.deliveredPages, 3);
  const cardMarkers = tableFail.calls.filter((c) => c.input.card).map((c) => c.input.card.marker);
  assert.deepEqual(cardMarkers, ['page-2', 'page-3']);
  const fallbackTexts = tableFail.calls.filter((c) => c.input.text).map((c) => c.input.text).join('\n');
  assert.match(fallbackTexts, /第 3 部分起为纯文本续接/);
  assert.ok(fallbackTexts.includes('正文-3'));
  assert.ok(fallbackTexts.includes('正文-4'));
  assert.equal(fallbackTexts.includes('正文-2'), false);
  assert.ok(degraded.errors.some((error) => error.includes('第 3 部分发送失败')));
});

test('限流有限重试，容量限制立即降级，超时结果未知不自动重发', async () => {
  const pages = pagesFixture();
  let attempts = 0;
  const rate = new SendRecorder(() => {
    attempts += 1;
    return attempts <= 2 ? { code: 230020, message: 'frequency limit' } : null;
  });
  const sleeps = [];
  const rateResult = await deliverCardPages({
    channel: rate, chatId: 'oc', sendOpts: {}, pages: pages.slice(0, 1), log: SILENT,
    sleep: async (ms) => { sleeps.push(ms); },
  });
  assert.equal(rateResult.delivered, true);
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [250, 500]);

  const content = new SendRecorder((_count, input) => input.card
    ? { code: 230025, message: 'length of the message content reaches its limit' }
    : null);
  const contentResult = await deliverCardPages({
    channel: content, chatId: 'oc', sendOpts: {}, pages: pages.slice(0, 1), log: SILENT, sleep: async () => {},
  });
  assert.equal(contentResult.delivered, true);
  assert.equal(contentResult.fallbackUsed, true);
  assert.equal(content.calls.filter((c) => c.input.card).length, 1);
  assert.ok(content.calls.at(-1).input.text.includes('正文-2'));

  const timeout = new SendRecorder(() => ({ code: 'ETIMEDOUT', message: 'request timed out' }));
  const timeoutResult = await deliverCardPages({
    channel: timeout, chatId: 'oc', sendOpts: {}, pages: pages.slice(0, 1), log: SILENT, sleep: async () => {},
  });
  assert.equal(timeoutResult.delivered, false);
  assert.equal(timeoutResult.status, 'unknown');
  assert.equal(timeout.calls.length, 1);
  assert.equal(Boolean(timeout.calls[0].input.text), false);
  assert.equal(classifyDeliveryError({ code: 230099, message: '11310 table number over limit' }), 'table_limit');
  assert.equal(classifyDeliveryError({ code: 230099, message: 'invalid card' }), 'format');
});

test('纯文本兜底按安全边界分片并完整送达', async () => {
  const text = Array.from({ length: 9 }, (_, i) => `第${i}段 [原文](https://example.com/doc?token=abc&i=${i}) ${'内容'.repeat(500)}`).join('\n\n');
  const chunks = chunkText(text, 3000, 110000);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 3000);
    assert.ok(Buffer.byteLength(chunk, 'utf8') <= 110000);
  }
  assert.equal(chunks.join('').replace(/\s+/g, ''), text.replace(/\s+/g, ''));
  for (let i = 0; i < 9; i += 1) {
    assert.ok(chunks.some((chunk) => chunk.includes(`token=abc&i=${i}`)));
  }
  const channel = new SendRecorder();
  const result = await deliverFallbackText({
    channel, chatId: 'oc', sendOpts: { replyInThread: true }, markdown: text, log: SILENT, sleep: async () => {},
  });
  assert.equal(result.delivered, true);
  assert.equal(channel.calls.length, chunks.length);
  assert.ok(channel.calls.every((call) => typeof call.input.text === 'string'));
});
