import assert from 'node:assert/strict';
import test from 'node:test';
import { checkGroup } from '../plugins/task-assistant/checker.mjs';

const SH_TZ = 'Asia/Shanghai';
const ms = (iso) => Date.parse(iso);
const clone = (value) => JSON.parse(JSON.stringify(value));

function makeTask(overrides = {}) {
  return {
    guid: 'guid-1',
    summary: '逾期任务',
    due: { timestamp: String(ms('2026-12-23T09:00:00+08:00')), is_all_day: false },
    completed_at: '0',
    updated_at: 'v1',
    url: 'https://applink/guid-1',
    members: [
      { id: 'ou_lead', name: '负责人', type: 'user', role: 'assignee' },
      { id: 'ou_follower', name: '关注人', type: 'user', role: 'follower' },
    ],
    ...overrides,
  };
}

function makeAssociation(overrides = {}) {
  return {
    taskGuid: 'guid-1',
    rootId: 'om_root_1',
    threadId: 'thread-1',
    originalDue: '2026-12-23T09:00:00+08:00',
    url: 'https://applink/guid-1',
    ...overrides,
  };
}

function makeHarness({
  associations,
  tasks = {},
  group = {},
  report,
  chatId = 'oc_g1',
  canSend,
}) {
  const chat = {
    associations: associations ?? { 'guid-1': makeAssociation() },
    plans: {},
  };
  const calls = {
    read: [],
    sends: [],
    saves: 0,
    events: [],
    saved: null,
  };
  const groupConfig = { enabled: true, timezone: SH_TZ, ...group };
  if (report !== undefined) groupConfig.report = report;
  const readTask =
    typeof tasks === 'function'
      ? async (guid) => {
          calls.read.push(guid);
          return tasks(guid);
        }
      : async (guid) => {
          calls.read.push(guid);
          if (guid in tasks) return tasks[guid];
          return makeTask({ guid });
        };
  const sendThread = async (payload) => {
    calls.events.push('send');
    calls.sends.push(payload);
    return { messageId: `m-${calls.sends.length}` };
  };
  const save = () => {
    calls.saves += 1;
    calls.events.push('save');
    calls.saved = clone(chat);
  };
  const run = (now, overrides = {}) =>
    checkGroup({
      chatId,
      group: groupConfig,
      chat,
      now,
      canSend: overrides.canSend ?? canSend ?? (() => true),
      save: overrides.save ?? save,
      history: overrides.history,
      readTask: overrides.readTask ?? readTask,
      sendThread: overrides.sendThread ?? sendThread,
    });
  return { chat, groupConfig, calls, run, sendThread, readTask, save };
}

test('checker：严格 due 边界、工作时段/工作日/时区、关联回读与唯一负责人@', async () => {
  const h = makeHarness({});
  // now === due 不催
  await h.run(ms('2026-12-23T09:00:00+08:00'));
  assert.equal(h.calls.sends.length, 0);
  // 09:29 工作时段外不催
  await h.run(ms('2026-12-23T09:29:00+08:00'));
  assert.equal(h.calls.sends.length, 0);
  // 09:30 工作日开始，严格 now>due，催一次
  await h.run(ms('2026-12-23T09:30:00+08:00'));
  assert.equal(h.calls.sends.length, 1);
  assert.deepEqual(h.calls.read, ['guid-1']);
  const sent = h.calls.sends[0];
  assert.equal(sent.chatId, 'oc_g1');
  assert.equal(sent.rootId, 'om_root_1');
  assert.deepEqual(sent.mentions, [{ openId: 'ou_lead', name: '负责人' }]);
  assert.match(sent.text, /逾期任务/);
  assert.equal(h.calls.saves >= 1, true);
  assert.ok(h.calls.events.indexOf('save') < h.calls.events.indexOf('send'));

  // 同日再跑不重复；JSON 重启后仍不重发
  await h.run(ms('2026-12-23T10:00:00+08:00'));
  assert.equal(h.calls.sends.length, 1);
  const restarted = makeHarness({ associations: clone(h.chat.associations) });
  restarted.chat.plans = clone(h.chat.plans);
  await restarted.run(ms('2026-12-23T11:00:00+08:00'));
  assert.equal(restarted.calls.sends.length, 0);

  // 19:00 仍允许，19:01 不催
  const late = makeHarness({ associations: { 'guid-1': makeAssociation({ taskGuid: 'guid-1' }) } });
  await late.run(ms('2026-12-23T19:01:00+08:00'));
  assert.equal(late.calls.sends.length, 0);
  const edge = makeHarness({});
  await edge.run(ms('2026-12-23T19:00:00+08:00'));
  assert.equal(edge.calls.sends.length, 1);

  // 周末不催
  const weekend = makeHarness({});
  await weekend.run(ms('2026-12-26T10:00:00+08:00'));
  assert.equal(weekend.calls.sends.length, 0);

  // 可配置时区/工作时段/免打扰
  const custom = makeHarness({
    group: {
      timezone: 'UTC',
      workHours: { start: '10:00', end: '18:00' },
      quietHours: { start: '12:00', end: '13:00' },
    },
  });
  await custom.run(ms('2026-12-23T09:59:00Z'));
  assert.equal(custom.calls.sends.length, 0);
  await custom.run(ms('2026-12-23T10:00:00Z'));
  assert.equal(custom.calls.sends.length, 1);
  const customQuiet = makeHarness({
    group: {
      timezone: 'UTC',
      workStart: '10:00',
      workEnd: '18:00',
      quietHours: { start: '12:00', end: '13:00' },
    },
    associations: { 'guid-1': makeAssociation({ taskGuid: 'guid-1', rootId: 'om_root_1' }) },
  });
  // 前一次已在 UTC 09:30 触发过？用全新对象；12:30 免打扰不催
  await customQuiet.run(ms('2026-12-23T12:30:00Z'));
  assert.equal(customQuiet.calls.sends.length, 0);
  const customAfter = makeHarness({
    group: { timezone: 'UTC', workStart: '10:00', workEnd: '18:00' },
    associations: { 'guid-1': makeAssociation({ taskGuid: 'guid-1' }) },
  });
  await customAfter.run(ms('2026-12-23T18:01:00Z'));
  assert.equal(customAfter.calls.sends.length, 0);
});

