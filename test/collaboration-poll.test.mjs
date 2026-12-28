import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as flush, setTimeout as wait } from 'node:timers/promises';
import { createPoller, createWakeSignal } from '../src/collaboration/poll.js';

test('空闲扫描退避到 8 倍，合并唤醒，忙碌后恢复原间隔，停止后不再扫描', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let scans = 0, busy = false;
  const poll = createPoller(100, () => { scans++; return busy; }, assert.fail);
  poll.start(); await flush();
  for (const [i, ms] of [200, 400, 800, 800].entries()) {
    t.mock.timers.tick(ms - 1); await flush(); assert.equal(scans, i + 1);
    t.mock.timers.tick(1); await flush(); assert.equal(scans, i + 2);
  }
  busy = true;
  poll.wake(); poll.wake(); t.mock.timers.tick(1); await flush(); assert.equal(scans, 6);
  t.mock.timers.tick(100); await flush(); assert.equal(scans, 7);
  await poll.stop(); poll.wake(); t.mock.timers.tick(1000); await flush(); assert.equal(scans, 7);
});

test('扫描结束前收到多次唤醒，下一轮立即补查一次', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = Promise.withResolvers();
  let scans = 0;
  const poll = createPoller(100, async () => { scans++; await gate.promise; }, assert.fail);
  poll.start(); await flush();
  poll.wake(); poll.wake();
  gate.resolve(); await flush();
  t.mock.timers.tick(1); await flush();
  assert.equal(scans, 2);
  await poll.stop();
});

test('同库实例收到唤醒，其他数据库不受影响', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-wake-'));
  const path = join(dir, 'shared.db');
  let seen = 0, other = 0;
  const signals = [createWakeSignal(path, () => {}), createWakeSignal(path, () => seen++),
    createWakeSignal(join(dir, 'other.db'), () => other++)];
  t.after(() => { for (const signal of signals) signal.stop(); rmSync(dir, { recursive: true, force: true }); });
  for (const signal of signals) signal.start();
  await wait(20);
  signals[0].notify();
  for (let i = 0; i < 100 && !seen; i++) await wait(20);
  assert.ok(seen > 0);
  assert.equal(other, 0);
});

test('独立 Node 进程写入唤醒信号，父进程在轮询前收到通知', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-process-wake-'));
  const path = join(dir, 'shared.db');
  let seen = false;
  const receiver = createWakeSignal(path, () => { seen = true; });
  t.after(() => { receiver.stop(); rmSync(dir, { recursive: true, force: true }); });
  receiver.start();
  const moduleUrl = new URL('../src/collaboration/poll.js', import.meta.url);
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    const { createWakeSignal } = await import(process.argv[1]);
    const sender = createWakeSignal(process.argv[2], () => {});
    sender.start(); sender.notify(); sender.stop();
  `, moduleUrl.href, path]);
  for (let i = 0; i < 100 && !seen; i++) await wait(20);
  assert.equal(seen, true);
});
