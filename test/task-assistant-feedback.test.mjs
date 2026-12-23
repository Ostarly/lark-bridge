import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPlugin } from '../plugins/task-assistant/plugin.mjs';

const SILENT_LOG = { info() {}, warn() {}, error() {}, debug() {} };
const ms = (iso) => Date.parse(iso);
const clone = (value) => JSON.parse(JSON.stringify(value));

function makeTemp() {
  const base = mkdtempSync(join(tmpdir(), 'lb-task-feedback-'));
  const rootDir = join(base, 'root');
  const stateDir = join(base, 'state', 'plugins', 'task-assistant');
  mkdirSync(rootDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, rootDir, stateDir, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function writeBindings(rootDir) {
  const dir = join(rootDir, 'task-assistant', 'bindings');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'groups.json'),
    JSON.stringify({ oc_g1: { profile: 'profile-a', appId: 'cli_a' } }),
  );
}

function ownerRun(overrides = {}) {
  return {
    source: 'user',
    chatType: 'group',
    chatId: 'oc_g1',
    senderId: 'ou_owner',
    messageId: 'om_msg_1',
    rootId: 'om_task_root',
    threadId: 'omt_task_thread',
    text: '消息',
    mentions: [],
    role: 'owner',
    ...overrides,
  };
}

function makeContext(temp, channel) {
  return {
    config: {
      groups: {
        oc_g1: {
          enabled: true,
          timezone: 'Asia/Shanghai',
          report: { chatId: 'oc_g1', rootMessageId: 'om_report_root', time: '18:30' },
        },
      },
    },
    profile: 'profile-a',
    appId: 'cli_a',
    stateDir: temp.stateDir,
    rootDir: temp.rootDir,
    channel,
    log: SILENT_LOG,
  };
}

class FakeChannel {
  constructor(handler) {
    this.requests = [];
    this.sendCalls = 0;
    this.roster = [
      { id: 'ou_owner', name: '张三' },
      { id: 'ou_member', name: '李四' },
      { id: 'ou_new', name: '王五' },
    ];
    this.rawClient = {
      request: async (req) => {
        this.requests.push(req);
        return handler(req);
      },
    };
  }
  async getChatMembers() {
    return this.roster;
  }
  async send() {
    this.sendCalls += 1;
    throw new Error('channel.send must never be called');
  }
}

