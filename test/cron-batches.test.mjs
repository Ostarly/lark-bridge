import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createCronScheduler, runExecJob } from '../src/cron.js';

const log = { info() {}, warn() {}, error() {} };
const base = new Date(2026, 11, 20, 9, 59).getTime();
const job = (id, dependsOn, extra = {}) => ({
  id, dependsOn, schedule: '0 10 * * *', action: 'prompt', prompt: id, chatId: 'oc_test', ...extra,
});

function fixture(t, jobs, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lb-batch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'cron-jobs.json'), JSON.stringify({ version: 1, jobs }));
  let clock = base;
  const calls = [];
  const start = () => createCronScheduler({
    stateDir: dir, workspace: dir, now: () => clock, log,
    runPrompt: async ({ id }) => { calls.push(id); return { status: 'succeeded' }; },
    sendText: async () => {}, ...options,
  });
  let scheduler = start();
  scheduler.tick();
  return {
    dir, calls,
    get cron() { return scheduler; },
    restart() { scheduler.stop(); scheduler = start(); },
    async tick(minutes) {
      clock = base + minutes * 60_000;
      scheduler.tick();
      await scheduler.idle();
    },
  };
}

const pair = [job('panel', 'sheet'), job('sheet')];

test('等待依赖时手动触发被拒，自动执行仅一次', async (t) => {
  const f = fixture(t, pair);
  await f.tick(1);
  assert.throws(() => f.cron.runNow('panel'), /等待|排队/);
  await f.tick(1.5);
  assert.deepEqual(f.calls, ['sheet', 'panel']);
});

test('重启恢复未开始的等待批次，已完成的批次不重复', async (t) => {
  const f = fixture(t, pair);
  await f.tick(1);
  f.restart();
  await f.tick(1.5);
  f.restart();
  await f.tick(2);
  assert.deepEqual(f.calls, ['sheet', 'panel']);
  assert.equal(f.cron.getHistory('panel')[0].scheduledAt, base + 60_000);
});

test('三级依赖逐层等待，不能把等待中的中间任务当作失败', async (t) => {
  const f = fixture(t, [job('A'), job('B', 'A'), job('C', 'B')]);
  for (const at of [1, 1.5, 2]) await f.tick(at);
  assert.deepEqual(f.calls, ['A', 'B', 'C']);
});

test('依赖环不能无限等待', async (t) => {
  const f = fixture(t, [job('A', 'B'), job('B', 'A')]);
  await f.tick(1);
  await f.tick(2);
  assert.equal(f.cron.getHistory('A').at(-1).status, 'blocked');
  assert.equal(f.cron.getHistory('B').at(-1).status, 'blocked');
  assert.deepEqual(f.calls, []);
});

test('等待超过窗口，不能在依赖完成后执行过期任务', async (t) => {
  const f = fixture(t, [job('panel', 'sheet', { misfirePolicy: 'withinWindow', maxDelayMinutes: 5 }), job('sheet')]);
  await f.tick(1);
  await f.tick(7);
  assert.deepEqual(f.calls, ['sheet']);
  assert.equal(f.cron.getHistory('panel').at(-1).status, 'skipped');
});

for (const manual of [true, false]) {
  test(`不能用${manual ? '手动' : '次日'}成功代替当批次失败`, async (t) => {
    let count = 0;
    const f = fixture(t, [job('sheet'), job('panel', 'sheet', { schedule: '10 10 * * *' })], {
      runPrompt: async () => ({ status: ++count === 1 ? 'failed' : 'succeeded' }),
    });
    await f.tick(1);
    if (manual) await f.cron.runNow('sheet');
    await f.tick(manual ? 11 : 1441);
    await f.tick(manual ? 12 : 1442);
    assert.equal(f.cron.getHistory('panel').at(-1).status, 'blocked');
    assert.equal(count, 2);
  });
}

test('exec 超时：父进程先退出，忽略 TERM 且关闭输出的子进程仍被回收', async (t) => {
  const { dir } = fixture(t, []);
  const started = Date.now();
  await assert.rejects(runExecJob({
    id: 'local', timeoutMinutes: 0.01,
    command: `(trap '' TERM; exec /bin/sleep 8) </dev/null >/dev/null 2>&1 & printf '%s' $! > child.pid; wait`,
  }, { workspace: dir, profile: 'test' }), /超时/);
  const pid = Number(readFileSync(join(dir, 'child.pid'), 'utf8'));
  assert.ok(pid > 1);
  await wait(Math.max(0, started + 3200 - Date.now()));
  assert.ok(Date.now() - started < 6000);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('exec 通知失败不改变成功状态，不阻塞下游，历史保留通知错误', async (t) => {
  const f = fixture(t, [job('exec', undefined, { action: 'exec', command: 'printf ok' }), job('child', 'exec')], {
    sendText: async () => { throw Error('mock delivery failed'); },
  });
  await f.tick(1);
  await f.tick(1.5);
  assert.equal(f.cron.getJobState('exec').lastStatus, 'ok');
  assert.equal(f.cron.getHistory('exec')[0].notificationErrors.length, 1);
  assert.deepEqual(f.calls, ['child']);
});

const twiceDaily = [
  job('panel', 'sheet', { schedule: '10 10,20 * * *' }),
  job('sheet', undefined, { schedule: '0 10,20 * * *' }),
];

test('latest 跨批次重启：跳过上午等待项，晚上新批次接管等待，且只执行一次', async (t) => {
  const f = fixture(t, twiceDaily);
  await f.tick(11);
  assert.equal(f.cron.getJobState('panel').pendingDueAt, base + 11 * 60000);
  f.restart();
  await f.tick(611);
  assert.deepEqual(f.calls, ['sheet', 'sheet']);
  assert.equal(f.cron.getJobState('panel').pendingDueAt, base + 611 * 60000);
  f.restart();
  await f.tick(611.5);
  await f.tick(612);
  assert.deepEqual(f.calls, ['sheet', 'sheet', 'panel']);
  assert.deepEqual(f.cron.getHistory('panel').map((h) => [h.status, h.scheduledAt]), [
    ['skipped', base + 11 * 60000], ['ok', base + 611 * 60000],
  ]);
});

for (const reload of ['热加载', '重启']) {
  test(`${reload}改计划：失效等待项不执行，新时刻仍能运行`, async (t) => {
    const f = fixture(t, twiceDaily);
    await f.tick(11);
    const jobs = [{ ...twiceDaily[0], schedule: '45 10,20 * * *' }, twiceDaily[1]];
    writeFileSync(join(f.dir, 'cron-jobs.json'), JSON.stringify({ version: 1, jobs }, null, 2));
    if (reload === '重启') f.restart();
    await f.tick(11.5);
    assert.deepEqual(f.calls, ['sheet']);
    assert.equal(f.cron.getJobState('panel').pendingDueAt, undefined);
    assert.equal(f.cron.getHistory('panel')[0].status, 'skipped');
    assert.match(f.cron.getHistory('panel')[0].error, /计划/);
    await f.tick(46);
    assert.deepEqual(f.calls, ['sheet', 'panel']);
  });
}

test('并发等待过久：超出七天回看范围的旧批次不执行', async (t) => {
  const f = fixture(t, [job('a'), job('monthly', undefined, { schedule: '0 10 20 * *' })], { maxConcurrent: 1 });
  await f.tick(1);
  await f.tick(8 * 1440 + 1);
  await f.tick(8 * 1440 + 2);
  assert.deepEqual(f.calls, ['a', 'a']);
  assert.equal(f.cron.getHistory('monthly')[0].status, 'skipped');
});
