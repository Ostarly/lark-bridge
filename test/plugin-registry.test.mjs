import test from 'node:test';
import assert from 'node:assert/strict';
import { createPluginRegistry } from '../src/plugins/registry.js';

const silentLog = { warn() {}, error() {}, info() {} };
const directRun = Object.freeze({
  source: 'user',
  chatType: 'group',
  chatId: 'oc_group_1',
  senderId: 'ou_owner_1',
  messageId: 'om_1',
  role: 'owner',
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('正常可用：仅可信直接群用户可下发与调用，插件筛选且 args 不能伪造身份', async () => {
  let loadCount = 0;
  const seenRuns = [];
  const seenArgs = [];
  const registry = createPluginRegistry({
    log: silentLog,
    entries: [
      {
        id: 'demo',
        enabled: true,
        load: async () => {
          loadCount += 1;
          return {
            toolsForRun(run) {
              return run.senderId === 'ou_owner_1' ? [{ name: 'task_tool', description: 'demo' }] : [];
            },
            handleTool(run, tool, args) {
              seenRuns.push(run);
              seenArgs.push(args);
              return { tool, chatId: run.chatId, senderId: run.senderId, args };
            },
          };
        },
      },
    ],
  });

  await Promise.all([registry.start(), registry.start()]);
  assert.equal(loadCount, 1);
  assert.deepEqual(registry.toolsForRun(directRun), [{ name: 'task_tool', description: 'demo' }]);

  const forged = {
    source: 'relay',
    chatType: 'p2p',
    chatId: 'oc_forged',
    senderId: 'ou_forged',
    messageId: 'om_forged',
  };
  const result = await registry.handleTool(directRun, 'task_tool', forged);
  assert.equal(result.chatId, 'oc_group_1');
  assert.equal(result.senderId, 'ou_owner_1');
  assert.equal(seenRuns[0], directRun);
  assert.equal(seenArgs[0], forged);

  for (const bad of [
    null,
    { ...directRun, source: 'relay' },
    { ...directRun, source: 'cron' },
    { ...directRun, chatType: 'p2p' },
    { ...directRun, chatId: '' },
    { ...directRun, senderId: '' },
    { ...directRun, messageId: '' },
  ]) {
    assert.deepEqual(registry.toolsForRun(bad), []);
    await assert.rejects(
      registry.handleTool(bad, 'task_tool', forged),
      (err) => err?.code === 'untrusted_run',
    );
  }
  assert.equal(seenRuns.length, 1);
});

test('禁用不加载；初始化/启动/工具筛选异常隔离且部分失败', async () => {
  let disabledLoads = 0;
  let goodLoads = 0;
  const errors = [];
  const log = { info() {}, warn() {}, error() { errors.push(arguments[0]); } };
  const registry = createPluginRegistry({
    log,
    entries: [
      {
        id: 'disabled',
        enabled: false,
        load: async () => {
          disabledLoads += 1;
          return { toolsForRun: () => [{ name: 'disabled_tool' }], handleTool: () => 'no' };
        },
      },
      { id: 'load-fail', enabled: true, load: async () => { throw new Error('load boom'); } },
      {
        id: 'start-fail',
        enabled: true,
        load: async () => ({
          start: async () => { throw new Error('start boom'); },
          toolsForRun: () => [{ name: 'bad_start_tool' }],
          handleTool: () => 'bad',
        }),
      },
      {
        id: 'tools-throw',
        enabled: true,
        load: async () => ({
          toolsForRun() { throw new Error('tools boom'); },
          handleTool: () => 'bad',
        }),
      },
      {
        id: 'good',
        enabled: true,
        load: async () => {
          goodLoads += 1;
          return {
            start: async () => {},
            toolsForRun: () => [{ name: 'good_tool' }],
            handleTool: (run, tool) => `good:${tool}:${run.chatId}`,
          };
        },
      },
    ],
  });

  await registry.start();
  assert.equal(disabledLoads, 0);
  assert.equal(goodLoads, 1);
  assert.deepEqual(registry.toolsForRun(directRun), [{ name: 'good_tool' }]);
  assert.equal(await registry.handleTool(directRun, 'good_tool', {}), 'good:good_tool:oc_group_1');
  await assert.rejects(registry.handleTool(directRun, 'disabled_tool', {}), (e) => e.code === 'unknown_tool');
  await assert.rejects(registry.handleTool(directRun, 'bad_start_tool', {}), (e) => e.code === 'unknown_tool');
  assert.ok(errors.length >= 3);
  await registry.start();
  assert.equal(goodLoads, 1);
});

test('插件自身筛选变化后在调用时重新核准，旧工具不可再调用', async () => {
  let allowed = true;
  let handleCalls = 0;
  const registry = createPluginRegistry({
    log: silentLog,
    entries: [
      {
        id: 'dynamic',
        enabled: true,
        load: async () => ({
          toolsForRun: () => (allowed ? [{ name: 'dynamic_tool' }] : []),
          handleTool: () => {
            handleCalls += 1;
            return 'ok';
          },
        }),
      },
    ],
  });
  await registry.start();
  assert.deepEqual(registry.toolsForRun(directRun), [{ name: 'dynamic_tool' }]);
  assert.equal(await registry.handleTool(directRun, 'dynamic_tool', {}), 'ok');
  assert.equal(handleCalls, 1);

  allowed = false;
  assert.deepEqual(registry.toolsForRun(directRun), []);
  await assert.rejects(registry.handleTool(directRun, 'dynamic_tool', {}), (e) => e.code === 'unknown_tool');
  assert.equal(handleCalls, 1);
});

test('停用顺序：立即拒新调用，再 abort、清理；重复 stop 幂等，旧调用拒绝', async () => {
  const events = [];
  let registry;
  let loadCount = 0;
  const plugin = {
    toolsForRun: () => [{ name: 'task_tool' }],
    handleTool: () => ({ ok: true }),
    async abort() {
      events.push('abort');
      assert.deepEqual(registry.toolsForRun(directRun), []);
      await assert.rejects(
        registry.handleTool(directRun, 'task_tool', {}),
        (err) => err?.code === 'plugin_unavailable',
      );
    },
    async stop() {
      events.push('stop');
    },
  };
  registry = createPluginRegistry({
    log: silentLog,
    entries: [{ id: 'task', enabled: true, load: async () => { loadCount += 1; return plugin; } }],
  });
  await Promise.all([registry.start(), registry.start()]);
  assert.equal(loadCount, 1);

  const stopping = registry.stop();
  assert.deepEqual(registry.toolsForRun(directRun), []);
  await assert.rejects(
    registry.handleTool(directRun, 'task_tool', {}),
    (err) => err?.code === 'plugin_unavailable',
  );
  await stopping;
  assert.deepEqual(events, ['abort', 'stop']);
  await registry.stop();
  assert.deepEqual(events, ['abort', 'stop']);
  await assert.rejects(
    registry.handleTool(directRun, 'task_tool', {}),
    (err) => err?.code === 'plugin_unavailable',
  );
  await registry.start();
  assert.equal(loadCount, 1);
});

test('同名工具跨插件冲突不错误路由；单插件 handler 异常不影响其他插件', async () => {
  const routed = [];
  const registry = createPluginRegistry({
    log: silentLog,
    entries: [
      {
        id: 'a',
        enabled: true,
        load: async () => ({
          toolsForRun: () => [{ name: 'dup' }, { name: 'a_only' }, { name: 'throws' }],
          handleTool: (run, tool) => {
            routed.push(`a:${tool}`);
            if (tool === 'throws') throw new Error('handler boom');
            return 'a-result';
          },
        }),
      },
      {
        id: 'b',
        enabled: true,
        load: async () => ({
          toolsForRun: () => [{ name: 'dup' }, { name: 'b_only' }],
          handleTool: (run, tool) => {
            routed.push(`b:${tool}`);
            return 'b-result';
          },
        }),
      },
    ],
  });
  await registry.start();
  const names = registry.toolsForRun(directRun).map((item) => item.name).sort();
  assert.deepEqual(names, ['a_only', 'b_only', 'throws']);
  await assert.rejects(registry.handleTool(directRun, 'dup', {}), (e) => e.code === 'tool_conflict');
  assert.deepEqual(routed, []);
  assert.equal(await registry.handleTool(directRun, 'a_only', {}), 'a-result');
  assert.equal(await registry.handleTool(directRun, 'b_only', {}), 'b-result');
  await assert.rejects(registry.handleTool(directRun, 'throws', {}), /handler boom/);
  assert.deepEqual(routed, ['a:a_only', 'b:b_only', 'a:throws']);
});

test('start 开资源后抛错：失败实例清理一次，日志不含异常原文，stop 不再重复清理', async () => {
  const events = [];
  const logs = [];
  const secret = 'SECRET_START_MESSAGE_123';
  const registry = createPluginRegistry({
    log: {
      info() {},
      warn(...args) {
        logs.push(args);
      },
      error(...args) {
        logs.push(args);
      },
    },
    entries: [
      {
        id: 'init-fail',
        enabled: true,
        load: async () => ({
          start: async () => {
            events.push('start');
            throw new Error(secret);
          },
          abort: async () => {
            events.push('abort');
          },
          stop: async () => {
            events.push('stop');
          },
          toolsForRun: () => [{ name: 'bad_tool' }],
          handleTool: () => 'bad',
        }),
      },
      {
        id: 'good',
        enabled: true,
        load: async () => ({
          toolsForRun: () => [{ name: 'good_tool' }],
          handleTool: () => 'good',
        }),
      },
    ],
  });
  await registry.start();
  assert.deepEqual(events, ['start', 'abort', 'stop']);
  assert.deepEqual(registry.toolsForRun(directRun).map((item) => item.name), ['good_tool']);
  assert.equal(await registry.handleTool(directRun, 'good_tool', {}), 'good');
  await assert.rejects(registry.handleTool(directRun, 'bad_tool', {}), (e) => e.code === 'unknown_tool');

  await registry.stop();
  assert.deepEqual(events, ['start', 'abort', 'stop']);
  assert.deepEqual(registry.toolsForRun(directRun), []);
  assert.equal(JSON.stringify(logs).includes(secret), false);
  assert.ok(logs.some((args) => args[1]?.id === 'init-fail' && args[1]?.phase === 'start'));
});

test('start 等待中 stop：立即拒新并触发 abort，等待启动落定与清理后才完成', async () => {
  const entered = deferred();
  const startGate = deferred();
  const stopEntered = deferred();
  const cleanupGate = deferred();
  const events = [];
  const plugin = {
    toolsForRun: () => [{ name: 'task_tool' }],
    handleTool: () => 'ok',
    start() {
      events.push('start');
      entered.resolve();
      return startGate.promise;
    },
    abort() {
      events.push('abort');
      startGate.resolve();
    },
    stop() {
      events.push('stop');
      stopEntered.resolve();
      return cleanupGate.promise;
    },
  };
  const registry = createPluginRegistry({
    log: silentLog,
    entries: [{ id: 'p', enabled: true, load: async () => plugin }],
  });
  const startPromise = registry.start();
  await entered.promise;
  const stopPromise = registry.stop();
  assert.equal(events.includes('abort'), true);
  assert.deepEqual(registry.toolsForRun(directRun), []);
  await assert.rejects(registry.handleTool(directRun, 'task_tool', {}), (e) => e.code === 'plugin_unavailable');
  await stopEntered.promise;
  assert.deepEqual(events, ['start', 'abort', 'stop']);

  let settled = false;
  stopPromise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false);
  cleanupGate.resolve();
  await stopPromise;
  assert.equal(settled, true);
  await startPromise;
  assert.deepEqual(events, ['start', 'abort', 'stop']);
});

test('工厂未返回时 stop 等待晚到实例清理且不启动', async () => {
  const loadGate = deferred();
  let startCalls = 0;
  let abortCalls = 0;
  let stopCalls = 0;
  const registry = createPluginRegistry({
    log: silentLog,
    entries: [
      {
        id: 'late',
        enabled: true,
        load: async () => {
          const late = await loadGate.promise;
          return late;
        },
      },
    ],
  });
  const startPromise = registry.start();
  const stopPromise = registry.stop();
  let settled = false;
  stopPromise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await Promise.resolve();
  assert.equal(settled, false);
  loadGate.resolve({
    start() {
      startCalls += 1;
    },
    abort() {
      abortCalls += 1;
    },
    stop() {
      stopCalls += 1;
    },
    toolsForRun: () => [{ name: 'late_tool' }],
    handleTool: () => 'no',
  });
  await stopPromise;
  await startPromise;
  assert.equal(startCalls, 0);
  assert.equal(abortCalls, 1);
  assert.equal(stopCalls, 1);
  assert.deepEqual(registry.toolsForRun(directRun), []);
});

test('启动期间 abort 抛错仍执行 stop；日志只记 id/阶段且不含异常原文', async () => {
  const started = deferred();
  const gate = deferred();
  const logs = [];
  const secret = 'SECRET_ABORT_MESSAGE_456';
  let startCalls = 0;
  let abortCalls = 0;
  let stopCalls = 0;
  const registry = createPluginRegistry({
    log: {
      info() {},
      warn(...args) {
        logs.push(args);
      },
      error(...args) {
        logs.push(args);
      },
    },
    entries: [
      {
        id: 'p',
        enabled: true,
        load: async () => ({
          start() {
            startCalls += 1;
            started.resolve();
            return gate.promise;
          },
          abort() {
            abortCalls += 1;
            gate.resolve();
            throw new Error(secret);
          },
          stop() {
            stopCalls += 1;
          },
          toolsForRun: () => [{ name: 'p_tool' }],
          handleTool: () => 'x',
        }),
      },
    ],
  });
  const startPromise = registry.start();
  await started.promise;
  await registry.stop();
  await startPromise;
  assert.equal(startCalls, 1);
  assert.equal(abortCalls, 1);
  assert.equal(stopCalls, 1);
  const serialized = JSON.stringify(logs);
  assert.equal(serialized.includes(secret), false);
  assert.ok(logs.some((args) => args[1]?.id === 'p' && args[1]?.phase === 'abort'));
  assert.ok(
    logs.every(
      (args) =>
        args[1] &&
        typeof args[1] === 'object' &&
        Object.keys(args[1]).sort().join(',') === 'id,phase',
    ),
  );
});

test('独立 gate 回归：stop 只即时通知 abort，等 start settle 后才最终 stop（abort→open→stop，active=false）', async () => {
  const entered = deferred();
  const gate = deferred();
  const events = [];
  let active = false;
  const plugin = {
    async start() {
      entered.resolve();
      await gate.promise;
      active = true;
      events.push('open');
    },
    abort() {
      events.push('abort');
    },
    stop() {
      events.push('stop');
      active = false;
    },
    toolsForRun: () => [{ name: 'gate_tool' }],
    handleTool: () => 'ok',
  };
  const registry = createPluginRegistry({
    log: silentLog,
    entries: [{ id: 'gate', enabled: true, load: async () => plugin }],
  });
  const startPromise = registry.start();
  await entered.promise;
  const stopPromise = registry.stop();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['abort']);
  let settled = false;
  stopPromise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await Promise.resolve();
  assert.equal(settled, false);
  gate.resolve();
  await stopPromise;
  await startPromise;
  assert.deepEqual(events, ['abort', 'open', 'stop']);
  assert.equal(active, false);
});

