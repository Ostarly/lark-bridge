import assert from 'node:assert/strict';
import test from 'node:test';
import { auditSearchResults, maskSensitiveText } from '../src/outbound-audit.js';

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
    fetchImpl: async () => ({ ok: false, status: 500, async json() { return {}; } }),
  });
  assert.equal(res.decision, 'ask');
  assert.ok(res.reason.includes('出口审计不可用'));
  assert.equal(res.passContent, '');

  res = await auditSearchResults({
    content: CONTENT,
    requestText: 'x',
    query: 'hello',
    fetchImpl: mockFetch(JSON.stringify({ items: [{ index: 0, decision: 'pass', reason: '' }] })),
  });
  assert.equal(res.decision, 'ask');
  assert.ok(res.reason.includes('出口审计不可用'));
});
