import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AccessStore } from '../src/access.js';
import { ApprovalManager } from '../src/approvals.js';
import { createBridge } from '../src/bridge.js';
import {
  CronStore,
  createCronScheduler,
  latestDueAt,
  matchCron,
  normalizeCronJob,
  parseCronExpr,
} from '../src/cron.js';
import { SessionStore } from '../src/sessions.js';

const silentLog = { info() {}, warn() {}, error() {}, debug() {} };

function localDate(y, mo, d, h, mi) {
  return new Date(y, mo - 1, d, h, mi, 0, 0);
}

function writeJobs(dir, jobs) {
  writeFileSync(join(dir, 'cron-jobs.json'), JSON.stringify({ version: 1, jobs }, null, 2));
}

test('cron 表达式解析与匹配：列表/步长/范围/周字段', () => {
  const expr = '0 10,20 * * *';
  assert.equal(matchCron(expr, localDate(2026, 12, 20, 10, 0)), true);
  assert.equal(matchCron(expr, localDate(2026, 12, 20, 20, 0)), true);
  assert.equal(matchCron(expr, localDate(2026, 12, 20, 10, 1)), false);
  assert.equal(matchCron(expr, localDate(2026, 12, 20, 11, 0)), false);

  const every15 = '*/15 * * * *';
  for (const mi of [0, 15, 30, 45]) {
    assert.equal(matchCron(every15, localDate(2026, 12, 20, 8, mi)), true);
  }
  assert.equal(matchCron(every15, localDate(2026, 12, 20, 8, 10)), false);

  // 2026-12-21 是周一，2026-12-20 是周日。
  const weekdays = '30 9 * * 1-5';
  assert.equal(matchCron(weekdays, localDate(2026, 12, 21, 9, 30)), true);
  assert.equal(matchCron(weekdays, localDate(2026, 12, 20, 9, 30)), false);

  // 周日可用 0 或 7。
  assert.equal(matchCron('0 9 * * 0', localDate(2026, 12, 20, 9, 0)), true);
  assert.equal(matchCron('0 9 * * 7', localDate(2026, 12, 20, 9, 0)), true);

  // 日、周都限定时满足其一即可（标准 cron 语义）。
  assert.equal(matchCron('0 9 1 * 1', localDate(2026, 12, 1, 9, 0)), true);
  assert.equal(matchCron('0 9 1 * 1', localDate(2026, 12, 21, 9, 0)), true);
  assert.equal(matchCron('0 9 1 * 1', localDate(2026, 12, 22, 9, 0)), false);

  assert.throws(() => parseCronExpr('0 10 * *'), /5 段/);
  assert.throws(() => parseCronExpr('61 10 * * *'), /超出范围/);
  assert.throws(() => parseCronExpr('0 10 * * * *'), /5 段/);
  assert.throws(() => parseCronExpr('*/0 * * * *'), /步骤非法/);
});

test('latestDueAt：正常触发、同一分钟不重复、跨天补跑、超长停机回看上限', () => {
  const expr = '0 10,20 * * *';
  const after = localDate(2026, 12, 20, 9, 30).getTime();
  assert.equal(
    latestDueAt(expr, after, localDate(2026, 12, 20, 10, 5).getTime()),
    localDate(2026, 12, 20, 10, 0).getTime(),
  );
  // 10:00 已触发过（lastDueAt=10:00:00.000），10:05 再查不应重复触发。
  assert.equal(
    latestDueAt(expr, localDate(2026, 12, 20, 10, 0).getTime(), localDate(2026, 12, 20, 10, 5).getTime()),
    null,
  );
  // 休眠/停机到第二天 10:05 才醒来，只补触发最近一次（当天 10:00）。
  assert.equal(
    latestDueAt(expr, localDate(2026, 12, 20, 20, 0).getTime(), localDate(2026, 12, 21, 10, 5).getTime()),
    localDate(2026, 12, 21, 10, 0).getTime(),
  );
  // 超过 7 天前的 missed 不再补。
  const stale = localDate(2026, 12, 13, 10, 0).getTime();
  const now = localDate(2026, 12, 21, 10, 5).getTime();
  assert.equal(
    latestDueAt('0 10 1 1 *', stale, now),
    null,
  );
});

