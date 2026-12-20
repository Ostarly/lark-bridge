import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SessionStore } from '../src/sessions.js';
import { buildTaskResult, statusFromTerminal } from '../src/tasks/result.js';
import { buildInvocation, createTaskRunner } from '../src/tasks/runner.js';

test('任务结果：终态映射与通知失败不改变任务状态', () => {
  assert.equal(statusFromTerminal('done'), 'succeeded');
  assert.equal(statusFromTerminal('error'), 'failed');
  assert.equal(statusFromTerminal('timeout'), 'timed_out');
  assert.equal(statusFromTerminal('interrupted'), 'cancelled');
  assert.equal(statusFromTerminal(null), 'failed');

  const ok = buildTaskResult({
    state: {
      terminal: 'done',
      startedAt: 1000,
      finishedAt: 4000,
      finalText: '完成',
      error: null,
    },
    taskId: 't1',
    source: 'cron',
    notificationErrors: ['通知失败'],
  });
  assert.equal(ok.status, 'succeeded');
  assert.equal(ok.durationMs, 3000);
  assert.equal(ok.output, '完成');
  assert.deepEqual(ok.notificationErrors, ['通知失败']);

  const failed = buildTaskResult({
    state: {
      terminal: 'error',
      startedAt: 1000,
      finishedAt: 2000,
      error: '退出码 1',
    },
    taskId: 't2',
  });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, '退出码 1');

  const timeout = buildTaskResult({
    state: { terminal: 'timeout', startedAt: 0, finishedAt: 10, timeoutKind: 'maxTurn' },
    taskId: 't3',
  });
  assert.equal(timeout.status, 'timed_out');
  assert.equal(timeout.timeoutKind, 'maxTurn');
});

test('任务执行器：不依赖卡片运行 agent、转发事件并持久化 session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-tasks-'));
  try {
    const store = new SessionStore(join(dir, 'sessions.json'));
    const events = [];
    const calls = [];
    const runtime = {
      type: 'fake',
      cmdHint: 'fake-cmd',
      runTask(args) {
        calls.push(args);
        args.onEvent({ type: 'session', sessionId: 'sess-1' });
        args.onEvent({ type: 'text', text: 'hello' });
        return {
          pid: 123,
          stop() {},
          done: Promise.resolve().then(() => {
            args.onEvent({ type: 'final', sessionId: 'sess-1', reason: { kind: 'completed' }, text: 'hello' });
            return { code: 0, signal: null, stderrTail: '' };
          }),
        };
      },
    };
    const runner = createTaskRunner({
      runtime,
      store,
      log: { info() {}, warn() {}, error() {}, debug() {} },
    });
    const run = runner.startTask({
      ctx: { scope: 'oc_test', chatId: 'oc_test' },
      cwd: dir,
      sessionId: undefined,
      role: 'owner',
      model: 'm1',
      permissionMode: 'workspace-write',
      approvalPolicy: undefined,
      guardUrl: 'http://127.0.0.1:1',
      token: 'tok',
      profile: 'test',
      task: 'do something',
      onEvent: (evt) => events.push(evt),
    });
    const exit = await run.done;
    assert.equal(exit.code, 0);
    assert.equal(run.pid, 123);
    assert.equal(events.length, 3);
    assert.equal(store.get('oc_test').sessionId, 'sess-1');
    assert.equal(calls[0].task, 'do something');
    assert.equal(calls[0].guard.url, 'http://127.0.0.1:1');
    assert.equal(calls[0].runEnv.LARK_BRIDGE_RUN_TOKEN, 'tok');

    const inv = buildInvocation({
      runtime,
      ctx: {},
      cwd: dir,
      agentCwd: join(dir, 'guest'),
      sessionId: 's',
      role: 'guest',
      model: undefined,
      permissionMode: 'read-only',
      approvalPolicy: 'never',
      guardUrl: 'http://x',
      token: 't',
      profile: 'p',
      task: 'x',
    });
    assert.equal(inv.cwd, join(dir, 'guest'));
    assert.equal(inv.approvalPolicy, 'never');
    assert.equal(inv.runEnv.LARK_BRIDGE_PROFILE, 'p');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
