import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPeerScope, buildScope, buildSendOpts, canStopRun, isBotSender } from '../src/routing.js';

test('私聊：不开启话题回复，scope 为 chatId', () => {
  const msg = { chatId: 'oc_dm', chatType: 'p2p', messageId: 'om_dm1', senderId: 'ou_owner' };
  assert.equal(buildScope(msg, { isOwner: true }), 'oc_dm');
  const opts = buildSendOpts(msg);
  assert.equal(opts.replyTo, 'om_dm1');
  assert.equal(opts.replyInThread, undefined);
});

test('群聊顶层消息：以 thread 回复并挂在用户消息下，scope 用消息自身作为根', () => {
  const msg = { chatId: 'oc_g', chatType: 'group', messageId: 'om_1', senderId: 'ou_owner' };
  assert.equal(buildScope(msg, { isOwner: true }), 'oc_g:om_1');
  const opts = buildSendOpts(msg);
  assert.equal(opts.replyTo, 'om_1');
  assert.equal(opts.replyInThread, true);
});

test('群聊话题内后续消息：沿用根消息的 scope，继续在话题内回复', () => {
  const top = { chatId: 'oc_g', chatType: 'group', messageId: 'om_1', senderId: 'ou_owner' };
  const followup = {
    chatId: 'oc_g',
    chatType: 'group',
    messageId: 'om_2',
    rootId: 'om_1',
    threadId: 'omt_1',
    senderId: 'ou_owner',
  };
  assert.equal(buildScope(followup, { isOwner: true }), buildScope(top, { isOwner: true }));
  const opts = buildSendOpts(followup);
  assert.equal(opts.replyTo, 'om_2');
  assert.equal(opts.replyInThread, true);
});

test('群聊只有 threadId 时用 threadId 作为会话根', () => {
  const msg = {
    chatId: 'oc_g',
    chatType: 'group',
    messageId: 'om_3',
    threadId: 'omt_9',
    senderId: 'ou_owner',
  };
  assert.equal(buildScope(msg, { isOwner: true }), 'oc_g:omt_9');
});

test('访客 scope 追加 guest 标识，不共享本人会话', () => {
  const msg = {
    chatId: 'oc_g',
    chatType: 'group',
    messageId: 'om_1',
    senderId: 'ou_guest_1',
  };
  assert.equal(buildScope(msg, { isOwner: false }), 'oc_g:om_1:guest:ou_guest_1');
  assert.notEqual(buildScope(msg, { isOwner: false }), buildScope(msg, { isOwner: true }));
});
test('停止按钮权限：本人或任务发起人', () => {
  const ownerRun = { role: 'owner', guest: { openId: 'ou_owner' } };
  const guestRun = { role: 'guest', guest: { openId: 'ou_guest' } };
  assert.equal(canStopRun(ownerRun, 'ou_owner', 'ou_owner'), true);
  assert.equal(canStopRun(ownerRun, 'ou_other', 'ou_owner'), false);
  assert.equal(canStopRun(guestRun, 'ou_guest', 'ou_owner'), true);
  assert.equal(canStopRun(guestRun, 'ou_owner', 'ou_owner'), true);
  assert.equal(canStopRun(guestRun, 'ou_other', 'ou_owner'), false);
  assert.equal(canStopRun(guestRun, '', 'ou_owner'), false);
});

test('bot 协作 scope 与 bot sender 识别', () => {
  const msg = {
    chatType: 'group',
    chatId: 'oc_1',
    rootId: 'om_root',
    threadId: 'omt_1',
    messageId: 'om_2',
    senderId: 'ou_bot2',
  };
  assert.equal(buildPeerScope(msg), 'oc_1:om_root:peer:ou_bot2');
  assert.equal(buildPeerScope({ ...msg, rootId: undefined }), 'oc_1:omt_1:peer:ou_bot2');
  assert.equal(isBotSender({ senderIsBot: true }), true);
  assert.equal(isBotSender({ senderType: 'bot' }), true);
  assert.equal(isBotSender({ senderType: 'app' }), true);
  assert.equal(isBotSender({ senderType: 'user', senderIsBot: false }), false);
});
