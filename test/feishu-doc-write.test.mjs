import assert from 'node:assert/strict';
import test from 'node:test';
import {
  findTextContainer,
  normalizeUpdateInput,
  replaceInElements,
  updateFeishuDoc,
} from '../src/feishu-doc-write.js';

test('findTextContainer 识别 text/heading 块', () => {
  const text = findTextContainer({
    block_id: 'b1',
    block_type: 2,
    text: { elements: [{ text_run: { content: 'hello' } }] },
  });
  assert.equal(text.key, 'text');
  const heading = findTextContainer({
    block_id: 'b2',
    block_type: 3,
    heading1: { elements: [{ text_run: { content: '标题' } }] },
  });
  assert.equal(heading.key, 'heading1');
  assert.equal(findTextContainer({ block_id: 'b3', block_type: 1 }), null);
});

test('replaceInElements 同 run 内替换保留样式', () => {
  const style = { bold: true };
  const res = replaceInElements(
    [{ text_run: { content: '旧文案 downhill 结尾', text_element_style: style } }],
    [{ old_text: 'downhill', new_text: 'mountain' }],
  );
  assert.equal(res.changed, true);
  assert.equal(res.elements[0].text_run.content, '旧文案 mountain 结尾');
  assert.deepEqual(res.elements[0].text_run.text_element_style, style);
  assert.equal(res.hits[0].count, 1);
});

test('replaceInElements 跨 run 命中时合并为一个 run', () => {
  const res = replaceInElements(
    [
      { text_run: { content: '前' } },
      { text_run: { content: '后' } },
    ],
    [{ old_text: '前后', new_text: '新' }],
  );
  assert.equal(res.changed, true);
  assert.equal(res.elements.length, 1);
  assert.equal(res.elements[0].text_run.content, '新');
});

test('replaceInElements 多处命中全部替换且未命中不产生变化', () => {
  const res = replaceInElements(
    [{ text_run: { content: 'a a a' } }],
    [{ old_text: 'a', new_text: 'b' }],
  );
  assert.equal(res.elements[0].text_run.content, 'b b b');
  assert.equal(res.hits[0].count, 3);
  const none = replaceInElements([{ text_run: { content: 'abc' } }], [
    { old_text: 'xyz', new_text: '1' },
  ]);
  assert.equal(none.changed, false);
  assert.equal(none.hits.length, 0);
});

test('normalizeUpdateInput 校验输入', () => {
  assert.equal(normalizeUpdateInput({}).ok, false);
  assert.equal(normalizeUpdateInput({ replacements: [{ old_text: '', new_text: 'x' }] }).ok, false);
  assert.equal(normalizeUpdateInput({ replacements: 'x' }).ok, false);
  const ok = normalizeUpdateInput({
    title: ' 新标题 ',
    replacements: [{ old_text: 'a', new_text: 'b' }],
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.title, '新标题');
  assert.equal(ok.replacements.length, 1);
});

test('updateFeishuDoc 解析 wiki、替换文本并改标题', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined });
    const respond = (data) => ({
      ok: true,
      status: 200,
      json: async () => ({ code: 0, data }),
    });
    if (String(url).endsWith('/auth/v3/tenant_access_token/internal')) {
      return respond({ tenant_access_token: 't-token' });
    }
    if (String(url).includes('/wiki/v2/spaces/get_node')) {
      return respond({ node: { obj_type: 'docx', obj_token: 'D1' } });
    }
    if (String(url).includes('/docx/v1/documents/D1/blocks')) {
      return respond({
        items: [
          { block_id: 'B1', block_type: 2, text: { elements: [{ text_run: { content: '旧文案' } }] } },
          { block_id: 'B2', block_type: 1 },
        ],
        has_more: false,
      });
    }
    return respond({});
  };
  try {
    const res = await updateFeishuDoc({
      appId: 'app',
      appSecret: 'secret',
      domain: 'feishu',
      doc: { url: 'https://x.feishu.cn/wiki/W1', type: 'wiki', token: 'W1' },
      title: '新标题',
      replacements: [{ old_text: '旧文案', new_text: '新文案' }],
    });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.docToken, 'D1');
    assert.equal(res.titleUpdated, true);
    assert.deepEqual(res.updatedBlocks, ['B1']);
    assert.deepEqual(res.notFound, []);
    const titlePatch = calls.find((c) => c.url.endsWith('/docx/v1/documents/D1') && c.method === 'PATCH');
    assert.deepEqual(titlePatch.body, { title: '新标题' });
    const blockPatch = calls.find((c) => c.url.includes('/blocks/B1'));
    assert.equal(blockPatch.method, 'PATCH');
    assert.equal(blockPatch.body.update_text_elements.elements[0].text_run.content, '新文案');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('updateFeishuDoc 原文全部没找到时返回失败', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const respond = (data) => ({ ok: true, status: 200, json: async () => ({ code: 0, data }) });
    if (String(url).endsWith('/auth/v3/tenant_access_token/internal')) {
      return respond({ tenant_access_token: 't' });
    }
    return respond({
      items: [{ block_id: 'B1', block_type: 2, text: { elements: [{ text_run: { content: '别的' } }] } }],
      has_more: false,
    });
  };
  try {
    const res = await updateFeishuDoc({
      appId: 'app',
      appSecret: 'secret',
      doc: { url: 'https://x.feishu.cn/docx/D1', type: 'docx', token: 'D1' },
      title: '',
      replacements: [{ old_text: '不存在', new_text: 'x' }],
    });
    assert.equal(res.ok, false);
    assert.match(res.error, /没找到要替换的原文/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
