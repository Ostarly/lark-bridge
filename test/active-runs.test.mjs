import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ActiveRunStore } from '../src/active-runs.js';

test('ActiveRunStore：增删改、重载与损坏文件容错', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-runs-'));
  try {
    const file = join(dir, 'active-runs.json');
    const store = new ActiveRunStore(file);
    store.add({ runId: 'r1', pid: 123, cmdHint: 'bin.js', chatId: 'oc_1' });
    store.update('r1', { cardMessageId: 'om_1' });
    assert.deepEqual(store.list(), [
      { runId: 'r1', pid: 123, cmdHint: 'bin.js', chatId: 'oc_1', cardMessageId: 'om_1' },
    ]);
    const reloaded = new ActiveRunStore(file);
    assert.equal(reloaded.list()[0].cardMessageId, 'om_1');
    reloaded.remove('r1');
    assert.equal(new ActiveRunStore(file).list().length, 0);

    reloaded.add({ runId: 'r2' });
    reloaded.remove('missing');
    assert.equal(reloaded.list().length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ActiveRunStore：损坏的 JSON 按空状态处理', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-runs-'));
  try {
    const file = join(dir, 'active-runs.json');
    // 先写入，再用同一个 store 覆盖损坏场景
    const s = new ActiveRunStore(file);
    s.add({ runId: 'r1' });
    // 模拟损坏文件
    writeFileSync(file, '{bad');
    assert.deepEqual(new ActiveRunStore(file).list(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
