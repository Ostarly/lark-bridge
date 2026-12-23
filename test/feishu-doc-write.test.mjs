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

test('replaceInElements 跨 run 命中时替换命中范围并保留其它消息', () => {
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

test('replaceInElements 跨 run 命中时保留非文本元素和未命中文字样式', () => {
  const res = replaceInElements(
    [
      { text_run: { content: '旧', text_element_style: { bold: true } } },
      { text_run: { content: '版', text_element_style: { italic: true } } },
      { mention_user: { user_id: 'u_1' } },
      { text_run: { content: '后文', text_element_style: { underline: true } } },
    ],
    [{ old_text: '旧版', new_text: '新版' }],
  );
  assert.equal(res.changed, true);
  assert.equal(res.elements.length, 3);
  assert.equal(res.elements[0].text_run.content, '新版');
  assert.deepEqual(res.elements[0].text_run.text_element_style, { bold: true });
  assert.deepEqual(res.elements[1], { mention_user: { user_id: 'u_1' } });
  assert.equal(res.elements[2].text_run.content, '后文');
  assert.deepEqual(res.elements[2].text_run.text_element_style, { underline: true });
});

test('replaceInElements 不跨过非文本元素匹配，避免误删 @ 提及', () => {
  const res = replaceInElements(
    [
      { text_run: { content: '旧' } },
      { mention_user: { user_id: 'u_1' } },
      { text_run: { content: '版' } },
    ],
    [{ old_text: '旧版', new_text: '新版' }],
  );
  assert.equal(res.changed, false);
  assert.equal(res.elements.length, 3);
  assert.deepEqual(res.elements[1], { mention_user: { user_id: 'u_1' } });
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
  assert.equal(normalizeUpdateInput({ replacements: [{ old_text: 'a' }] }).ok, false);
  assert.equal(normalizeUpdateInput({ replacements: [{ old_text: 'a', new_text: 'b' }] }).ok, true);
  assert.equal(normalizeUpdateInput({ replacements: [{ old_text: 'a', new_text: '' }] }).ok, true);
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
          { block_id: 'D1', block_type: 1, page: { elements: [{ text_run: { content: '旧文案' } }] } },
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
    assert.equal(calls.filter((c) => c.method === 'PATCH').length, 2);
    assert.deepEqual(res.updatedBlocks, ['B1']);
    assert.deepEqual(res.notFound, []);
    const titlePatch = calls.find((c) => c.method === 'PATCH' && c.url.includes('/blocks/D1?'));
    assert.deepEqual(titlePatch?.body, { update_text_elements: { elements: [{ text_run: { content: '新标题' } }] } });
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


test('updateFeishuDoc 全部文本块更新失败时返回失败状态', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const respond = (data) => ({ ok: true, status: 200, json: async () => ({ code: 0, data }) });
    if (String(url).endsWith('/auth/v3/tenant_access_token/internal')) {
      return respond({ tenant_access_token: 't' });
    }
    if (String(url).includes('/blocks') && !String(url).includes('/blocks/B1')) {
      return respond({
        items: [{ block_id: 'B1', block_type: 2, text: { elements: [{ text_run: { content: '旧文案' } }] } }],
        has_more: false,
      });
    }
    if (String(url).includes('/blocks/B1') && init.method === 'PATCH') {
      return { ok: true, status: 200, json: async () => ({ code: 1, msg: 'block patch failed' }) };
    }
    return respond({});
  };
  try {
    const res = await updateFeishuDoc({
      appId: 'app',
      appSecret: 'secret',
      doc: { type: 'docx', token: 'D1' },
      replacements: [{ old_text: '旧文案', new_text: '新文案' }],
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'failed');
    assert.equal(res.updatedBlocks.length, 0);
    assert.match(res.error, /文档更新失败/);
    assert.equal(res.errors.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('normalizeUpdateInput 拒绝同一原文对应不同新文本，重复相同指令去重', () => {
  const conflict = normalizeUpdateInput({
    replacements: [
      { old_text: '旧文案', new_text: 'A' },
      { old_text: '旧文案', new_text: 'B' },
    ],
  });
  assert.equal(conflict.ok, false);
  assert.match(conflict.error, /冲突/);

  const dup = normalizeUpdateInput({
    replacements: [
      { old_text: '旧文案', new_text: '新文案' },
      { old_text: '旧文案', new_text: '新文案' },
    ],
  });
  assert.equal(dup.ok, true);
  assert.equal(dup.replacements.length, 1);
});

test('replaceInElements 多条替换均基于原文，不把上一条结果再替换', () => {
  const res = replaceInElements(
    [{ text_run: { content: 'A B' } }],
    [
      { old_text: 'A', new_text: 'B' },
      { old_text: 'B', new_text: 'C' },
    ],
  );
  assert.equal(res.elements[0].text_run.content, 'B C');
  assert.deepEqual(res.hits.map((h) => h.count), [1, 1]);
});

test('updateFeishuDoc 正文读取失败时不修改标题', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET' });
    if (String(url).endsWith('/auth/v3/tenant_access_token/internal')) {
      return { ok: true, status: 200, json: async () => ({ code: 0, data: { tenant_access_token: 't' } }) };
    }
    return { ok: true, status: 200, json: async () => ({ code: 1, msg: 'read failed' }) };
  };
  try {
    const res = await updateFeishuDoc({
      appId: 'app',
      appSecret: 'secret',
      doc: { type: 'docx', token: 'D1' },
      title: '新标题',
      replacements: [{ old_text: '旧文案', new_text: '新文案' }],
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'failed');
    assert.equal(res.titleUpdated, false);
    assert.match(res.error, /读取文档块失败/);
    assert.equal(calls.some((c) => c.method === 'PATCH'), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('updateFeishuDoc 分页不完整或超过上限时中止且不写入', async () => {
  const originalFetch = globalThis.fetch;
  for (const mode of ['missing-token', 'too-many-pages']) {
    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method || 'GET' });
      if (String(url).endsWith('/auth/v3/tenant_access_token/internal')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, data: { tenant_access_token: 't' } }) };
      }
      if (init.method === 'PATCH') return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
      const page = Number(new URL(String(url)).searchParams.get('page_token') || 0);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 0,
          data: {
            items: [{ block_id: `B${page}`, block_type: 2, text: { elements: [{ text_run: { content: '旧文案' } }] } }],
            has_more: true,
            ...(mode === 'too-many-pages' ? { page_token: String(page + 1) } : {}),
          },
        }),
      };
    };
    try {
      const res = await updateFeishuDoc({
        appId: 'app',
        appSecret: 'secret',
        doc: { type: 'docx', token: 'D1' },
        title: '新标题',
        replacements: [{ old_text: '旧文案', new_text: '新文案' }],
      });
      assert.equal(res.ok, false, mode);
      assert.equal(res.status, 'failed', mode);
      assert.equal(res.titleUpdated, false, mode);
      assert.equal(calls.some((c) => c.method === 'PATCH'), false, mode);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
});

test('updateFeishuDoc 标题成功但文本块失败时返回部分完成', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const respond = (data) => ({ ok: true, status: 200, json: async () => ({ code: 0, data }) });
    if (String(url).endsWith('/auth/v3/tenant_access_token/internal')) {
      return respond({ tenant_access_token: 't' });
    }
    if (init.method === 'PATCH' && String(url).includes('/blocks/B1')) {
      return { ok: true, status: 200, json: async () => ({ code: 1, msg: 'block patch failed' }) };
    }
    if (String(url).includes('/blocks')) {
      return respond({
        items: [{ block_id: 'B1', block_type: 2, text: { elements: [{ text_run: { content: '旧文案' } }] } }],
        has_more: false,
      });
    }
    return respond({});
  };
  try {
    const res = await updateFeishuDoc({
      appId: 'app',
      appSecret: 'secret',
      doc: { type: 'docx', token: 'D1' },
      title: '新标题',
      replacements: [{ old_text: '旧文案', new_text: '新文案' }],
    });
    assert.equal(res.ok, true);
    assert.equal(res.status, 'partial');
    assert.equal(res.titleUpdated, true);
    assert.equal(res.errors.length, 1);
    assert.equal(res.updatedBlocks.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('重叠匹配：先到起点优先、同起点取最长，跳过冲突后继续匹配剩余原文', () => {
  const res = replaceInElements([
    { text_run: { content: '甲', text_element_style: { bold: true } } },
    { text_run: { content: '乙乙乙尾', text_element_style: { italic: true } } },
  ], [
    { old_text: '甲', new_text: '短' },
    { old_text: '乙乙', new_text: 'B' },
    { old_text: '甲乙', new_text: 'A' },
  ]);
  assert.deepEqual(res.elements.map((el) => el.text_run), [
    { content: 'A', text_element_style: { bold: true } },
    { content: 'B尾', text_element_style: { italic: true } },
  ]);
  assert.deepEqual(res.hits.map((h) => h.old_text), ['乙乙', '甲乙']);
});

const docArgs = { appId: 'app', appSecret: 'test', doc: { type: 'docx', token: 'D1' } };
const change = { old_text: '旧', new_text: '新' };

function mockDoc(t, pages) {
  const writes = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (init.method === 'POST') return Response.json({ code: 0, tenant_access_token: 'fixture' });
    if (init.method === 'PATCH') {
      writes.push({ path: new URL(url).pathname, body: JSON.parse(init.body) });
      return Response.json({ code: 0, data: {} });
    }
    return Response.json({ code: 0, data: pages.shift() });
  });
  return writes;
}

test('只改正文不会写标题，正文标题段落仍可改；只改标题无需传 replacements', async (t) => {
  const old = { elements: [{ text_run: { content: '旧' } }] };
  const writes = mockDoc(t, [
    { items: [{ block_id: 'D1', block_type: 1, page: old }], has_more: true, page_token: 'next' },
    { items: [{ block_id: 'H1', block_type: 3, heading1: old }], has_more: false },
  ]);
  const body = await updateFeishuDoc({ ...docArgs, replacements: [change] });
  assert.deepEqual(body.updatedBlocks, ['H1']);
  assert.equal(body.titleUpdated, false);
  const title = await updateFeishuDoc({ ...docArgs, title: ' 指定标题 ' });
  assert.equal(title.status, 'success');
  assert.equal(title.titleUpdated, true);
  assert.deepEqual(writes.map((w) => w.path.split('/').at(-1)), ['H1', 'D1']);
  assert.equal(writes[1].body.update_text_elements.elements[0].text_run.content, '指定标题');
});

test('底层直接调用也会在联网前拒绝冲突指令', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('不应联网'); });
  const res = await updateFeishuDoc({ ...docArgs, replacements: [change, { ...change, new_text: '另一个' }] });
  assert.equal(res.status, 'failed');
  assert.match(res.error, /冲突/);
  assert.equal(fetch.mock.callCount(), 0);
});

test('分页缺字段、条目损坏或游标重复时整份文档零写入', async (t) => {
  const first = { items: [{ block_id: 'B1', text: { elements: [{ text_run: { content: '旧' } }] } }],
    has_more: true, page_token: 'p2' };
  for (const page of [{}, { items: {} }, { items: [] }, { items: [], has_more: 'false' },
    { items: [null], has_more: false }, { items: [{}], has_more: false },
    { items: [], has_more: true, page_token: 'p2' }]) {
    await t.test(JSON.stringify(page), async (sub) => {
      const writes = mockDoc(sub, [first, page, { items: [], has_more: false }]);
      const result = await updateFeishuDoc({ ...docArgs, title: '新标题', replacements: [change] });
      assert.equal(result.status, 'failed');
      assert.match(result.error, /读取文档块失败/);
      assert.deepEqual(writes, []);
    });
  }
});