test('checker：全天/ETA/阻塞/停催/取消/多负责人/未知字段/GUID不匹配均不催，取消不回读', async () => {
  const cases = [];
  // 全天任务
  cases.push({
    name: 'all-day',
    associations: { 'guid-1': makeAssociation() },
    tasks: { 'guid-1': makeTask({ due: { timestamp: String(ms('2026-12-23T09:00:00+08:00')), is_all_day: true } }) },
  });
  // ETA 未到
  cases.push({
    name: 'eta-future',
    associations: { 'guid-1': makeAssociation({ local: { eta: '2026-12-23T18:00:00+08:00' } }) },
  });
  // 阻塞
  cases.push({
    name: 'blocked',
    associations: { 'guid-1': makeAssociation({ local: { blocked: true, progress: '等待外部依赖' } }) },
  });
  // 停催
  cases.push({
    name: 'stopped',
    associations: { 'guid-1': makeAssociation({ followupStopped: true }) },
  });
  // 多负责人
  cases.push({
    name: 'multi-assignee',
    associations: { 'guid-1': makeAssociation() },
    tasks: {
      'guid-1': makeTask({
        members: [
          { id: 'ou_a', name: '甲', role: 'assignee' },
          { id: 'ou_b', name: '乙', role: 'assignee' },
        ],
      }),
    },
  });
  // 无负责人
  cases.push({
    name: 'no-assignee',
    associations: { 'guid-1': makeAssociation() },
    tasks: { 'guid-1': makeTask({ members: [] }) },
  });
  // GUID 不匹配
  cases.push({
    name: 'guid-mismatch',
    associations: { 'guid-1': makeAssociation() },
    tasks: { 'guid-1': makeTask({ guid: 'wrong-guid' }) },
  });
  // 字段缺失
  for (const missing of ['due', 'completed_at', 'members', 'summary']) {
    const task = makeTask();
    delete task[missing];
    cases.push({
      name: `missing-${missing}`,
      associations: { 'guid-1': makeAssociation() },
      tasks: { 'guid-1': task },
    });
  }
  for (const item of cases) {
    const h = makeHarness({ associations: item.associations, tasks: item.tasks });
    await h.run(ms('2026-12-23T10:00:00+08:00'));
    assert.equal(h.calls.sends.length, 0, item.name);
  }

  // ETA 已过可催
  const etaPassed = makeHarness({
    associations: { 'guid-1': makeAssociation({ local: { eta: '2026-12-23T09:30:00+08:00' } }) },
  });
  await etaPassed.run(ms('2026-12-23T10:00:00+08:00'));
  assert.equal(etaPassed.calls.sends.length, 1);

  // readTask 异常也按未知不催
  const errorHarness = makeHarness({
    tasks: () => {
      throw new Error('read boom');
    },
  });
  await errorHarness.run(ms('2026-12-23T10:00:00+08:00'));
  assert.equal(errorHarness.calls.sends.length, 0);

  // 已取消：不回读、不催
  const cancelled = makeHarness({
    associations: { 'guid-1': makeAssociation({ cancelled: true }) },
  });
  await cancelled.run(ms('2026-12-23T10:00:00+08:00'));
  assert.equal(cancelled.calls.read.length, 0);
  assert.equal(cancelled.calls.sends.length, 0);

  // 缺少原话题 om_ root：fail-closed 不发送
  const noRoot = makeHarness({
    associations: { 'guid-1': makeAssociation({ rootId: 'bad-root' }) },
  });
  await noRoot.run(ms('2026-12-23T10:00:00+08:00'));
  assert.equal(noRoot.calls.sends.length, 0);
});