test('normalizeCronJob：字段校验', () => {
  const valid = normalizeCronJob({
    id: 'status-sheet',
    schedule: '0 10,20 * * *',
    action: 'prompt',
    chatId: 'oc_123',
    prompt: '更新状态表',
  });
  assert.equal(valid.enabled, true);
  assert.equal(valid.chatType, 'p2p');
  assert.equal(valid.notify, 'output');
  assert.equal(valid.timeoutMinutes, 30);

  assert.throws(() => normalizeCronJob({ id: 'bad id', schedule: '0 10 * * *', action: 'prompt', chatId: 'oc_1', prompt: 'x' }), /id 非法/);
  assert.throws(() => normalizeCronJob({ id: 'a', schedule: 'bad', action: 'prompt', chatId: 'oc_1', prompt: 'x' }), /5 段/);
  assert.throws(() => normalizeCronJob({ id: 'a', schedule: '0 10 * * *', action: 'other', chatId: 'oc_1' }), /action/);
  assert.throws(() => normalizeCronJob({ id: 'a', schedule: '0 10 * * *', action: 'prompt', chatId: 'x', prompt: 'x' }), /chatId/);
  assert.throws(() => normalizeCronJob({ id: 'a', schedule: '0 10 * * *', action: 'prompt', chatId: 'oc_1' }), /prompt/);
  assert.throws(() => normalizeCronJob({ id: 'a', schedule: '0 10 * * *', action: 'exec', chatId: 'oc_1' }), /command/);
});

