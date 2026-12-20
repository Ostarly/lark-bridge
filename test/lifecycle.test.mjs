import assert from 'node:assert/strict';
import test from 'node:test';
import { createCardSession } from '../src/card-session.js';
import { createTaskQueueManager } from '../src/tasks/queue.js';

const silentLog = { info() {}, warn() {}, error() {}, debug() {} };

test('卡片会话：终态只更新一次，结束后忽略迟到更新，关闭后忽略更新', async () => {
  const updates = [];
  const channel = {
    async stream(chatId, input) {
      const ctrl = {
        messageId: 'card-1',
        update: async (card) => {
          updates.push(card);
        },
      };
      await input.card.producer(ctrl);
    },
  };
  const session = createCardSession({
    channel,
    chatId: 'oc_1',
    sendOpts: {},
    log: silentLog,
    onMessage: () => {},
  });
  await session.run({ n: 0 }, async ({ update, finish }) => {
    update({ n: 1 });
    await finish({ n: 2 });
    await finish({ n: 3 });
    update({ n: 4 });
    assert.equal(session.isTerminal, true);
  });
  session.close();
  session.update({ n: 5 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(updates, [{ n: 1 }, { n: 2 }]);
  assert.equal(session.errors.length, 0);
});

test('卡片会话：更新失败不抛出并记录错误', async () => {
  const channel = {
    async stream(chatId, input) {
      await input.card.producer({
        messageId: 'card-2',
        update: async () => {
          throw new Error('card down');
        },
      });
    },
  };
  const session = createCardSession({
    channel,
    chatId: 'oc_1',
    sendOpts: {},
    log: silentLog,
  });
  await session.run({ n: 0 }, async ({ update, finish }) => {
    update({ n: 1 });
    const ok = await finish({ n: 2 });
    assert.equal(ok, false);
  });
  assert.ok(session.errors.some((msg) => msg.includes('card down')));
  assert.equal(session.isTerminal, true);
});

test('任务队列：同 scope 串行、不同 scope 并行，结果回调与取消行为正确', async () => {
  const release = [];
  const started = [];
  let active = 0;
  let maxActive = 0;

  const queues = createTaskQueueManager({
    log: silentLog,
    isClosed: () => false,
    prepare: async () => {},
    run: async (ctx) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      started.push(ctx.id);
      await new Promise((resolve) => release.push(resolve));
      active -= 1;
      return { taskId: ctx.id, status: 'succeeded' };
    },
  });

  const done = [];
  const makeCtx = (scope, id) => ({
    scope,
    id,
    onTaskDone: (result) => done.push({ id, result }),
    onTaskReject: (err) => done.push({ id, error: err.message }),
  });

  queues.enqueue(makeCtx('s1', 'a'));
  queues.enqueue(makeCtx('s1', 'b'));
  queues.enqueue(makeCtx('s2', 'c'));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(started, ['a', 'c']);
  assert.equal(maxActive, 2);

  // 清空 s1 排队消息后只释放正在运行的 a。
  queues.clearQueue(queues.get('s1'));
  release[0]();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(started, ['a', 'c']);
  release[1]();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(done.map((item) => item.id).sort(), ['a', 'c']);
  assert.equal(done.every((item) => item.result?.status === 'succeeded'), true);
});

test('任务队列：准备失败或未入队时通知失败，取消的准备直接跳过', async () => {
  const queueOrder = [];
  const queues = createTaskQueueManager({
    log: silentLog,
    isClosed: () => false,
    prepare: async (ctx) => {
      queueOrder.push(`start:${ctx.id}`);
      if (ctx.failPrepare) throw new Error('prepare boom');
      if (ctx.cancelRequested) return;
      if (ctx.neverEnqueue) return;
      queues.enqueue(ctx);
    },
    run: async (ctx) => ({ taskId: ctx.id, status: 'succeeded' }),
  });

  const rejected = [];
  const done = [];
  const mk = (id, extra = {}) => ({
    scope: 's1',
    id,
    onTaskReject: (err) => rejected.push(`${id}:${err.message}`),
    onTaskDone: (res) => done.push(`${id}:${res.status}`),
    ...extra,
  });

  queues.schedulePreparation('s1', mk('p1'));
  queues.schedulePreparation('s1', mk('p2', { failPrepare: true }));
  queues.schedulePreparation('s1', mk('p3', { neverEnqueue: true }));
  const p4 = mk('p4');
  queues.schedulePreparation('s1', p4);
  p4.cancelRequested = true;
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.deepEqual(queueOrder, ['start:p1', 'start:p2', 'start:p3']);
  assert.deepEqual(done, ['p1:succeeded']);
  assert.equal(rejected.some((x) => x.startsWith('p2:prepare boom')), true);
  assert.equal(rejected.some((x) => x.startsWith('p3:任务未进入执行队列')), true);
  assert.equal(rejected.some((x) => x.startsWith('p4:')), true);
});

test('准备异常和执行异常只能分别结算一次', async () => {
  const calls = [];
  const q = createTaskQueueManager({ log: silentLog, isClosed: () => false,
    prepare() { throw Error('prep'); }, run() { throw Error('run'); } });
  const ctx = () => ({ scope: 's', onTaskReject: (e) => calls.push(e.message), onTaskDone: () => calls.push('done') });
  q.schedulePreparation('s', ctx());
  await q.get('s').prepChain;
  q.enqueue(ctx());
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['prep', 'run']);
});

test('停止会话时，排队中和准备中的任务均只取消一次', async () => {
  const calls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const q = createTaskQueueManager({ log: silentLog, isClosed: () => false,
    prepare: async (ctx) => { await gate; q.enqueue(ctx); }, run: async (ctx) => { calls.push(ctx.id); await gate; } });
  const ctx = (id) => ({ scope: 's', id, onTaskReject: () => calls.push(`cancel:${id}`) });
  q.enqueue(ctx('active'));
  q.enqueue(ctx('queued'));
  q.schedulePreparation('s', ctx('prep'));
  await Promise.resolve();
  q.cancelPending(q.get('s'));
  assert.deepEqual(calls, ['active', 'cancel:queued', 'cancel:prep']);
  release();
  await q.get('s').prepChain;
  assert.deepEqual(calls, ['active', 'cancel:queued', 'cancel:prep']);
});