test('checker：客户端完成不催；当天完成/逾期/阻塞/明日到期进日报且不@；日报去重/重启/失败不重发', async () => {
  const associations = {
    'g-done': makeAssociation({ taskGuid: 'g-done', rootId: 'om_r_done' }),
    'g-overdue': makeAssociation({ taskGuid: 'g-overdue', rootId: 'om_r_over', followupStopped: true }),
    'g-blocked': makeAssociation({
      taskGuid: 'g-blocked',
      rootId: 'om_r_block',
      local: { progress: '等待法务确认', blocked: true },
    }),
    'g-tomorrow': makeAssociation({ taskGuid: 'g-tomorrow', rootId: 'om_r_tom' }),
    'g-client-done': makeAssociation({ taskGuid: 'g-client-done', rootId: 'om_r_client' }),
  };
  const tasks = {
    'g-done': makeTask({
      guid: 'g-done',
      summary: '今日完成项',
      completed_at: String(ms('2026-12-23T11:00:00+08:00')),
      due: { timestamp: String(ms('2026-12-23T09:00:00+08:00')), is_all_day: false },
    }),
    'g-overdue': makeTask({
      guid: 'g-overdue',
      summary: '逾期未完项',
      due: { timestamp: String(ms('2026-12-23T09:00:00+08:00')), is_all_day: false },
    }),
    'g-blocked': makeTask({
      guid: 'g-blocked',
      summary: '阻塞项',
      due: { timestamp: String(ms('2026-12-23T09:00:00+08:00')), is_all_day: false },
    }),
    'g-tomorrow': makeTask({
      guid: 'g-tomorrow',
      summary: '明日到期项',
      due: { timestamp: String(ms('2026-12-24T15:00:00+08:00')), is_all_day: false },
    }),
    'g-client-done': makeTask({
      guid: 'g-client-done',
      summary: '客户端刚完成项',
      completed_at: String(ms('2026-12-23T12:00:00+08:00')),
    }),
  };
  const report = { chatId: 'oc_g1', rootMessageId: 'om_report_root', time: '18:30' };
  const h = makeHarness({ associations, tasks, report });

  // 18:29 不发日报；且逾期任务已停催，不应有跟进
  await h.run(ms('2026-12-23T18:29:00+08:00'));
  assert.equal(h.calls.sends.length, 0);
  // 18:30 发日报
  await h.run(ms('2026-12-23T18:30:00+08:00'));
  assert.equal(h.calls.sends.length, 1);
  const sent = h.calls.sends[0];
  assert.equal(sent.chatId, 'oc_g1');
  assert.equal(sent.rootId, 'om_report_root');
  assert.deepEqual(sent.mentions, []);
  assert.equal(sent.text.includes('@'), false);
  for (const key of ['今日完成项', '逾期未完项', '阻塞项', '等待法务确认', '明日到期项', '客户端刚完成项']) {
    assert.ok(sent.text.includes(key), key);
  }
  assert.match(sent.text, /今日完成/);
  assert.match(sent.text, /逾期未完/);
  assert.match(sent.text, /阻塞进度/);
  assert.match(sent.text, /明日到期/);
  assert.ok(Object.keys(h.chat.plans).some((key) => key.startsWith('__daily_report__:')));

  // 同日去重 + 重启去重
  await h.run(ms('2026-12-23T18:35:00+08:00'));
  assert.equal(h.calls.sends.length, 1);
  const restarted = makeHarness({
    associations: clone(h.chat.associations),
    tasks,
    report,
  });
  restarted.chat.plans = clone(h.chat.plans);
  await restarted.run(ms('2026-12-23T18:40:00+08:00'));
  assert.equal(restarted.calls.sends.length, 0);

  // 19:01 过期日报不发；周末不发
  const stale = makeHarness({ associations, tasks, report });
  await stale.run(ms('2026-12-23T19:01:00+08:00'));
  assert.equal(stale.calls.sends.length, 0);
  const weekend = makeHarness({ associations, tasks, report });
  await weekend.run(ms('2026-12-26T18:30:00+08:00'));
  assert.equal(weekend.calls.sends.length, 0);

  // 无动态不发
  const quiet = makeHarness({
    associations: { 'g-done': associations['g-done'] },
    tasks: {
      'g-done': makeTask({
        guid: 'g-done',
        completed_at: String(ms('2026-12-22T11:00:00+08:00')),
        due: { timestamp: String(ms('2026-12-25T09:00:00+08:00')), is_all_day: false },
      }),
    },
    report,
  });
  await quiet.run(ms('2026-12-23T18:30:00+08:00'));
  assert.equal(quiet.calls.sends.length, 0);

  // 跨群 report 配置不发；非法 rootMessageId 不发
  const cross = makeHarness({
    associations,
    tasks,
    report: { chatId: 'oc_other', rootMessageId: 'om_report_root', time: '18:30' },
  });
  await cross.run(ms('2026-12-23T18:30:00+08:00'));
  assert.equal(cross.calls.sends.length, 0);
  const badRoot = makeHarness({
    associations,
    tasks,
    report: { chatId: 'oc_g1', rootMessageId: 'bad-root', time: '18:30' },
  });
  await badRoot.run(ms('2026-12-23T18:30:00+08:00'));
  assert.equal(badRoot.calls.sends.length, 0);

  // 日报发送失败不盲重发
  const failed = makeHarness({ associations, tasks, report });
  let attempts = 0;
  const failSend = async () => {
    attempts += 1;
    throw new Error('send boom');
  };
  await failed.run(ms('2026-12-23T18:30:00+08:00'), { sendThread: failSend });
  assert.equal(attempts, 1);
  await failed.run(ms('2026-12-23T18:35:00+08:00'), { sendThread: failSend });
  assert.equal(attempts, 1);
});

