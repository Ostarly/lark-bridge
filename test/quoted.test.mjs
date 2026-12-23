import assert from 'node:assert/strict';
import test from 'node:test';
import { extractCardText, fetchQuotedMessage } from '../src/quoted.js';

test('extractCardText 提取卡片标题、正文和按钮文本', () => {
  const card = {
    header: { title: { tag: 'plain_text', content: '任务提醒' } },
    body: {
      elements: [
        { tag: 'markdown', content: '请查看 **方案** 文档' },
        {
          tag: 'action',
          actions: [{ tag: 'button', text: { tag: 'plain_text', content: '打开文档' } }],
        },
      ],
    },
  };
  const text = extractCardText(card);
  assert.ok(text.includes('任务提醒'));
  assert.ok(text.includes('请查看 **方案** 文档'));
  assert.ok(text.includes('打开文档'));
});

test('fetchQuotedMessage 卡片消息回退到原始内容解析', async () => {
  const channel = {
    async fetchMessage() {
      return { messageId: 'om_card', content: '[interactive card]', senderName: '小助手', senderIsBot: true };
    },
    async fetchRawMessage() {
      return [
        {
          message_id: 'om_card',
          body: {
            content: JSON.stringify({
              header: { title: { tag: 'plain_text', content: '周报' } },
              elements: [{ tag: 'markdown', content: '本周完成情况' }],
            }),
          },
        },
      ];
    },
  };
  const quoted = await fetchQuotedMessage({ channel, messageId: 'om_card' });
  assert.equal(quoted.sender, '小助手');
  assert.ok(quoted.content.includes('周报'));
  assert.ok(quoted.content.includes('本周完成情况'));
});

test('fetchQuotedMessage 普通消息直接返回内容', async () => {
  const channel = {
    async fetchMessage() {
      return { messageId: 'om_1', content: '原始消息正文', senderName: '张三', senderIsBot: false };
    },
    async fetchRawMessage() {
      throw new Error('不应回退');
    },
  };
  const quoted = await fetchQuotedMessage({ channel, messageId: 'om_1' });
  assert.deepEqual(quoted, { sender: '张三', content: '原始消息正文' });
});

test('fetchQuotedMessage 无有效内容时返回 undefined 并截断超长内容', async () => {
  const empty = await fetchQuotedMessage({
    channel: {
      async fetchMessage() {
        return { messageId: 'om_empty', content: '', senderName: '', senderIsBot: false };
      },
      async fetchRawMessage() {
        return [];
      },
    },
    messageId: 'om_empty',
  });
  assert.equal(empty, undefined);

  const long = await fetchQuotedMessage({
    channel: {
      async fetchMessage() {
        return { messageId: 'om_long', content: 'a'.repeat(100), senderName: '张三', senderIsBot: false };
      },
    },
    messageId: 'om_long',
    maxLen: 20,
  });
  assert.equal(long.content.length, 21);
  assert.ok(long.content.endsWith('…'));
});

test('fetchQuotedMessage 原始消息 id 不匹配时不拿其它消息顶替', async () => {
  const quoted = await fetchQuotedMessage({
    messageId: 'om_chosen',
    channel: {
      async fetchMessage() {
        return { messageId: 'om_chosen', content: '[interactive card]', senderName: '机器人', senderIsBot: true };
      },
      async fetchRawMessage() {
        return [
          {
            message_id: 'om_other',
            body: { content: JSON.stringify({ text: '别的消息' }) },
          },
        ];
      },
    },
  });
  assert.equal(quoted, undefined);
});

test('引用：归一化结果缺失 ID 或 ID 不符时不沿用正文或发送人', async () => {
  for (const messageId of [undefined, 'om_other']) {
    const channel = { fetchMessage: async () => ({ messageId, senderName: '不相关', content: '其它消息' }) };
    const args = { messageId: 'om_expected', channel };
    assert.equal(await fetchQuotedMessage(args), undefined);
    channel.fetchRawMessage = async () => [{ message_id: 'om_expected', body: { content: '正确原文' } }];
    assert.deepEqual(await fetchQuotedMessage(args), { sender: '一条消息', content: '正确原文' });
  }
});
