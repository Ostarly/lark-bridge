import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_TIMEOUTS,
  checkTimeout,
  normalizeTimeouts,
  timeoutMs,
  timeoutText,
} from '../src/timeouts.js';

test('normalizeTimeouts：默认值、0 与非法值', () => {
  assert.deepEqual(normalizeTimeouts(undefined), DEFAULT_TIMEOUTS);
  assert.deepEqual(normalizeTimeouts({ idleMinutes: 0, maxTurnMinutes: 5 }), {
    idleMinutes: 0,
    maxTurnMinutes: 5,
  });
  assert.deepEqual(normalizeTimeouts({ idleMinutes: -1, maxTurnMinutes: 'abc' }), DEFAULT_TIMEOUTS);
  assert.deepEqual(timeoutMs({ idleMinutes: 1, maxTurnMinutes: 2 }), {
    idleMs: 60_000,
    maxTurnMs: 120_000,
  });
});

test('checkTimeout：空闲/整轮/暂停规则', () => {
  const base = {
    startedAt: 0,
    lastActivityAt: 0,
    now: 5_000,
    idleMs: 1_000,
    maxTurnMs: 0,
  };
  assert.equal(checkTimeout(base), 'idle');
  assert.equal(checkTimeout({ ...base, approvalPending: true }), null);
  assert.equal(checkTimeout({ ...base, peerPending: true }), null);
  assert.equal(checkTimeout({ ...base, stopping: true }), null);
  assert.equal(checkTimeout({ ...base, timeoutKind: 'idle' }), null);
  assert.equal(checkTimeout({ ...base, now: 500 }), null);

  const max = {
    startedAt: 0,
    lastActivityAt: 4_500,
    now: 5_000,
    idleMs: 1_000,
    maxTurnMs: 1_000,
  };
  assert.equal(checkTimeout(max), 'maxTurn');
  assert.equal(checkTimeout({ ...max, idleMs: 0, maxTurnMs: 0 }), null);
});

test('timeoutText', () => {
  assert.equal(
    timeoutText('idle', { idleMinutes: 30, maxTurnMinutes: 240 }),
    '空闲超时（30 分钟无输出）',
  );
  assert.equal(
    timeoutText('maxTurn', { idleMinutes: 30, maxTurnMinutes: 240 }),
    '整轮超时（240 分钟）',
  );
});