test('checker：跟进失败不重发；save 先于 send，且在发送前再次复核 canSend', async () => {
  // 失败后同日不重发
  const failing = makeHarness({});
  let attempts = 0;
  const failSend = async (payload) => {
    attempts += 1;
    failing.calls.sends.push(payload);
    throw new Error('network');
  };
  await failing.run(ms('2026-12-23T10:00:00+08:00'), { sendThread: failSend });
  assert.equal(attempts, 1);
  assert.equal(failing.chat.associations['guid-1'].lastFollowupWorkday, '2026-12-23');
  await failing.run(ms('2026-12-23T11:00:00+08:00'), { sendThread: failSend });
  assert.equal(attempts, 1);

  // 下一工作日可再次催办
  const nextDay = makeHarness({ associations: clone(failing.chat.associations) });
  await nextDay.run(ms('2026-12-24T10:00:00+08:00'));
  assert.equal(nextDay.calls.sends.length, 1);

  // save 在 send 前，且 save 后 canSend 变 false 时不再发
  const h = makeHarness({});
  let allow = true;
  let saveCall = 0;
  const customSave = () => {
    saveCall += 1;
    h.calls.events.push('save');
    h.calls.saved = clone(h.chat);
    if (saveCall === 1) allow = false;
  };
  await h.run(ms('2026-12-23T10:00:00+08:00'), {
    canSend: () => allow,
    save: customSave,
  });
  assert.equal(saveCall, 1);
  assert.equal(h.calls.sends.length, 0);
  assert.equal(h.chat.associations['guid-1'].lastFollowupWorkday, '2026-12-23');
});