test('插件 stop 抛错时其余仍清理，registry.stop 明确以 stop_failed 失败且不含异常文本', async () => {
  const logs = [];
  const secret = 'SECRET_STOP_MESSAGE_789';
  let otherAbort = 0;
  let otherStop = 0;
  const registry = createPluginRegistry({
    log: {
      info() {},
      warn(...args) {
        logs.push(args);
      },
      error(...args) {
        logs.push(args);
      },
    },
    entries: [
      {
        id: 'bad-stop',
        enabled: true,
        load: async () => ({
          abort() {},
          stop() {
            throw new Error(secret);
          },
          toolsForRun: () => [],
          handleTool: () => 'x',
        }),
      },
      {
        id: 'good',
        enabled: true,
        load: async () => ({
          abort() {
            otherAbort += 1;
          },
          stop() {
            otherStop += 1;
          },
          toolsForRun: () => [{ name: 'good_tool' }],
          handleTool: () => 'ok',
        }),
      },
    ],
  });
  await registry.start();
  await assert.rejects(
    registry.stop(),
    (err) => err?.code === 'stop_failed' && !String(err?.message || '').includes(secret),
  );
  assert.equal(otherAbort, 1);
  assert.equal(otherStop, 1);
  assert.equal(JSON.stringify(logs).includes(secret), false);
  assert.ok(logs.some((args) => args[1]?.id === 'bad-stop' && args[1]?.phase === 'stop'));
  assert.ok(
    logs.every(
      (args) =>
        args[1] &&
        typeof args[1] === 'object' &&
        Object.keys(args[1]).sort().join(',') === 'id,phase',
    ),
  );
});