test('反馈全链路：建任务→负责人同话题反馈→查询最小字段→tick ETA/过期跟进/阻塞日报→改派后旧负责人拒绝', async () => {
  const temp = makeTemp();
  try {
    writeBindings(temp.rootDir);
    const names = { ou_owner: '张三', ou_member: '李四', ou_new: '王五' };
    const tasks = new Map();
    let seq = 0;
    let replySeq = 0;
    const rootChat = { om_task_root: 'oc_g1', om_report_root: 'oc_g1' };
    const patchCalls = [];
    const channel = new FakeChannel((req) => {
      if (req.method === 'POST' && req.url === '/open-apis/task/v2/tasks') {
        seq += 1;
        const guid = `fb-guid-${seq}`;
        const task = {
          guid,
          summary: req.data.summary,
          due: { ...req.data.due },
          completed_at: '0',
          updated_at: 'v1',
          url: `https://applink/${guid}`,
          members: req.data.members.map((member) => ({
            ...member,
            name: names[member.id] || member.id,
          })),
        };
        tasks.set(guid, task);
        return { code: 0, data: { task } };
      }
      if (req.method === 'GET' && req.url.startsWith('/open-apis/task/v2/tasks/')) {
        const guid = decodeURIComponent(req.url.split('/').at(-1));
        const task = tasks.get(guid);
        return task
          ? { code: 0, data: { task } }
          : { code: 1470404, msg: 'not found' };
      }
      if (req.method === 'PATCH') {
        patchCalls.push(req);
        return { code: 0, data: { task: tasks.get(req.url.split('/').at(-1)) } };
      }
      if (req.method === 'GET' && req.url.startsWith('/open-apis/im/v1/messages/')) {
        const rootId = decodeURIComponent(req.url.split('/').at(-1));
        return {
          code: 0,
          data: { items: [{ message_id: rootId, chat_id: rootChat[rootId] }] },
        };
      }
      if (req.method === 'POST' && req.url.endsWith('/reply')) {
        replySeq += 1;
        return { code: 0, data: { message_id: `om_reply_${replySeq}` } };
      }
      throw new Error(`unexpected ${req.method} ${req.url}`);
    });
    const plugin = createPlugin(makeContext(temp, channel));
    await plugin.start?.();
    try {
      const createRun = ownerRun({
        messageId: 'om_create_1',
        rootId: 'om_task_root',
        threadId: 'omt_task_thread',
        text: '创建任务',
      });
      const created = await plugin.handleTool(createRun, 'task_create', {
        items: [
          {
            summary: '反馈任务',
            assignee: '我',
            followers: ['李四'],
            due: '2026-12-24T09:00:00+08:00',
          },
        ],
      });
      assert.equal(created.ok, true);
      const taskGuid = created.items[0].taskGuid;
      assert.equal(tasks.get(taskGuid).members.some((m) => m.type === 'user'), true);
      // 加入非本群关注人，用于验证查询不透出身份
      tasks.get(taskGuid).members.push({
        id: 'ou_secret',
        name: '外部秘书',
        type: 'user',
        role: 'follower',
      });

      const feedbackRun = (messageId, overrides = {}) =>
        ownerRun({
          messageId,
          rootId: 'om_task_root',
          threadId: 'omt_task_thread',
          text: '反馈进度',
          ...overrides,
        });
      const progressFeedback = await plugin.handleTool(feedbackRun('om_fb_1'), 'task_update', {
        taskGuid,
        action: 'feedback',
        progress: '进行中',
        eta: '2026-12-24T15:00:00+08:00',
      });
      assert.equal(progressFeedback.ok, true);
      assert.equal(patchCalls.length, 0);
      let state = JSON.parse(readFileSync(join(temp.stateDir, 'state.json'), 'utf8'));
      let association = state.chats.oc_g1.associations[taskGuid];
      assert.equal(association.local.progress, '进行中');
      assert.equal(association.local.eta, '2026-12-24T15:00:00+08:00');
      assert.equal(association.local.etaMs, ms('2026-12-24T15:00:00+08:00'));
      assert.equal(association.local.feedbackBy, 'ou_owner');
      assert.equal(association.originalDue, '2026-12-24T09:00:00+08:00');
      assert.equal(state.chats.oc_g1.associations[taskGuid].currentDue, undefined);

      // 查询：最小必要字段、进度/ETA/阻塞、群内姓名与本人标识、无原始 ID/非本群身份
      const query = await plugin.handleTool(
        ownerRun({ messageId: 'om_query_1', rootId: 'om_task_root' }),
        'task_query',
        {},
      );
      assert.equal(query.ok, true);
      assert.equal(query.tasks.length, 1);
      const q = query.tasks[0];
      assert.equal(q.taskGuid, taskGuid);
      assert.equal(q.progress, '进行中');
      assert.equal(q.eta, '2026-12-24T15:00:00+08:00');
      assert.equal(q.blocked, false);
      assert.equal(q.blockedReason, null);
      assert.deepEqual(q.assignees, [{ name: '张三', isSelf: true }]);
      assert.deepEqual(q.followers, [{ name: '李四', isSelf: false }]);
      const queryJson = JSON.stringify(query);
      assert.equal(queryJson.includes('ou_'), false);
      assert.equal(queryJson.includes('外部秘书'), false);
      assert.equal('description' in q, false);
      assert.equal('members' in q, false);
      assert.equal('task' in q, false);

      // ETA 前不催：due 已过但 ETA 15:00 未到
      const beforeEta = await plugin.tick(ms('2026-12-24T10:00:00+08:00'));
      assert.equal(beforeEta.ok, true);
      assert.equal(
        channel.requests.filter((item) => item.method === 'POST' && item.url.endsWith('/reply')).length,
        0,
      );
      state = JSON.parse(readFileSync(join(temp.stateDir, 'state.json'), 'utf8'));
      assert.equal(
        state.chats.oc_g1.associations[taskGuid].lastFollowupWorkday,
        undefined,
      );

      // ETA 已过且实时未完成：同话题跟进一次
      const afterEta = await plugin.tick(ms('2026-12-24T16:00:00+08:00'));
      assert.equal(afterEta.ok, true);
      assert.deepEqual(afterEta.results[0].followups, [taskGuid]);
      const followupReplies = channel.requests.filter(
        (item) => item.method === 'POST' && item.url === '/open-apis/im/v1/messages/om_task_root/reply',
      );
      assert.equal(followupReplies.length, 1);
      const followupText = JSON.parse(followupReplies[0].data.content).text;
      assert.ok(followupText.includes('<at user_id="ou_owner">张三</at>'));
      assert.equal(followupText.includes('ou_new'), false);
      state = JSON.parse(readFileSync(join(temp.stateDir, 'state.json'), 'utf8'));
      assert.equal(state.chats.oc_g1.associations[taskGuid].lastFollowupWorkday, '2026-12-24');

      // 阻塞反馈（含原因）仅本地，不 PATCH/不改 due
      const blockedFeedback = await plugin.handleTool(feedbackRun('om_fb_blocked'), 'task_update', {
        taskGuid,
        action: 'feedback',
        progress: '已定位',
        blocked: true,
        reason: '等待接口联调',
      });
      assert.equal(blockedFeedback.ok, true);
      assert.equal(blockedFeedback.blocked, true);
      assert.equal(patchCalls.length, 0);
      state = JSON.parse(readFileSync(join(temp.stateDir, 'state.json'), 'utf8'));
      association = state.chats.oc_g1.associations[taskGuid];
      assert.equal(association.local.blocked, true);
      assert.equal(association.local.blockedReason, '等待接口联调');
      assert.equal(association.originalDue, '2026-12-24T09:00:00+08:00');
      assert.equal(association.currentDue, undefined);

      const blockedQuery = await plugin.handleTool(
        ownerRun({ messageId: 'om_query_2', rootId: 'om_task_root' }),
        'task_query',
        {},
      );
      assert.equal(blockedQuery.tasks[0].blocked, true);
      assert.equal(blockedQuery.tasks[0].blockedReason, '等待接口联调');
      assert.equal(blockedQuery.tasks[0].progress, '已定位');

      // 18:30 阻塞任务进日报（阻塞+逾期，含进度/原因/ETA），不 @
      const reportTick = await plugin.tick(ms('2026-12-24T18:30:00+08:00'));
      assert.equal(reportTick.ok, true);
      assert.equal(reportTick.results[0].reportSent, true);
      const reportReplies = channel.requests.filter(
        (item) => item.method === 'POST' && item.url === '/open-apis/im/v1/messages/om_report_root/reply',
      );
      assert.equal(reportReplies.length, 1);
      const reportText = JSON.parse(reportReplies[0].data.content).text;
      assert.equal(reportText.includes('<at'), false);
      assert.equal(reportText.includes('@'), false);
      assert.match(reportText, /阻塞进度（1）：反馈任务（进度：已定位；原因：等待接口联调）/);
      assert.match(
        reportText,
        /逾期未完（1）：反馈任务（进度：已定位；ETA：2026-12-24 15:00（Asia\/Shanghai））/,
      );
      assert.equal(channel.sendCalls, 0);

      // 持久化重启：反馈/去重仍在，同日不重发
      const repliesBeforeRestart = channel.requests.filter((item) => item.method === 'POST').length;
      const restarted = createPlugin(makeContext(temp, channel));
      await restarted.start?.();
      try {
        const restartedQuery = await restarted.handleTool(
          ownerRun({ messageId: 'om_query_restart', rootId: 'om_task_root' }),
          'task_query',
          {},
        );
        assert.equal(restartedQuery.tasks[0].progress, '已定位');
        assert.equal(restartedQuery.tasks[0].blocked, true);
        await restarted.tick(ms('2026-12-24T18:35:00+08:00'));
        assert.equal(
          channel.requests.filter((item) => item.method === 'POST').length,
          repliesBeforeRestart,
        );
      } finally {
        await restarted.stop();
      }

      // 改派后旧负责人不得反馈
      tasks.get(taskGuid).members = [
        { id: 'ou_new', name: '王五', type: 'user', role: 'assignee' },
        { id: 'ou_member', name: '李四', type: 'user', role: 'follower' },
      ];
      const oldFeedback = await plugin.handleTool(feedbackRun('om_fb_old'), 'task_update', {
        taskGuid,
        action: 'feedback',
        progress: '旧负责人越权更新',
      });
      assert.equal(oldFeedback.ok, false);
      assert.equal(oldFeedback.code, 'not_assignee');
      assert.equal(patchCalls.length, 0);
      state = JSON.parse(readFileSync(join(temp.stateDir, 'state.json'), 'utf8'));
      assert.equal(state.chats.oc_g1.associations[taskGuid].local.progress, '已定位');

      // 同任务话题约束：换 root/换 thread 拒绝
      tasks.get(taskGuid).members = [
        { id: 'ou_owner', name: '张三', type: 'user', role: 'assignee' },
      ];
      const wrongTopic = await plugin.handleTool(
        feedbackRun('om_fb_topic', { rootId: 'om_other_root' }),
        'task_update',
        { taskGuid, action: 'feedback', progress: '跨话题更新' },
      );
      assert.equal(wrongTopic.ok, false);
      assert.equal(wrongTopic.code, 'not_same_topic');
      const wrongThread = await plugin.handleTool(
        feedbackRun('om_fb_thread', { threadId: 'omt_other' }),
        'task_update',
        { taskGuid, action: 'feedback', progress: '跨话题更新' },
      );
      assert.equal(wrongThread.ok, false);
      assert.equal(wrongThread.code, 'not_same_topic');

      // 非法 ETA / 阻塞无原因拒绝
      const badEta = await plugin.handleTool(feedbackRun('om_fb_bad_eta'), 'task_update', {
        taskGuid,
        action: 'feedback',
        eta: '2026-02-30T10:00:00+08:00',
      });
      assert.equal(badEta.ok, false);
      const badBlocked = await plugin.handleTool(feedbackRun('om_fb_bad_blocked'), 'task_update', {
        taskGuid,
        action: 'feedback',
        blocked: true,
      });
      assert.equal(badBlocked.ok, false);
      state = JSON.parse(readFileSync(join(temp.stateDir, 'state.json'), 'utf8'));
      assert.equal(state.chats.oc_g1.associations[taskGuid].local.progress, '已定位');
      assert.equal(patchCalls.length, 0);

      // 不放开访客：访客无工具且调用被拒
      const guest = ownerRun({
        messageId: 'om_guest',
        senderId: 'ou_member',
        role: 'guest',
        text: '反馈',
      });
      assert.deepEqual(plugin.toolsForRun(guest), []);
      const guestRes = await plugin.handleTool(guest, 'task_update', {
        taskGuid,
        action: 'feedback',
        progress: '访客越权',
      });
      assert.equal(guestRes.ok, false);
      assert.equal(guestRes.code, 'forbidden');
    } finally {
      await plugin.stop();
    }
  } finally {
    temp.cleanup();
  }
});