test('checker：status=done/非用户/非ou_不催；逐条读且每次GET前canSend；阻塞兼计逾期/明日，逾期含进度/ETA，未核实注明', async () => {
  // status=done 不催
  const doneHarness = makeHarness({
    associations: { 'guid-1': makeAssociation() },
    tasks: { 'guid-1': makeTask({ status: 'done', completed_at: '0' }) },
  });
  await doneHarness.run(ms('2026-12-23T10:00:00+08:00'));
  assert.equal(doneHarness.calls.sends.length, 0);

  // 非 user 或非 ou_ 负责人跳过
  for (const member of [
    { id: 'ou_bot', name: '机器人', type: 'app', role: 'assignee' },
    { id: 'user_123', name: '外部', type: 'user', role: 'assignee' },
  ]) {
    const h = makeHarness({
      associations: { 'guid-1': makeAssociation() },
      tasks: { 'guid-1': makeTask({ members: [member] }) },
    });
    await h.run(ms('2026-12-23T10:00:00+08:00'));
    assert.equal(h.calls.sends.length, 0, member.id);
  }

  // 逐条读取：第一项读完 canSend 变 false 后不再读第二项/发送
  const assocTwo = {
    'guid-1': makeAssociation({ taskGuid: 'guid-1', rootId: 'om_root_1' }),
    'guid-2': makeAssociation({ taskGuid: 'guid-2', rootId: 'om_root_2' }),
  };
  const twoTasks = {
    'guid-1': makeTask({ guid: 'guid-1', summary: '任务一' }),
    'guid-2': makeTask({ guid: 'guid-2', summary: '任务二' }),
  };
  let allow = true;
  const sequential = makeHarness({
    associations: assocTwo,
    tasks: (guid) => {
      allow = false;
      return twoTasks[guid];
    },
  });
  await sequential.run(ms('2026-12-23T10:00:00+08:00'), { canSend: () => allow });
  assert.deepEqual(sequential.calls.read, ['guid-1']);
  assert.equal(sequential.calls.sends.length, 0);

  // 阻塞兼计逾期/明日；逾期显示普通进度/ETA；缺数据注明未核实不计入
  const assocReport = {
    'guid-1': makeAssociation({
      taskGuid: 'guid-1',
      rootId: 'om_r1',
      local: { blocked: true, progress: '等法务', eta: '2026-12-23T15:00:00+08:00' },
    }),
    'guid-2': makeAssociation({
      taskGuid: 'guid-2',
      rootId: 'om_r2',
      local: { blocked: true, progress: '等设计' },
    }),
    'guid-3': makeAssociation({ taskGuid: 'guid-3', rootId: 'om_r3' }),
  };
  const reportTasks = {
    'guid-1': makeTask({
      guid: 'guid-1',
      summary: '阻塞逾期项',
      due: { timestamp: String(ms('2026-12-23T09:00:00+08:00')), is_all_day: false },
    }),
    'guid-2': makeTask({
      guid: 'guid-2',
      summary: '阻塞明日项',
      due: { timestamp: String(ms('2026-12-24T15:00:00+08:00')), is_all_day: false },
    }),
    'guid-3': { guid: 'guid-3', summary: '缺数据任务' },
  };
  const reportHarness = makeHarness({
    associations: assocReport,
    tasks: reportTasks,
    report: { chatId: 'oc_g1', rootMessageId: 'om_report_root', time: '18:30' },
  });
  await reportHarness.run(ms('2026-12-23T18:30:00+08:00'));
  assert.equal(reportHarness.calls.sends.length, 1);
  const text = reportHarness.calls.sends[0].text;
  assert.match(text, /阻塞进度（2）：.*阻塞逾期项（进度：等法务）.*阻塞明日项（进度：等设计）/);
  assert.match(
    text,
    /逾期未完（1）：阻塞逾期项（进度：等法务；ETA：2026-12-23 15:00（Asia\/Shanghai））/,
  );
  assert.match(text, /明日到期（1）：阻塞明日项/);
  assert.match(text, /未核实（1）：缺数据任务（未计入统计）/);
});

