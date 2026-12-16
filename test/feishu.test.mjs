import assert from 'node:assert/strict';
import test from 'node:test';
import { parseFeishuDocUrl } from '../src/feishu.js';

test('解析飞书文档链接', () => {
  const doc = parseFeishuDocUrl('https://presence.feishu.cn/docx/AbCdEf123?from=x');
  assert.deepEqual(doc, {
    url: 'https://presence.feishu.cn/docx/AbCdEf123?from=x',
    type: 'docx',
    token: 'AbCdEf123',
  });
  assert.equal(parseFeishuDocUrl('https://example.com/docx/AbCdEf123'), null);
  assert.equal(parseFeishuDocUrl('https://presence.feishu.cn/wiki/AbCdEf123').type, 'wiki');
  assert.equal(parseFeishuDocUrl('https://presence.larksuite.com/sheets/AbCdEf123').type, 'sheets');
  assert.equal(parseFeishuDocUrl('not a url'), null);
});