test('停止等待有界：超时明确失败，其他正常实例仍清理，晚到工厂实例清理且不启动', async () => {
  const goodStarted = deferred();
  const hangLoadEntered = deferred();
  const hangLoad = deferred();
  let goodAbort = 0;
  let goodStop = 0;
  let lateStart = 0;
  let lateAbort = 0;
  let lateStop = 0;
  const registry = createPluginRegistry({
    log: silentLog,
    stopTimeoutMs: 30,
    entries: [
      {
        id: 'good',
        enabled: true,
        load: async () => ({
          start() {
            goodStarted.resolve();
          },
          abort() {
            goodAbort += 1;
          },
          stop() {
            goodStop += 1;
          },
          toolsForRun: () => [{ name: 'good_tool' }],
          handleTool: () => 'good',
        }),
      },
      {
        id: 'hang-load',
        enabled: true,
        load: async () => {
          hangLoadEntered.resolve();
          const late = await hangLoad.promise;
          return {
            start() {
              lateStart += 1;
            },
            abort() {
              lateAbort += 1;
            },
            stop() {
              lateStop += 1;
            },
            toolsForRun: () => [{ name: 'late_tool' }],
            handleTool: () => 'no',
          };
        },
      },
    ],
  });
  const startPromise = registry.start();
  await goodStarted.promise;
  await hangLoadEntered.promise;
  await assert.rejects(registry.stop(), (err) => err?.code === 'stop_timeout');
  assert.equal(goodAbort, 1);
  assert.equal(goodStop, 1);
  hangLoad.resolve();
  await startPromise;
  assert.equal(lateStart, 0);
  assert.equal(lateAbort, 1);
  assert.equal(lateStop, 1);
  assert.deepEqual(registry.toolsForRun(directRun), []);
});