test('checker：日报 ETA 按群时区显示 YYYY-MM-DD HH:mm（ISO/毫秒/跨日/坏值省略），隐藏空板块且全部为空不发', async () => {
  // Asia/Shanghai：11:27Z -> 19:27；含时区 ISO 与毫秒值都正确；坏值不原样输出
  const etaMs = ms('2026-12-23T11:27:11.802Z');
  const assoc = (taskGuid, local) => ({
    taskGuid,
    rootId: `om_${taskGuid}`,
    threadId: `omt_${taskGuid}`,
    originalDue: '2026-12-23T09:00:00+08:00',
    followupStopped: true,
    ...(local ? { local } : {}),
  });
  const tasks = {
    'g-iso': makeTask({
      guid: 'g-iso',
      summary: 'ISO ETA 项',
      due: { timestamp: String(ms('2026-12-23T09:00:00+08:00')), is_all_day: false },
    }),
    'g-ms': makeTask({
      guid: 'g-ms',
      summary: '毫秒 ETA 项',
      due: { timestamp: String(ms('2026-12-23T09:00:00+08:00')), is_all_day: false },
    }),
    'g-bad': makeTask({
      guid: 'g-bad',
      summary: '坏 ETA 项',
      due: { timestamp: String(ms('2026-12-23T09:00:00+08:00')), is_all_day: false },
    }),
    'g-unknown': { guid: 'g-unknown', summary: '未核实项' },
  };
  const shanghai = makeHarness({
    associations: {
      'g-iso': assoc('g-iso', { progress: '等确认', eta: '2026-12-23T11:27:11.802Z' }),
      'g-ms': assoc('g-ms', { etaMs }),
      'g-bad': assoc('g-bad', {
        progress: '坏值进度',
        eta: 'BAD_ETA_RAW_<at user_id="ou_evil">@all</at>',
      }),
      'g-unknown': assoc('g-unknown'),
    },
    tasks,
    report: { chatId: 'oc_g1', rootMessageId: 'om_report_root', time: '18:30' },
  });
  await shanghai.run(ms('2026-12-23T18:30:00+08:00'));
  assert.equal(shanghai.calls.sends.length, 1);
  const text = shanghai.calls.sends[0].text;
  assert.ok(text.includes('任务日报（2026-12-23，Asia/Shanghai）'));
  assert.ok(text.includes('ETA：2026-12-23 19:27（Asia/Shanghai）'));
  assert.equal((text.match(/ETA：2026-12-23 19:27（Asia\/Shanghai）/g) || []).length, 2);
  assert.equal(text.includes('2026-12-23T11:27:11.802Z'), false);
  assert.equal(text.includes('BAD_ETA_RAW'), false);
  assert.equal(text.includes('@all'), false);
  assert.match(text, /逾期未完（3）：/);
  assert.match(text, /未核实（1）：未核实项（未计入统计）/);
  for (const emptySection of ['今日完成', '阻塞进度', '明日到期']) {
    assert.equal(text.includes(emptySection), false, emptySection);
  }

  // 自定义时区跨日：2026-12-23T23:30Z 在 Asia/Tokyo 是 2026-12-24 08:30
  const tokyo = makeHarness({
    group: { timezone: 'Asia/Tokyo' },
    associations: {
      'g-tokyo': assoc('g-tokyo', { eta: '2026-12-23T23:30:00Z' }),
    },
    tasks: {
      'g-tokyo': makeTask({
        guid: 'g-tokyo',
        summary: '跨日 ETA 项',
        due: { timestamp: String(ms('2026-12-24T09:00:00+09:00')), is_all_day: false },
      }),
    },
    report: { chatId: 'oc_g1', rootMessageId: 'om_report_root', time: '18:30' },
  });
  await tokyo.run(ms('2026-12-24T18:30:00+09:00'));
  assert.equal(tokyo.calls.sends.length, 1);
  const tokyoText = tokyo.calls.sends[0].text;
  assert.ok(tokyoText.includes('任务日报（2026-12-24，Asia/Tokyo）'));
  assert.ok(tokyoText.includes('ETA：2026-12-24 08:30（Asia/Tokyo）'));
  assert.equal(tokyoText.includes('2026-12-23T23:30:00Z'), false);
  assert.equal(tokyoText.includes('今日完成'), false);
  assert.equal(tokyoText.includes('阻塞进度'), false);
  assert.equal(tokyoText.includes('明日到期'), false);
  assert.match(tokyoText, /逾期未完（1）：/);

  // 全部统计板块为空（只有未核实）不发日报
  const onlyUnknown = makeHarness({
    associations: { 'g-unknown': assoc('g-unknown') },
    tasks: { 'g-unknown': { guid: 'g-unknown', summary: '未核实项' } },
    report: { chatId: 'oc_g1', rootMessageId: 'om_report_root', time: '18:30' },
  });
  await onlyUnknown.run(ms('2026-12-23T18:30:00+08:00'));
  assert.equal(onlyUnknown.calls.sends.length, 0);
});