test('CronStore：启用/停用写回 cron-jobs.json 并保留其它字段', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-cron-store-'));
  try {
    writeJobs(dir, [
      { id: 'a', name: '任务 A', schedule: '0 10 * * *', action: 'prompt', chatId: 'oc_1', prompt: 'hi' },
    ]);
    const store = new CronStore(dir);
    assert.equal(store.readJobs(silentLog).jobs.length, 1);
    const job = store.setJobEnabled('a', false);
    assert.equal(job.enabled, false);
    const raw = JSON.parse(JSON.stringify(store.readJobs(silentLog).jobs[0]));
    assert.equal(raw.enabled, false);
    assert.equal(raw.name, '任务 A');
    assert.equal(store.setJobEnabled('missing', true), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('调度器：按分钟触发一次、状态持久化、重启后补跑最近一次、停用不触发', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-cron-sched-'));
  try {
    writeJobs(dir, [
      {
        id: 'daily-prompt',
        name: '每日任务',
        schedule: '0 10 * * *',
        action: 'prompt',
        chatId: 'oc_chat1',
        prompt: '做日报',
      },
    ]);
    const calls = [];
    let current = localDate(2026, 12, 20, 9, 59).getTime();
    const runPrompt = async (job) => {
      calls.push({ id: job.id, at: current });
    };
    let scheduler = createCronScheduler({
      stateDir: dir,
      profile: 'test',
      workspace: dir,
      log: silentLog,
      runPrompt,
      sendText: async () => {},
      now: () => current,
    });

    // 首次见到任务：只记录基线，不补跑。
    scheduler.tick();
    await scheduler.idle();
    assert.equal(calls.length, 0);

    // 09:59 → 10:00 触发一次。
    current = localDate(2026, 12, 20, 10, 0).getTime();
    scheduler.tick();
    await scheduler.idle();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].id, 'daily-prompt');
    assert.equal(scheduler.getJobState('daily-prompt').lastStatus, 'ok');

    // 同一分钟再 tick 不重复触发。
    current = localDate(2026, 12, 20, 10, 0).getTime() + 30_000;
    scheduler.tick();
    await scheduler.idle();
    assert.equal(calls.length, 1);

    // 模拟进程重启 + 休眠错过 10:00：新实例在 10:05 启动应补跑一次。
    scheduler = createCronScheduler({
      stateDir: dir,
      profile: 'test',
      workspace: dir,
      log: silentLog,
      runPrompt,
      sendText: async () => {},
      now: () => current,
    });
    current = localDate(2026, 12, 21, 10, 5).getTime();
    scheduler.tick();
    await scheduler.idle();
    assert.equal(calls.length, 2);
    assert.equal(scheduler.getJobState('daily-prompt').lastScheduledAt, localDate(2026, 12, 21, 10, 0).getTime());

    // 停用后到点不跑，但 lastDueAt 被消耗，重新启用不会补跑停用期间的。
    scheduler.setEnabled('daily-prompt', false);
    current = localDate(2026, 12, 22, 10, 5).getTime();
    scheduler.tick();
    await scheduler.idle();
    assert.equal(calls.length, 2);
    assert.equal(scheduler.getJobState('daily-prompt').lastDueAt, localDate(2026, 12, 22, 10, 0).getTime());

    scheduler.setEnabled('daily-prompt', true);
    scheduler.tick();
    await scheduler.idle();
    assert.equal(calls.length, 2);

    // 手动触发不依赖时间，也不改调度基线。
    await scheduler.runNow('daily-prompt');
    assert.equal(calls.length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('调度器：prompt 执行结果非 succeeded 时记录为失败', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-cron-result-'));
  try {
    writeJobs(dir, [
      { id: 'p', schedule: '0 10 * * *', action: 'prompt', chatId: 'oc_1', prompt: 'x' },
    ]);
    let current = localDate(2026, 12, 20, 9, 59).getTime();
    const scheduler = createCronScheduler({
      stateDir: dir,
      profile: 'test',
      workspace: dir,
      log: silentLog,
      now: () => current,
      runPrompt: async () => ({ status: 'failed', error: 'agent 退出码 1' }),
      sendText: async () => {},
    });
    scheduler.tick();
    current = localDate(2026, 12, 20, 10, 0).getTime();
    scheduler.tick();
    await scheduler.idle();
    const st = scheduler.getJobState('p');
    assert.equal(st.lastStatus, 'error');
    assert.ok(st.lastError.includes('agent 退出码 1'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('调度器：exec 任务输出发送、非零退出报错、prompt 抛错报错', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-cron-exec-'));
  try {
    writeJobs(dir, [
      {
        id: 'ok-exec',
        schedule: '0 10 * * *',
        action: 'exec',
        chatId: 'oc_chat1',
        command: "printf 'hello cron'",
      },
      {
        id: 'silent-exec',
        schedule: '0 10 * * *',
        action: 'exec',
        chatId: 'oc_chat1',
        command: 'true',
        notify: 'output',
      },
      {
        id: 'fail-exec',
        schedule: '0 10 * * *',
        action: 'exec',
        chatId: 'oc_chat1',
        command: "echo 'boom' >&2; exit 3",
      },
      {
        id: 'fail-prompt',
        schedule: '0 10 * * *',
        action: 'prompt',
        chatId: 'oc_chat1',
        prompt: 'x',
      },
      {
        id: 'timeout-exec',
        schedule: '0 10 * * *',
        action: 'exec',
        chatId: 'oc_chat1',
        command: 'sleep 5',
        timeoutMinutes: 0.01,
      },
    ]);
    const sent = [];
    let current = localDate(2026, 12, 20, 10, 0).getTime();
    const scheduler = createCronScheduler({
      stateDir: dir,
      profile: 'test',
      workspace: dir,
      log: silentLog,
      maxConcurrent: 10,
      now: () => current,
      runPrompt: async (job) => {
        if (job.id === 'fail-prompt') throw new Error('agent 挂了');
      },
      sendText: async (chatId, markdown) => {
        sent.push({ chatId, markdown });
      },
    });

    // 先建基线再前进到 10:00。
    current = localDate(2026, 12, 20, 9, 59).getTime();
    scheduler.tick();
    current = localDate(2026, 12, 20, 10, 0).getTime();
    scheduler.tick();
    await scheduler.idle();

    assert.equal(scheduler.getJobState('ok-exec').lastStatus, 'ok');
    assert.ok(sent.some((m) => m.chatId === 'oc_chat1' && m.markdown === 'hello cron'));
    assert.equal(scheduler.getJobState('silent-exec').lastStatus, 'ok');
    assert.equal(sent.filter((m) => m.markdown === 'hello cron').length, 1);
    // 无输出的成功任务不发消息。
    assert.ok(!sent.some((m) => /silent-exec/.test(m.markdown)));

    assert.equal(scheduler.getJobState('fail-exec').lastStatus, 'error');
    assert.ok(sent.some((m) => m.markdown.includes('fail-exec') && m.markdown.includes('boom')));
    assert.ok(sent.some((m) => m.markdown.includes('agent 挂了')));
    assert.equal(scheduler.getJobState('timeout-exec').lastStatus, 'error');
    assert.ok(scheduler.getJobState('timeout-exec').lastError.includes('超时'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runCronPrompt：以本人身份复用执行队列、每次新会话、不建 Linear issue', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-cron-prompt-'));
  const streams = [];
  const sends = [];
  const handlers = {};
  const channel = {
    botIdentity: { openId: 'ou_bot', name: '测试 bot' },
    on(h) {
      Object.assign(handlers, h);
      return () => {};
    },
    async getAppInfo() {
      return { ownerId: 'ou_owner' };
    },
    async getChatInfo() {
      return { name: '测试群' };
    },
    async send(to, input, opts) {
      sends.push({ to, input, opts });
      return { messageId: `m${sends.length}` };
    },
    async stream(chatId, input, opts) {
      const ctrl = {
        messageId: `card-${streams.length + 1}`,
        update: async (card) => {
          streams[streams.length - 1].cards.push(card);
        },
      };
      const entry = { chatId, opts, cards: [] };
      streams.push(entry);
      await input.card.producer(ctrl);
      return { messageId: ctrl.messageId };
    },
    async updateCard() {},
  };
  const runs = [];
  const agent = {
    type: 'fake',
    label: 'Fake',
    modelLabel: 'fake-model',
    ownerPermissionLabel: 'workspace-write',
    runTask({ task, sessionId, onEvent }) {
      runs.push({ task, sessionId });
      const sid = `fake-session-${runs.length}`;
      onEvent({ type: 'session', sessionId: sid });
      onEvent({ type: 'text', text: '定时报告完成' });
      const done = Promise.resolve().then(() => {
        onEvent({ type: 'final', sessionId: sid, reason: { kind: 'completed' }, text: '定时报告完成' });
        return { code: 0, signal: null, stderrTail: '' };
      });
      return { pid: null, cmdHint: 'fake', done, stop() {} };
    },
  };
  let linearTouched = false;
  const linear = {
    enabled: true,
    project: { name: '测试项目' },
    createRunHandle() {
      linearTouched = true;
      throw new Error('cron 任务不应该创建 Linear issue');
    },
  };
  const approvals = new ApprovalManager({ channel, getOwnerId: () => 'ou_owner', timeoutMs: 500 });
  const bridge = createBridge({
    config: {
      appId: 'cli_test',
      ownerOpenId: 'ou_owner',
      workspace: dir,
      permissionMode: 'workspace-write',
      guest: { approvalTimeoutMs: 500 },
      attachments: { maxInboundMb: 50, maxOutboundMb: 50, maxTotalMb: 100, maxPerMessage: 10, ttlDays: 7 },
      notify: { groupOnFinish: 'all' },
      relay: { enabled: false },
      timeouts: { idleMinutes: 0, maxTurnMinutes: 0 },
    },
    channel,
    agent,
    store: new SessionStore(join(dir, 'sessions.json')),
    access: new AccessStore(join(dir, 'access.json')),
    approvals,
    guardUrl: 'http://127.0.0.1:1',
    pricing: null,
    activeRuns: null,
    timeouts: { idleMinutes: 0, maxTurnMinutes: 0 },
    profile: 'test',
    stateDir: dir,
    relaySecret: null,
    rootDir: dir,
    linear,
  });
  try {
    await bridge.init();
    await bridge.runCronPrompt({
      chatId: 'oc_target',
      chatType: 'p2p',
      prompt: '生成每日状态报告',
      jobId: 'daily-report',
      jobName: '每日报告',
    });
    assert.equal(runs.length, 1);
    assert.ok(runs[0].task.includes('生成每日状态报告'));
    assert.ok(runs[0].task.includes('定时任务「每日报告」'));
    assert.equal(runs[0].sessionId, undefined);
    assert.equal(streams.length, 1);
    assert.equal(streams[0].chatId, 'oc_target');
    assert.ok(streams[0].cards.some((card) => JSON.stringify(card).includes('定时报告完成')));
    assert.equal(linearTouched, false);

    // 第二次运行：不恢复上次 session。
    await bridge.runCronPrompt({
      chatId: 'oc_target',
      chatType: 'p2p',
      prompt: '再生成一次',
      jobId: 'daily-report',
      jobName: '每日报告',
    });
    assert.equal(runs.length, 2);
    assert.equal(runs[1].sessionId, undefined);
  } finally {
    bridge.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizeCronJob：依赖、错过策略、期望输出字段校验', () => {
  const job = normalizeCronJob({
    id: 'child',
    schedule: '0 10 * * *',
    action: 'prompt',
    chatId: 'oc_1',
    prompt: 'x',
    dependsOn: ['dep1', 'dep2'],
    misfirePolicy: 'withinWindow',
    maxDelayMinutes: 15,
    expectPattern: '^OK',
  });
  assert.deepEqual(job.dependsOn, ['dep1', 'dep2']);
  assert.equal(job.misfirePolicy, 'withinWindow');
  assert.equal(job.maxDelayMinutes, 15);
  assert.equal(job.expectPattern, '^OK');

  const defaults = normalizeCronJob({
    id: 'plain',
    schedule: '0 10 * * *',
    action: 'exec',
    chatId: 'oc_1',
    command: 'true',
  });
  assert.deepEqual(defaults.dependsOn, []);
  assert.equal(defaults.misfirePolicy, 'latest');
  assert.equal(defaults.maxDelayMinutes, 30);
  assert.equal(defaults.expectPattern, undefined);

  assert.throws(
    () => normalizeCronJob({ id: 'self', schedule: '0 10 * * *', action: 'prompt', chatId: 'oc_1', prompt: 'x', dependsOn: 'self' }),
    /不能依赖自身/,
  );
  assert.throws(
    () => normalizeCronJob({ id: 'a', schedule: '0 10 * * *', action: 'prompt', chatId: 'oc_1', prompt: 'x', dependsOn: ['bad id'] }),
    /dependsOn/,
  );
  assert.throws(
    () => normalizeCronJob({ id: 'a', schedule: '0 10 * * *', action: 'prompt', chatId: 'oc_1', prompt: 'x', expectPattern: '[' }),
    /正则非法/,
  );
});

test('调度器：依赖任务同批次先成功后执行，运行中等待', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-cron-dep-ok-'));
  try {
    writeJobs(dir, [
      {
        id: 'child',
        schedule: '0 10 * * *',
        action: 'prompt',
        chatId: 'oc_1',
        prompt: 'child',
        dependsOn: ['dep'],
      },
      {
        id: 'dep',
        schedule: '0 10 * * *',
        action: 'prompt',
        chatId: 'oc_1',
        prompt: 'dep',
      },
    ]);
    let current = localDate(2026, 12, 20, 9, 59).getTime();
    const calls = [];
    let releaseDep;
    const depGate = new Promise((resolve) => {
      releaseDep = resolve;
    });
    const scheduler = createCronScheduler({
      stateDir: dir,
      profile: 'test',
      workspace: dir,
      log: silentLog,
      now: () => current,
      runPrompt: async (job) => {
        calls.push(job.id);
        if (job.id === 'dep') {
          await depGate;
          return { status: 'succeeded', output: 'dep ok' };
        }
        return { status: 'succeeded', output: 'child ok' };
      },
      sendText: async () => {},
    });

    scheduler.tick();
    await scheduler.idle();
    current = localDate(2026, 12, 20, 10, 0).getTime();
    scheduler.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(calls, ['dep']);

    // 依赖运行中：再 tick 仍然等待，子任务不执行。
    current = localDate(2026, 12, 20, 10, 0, 20).getTime();
    scheduler.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(calls, ['dep']);

    releaseDep();
    await scheduler.idle();
    current = localDate(2026, 12, 20, 10, 0, 40).getTime();
    scheduler.tick();
    await scheduler.idle();
    assert.deepEqual(calls, ['dep', 'child']);
    assert.equal(scheduler.getJobState('child').lastStatus, 'ok');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('调度器：依赖任务失败时子任务阻塞、记录错误并通知', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-cron-dep-fail-'));
  try {
    writeJobs(dir, [
      {
        id: 'child',
        schedule: '0 10 * * *',
        action: 'prompt',
        chatId: 'oc_1',
        prompt: 'child',
        dependsOn: ['dep'],
      },
      {
        id: 'dep',
        schedule: '0 10 * * *',
        action: 'prompt',
        chatId: 'oc_1',
        prompt: 'dep',
      },
    ]);
    let current = localDate(2026, 12, 20, 9, 59).getTime();
    const calls = [];
    const sent = [];
    const scheduler = createCronScheduler({
      stateDir: dir,
      profile: 'test',
      workspace: dir,
      log: silentLog,
      now: () => current,
      runPrompt: async (job) => {
        calls.push(job.id);
        if (job.id === 'dep') throw new Error('dep failed');
        return { status: 'succeeded', output: 'child ok' };
      },
      sendText: async (_chatId, markdown) => {
        sent.push(markdown);
      },
    });

    scheduler.tick();
    await scheduler.idle();
    current = localDate(2026, 12, 20, 10, 0).getTime();
    scheduler.tick();
    await scheduler.idle();
    current = localDate(2026, 12, 20, 10, 0, 20).getTime();
    scheduler.tick();
    await scheduler.idle();

    assert.deepEqual(calls, ['dep']);
    const st = scheduler.getJobState('child');
    assert.equal(st.lastStatus, 'error');
    assert.ok(st.lastError.includes('依赖任务 dep'));
    assert.ok(sent.some((text) => text.includes('child') && text.includes('依赖任务 dep')));
    const childHistory = scheduler.getHistory('child');
    assert.equal(childHistory.at(-1).status, 'blocked');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('调度器：错过触发策略 latest / skip / withinWindow', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-cron-misfire-'));
  try {
    writeJobs(dir, [
      { id: 'latest', schedule: '0 10 * * *', action: 'prompt', chatId: 'oc_1', prompt: 'x' },
      { id: 'skip', schedule: '0 10 * * *', action: 'prompt', chatId: 'oc_1', prompt: 'x', misfirePolicy: 'skip' },
      {
        id: 'window5',
        schedule: '0 10 * * *',
        action: 'prompt',
        chatId: 'oc_1',
        prompt: 'x',
        misfirePolicy: 'withinWindow',
        maxDelayMinutes: 5,
      },
      {
        id: 'window10',
        schedule: '0 10 * * *',
        action: 'prompt',
        chatId: 'oc_1',
        prompt: 'x',
        misfirePolicy: 'withinWindow',
        maxDelayMinutes: 10,
      },
    ]);
    let current = localDate(2026, 12, 20, 9, 59).getTime();
    const calls = [];
    const scheduler = createCronScheduler({
      stateDir: dir,
      profile: 'test',
      workspace: dir,
      log: silentLog,
      now: () => current,
      runPrompt: async (job) => {
        calls.push(job.id);
        return { status: 'succeeded', output: 'ok' };
      },
      sendText: async () => {},
    });
    scheduler.tick();
    await scheduler.idle();
    current = localDate(2026, 12, 20, 10, 6).getTime();
    scheduler.tick();
    await scheduler.idle();

    assert.deepEqual(calls.sort(), ['latest', 'window10']);
    assert.equal(scheduler.getJobState('skip').lastStatus, undefined);
    assert.ok(scheduler.getJobState('skip').lastSkippedAt);
    assert.equal(scheduler.getHistory('skip').at(-1).status, 'skipped');
    assert.equal(scheduler.getHistory('window5').at(-1).status, 'skipped');
    assert.equal(scheduler.getJobState('window10').lastStatus, 'ok');

    // 历史落盘：新调度器可以读回。
    const reloaded = createCronScheduler({
      stateDir: dir,
      profile: 'test',
      workspace: dir,
      log: silentLog,
      now: () => current,
      runPrompt: async () => ({ status: 'succeeded', output: 'ok' }),
      sendText: async () => {},
    });
    assert.equal(reloaded.getHistory('skip').at(-1).status, 'skipped');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('调度器：手动触发与自动触发共用并发上限和去重', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-cron-concurrency-'));
  try {
    writeJobs(dir, [
      { id: 'a', schedule: '0 10 * * *', action: 'prompt', chatId: 'oc_1', prompt: 'x' },
      { id: 'b', schedule: '0 10 * * *', action: 'prompt', chatId: 'oc_1', prompt: 'y' },
    ]);
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const scheduler = createCronScheduler({
      stateDir: dir,
      profile: 'test',
      workspace: dir,
      log: silentLog,
      maxConcurrent: 1,
      runPrompt: async () => {
        await gate;
        return { status: 'succeeded', output: 'ok' };
      },
      sendText: async () => {},
    });
    const running = scheduler.runNow('a');
    assert.throws(() => scheduler.runNow('a'), /正在运行/);
    assert.throws(() => scheduler.runNow('b'), /并发已满/);
    release();
    await running;
    await scheduler.idle();
    assert.equal(scheduler.getJobState('a').lastStatus, 'ok');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('调度器：启动恢复将中断的 running 任务标记失败且不自动重跑', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-cron-recover-'));
  try {
    writeJobs(dir, [
      { id: 'interrupted', schedule: '0 10 * * *', action: 'prompt', chatId: 'oc_1', prompt: 'x' },
    ]);
    const due = localDate(2026, 12, 20, 10, 0).getTime();
    writeFileSync(
      join(dir, 'cron-state.json'),
      JSON.stringify({
        version: 1,
        jobs: {
          interrupted: {
            lastStatus: 'running',
            lastRunAt: due,
            lastScheduledAt: due,
            lastDueAt: due,
          },
        },
      }),
    );
    let current = localDate(2026, 12, 20, 10, 5).getTime();
    const calls = [];
    const scheduler = createCronScheduler({
      stateDir: dir,
      profile: 'test',
      workspace: dir,
      log: silentLog,
      now: () => current,
      runPrompt: async (job) => {
        calls.push(job.id);
        return { status: 'succeeded', output: 'ok' };
      },
      sendText: async () => {},
    });
    const st = scheduler.getJobState('interrupted');
    assert.equal(st.lastStatus, 'error');
    assert.ok(st.lastError.includes('进程重启'));
    assert.equal(scheduler.getHistory('interrupted').at(-1).status, 'interrupted');

    scheduler.tick();
    await scheduler.idle();
    assert.deepEqual(calls, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('调度器：prompt expectPattern 校验输出', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-cron-expect-'));
  try {
    writeJobs(dir, [
      {
        id: 'good',
        schedule: '0 10 * * *',
        action: 'prompt',
        chatId: 'oc_1',
        prompt: 'x',
        expectPattern: '^OK',
      },
      {
        id: 'bad',
        schedule: '0 10 * * *',
        action: 'prompt',
        chatId: 'oc_1',
        prompt: 'y',
        expectPattern: '^OK',
      },
    ]);
    let current = localDate(2026, 12, 20, 9, 59).getTime();
    const scheduler = createCronScheduler({
      stateDir: dir,
      profile: 'test',
      workspace: dir,
      log: silentLog,
      now: () => current,
      runPrompt: async (job) => ({
        status: 'succeeded',
        output: job.id === 'good' ? 'OK 完成了' : 'NOT_OK',
      }),
      sendText: async () => {},
    });
    scheduler.tick();
    await scheduler.idle();
    current = localDate(2026, 12, 20, 10, 0).getTime();
    scheduler.tick();
    await scheduler.idle();
    assert.equal(scheduler.getJobState('good').lastStatus, 'ok');
    const bad = scheduler.getJobState('bad');
    assert.equal(bad.lastStatus, 'error');
    assert.ok(bad.lastError.includes('不符合期望'));
    assert.equal(scheduler.getHistory('bad').at(-1).status, 'error');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('exec 超时会杀掉整个进程组', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-cron-group-kill-'));
  try {
    writeJobs(dir, [
      {
        id: 'hang',
        schedule: '0 10 * * *',
        action: 'exec',
        chatId: 'oc_1',
        cwd: dir,
        command: 'sleep 5 & echo $! > child.pid; wait',
        timeoutMinutes: 0.01,
      },
    ]);
    const scheduler = createCronScheduler({
      stateDir: dir,
      profile: 'test',
      workspace: dir,
      log: silentLog,
      runPrompt: async () => ({ status: 'succeeded' }),
      sendText: async () => {},
    });
    const started = Date.now();
    await scheduler.runNow('hang');
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 3000, `应快速超时退出，实际 ${elapsed}ms`);
    assert.ok(scheduler.getJobState('hang').lastError.includes('超时'));
    const childPid = Number(readFileSync(join(dir, 'child.pid'), 'utf8').trim());
    assert.ok(childPid > 0);
    let alive = true;
    for (let i = 0; i < 20; i += 1) {
      try {
        process.kill(childPid, 0);
        await new Promise((resolve) => setTimeout(resolve, 50));
      } catch {
        alive = false;
        break;
      }
    }
    assert.equal(alive, false, '子进程应随进程组一起结束');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