test('慢工厂不影响其他插件，启动超时后只清理晚到实例', async () => {
  const gate = deferred();
  const events = [];
  const registry = createPluginRegistry({ startTimeoutMs: 40, entries: [
    { id: 'slow', enabled: true, load: () => gate.promise },
    { id: 'ok', enabled: true, load: () => ({ toolsForRun: () => [{ name: 'ok' }] }) },
  ] });
  const started = registry.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(registry.running('ok'), true);
  await started;
  assert.equal(registry.running('slow'), false);
  gate.resolve({ start: () => events.push('start'), stop: () => events.push('stop') });
  await registry.stop();
  assert.deepEqual(events, ['stop']);
});

test('单插件描述超限或循环引用不影响其他插件', async () => {
  const circular = {}; circular.self = circular;
  const registry = createPluginRegistry({ entries: ['good', 'large', 'bad'].map(id => ({
    id, enabled: true, load: () => ({ toolsForRun: () => [{ name: id,
      description: id === 'large' ? 'z'.repeat(65536) : id, ...(id === 'bad' ? { circular } : {}) }] }),
  })) });
  await registry.start();
  assert.deepEqual(registry.toolsForRun(directRun).map(t => t.name), ['good']);
  await registry.stop();
});

test('工具合计超限时整组跳过，后续小插件仍可用，调用时沿用下发规则', async t => {
  const entries = ['first', 'second', 'small'].map(id => ({
    id, enabled: true, guestTools: [id], load: () => ({
      toolsForRun: () => [{ name: id, description: '字'.repeat(id === 'small' ? 10 : 12000),
        inputSchema: { type: 'object', properties: {} } }],
      handleTool: () => id,
    }),
  }));
  const registry = createPluginRegistry({ entries });
  await registry.start();
  t.after(() => registry.stop());
  for (const role of ['owner', 'guest']) {
    const run = { ...directRun, role };
    const tools = registry.toolsForRun(run);
    assert.deepEqual(tools.map(t => t.name), ['first', 'small']);
    assert.ok(Buffer.byteLength(JSON.stringify(tools)) <= 65536);
    assert.equal(await registry.handleTool(run, 'small', {}), 'small');
    await assert.rejects(registry.handleTool(run, 'second', {}), { code: 'unknown_tool' });
  }
});

test('启动超时中止已创建的实例，迟到的 start 不得重新上线', async () => {
  const gate = deferred();
  const events = [];
  const registry = createPluginRegistry({ startTimeoutMs: 20, entries: [{
    id: 'late', enabled: true, load: () => ({
      start: () => gate.promise, abort: () => events.push('abort'), stop: () => events.push('stop'),
    }),
  }] });
  await registry.start();
  assert.deepEqual(registry.healthIssues(), ['插件 late 启动超时']);
  assert.deepEqual(events, ['abort']);
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(registry.running('late'), false);
  await registry.stop();
  assert.deepEqual(events, ['abort', 'stop']);
});