test('checker：非法状态/非正数或超界毫秒截止不催不计逾期并标未核实；未提供status但有效completed_at保持兼容', async () => {
  const pastDue = {
    timestamp: String(ms('2026-12-23T09:00:00+08:00')),
    is_all_day: false,
  };
  const assoc = (taskGuid) => ({
    taskGuid,
    rootId: `om_${taskGuid}`,
    threadId: `omt_${taskGuid}`,
    originalDue: '2026-12-23T09:00:00+08:00',
    followupStopped: true,
  });
  const tasks = {
    'g-bad-status': makeTask({
      guid: 'g-bad-status',
      summary: '状态未知项',
      status: 'unknown',
      completed_at: '0',
      due: pastDue,
    }),
    'g-bad-status-2': makeTask({
      guid: 'g-bad-status-2',
      summary: '状态非法项',
      status: 'nonsense',
      completed_at: '0',
      due: pastDue,
    }),
    'g-status-open': makeTask({
      guid: 'g-status-open',
      summary: 'open状态项',
      status: 'open',
      completed_at: '0',
      due: pastDue,
    }),
    'g-status-pending': makeTask({
      guid: 'g-status-pending',
      summary: 'pending状态项',
      status: 'pending',
      completed_at: '0',
      due: pastDue,
    }),
    'g-status-in-progress': makeTask({
      guid: 'g-status-in-progress',
      summary: 'in_progress状态项',
      status: 'in_progress',
      completed_at: '0',
      due: pastDue,
    }),
    'g-status-doing': makeTask({
      guid: 'g-status-doing',
      summary: 'doing状态项',
      status: 'doing',
      completed_at: '0',
      due: pastDue,
    }),
    'g-status-null': makeTask({
      guid: 'g-status-null',
      summary: 'null状态项',
      status: null,
      completed_at: '0',
      due: pastDue,
    }),
    'g-zero-due': makeTask({
      guid: 'g-zero-due',
      summary: '零毫秒截止项',
      completed_at: '0',
      due: { timestamp: '0', is_all_day: false },
    }),
    'g-negative-due': makeTask({
      guid: 'g-negative-due',
      summary: '负毫秒截止项',
      completed_at: '0',
      due: { timestamp: '-1000', is_all_day: false },
    }),
    'g-huge-due': makeTask({
      guid: 'g-huge-due',
      summary: '超界截止项',
      completed_at: '0',
      due: { timestamp: '8640000000000001', is_all_day: false },
    }),
    'g-valid-overdue': makeTask({
      guid: 'g-valid-overdue',
      summary: '有效逾期项',
      completed_at: '0',
      due: pastDue,
    }),
    'g-valid-todo': makeTask({
      guid: 'g-valid-todo',
      summary: '待办有效项',
      status: 'todo',
      completed_at: '0',
      due: pastDue,
    }),
    'g-compat-completed': makeTask({
      guid: 'g-compat-completed',
      summary: '兼容完成项',
      completed_at: String(ms('2026-12-23T11:00:00+08:00')),
      due: pastDue,
    }),
  };
  const makeAssociations = () =>
    Object.fromEntries(Object.keys(tasks).map((guid) => [guid, assoc(guid)]));
  const followup = makeHarness({
    associations: makeAssociations(),
    tasks,
  });
  await followup.run(ms('2026-12-23T10:00:00+08:00'));
  assert.equal(followup.calls.sends.length, 0);

  const report = makeHarness({
    associations: makeAssociations(),
    tasks,
    report: { chatId: 'oc_g1', rootMessageId: 'om_report_root', time: '18:30' },
  });
  await report.run(ms('2026-12-23T18:30:00+08:00'));
  assert.equal(report.calls.sends.length, 1);
  const text = report.calls.sends[0].text;
  assert.match(text, /今日完成（1）：兼容完成项/);
  assert.match(text, /逾期未完（2）：有效逾期项；待办有效项/);
  assert.match(text, /未核实（10）：/);
  assert.equal(text.includes('状态未知项'), true);
  assert.equal(text.includes('零毫秒截止项'), true);
  assert.equal(text.includes('超界截止项'), true);
  assert.equal(text.includes('open状态项'), true);
  assert.equal(text.includes('pending状态项'), true);
  assert.equal(text.includes('in_progress状态项'), true);
  assert.equal(text.includes('doing状态项'), true);
  assert.equal(text.includes('null状态项'), true);
  assert.equal((text.match(/逾期未完/g) || []).length, 1);
});

test('checker：ETA 严格校验带时区 ISO 日期与有效毫秒，坏日期不滚月不显示不误催', async () => {
  const assoc = (taskGuid, local) => ({
    taskGuid,
    rootId: `om_${taskGuid}`,
    threadId: `omt_${taskGuid}`,
    originalDue: '2026-12-23T09:00:00+08:00',
    followupStopped: true,
    ...(local ? { local } : {}),
  });
  const tasks = {
    'g-future-roll': makeTask({
      guid: 'g-future-roll',
      summary: '未来滚月坏ETA',
      due: { timestamp: String(ms('2026-12-23T09:00:00+08:00')), is_all_day: false },
    }),
    'g-past-roll': makeTask({
      guid: 'g-past-roll',
      summary: '过去滚月坏ETA',
      due: { timestamp: String(ms('2026-12-23T09:00:00+08:00')), is_all_day: false },
    }),
  };
  const associations = {
    'g-future-roll': assoc('g-future-roll', { eta: '2027-02-30T11:27:11Z' }),
    'g-past-roll': assoc('g-past-roll', { eta: '2026-02-30T11:27:11Z' }),
  };
  // 过去滚月若被 Date.parse 接受会变成已过的 2026-03-02 而误催；严格校验必须不催
  const followup = makeHarness({ associations, tasks });
  await followup.run(ms('2026-12-23T10:00:00+08:00'));
  assert.equal(followup.calls.sends.length, 0);

  const report = makeHarness({
    associations,
    tasks,
    report: { chatId: 'oc_g1', rootMessageId: 'om_report_root', time: '18:30' },
  });
  await report.run(ms('2026-12-23T18:30:00+08:00'));
  assert.equal(report.calls.sends.length, 1);
  const text = report.calls.sends[0].text;
  assert.match(text, /逾期未完（2）：/);
  assert.equal(text.includes('ETA：'), false);
  for (const bad of [
    '2027-02-30',
    '2026-02-30',
    '2027-03-02',
    '2026-03-02',
    '11:27',
  ]) {
    assert.equal(text.includes(bad), false, bad);
  }
});

