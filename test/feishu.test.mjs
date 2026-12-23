import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { fetchDocContent, formatMessageDetail, parseFeishuDocUrl } from '../src/feishu.js';

const ok = (data) => ({ code: 0, stdout: '', stderr: '', json: { ok: true, data } });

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
  assert.equal(parseFeishuDocUrl('https://presence.feishu.cn/doc/AbCdEf123').type, 'doc');
  assert.equal(parseFeishuDocUrl('not a url'), null);
});

test('CLI stderr 是 JSON 时提取真实错误而不是最后一行括号', async () => {
  const res = await fetchDocContent({
    cliPath: 'lark-cli',
    url: 'https://presence.feishu.cn/docx/AbCdEf123',
    runCli: async () => ({
      code: 2,
      stdout: '',
      stderr: JSON.stringify({
        ok: false,
        error: { type: 'validation', message: 'unsupported --doc input' },
      }),
    }),
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /unsupported --doc input/);
  assert.notEqual(res.error, '}');
});

test('docx 与旧版 doc 使用 docs +fetch，docs 路径归一化为 doc', async () => {
  const calls = [];
  const runCli = async (_cli, args) => {
    calls.push(args);
    return { code: 0, stdout: '', stderr: '', json: { ok: true, data: { document: { content: '正文' } } } };
  };
  const docx = await fetchDocContent({
    cliPath: 'lark-cli',
    url: 'https://presence.feishu.cn/docx/AbCdEf123',
    runCli,
  });
  assert.equal(docx.ok, true);
  assert.equal(docx.content, '正文');
  assert.equal(calls[0][0], 'docs');
  assert.equal(calls[0][calls[0].indexOf('--doc') + 1], 'https://presence.feishu.cn/docx/AbCdEf123');

  const doc = await fetchDocContent({
    cliPath: 'lark-cli',
    url: 'https://presence.feishu.cn/docs/doc123',
    runCli,
  });
  assert.equal(doc.ok, true);
  assert.equal(calls[1][calls[1].indexOf('--doc') + 1], 'https://presence.feishu.cn/doc/doc123');
});

test('sheet 按 URL 的 sheet 参数读取指定子表并透传 range', async () => {
  const calls = [];
  const runCli = async (_cli, args) => {
    calls.push(args);
    if (args.includes('+workbook-info')) {
      return ok({
        sheets: [
          { sheet_id: 's1', sheet_name: '可见表', resource_type: 'sheet' },
          { sheet_id: 's2', sheet_name: '隐藏表', resource_type: 'sheet', is_hidden: true },
        ],
      });
    }
    return ok({ annotated_csv: '[row=1] A,B\n[row=2] 1,2', has_more: false });
  };
  const res = await fetchDocContent({
    cliPath: 'lark-cli',
    url: 'https://presence.feishu.cn/sheets/Sht123?sheet=s1&range=A1:B2',
    runCli,
  });
  assert.equal(res.ok, true);
  assert.match(res.content, /## 可见表/);
  assert.match(res.content, /\[row=1\] A,B/);
  assert.equal(calls.length, 2);
  assert.equal(calls[0][1], '+workbook-info');
  assert.equal(calls[1][1], '+csv-get');
  assert.equal(calls[1][calls[1].indexOf('--sheet-id') + 1], 's1');
  assert.equal(calls[1][calls[1].indexOf('--range') + 1], 'A1:B2');
});

test('sheet 无 sheet 参数时读取所有可见子表，跳过隐藏表', async () => {
  const calls = [];
  const runCli = async (_cli, args) => {
    calls.push(args);
    if (args.includes('+workbook-info')) {
      return ok({
        sheets: [
          { sheet_id: 's1', sheet_name: 'A表', resource_type: 'sheet' },
          { sheet_id: 's2', sheet_name: 'B表', resource_type: 'sheet' },
          { sheet_id: 's3', sheet_name: '隐藏表', resource_type: 'sheet', is_hidden: true },
        ],
      });
    }
    const id = args[args.indexOf('--sheet-id') + 1];
    return ok({ annotated_csv: `[row=1] ${id}` });
  };
  const res = await fetchDocContent({
    cliPath: 'lark-cli',
    url: 'https://presence.feishu.cn/sheets/Sht123',
    runCli,
  });
  assert.equal(res.ok, true);
  assert.match(res.content, /## A表/);
  assert.match(res.content, /## B表/);
  assert.ok(!res.content.includes('隐藏表'));
  assert.equal(calls.length, 3);
});

test('wiki 链接先解析底层类型，再按类型读取', async () => {
  const calls = [];
  const runCli = async (_cli, args) => {
    calls.push(args);
    if (args[0] === 'wiki') {
      return ok({ obj_type: 'sheet', obj_token: 'shtResolved' });
    }
    if (args.includes('+workbook-info')) {
      return ok({ sheets: [{ sheet_id: 's1', sheet_name: '知识库表', resource_type: 'sheet' }] });
    }
    return ok({ annotated_csv: '[row=1] hello' });
  };
  const res = await fetchDocContent({
    cliPath: 'lark-cli',
    url: 'https://presence.feishu.cn/wiki/Wik123',
    runCli,
  });
  assert.equal(res.ok, true);
  assert.match(res.content, /知识库表/);
  assert.equal(calls[0][1], '+node-get');
  assert.equal(calls[1][calls[1].indexOf('--spreadsheet-token') + 1], 'shtResolved');
});

test('多维表格、演示文稿、思维笔记、妙记和云盘文件按类型分流', async () => {
  const baseCalls = [];
  const base = await fetchDocContent({
    cliPath: 'lark-cli',
    url: 'https://presence.feishu.cn/base/Bas123?table=tbl1&view=vew1',
    runCli: async (_cli, args) => {
      baseCalls.push(args);
      if (args.includes('+table-list')) return ok({ items: [{ table_id: 'tbl1', name: '任务表' }] });
      return ok({ fields: ['名称'], rows: [['待办']] });
    },
  });
  assert.equal(base.ok, true);
  assert.match(base.content, /任务表/);
  assert.match(base.content, /待办/);
  assert.equal(baseCalls[1][baseCalls[1].indexOf('--table-id') + 1], 'tbl1');
  assert.equal(baseCalls[1][baseCalls[1].indexOf('--view-id') + 1], 'vew1');

  const slides = await fetchDocContent({
    cliPath: 'lark-cli',
    url: 'https://presence.feishu.cn/slides/Sli123',
    runCli: async () => ok({ xml_presentation: { content: '<slide>页面</slide>' } }),
  });
  assert.equal(slides.ok, true);
  assert.match(slides.content, /页面/);

  const mindnote = await fetchDocContent({
    cliPath: 'lark-cli',
    url: 'https://presence.feishu.cn/mindnotes/Mnd123',
    runCli: async () =>
      ok({
        nodes: [
          { node_id: 'n1', texts: [{ element_type: 'text', text: { content: '根节点' } }] },
          { node_id: 'n2', parent_id: 'n1', texts: [{ text: { content: '子节点' } }] },
        ],
      }),
  });
  assert.equal(mindnote.ok, true);
  assert.match(mindnote.content, /根节点/);
  assert.match(mindnote.content, /  - 子节点/);

  let minuteArgs;
  const minutes = await fetchDocContent({
    cliPath: 'lark-cli',
    url: 'https://presence.feishu.cn/minutes/Obc123',
    runCli: async (_cli, args) => {
      minuteArgs = args;
      return ok({ minutes: [{ title: '周会', artifacts: { summary: '结论', todos: ['跟进'] } }] });
    },
  });
  assert.equal(minutes.ok, true);
  assert.match(minutes.content, /周会/);
  assert.match(minutes.content, /结论/);
  assert.ok(minuteArgs.includes('--summary'));
  assert.ok(minuteArgs.includes('--transcript'));

  const file = await fetchDocContent({
    cliPath: 'lark-cli',
    url: 'https://presence.feishu.cn/file/Fil123',
    runCli: async (_cli, args) => {
      if (args.includes('--list-only')) {
        return ok({ candidates: [{ type: 'text', downloadable: true, status: 'READY' }] });
      }
      const outPath = args[args.indexOf('--output') + 1];
      writeFileSync(outPath, '文件文本内容');
      return ok({ output_path: outPath });
    },
  });
  assert.equal(file.ok, true);
  assert.equal(file.content, '文件文本内容');
});

test('消息原链只取本条元数据，回复不继承，已删除或缺字段时不拼接', () => {
  const root = 'https://applink.feishu.cn/client/chat/open?openChatId=oc_a&position=5&extra=a%2Fb';
  const reply = 'https://applink.larksuite.com/client/chat/open?openChatId=oc_b&position=8';
  const text = formatMessageDetail({ messages: [{
    message_id: 'om_root', message_app_link: root, content: '主消息',
    thread_replies: [
      { message_id: 'om_reply', message_app_link: reply, content: '回复' },
      { message_id: 'om_missing', chat_id: 'oc_a', message_position: 9, content: 'https://example.com/doc' },
      { message_id: 'om_deleted', deleted: true, message_app_link: root },
    ],
  }] });
  assert.deepEqual(text.match(/https:\/\/applink\.[^\s\]]+/g), [root, reply]);
  assert.equal(text.match(/message_app_link/g)?.length, 2);
  assert.ok(text.includes('https://example.com/doc'));
});

test('formatMessageDetail 展示话题回复及未展开标记', () => {
  const text = formatMessageDetail({
    messages: [
      {
        message_id: 'om_root',
        sender: { name: '张三' },
        content: '初步方案',
        thread_replies: [
          { message_id: 'om_reply', sender: { name: '李四' }, content: '最终决定' },
        ],
        thread_has_more: true,
      },
      { message_id: 'om_err', sender: { name: '王五' }, content: '一条消息', thread_replies_error: true },
    ],
  });
  assert.ok(text.includes('初步方案'));
  assert.ok(text.includes('话题回复：'));
  assert.ok(text.includes('【李四】'));
  assert.ok(text.includes('最终决定'));
  assert.ok(text.includes('话题回复未全部列出'));
  assert.ok(text.includes('话题回复读取失败'));
});

test('话题尚有回复但本页为空或未附带回复时保留未展开提示', () => {
  for (const replies of [[], undefined]) {
    const text = formatMessageDetail({ messages: [{ content: '方案', thread_replies: replies, thread_has_more: true }] });
    assert.match(text, /话题回复未全部列出/);
    assert.doesNotMatch(text, /话题回复：/);
  }
});
