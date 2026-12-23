import assert from 'node:assert/strict';
import test from 'node:test';
import { auditSearchResults, maskSensitiveText } from '../src/outbound-audit.js';

const AUDIT_CONFIG = { base: 'https://mock.invalid', authToken: 'test', model: 'test-model' };

const CONTENT = [
  '- [产品群] 张三 12:00: hello search',
  '- [财务群] 李四 12:01: 工资条 password: abc12345',
].join('\n');

function mockFetch(responseText) {
  return async () => ({
    ok: true,
    async json() {
      return { content: [{ type: 'text', text: responseText }] };
    },
  });
}

test('outbound-audit：确定性脱敏', () => {
  const r = maskSensitiveText(
    'key sk-abcdefghijklmnop 手机 13800138000 身份证 110101199001011234 卡号 6222021234567890123 password=foo12345',
  );
  assert.ok(r.count >= 5);
  assert.ok(!r.text.includes('sk-abcdefghijklmnop'));
  assert.ok(!r.text.includes('13800138000'));
  assert.ok(!r.text.includes('110101199001011234'));
  assert.ok(!r.text.includes('6222021234567890123'));
  assert.ok(!r.text.includes('foo12345'));
  assert.ok(r.text.includes('[已脱敏'));
});

test('outbound-audit：逐条审计，命中敏感转 ask 并保留通过项', async () => {
  const res = await auditSearchResults({
    content: CONTENT,
    requestText: '查产品群讨论',
    query: 'hello',
    auditConfig: AUDIT_CONFIG,
    fetchImpl: mockFetch(
      JSON.stringify({
        items: [
          { index: 0, decision: 'pass', reason: '' },
          { index: 1, decision: 'ask', reason: '含薪资与密码' },
        ],
      }),
    ),
  });
  assert.equal(res.decision, 'ask');
  assert.ok(res.masked);
  assert.ok(res.content.includes('[已脱敏'));
  assert.ok(!res.passContent.includes('财务群'));
  assert.ok(res.passContent.includes('产品群'));
  assert.equal(res.flagged.length, 1);
  assert.equal(res.flagged[0].index, 1);
  assert.ok(res.reason.includes('含薪资与密码'));
});

test('outbound-audit：全部通过时直接 pass', async () => {
  const res = await auditSearchResults({
    content: CONTENT,
    requestText: '查产品群讨论',
    query: 'hello',
    auditConfig: AUDIT_CONFIG,
    fetchImpl: mockFetch(
      JSON.stringify({
        items: [
          { index: 0, decision: 'pass', reason: '' },
          { index: 1, decision: 'pass', reason: '' },
        ],
      }),
    ),
  });
  assert.equal(res.decision, 'pass');
  assert.equal(res.flagged.length, 0);
});

test('outbound-audit：审计失败/条目不全时 fail closed 转 ask', async () => {
  let res = await auditSearchResults({
    content: CONTENT,
    requestText: 'x',
    query: 'hello',
    auditConfig: AUDIT_CONFIG,
    fetchImpl: async () => ({ ok: false, status: 500, async json() { return {}; } }),
  });
  assert.equal(res.decision, 'ask');
  assert.ok(res.reason.includes('出口审计不可用'));
  assert.equal(res.passContent, '');

  res = await auditSearchResults({
    content: CONTENT,
    requestText: 'x',
    query: 'hello',
    auditConfig: AUDIT_CONFIG,
    fetchImpl: mockFetch(JSON.stringify({ items: [{ index: 0, decision: 'pass', reason: '' }] })),
  });
  assert.equal(res.decision, 'ask');
  assert.ok(res.reason.includes('出口审计不可用'));
});

test('outbound-audit：多行消息整体送审且不丢失非列表行', async () => {
  const text = '周会\n- [x] 项目 A\n- [ ] 项目 B\n下周计划';
  let sent = '';
  const res = await auditSearchResults({
    content: text,
    requestText: '周会',
    query: 'om_1',
    auditConfig: AUDIT_CONFIG,
    fetchImpl: async (_url, opts) => {
      sent = JSON.parse(opts.body).messages[0].content;
      return {
        ok: true,
        async json() {
          return { content: [{ type: 'text', text: JSON.stringify({ items: [{ index: 0, decision: 'pass', reason: '' }] }) }] };
        },
      };
    },
  });
  assert.ok(sent.includes(text));
  assert.equal(res.decision, 'pass');
  assert.equal(res.content, text);
});

test('outbound-audit：内容过长时 fail closed 且不调用审计模型', async () => {
  const text = 'a'.repeat(30_001);
  let calls = 0;
  const res = await auditSearchResults({
    content: text,
    requestText: 'x',
    query: 'om_long',
    auditConfig: AUDIT_CONFIG,
    fetchImpl: async () => {
      calls += 1;
      return { ok: true, async json() { return {}; } };
    },
  });
  assert.equal(calls, 0);
  assert.equal(res.decision, 'ask');
  assert.equal(res.passContent, '');
  assert.ok(res.reason.includes('无法完整审计'));
});

test('outbound-audit：索引不连续时视为条目不全', async () => {
  const res = await auditSearchResults({
    content: CONTENT,
    requestText: 'x',
    query: 'hello',
    auditConfig: AUDIT_CONFIG,
    fetchImpl: mockFetch(
      JSON.stringify({
        items: [
          { index: 0, decision: 'pass', reason: '' },
          { index: 5, decision: 'pass', reason: '' },
        ],
      }),
    ),
  });
  assert.equal(res.decision, 'ask');
  assert.ok(res.reason.includes('出口审计不可用'));
});