test('checker：无效显式时区零读取零发送；日报时间必须落在群工作时段内', async () => {
  const assoc = {
    taskGuid: 'guid-1',
    rootId: 'om_root_1',
    threadId: 'omt_1',
    originalDue: '2026-12-23T09:00:00+08:00',
    followupStopped: true,
  };
  const tasks = {
    'guid-1': makeTask({
      guid: 'guid-1',
      summary: '逾期任务',
      due: { timestamp: String(ms('2026-12-23T09:00:00+08:00')), is_all_day: false },
    }),
  };
  const badZone = makeHarness({
    group: { timezone: 'Bad/Zone' },
    associations: { 'guid-1': assoc },
    tasks,
    report: { chatId: 'oc_g1', rootMessageId: 'om_report_root', time: '18:30' },
  });
  await badZone.run(ms('2026-12-23T18:30:00+08:00'));
  assert.equal(badZone.calls.read.length, 0);
  assert.equal(badZone.calls.sends.length, 0);
  assert.equal(badZone.calls.saves, 0);

  const lateReport = makeHarness({
    associations: { 'guid-1': assoc },
    tasks,
    report: { chatId: 'oc_g1', rootMessageId: 'om_report_root', time: '20:00' },
  });
  await lateReport.run(ms('2026-12-23T20:00:00+08:00'));
  assert.equal(lateReport.calls.sends.length, 0);

  // 缺省时区仍按 Asia/Shanghai 正常工作
  const defaultZone = makeHarness({
    associations: { 'guid-1': assoc },
    tasks,
    report: { chatId: 'oc_g1', rootMessageId: 'om_report_root', time: '18:30' },
  });
  await defaultZone.run(ms('2026-12-23T18:30:00+08:00'));
  assert.equal(defaultZone.calls.sends.length, 1);
});

test('巡检：历史完成降频，日报不跳过，到期复查能识别重新打开', async () => {
  const now = ms('2026-12-23T10:00:00+08:00');
  const h = makeHarness({ tasks: { 'guid-1': makeTask({ completed_at: String(now - 86400000) }) } });
  const history = new Map();
  await h.run(now, { history });
  await h.run(now + 300000, { history });
  assert.equal(h.calls.read.length, 1);
  h.groupConfig.report = { time: '10:10', chatId: 'oc_g1', rootMessageId: 'om_daily' };
  await h.run(now + 600000, { history });
  assert.equal(h.calls.read.length, 2);
  delete h.groupConfig.report;
  await h.run(now + 1500000, { history, readTask: async () => makeTask() });
  assert.equal(h.calls.sends.length, 1);
  assert.equal(history.size, 0);
});

test('巡检：并行只预读，催前完成、改派、读取失败都以二次核实为准', async () => {
  const now = ms('2026-12-23T10:00:00+08:00');
  const ids = ['done', 'changed', 'failed', 'later', 'stopped'];
  const associations = Object.fromEntries(ids.map(taskGuid => [taskGuid, makeAssociation({ taskGuid })]));
  associations.stopped.followupStopped = true;
  const seen = new Set();
  let active = 0, peak = 0;
  const h = makeHarness({ associations, tasks: async guid => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    if (!seen.has(guid)) { seen.add(guid); return makeTask({ guid }); }
    if (guid === 'done') return makeTask({ guid, completed_at: String(now) });
    if (guid === 'failed') throw new Error('offline');
    if (guid === 'later') return makeTask({ guid, due: { timestamp: String(now + 10000) } });
    return makeTask({ guid, members: [{ role: 'assignee', type: 'user', id: 'ou_new' }] });
  } });
  await h.run(now);
  assert.equal(peak, 4);
  assert.equal(seen.has('stopped'), false);
  assert.equal(h.calls.sends.length, 1);
  assert.equal(h.calls.sends[0].mentions[0].openId, 'ou_new');
});
