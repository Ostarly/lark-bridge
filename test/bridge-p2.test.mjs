import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildTaskPrompt,
  groupFinishText,
  sendGroupFinishNotification,
  shouldNotifyGroup,
} from '../src/bridge.js';

test('buildTaskPrompt：附件路径与本人 CLI 工具说明；访客不带 CLI 说明', () => {
  const owner = {
    guest: false,
    isOwner: true,
    scope: 'oc_1:om_1',
    msg: { senderName: '张三', content: '看一下这张图' },
    attachments: [{ type: 'image', name: 'photo.png', path: '/tmp/a/1-photo.png', size: 2048 }],
  };
  const prompt = buildTaskPrompt(owner, { cwd: '/tmp/work' });
  assert.ok(prompt.includes('<attachments>'));
  assert.ok(prompt.includes('/tmp/a/1-photo.png'));
  assert.ok(prompt.includes('photo.png'));
  assert.ok(prompt.includes('read_image'));
  assert.ok(prompt.includes('<bridge_tools>'));
  assert.ok(prompt.includes('send_attachment'));
  assert.ok(prompt.includes('lark-bridge send'));
  assert.ok(prompt.includes('lark-bridge-github gh --repo <owner/repo>'));
  assert.ok(prompt.includes('lark-bridge service restart --profile default'));
  assert.ok(prompt.includes('禁止用 launchctl submit / launchctl kickstart'));

  const guest = {
    guest: true,
    isOwner: false,
    scope: 'oc_1:om_1:guest:ou_g',
    msg: { senderName: '访客', content: '看看' },
    attachments: [{ type: 'file', name: 'doc.pdf', path: '/tmp/a/1-doc.pdf', size: 100 }],
  };
  const gp = buildTaskPrompt(guest, { cwd: '/tmp/work' });
  assert.ok(gp.includes('<attachments>'));
  assert.ok(gp.includes('访客只读'));
  assert.ok(!gp.includes('<bridge_tools>'));
  assert.ok(!gp.includes('send_attachment'));
  assert.ok(!gp.includes('lark-bridge-github'));
  assert.ok(!gp.includes('service restart'));
});

test('历史消息原链约束覆盖本人和访客的群聊、私聊', () => {
  for (const isOwner of [true, false]) {
    for (const chatType of ['group', 'p2p']) {
      const prompt = buildTaskPrompt({ isOwner, guest: !isOwner, msg: { chatType, content: '查原话' } });
      assert.match(prompt, /message_app_link.*原样.*禁止拼接/);
      assert.match(prompt, /message_id.*feishu_read_message.*未取得原消息链接/);
      if (!isOwner) assert.doesNotMatch(prompt, /lark-cli/);
    }
  }
});

test('群完成通知：状态文案、开关与 @ 触发人', async () => {
  assert.equal(groupFinishText({ terminal: 'done' }), '✅ 这轮跑完了');
  assert.ok(groupFinishText({ terminal: 'error' }).includes('出错'));
  assert.ok(groupFinishText({ terminal: 'timeout' }).includes('超时'));
  assert.ok(groupFinishText({ terminal: 'interrupted' }).includes('中止'));

  assert.equal(shouldNotifyGroup({}, { terminal: 'done' }), true);
  assert.equal(shouldNotifyGroup({ notify: { groupOnFinish: 'off' } }, { terminal: 'done' }), false);
  assert.equal(shouldNotifyGroup({ notify: { groupOnFinish: 'success' } }, { terminal: 'done' }), true);
  assert.equal(shouldNotifyGroup({ notify: { groupOnFinish: 'success' } }, { terminal: 'error' }), false);
  assert.equal(shouldNotifyGroup({ notify: { groupOnFinish: 'all' } }, { terminal: null }), false);

  const sent = [];
  const channel = {
    send(...args) {
      sent.push(args);
      return Promise.resolve({ messageId: 'm1' });
    },
  };
  const ctx = {
    chatId: 'oc_1',
    senderId: 'ou_guest',
    senderName: '访客小李',
    sendOpts: { replyTo: 'om_trigger', replyInThread: true },
  };
  await sendGroupFinishNotification({ channel, ctx, state: { terminal: 'done' } });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0][0], 'oc_1');
  assert.deepEqual(sent[0][1], { text: '✅ 这轮跑完了' });
  assert.deepEqual(sent[0][2], {
    replyTo: 'om_trigger',
    replyInThread: true,
    mentions: [{ openId: 'ou_guest', name: '访客小李' }],
  });
});

test('buildTaskPrompt：回复消息时带上被回复内容', () => {
  const ctx = {
    guest: true,
    isOwner: false,
    scope: 'oc_1:om_root:guest:ou_g',
    msg: { senderName: '访客', content: '我需要手动去创建吗' },
    quotedMessage: { sender: '小多助手', content: ' Hannah 1.0 过审 → 应建「iOS 多包1.1」工作项' },
  };
  const prompt = buildTaskPrompt(ctx, { cwd: '/tmp' });
  assert.ok(prompt.includes('<quoted_message>'));
  assert.ok(prompt.includes('小多助手'));
  assert.ok(prompt.includes('Hannah 1.0 过审'));
  assert.ok(prompt.indexOf('<quoted_message>') < prompt.indexOf('我需要手动去创建吗'));
});

test('buildTaskPrompt：peers 列表与协作上下文', () => {
  const ctx = {
    guest: false,
    isOwner: true,
    scope: 'oc_1:om_root:peer:ou_bot2',
    msg: { senderName: 'bot2', content: '这段不应进入任务正文' },
    displaySenderName: '本人',
    originalRequester: { openId: 'ou_owner', name: '本人' },
    taskText: '帮我验证 X',
    peer: { fromBotName: 'bot1', fromAppId: 'cli_a', fromBotOpenId: 'ou_bot1', chain: ['cli_a'], token: 't' },
    peers: [{ name: 'bot3', openId: 'ou_bot3' }],
    attachments: [],
  };
  const prompt = buildTaskPrompt(ctx, { cwd: '/tmp' });
  assert.ok(prompt.includes('<relay_context>'));
  assert.ok(prompt.includes('来自 bot「bot1」'));
  assert.ok(prompt.includes('帮我验证 X'));
  assert.ok(!prompt.includes('这段不应进入任务正文'));
  assert.ok(prompt.includes('用户：本人'));
  assert.ok(prompt.includes('<peers>'));
  assert.ok(prompt.includes('- bot3'));
  assert.ok(prompt.includes('ask_peer'));
  assert.ok(prompt.includes('lark-bridge relay ask'));
  assert.ok(prompt.includes('直接用 ask_peer 把任务和验收标准发给它'));
});

test('buildTaskPrompt：群聊本人消息带 chatId、身份校验与读群历史指引', () => {
  const ctx = {
    guest: false,
    isOwner: true,
    scope: 'oc_group:om_root',
    chatId: 'oc_group',
    msg: { chatType: 'group', senderName: '谭淦荣', content: '按群里确认的方案执行' },
    taskText: '按群里确认的方案执行',
    attachments: [],
  };
  const prompt = buildTaskPrompt(ctx, { cwd: '/tmp' });
  assert.ok(prompt.includes('聊天类型：飞书群聊（chatId=oc_group）'));
  assert.ok(prompt.includes('已由桥校验为本人'));
  assert.ok(prompt.includes('feishu_search_messages'));
  assert.ok(prompt.includes('lark-cli im +chat-messages-list --chat-id oc_group'));
});
