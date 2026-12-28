import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPlugin } from '../plugins/task-assistant/plugin.mjs';
import { createThreadTransport } from '../plugins/task-assistant/transport.mjs';

const SILENT_LOG = { info() {}, warn() {}, error() {}, debug() {} };
const ms = (iso) => Date.parse(iso);

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeTemp() {
  const base = mkdtempSync(join(tmpdir(), 'lb-task-runtime-'));
  const rootDir = join(base, 'root');
  const stateDir = join(base, 'state', 'plugins', 'task-assistant');
  mkdirSync(rootDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { rootDir, stateDir, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function writeBindings(rootDir, bindings) {
  const dir = join(rootDir, 'task-assistant', 'bindings');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'groups.json'), JSON.stringify(bindings));
}

function writeState(temp, chats) {
  writeFileSync(
    join(temp.stateDir, 'state.json'),
    JSON.stringify({ version: 1, appId: 'cli_a', profile: 'profile-a', chats }),
  );
}

function makeContext(temp, channel, groups, extra = {}) {
  return {
    config: { groups, ...extra },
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
    this.rawClient = {
      request: async (req) => {
        this.requests.push(req);
        return handler(req);
      },
    };
  }
  async send() {
    this.sendCalls += 1;
    throw new Error('channel.send must never be called');
  }
}

function makeTask(guid, overrides = {}) {
  return {
    guid,
    summary: `任务-${guid}`,
    due: { timestamp: String(ms('2026-12-23T09:00:00+08:00')), is_all_day: false },
    completed_at: '0',
    updated_at: 'v1',
    url: `https://applink/${guid}`,
    members: [{ id: 'ou_lead', name: '负责人', type: 'user', role: 'assignee' }],
    ...overrides,
  };
}

function makeAssociation(guid, rootId, overrides = {}) {
  return {
    taskGuid: guid,
    rootId,
    threadId: 'thread-1',
    originalDue: '2026-12-23T09:00:00+08:00',
    url: `https://applink/${guid}`,
    ...overrides,
  };
}

test('transport：仅 rawClient.request，GET 根消息严格校验，reply_in_thread 纯文本、转义与安全 at、失败不降级', async () => {
  let rootItems = [{ message_id: 'om_root_1', chat_id: 'oc_a' }];
  let replyResponse = { code: 0, data: { message_id: 'om_reply_1' } };
  let getFailure = false;
  let allow = true;
  let canChecks = 0;
  const channel = new FakeChannel((req) => {
    if (req.method === 'GET' && req.url === '/open-apis/im/v1/messages/om_root_1') {
      if (getFailure) throw new Error('get failed');
      return { code: 0, data: { items: rootItems } };
    }
    if (req.method === 'POST' && req.url === '/open-apis/im/v1/messages/om_root_1/reply') {
      return replyResponse;
    }
    throw new Error(`unexpected ${req.method} ${req.url}`);
  });
  const sendThread = createThreadTransport({
    channel,
    canSend: () => {
      canChecks += 1;
      return allow;
    },
  });

  const badTitle = '逾期「<at user_id="ou_evil">坏人</at> @所有人」';
  let res = await sendThread({
    chatId: 'oc_a',
    rootId: 'om_root_1',
    text: `逾期提醒：${badTitle}`,
    mentions: [{ openId: 'ou_lead', name: '负责人<evil>' }],
  });
  assert.equal(res.ok, true);
  assert.equal(res.messageId, 'om_reply_1');
  assert.equal(channel.sendCalls, 0);
  assert.equal(channel.requests.length, 2);
  assert.equal(channel.requests[0].method, 'GET');
  assert.equal(channel.requests[0].url, '/open-apis/im/v1/messages/om_root_1');
  const replyReq = channel.requests[1];
  assert.equal(replyReq.method, 'POST');
  assert.equal(replyReq.url, '/open-apis/im/v1/messages/om_root_1/reply');
  assert.equal(replyReq.data.msg_type, 'text');
  assert.equal(replyReq.data.reply_in_thread, true);
  const parsed = JSON.parse(replyReq.data.content);
  assert.ok(parsed.text.startsWith('<at user_id="ou_lead">'));
  assert.equal(parsed.text.includes('<at user_id="ou_evil">'), false);
  assert.ok(parsed.text.includes('&lt;at user_id="ou_evil"&gt;'));
  assert.equal(parsed.text.includes('@所有人'), false);
  assert.deepEqual(parsed.text.match(/<at [^>]*>/g) || [], ['<at user_id="ou_lead">']);

  // 日报无 mentions：不得构造任何 at 标签，动态 @ 标签转义
  channel.requests.length = 0;
  res = await sendThread({
    chatId: 'oc_a',
    rootId: 'om_root_1',
    text: '任务日报：<at user_id="all">所有人</at> @全体成员',
    mentions: [],
  });
  assert.equal(res.ok, true);
  const reportText = JSON.parse(channel.requests[1].data.content).text;
  assert.equal(reportText.includes('<at'), false);
  assert.equal(reportText.includes('@全体成员'), false);
  assert.ok(reportText.includes('&lt;at user_id="all"&gt;'));

  // 根消息错群 / message_id 不匹配 / 已删除 / 缺 message_id / GET 异常 / canSend 在 GET 后变 false：都不 POST
  for (const scenario of [
    'wrong-chat',
    'wrong-id',
    'deleted',
    'missing-root-id',
    'get-throw',
    'post-get-disabled',
  ]) {
    channel.requests.length = 0;
    rootItems = [{ message_id: 'om_root_1', chat_id: 'oc_a' }];
    getFailure = false;
    allow = true;
    if (scenario === 'wrong-chat') rootItems = [{ message_id: 'om_root_1', chat_id: 'oc_other' }];
    if (scenario === 'wrong-id') rootItems = [{ message_id: 'om_other', chat_id: 'oc_a' }];
    if (scenario === 'deleted') {
      rootItems = [{ message_id: 'om_root_1', chat_id: 'oc_a', deleted: true }];
    }
    if (scenario === 'missing-root-id') rootItems = [{ chat_id: 'oc_a' }];
    if (scenario === 'get-throw') getFailure = true;
    let checks = 0;
    const scenarioSender = createThreadTransport({
      channel,
      canSend: () => {
        checks += 1;
        if (scenario === 'post-get-disabled') return checks === 1;
        return true;
      },
    });
    res = await scenarioSender({
      chatId: 'oc_a',
      rootId: 'om_root_1',
      text: '逾期提醒',
      mentions: [],
    });
    assert.equal(res.ok, false, scenario);
    assert.equal(
      channel.requests.some((item) => item.method === 'POST'),
      false,
      scenario,
    );
    assert.equal(channel.sendCalls, 0, scenario);
  }

  // 回复响应 {} / 无 message_id 不算成功
  channel.requests.length = 0;
  rootItems = [{ message_id: 'om_root_1', chat_id: 'oc_a' }];
  getFailure = false;
  for (const response of [
    {},
    { code: 0, data: {} },
    { code: 0, data: { message_id: '' } },
    { code: 1470400, data: { message_id: 'x' } },
  ]) {
    replyResponse = response;
    res = await sendThread({
      chatId: 'oc_a',
      rootId: 'om_root_1',
      text: '逾期提醒',
      mentions: [],
    });
    assert.equal(res.ok, false);
    assert.equal(channel.sendCalls, 0);
  }
});

test('plugin tick：双群绑定筛选、真实 GET/回复、持久化重启去重、空关联零 API、停用/停后不再调用', async () => {
  const temp = makeTemp();
  try {
    writeBindings(temp.rootDir, {
      oc_a: { profile: 'profile-a', appId: 'cli_a' },
      oc_b: { profile: 'profile-a', appId: 'cli_a' },
      oc_c: { profile: 'profile-other', appId: 'cli_a' },
    });
    writeState(temp, {
      oc_a: { associations: { 'guid-a': makeAssociation('guid-a', 'om_roota') }, plans: {} },
      oc_b: { associations: { 'guid-b': makeAssociation('guid-b', 'om_rootb') }, plans: {} },
      oc_c: { associations: { 'guid-c': makeAssociation('guid-c', 'om_rootc') }, plans: {} },
    });
    const tasks = {
      'guid-a': makeTask('guid-a'),
      'guid-b': makeTask('guid-b'),
      'guid-c': makeTask('guid-c'),
    };
    const rootChat = { om_roota: 'oc_a', om_rootb: 'oc_b', om_rootc: 'oc_c' };
    let replySeq = 0;
    const channel = new FakeChannel((req) => {
      if (req.method === 'GET' && req.url.startsWith('/open-apis/task/v2/tasks/')) {
        const guid = decodeURIComponent(req.url.split('/').at(-1));
        return { code: 0, data: { task: tasks[guid] } };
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
    const groups = {
      oc_a: { enabled: true, timezone: 'Asia/Shanghai' },
      oc_b: { enabled: true, timezone: 'Asia/Shanghai' },
      oc_c: { enabled: true, timezone: 'Asia/Shanghai' },
    };
    const plugin = createPlugin(makeContext(temp, channel, groups));
    await plugin.start?.();
    try {
      const now = ms('2026-12-23T10:00:00+08:00');
      const result = await plugin.tick(now);
      assert.equal(result.ok, true);
      assert.equal(result.groups, 2);
      assert.deepEqual(
        result.results.map((item) => item.chatId).sort(),
        ['oc_a', 'oc_b'],
      );
      assert.equal(channel.sendCalls, 0);
      const taskGets = channel.requests.filter(
        (req) =>
          req.method === 'GET' && req.url.startsWith('/open-apis/task/v2/tasks/'),
      );
      assert.deepEqual(
        taskGets.map((req) => req.url.split('/').at(-1)).sort(),
        ['guid-a', 'guid-b'],
      );
      const replies = channel.requests.filter((req) => req.method === 'POST');
      assert.equal(replies.length, 2);
      for (const reply of replies) {
        assert.equal(reply.data.reply_in_thread, true);
        assert.equal(reply.data.msg_type, 'text');
        const text = JSON.parse(reply.data.content).text;
        assert.equal((text.match(/<at user_id="ou_lead">/g) || []).length, 1);
        assert.equal(text.includes('ou_other'), false);
      }
      let state = JSON.parse(readFileSync(join(temp.stateDir, 'state.json'), 'utf8'));
      assert.equal(state.chats.oc_a.associations['guid-a'].lastFollowupWorkday, '2026-12-23');
      assert.equal(state.chats.oc_b.associations['guid-b'].lastFollowupWorkday, '2026-12-23');
      assert.equal(
        state.chats.oc_c.associations['guid-c'].lastFollowupWorkday,
        undefined,
      );

      // 重启后同日不重发（不再有 IM GET/POST reply）
      const requestsBefore = channel.requests.length;
      const restarted = createPlugin(makeContext(temp, channel, groups));
      await restarted.start?.();
      try {
        const restartedResult = await restarted.tick(now);
        assert.equal(restartedResult.groups, 2);
        const newImRequests = channel.requests
          .slice(requestsBefore)
          .filter((req) => req.method === 'GET' && req.url.startsWith('/open-apis/im/'));
        const newReplies = channel.requests
          .slice(requestsBefore)
          .filter((req) => req.method === 'POST');
        assert.equal(newImRequests.length, 0);
        assert.equal(newReplies.length, 0);
      } finally {
        await restarted.stop();
      }

      // 空关联零 API
      const emptyTemp = makeTemp();
      try {
        writeBindings(emptyTemp.rootDir, {
          oc_empty: { profile: 'profile-a', appId: 'cli_a' },
        });
        writeState(emptyTemp, { oc_empty: { associations: {}, plans: {} } });
        const emptyChannel = new FakeChannel(() => {
          throw new Error('empty should not call API');
        });
        const emptyPlugin = createPlugin(
          makeContext(emptyTemp, emptyChannel, {
            oc_empty: { enabled: true, timezone: 'Asia/Shanghai' },
          }),
        );
        await emptyPlugin.start?.();
        try {
          const emptyResult = await emptyPlugin.tick(ms('2026-12-23T10:00:00+08:00'));
          assert.equal(emptyResult.groups, 1);
          assert.equal(emptyChannel.requests.length, 0);
        } finally {
          await emptyPlugin.stop();
        }
      } finally {
        emptyTemp.cleanup();
      }

      // 停用/stop 后 tick 不再调用任何 API
      await plugin.stop();
      const beforeStopped = channel.requests.length;
      const stoppedResult = await plugin.tick(now);
      assert.equal(stoppedResult.disabled, true);
      assert.equal(channel.requests.length, beforeStopped);
    } finally {
      await plugin.stop().catch(() => {});
    }
  } finally {
    temp.cleanup();
  }
});

test('plugin 定时器：启用且绑定匹配才创建唯一 5 分钟 unref timer；stop/禁用清除', async () => {
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const created = [];
  const cleared = [];
  globalThis.setInterval = (fn, delay) => {
    const handle = { fn, delay, unrefCalled: false, unref() { this.unrefCalled = true; } };
    created.push(handle);
    return handle;
  };
  globalThis.clearInterval = (handle) => {
    cleared.push(handle);
  };
  const temp = makeTemp();
  const tempNoBinding = makeTemp();
  try {
    writeBindings(temp.rootDir, { oc_a: { profile: 'profile-a', appId: 'cli_a' } });
    const channel = new FakeChannel(() => {
      throw new Error('timer test no API');
    });
    const plugin = createPlugin(
      makeContext(temp, channel, {
        oc_a: { enabled: true, timezone: 'Asia/Shanghai' },
        oc_b: { enabled: false, timezone: 'Asia/Shanghai' },
      }),
    );
    plugin.start();
    assert.equal(created.length, 1);
    assert.equal(created[0].delay, 5 * 60 * 1000);
    assert.equal(created[0].unrefCalled, true);
    plugin.start();
    assert.equal(created.length, 1);
    await plugin.stop();
    assert.equal(cleared.length, 1);
    await plugin.tick(ms('2026-12-23T10:00:00+08:00'));
    assert.equal(channel.requests.length, 0);

    // 只有启用但绑定不匹配：不创建 timer
    const noBindChannel = new FakeChannel(() => {
      throw new Error('no binding no API');
    });
    const noBindPlugin = createPlugin(
      makeContext(tempNoBinding, noBindChannel, {
        oc_x: { enabled: true, timezone: 'Asia/Shanghai' },
      }),
    );
    noBindPlugin.start();
    assert.equal(created.length, 1);
    await noBindPlugin.stop();
    assert.equal(channel.sendCalls, 0);
  } finally {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
    temp.cleanup();
    tempNoBinding.cleanup();
  }
});

test('plugin tick：同群根失效/错群不降级；阻塞兼计逾期/明日、进度ETA、转义、未核实与日报重启去重', async () => {
  // 根消息错群：不发 reply，仍落去重记录，失败不重发
  const tempBad = makeTemp();
  try {
    writeBindings(tempBad.rootDir, { oc_a: { profile: 'profile-a', appId: 'cli_a' } });
    writeState(tempBad, {
      oc_a: { associations: { 'guid-a': makeAssociation('guid-a', 'om_roota') }, plans: {} },
    });
    const task = makeTask('guid-a');
    const channel = new FakeChannel((req) => {
      if (req.method === 'GET' && req.url.startsWith('/open-apis/task/v2/tasks/')) {
        return { code: 0, data: { task } };
      }
      if (req.method === 'GET' && req.url.startsWith('/open-apis/im/v1/messages/')) {
        return {
          code: 0,
          data: { items: [{ message_id: 'om_roota', chat_id: 'oc_wrong' }] },
        };
      }
      throw new Error(`unexpected ${req.method} ${req.url}`);
    });
    const plugin = createPlugin(
      makeContext(tempBad, channel, {
        oc_a: { enabled: true, timezone: 'Asia/Shanghai' },
      }),
    );
    await plugin.start?.();
    try {
      const now = ms('2026-12-23T10:00:00+08:00');
      const res = await plugin.tick(now);
      assert.equal(res.results[0].followups.length, 0);
      assert.equal(channel.requests.some((item) => item.method === 'POST'), false);
      assert.equal(channel.sendCalls, 0);
      const before = channel.requests.length;
      await plugin.tick(now);
      const retried = channel.requests
        .slice(before)
        .filter((item) => item.method === 'POST' || item.url.startsWith('/open-apis/im/'));
      assert.equal(retried.length, 0);
    } finally {
      await plugin.stop();
    }
  } finally {
    tempBad.cleanup();
  }

  // 日报：阻塞兼计逾期/明日，逾期进度/ETA，未核实注明，转义，无 at，重启去重
  const temp = makeTemp();
  try {
    writeBindings(temp.rootDir, { oc_a: { profile: 'profile-a', appId: 'cli_a' } });
    writeState(temp, {
      oc_a: {
        associations: {
          'guid-block': makeAssociation('guid-block', 'om_r_block', {
            local: {
              blocked: true,
              progress: '等法务 <at user_id="ou_evil">坏人</at> @全体',
              eta: '2026-12-23T15:00:00+08:00',
            },
          }),
          'guid-changed': makeAssociation('guid-changed', 'om_r_changed'),
          'guid-stopped': makeAssociation('guid-stopped', 'om_r_stopped', {
            followupStopped: true,
          }),
          'guid-unknown': makeAssociation('guid-unknown', 'om_r_unknown'),
        },
        plans: {},
      },
    });
    const tasks = {
      'guid-block': makeTask('guid-block', {
        summary: '阻塞任务 <at user_id="ou_evil">坏</at>',
      }),
      'guid-changed': makeTask('guid-changed', {
        summary: '客户端完成项',
        completed_at: String(ms('2026-12-23T12:00:00+08:00')),
      }),
      'guid-stopped': makeTask('guid-stopped', { summary: '停催逾期项' }),
      'guid-unknown': { guid: 'guid-unknown', summary: '缺数据项' },
    };
    let replySeq = 0;
    const channel = new FakeChannel((req) => {
      if (req.method === 'GET' && req.url.startsWith('/open-apis/task/v2/tasks/')) {
        const guid = decodeURIComponent(req.url.split('/').at(-1));
        return { code: 0, data: { task: tasks[guid] } };
      }
      if (req.method === 'GET' && req.url === '/open-apis/im/v1/messages/om_report_root') {
        return {
          code: 0,
          data: { items: [{ message_id: 'om_report_root', chat_id: 'oc_a' }] },
        };
      }
      if (req.method === 'POST' && req.url === '/open-apis/im/v1/messages/om_report_root/reply') {
        replySeq += 1;
        return { code: 0, data: { message_id: `om_report_reply_${replySeq}` } };
      }
      throw new Error(`unexpected ${req.method} ${req.url}`);
    });
    const groups = {
      oc_a: {
        enabled: true,
        timezone: 'Asia/Shanghai',
        report: { chatId: 'oc_a', rootMessageId: 'om_report_root', time: '18:30' },
      },
    };
    const plugin = createPlugin(makeContext(temp, channel, groups));
    await plugin.start?.();
    try {
      const now = ms('2026-12-23T18:30:00+08:00');
      const res = await plugin.tick(now);
      assert.equal(res.results[0].reportSent, true);
      assert.equal(res.results[0].followups.length, 0);
      assert.equal(channel.sendCalls, 0);
      const replies = channel.requests.filter((item) => item.method === 'POST');
      assert.equal(replies.length, 1);
      assert.equal(replies[0].data.reply_in_thread, true);
      const text = JSON.parse(replies[0].data.content).text;
      assert.equal(text.includes('<at'), false);
      assert.equal(text.includes('@全体'), false);
      assert.ok(text.includes('&lt;at user_id="ou_evil"&gt;'));
      assert.match(text, /阻塞进度（1）：阻塞任务/);
      assert.match(text, /逾期未完（2）：/);
      assert.match(
        text,
        /逾期未完.*阻塞任务.*进度：等法务.*ETA：2026-12-23 15:00（Asia\/Shanghai）/,
      );
      assert.match(text, /今日完成（1）：客户端完成项/);
      assert.match(text, /未核实（1）：缺数据项（未计入统计）/);
      assert.equal(text.includes('明日到期'), false);
      const state = JSON.parse(readFileSync(join(temp.stateDir, 'state.json'), 'utf8'));
      assert.ok(
        Object.keys(state.chats.oc_a.plans).some((key) => key.startsWith('__daily_report__:')),
      );

      // 重启后同日日报不重发
      const requestsBefore = channel.requests.length;
      const restarted = createPlugin(makeContext(temp, channel, groups));
      await restarted.start?.();
      try {
        await restarted.tick(now);
        assert.equal(
          channel.requests.slice(requestsBefore).filter((item) => item.method === 'POST').length,
          0,
        );
      } finally {
        await restarted.stop();
      }
    } finally {
      await plugin.stop();
    }
  } finally {
    temp.cleanup();
  }
});


test('运行中绑定暂时失效，恢复后仍能按原定时器巡检', async t => {
  const temp = makeTemp();
  t.after(temp.cleanup);
  const bindings = { oc_a: { profile: 'profile-a', appId: 'cli_a' } };
  writeBindings(temp.rootDir, bindings);
  writeState(temp, { oc_a: { associations: { g: makeAssociation('g', 'om_root') }, plans: {} } });
  const channel = new FakeChannel(() => ({ code: 0, data: { task: makeTask('g', { completed_at: '1' }) } }));
  const plugin = createPlugin(makeContext(temp, channel, { oc_a: { enabled: true } }));
  t.after(() => plugin.stop());
  const now = ms('2026-12-23T10:00:00+08:00');
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now });
  plugin.start();
  writeBindings(temp.rootDir, {});
  await plugin.tick(now);
  assert.equal(channel.requests.length, 0);
  writeBindings(temp.rootDir, bindings);
  t.mock.timers.tick(300000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(channel.requests.length, 1);
});

test('日报和催办仅在根消息读取暂时失败时释放占位，回执不明不重试', async t => {
  const temp = makeTemp();
  t.after(temp.cleanup);
  writeBindings(temp.rootDir, { oc_a: { profile: 'profile-a', appId: 'cli_a' } });
  writeState(temp, { oc_a: { associations: { g: makeAssociation('g', 'om_root') }, plans: {} } });
  let reads = 0, posts = 0;
  const channel = new FakeChannel(req => {
    if (req.url.includes('/tasks/')) return { code: 0, data: { task: makeTask('g') } };
    if (req.method === 'POST') { posts++; throw new Error('reply timeout'); }
    if (++reads <= 2) throw new Error('lookup timeout');
    return { code: 0, data: { items: [{ chat_id: 'oc_a', message_id: 'om_root' }] } };
  });
  const group = { enabled: true, report: { chatId: 'oc_a', rootMessageId: 'om_root', time: '10:00' } };
  const plugin = createPlugin(makeContext(temp, channel, { oc_a: group }));
  t.after(() => plugin.stop());
  const now = ms('2026-12-23T10:00:00+08:00');
  await plugin.tick(now);
  assert.equal(posts, 0);
  await plugin.tick(now + 300000);
  assert.equal(posts, 2);
  await plugin.tick(now + 600000);
  assert.equal(posts, 2);
});

test('跨群巡检合并同群重入，限制总回读数，等待期间撤销绑定则跳过', async t => {
  const temp = makeTemp();
  t.after(temp.cleanup);
  const ids = ['oc_a', 'oc_b', 'oc_c'];
  const bindings = Object.fromEntries(ids.map(id => [id, { profile: 'profile-a', appId: 'cli_a' }]));
  writeBindings(temp.rootDir, bindings);
  writeState(temp, Object.fromEntries(ids.map(id => [id, { plans: {}, associations:
    Object.fromEntries([1, 2, 3, 4].map(n => [id + n, makeAssociation(id + n, 'om_root')])) }])));
  const gate = deferred();
  const channel = new FakeChannel(async req => {
    await gate.promise;
    const guid = req.url.split('/').at(-1);
    return { code: 0, data: { task: makeTask(guid, { completed_at: '1' }) } };
  });
  const groups = Object.fromEntries(ids.map(id => [id, { enabled: true }]));
  const plugin = createPlugin(makeContext(temp, channel, groups));
  t.after(() => plugin.stop());
  const now = ms('2026-12-23T10:00:00+08:00');
  const jobs = [plugin.tick(now), plugin.tick(now)];
  await new Promise(resolve => setImmediate(resolve));
  const before = channel.requests.map(r => r.url.split('/').at(-1));
  writeBindings(temp.rootDir, { oc_a: bindings.oc_a, oc_b: bindings.oc_b });
  gate.resolve();
  await Promise.all(jobs);
  assert.deepEqual(before.sort(), ['oc_a1', 'oc_a2', 'oc_a3', 'oc_a4', 'oc_b1', 'oc_b2', 'oc_b3', 'oc_b4']);
  assert.equal(channel.requests.length, 8);
});
