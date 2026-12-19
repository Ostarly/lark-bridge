import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AccessStore } from '../src/access.js';

test('群访客开关默认关闭，可开启/关闭并持久化', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lark-access-test-'));
  try {
    const file = join(dir, 'access.json');
    const store = new AccessStore(file);
    assert.equal(store.isGroupEnabled('oc_1'), false);
    store.enableGroup('oc_1', 'ou_owner');
    assert.equal(store.isGroupEnabled('oc_1'), true);
    const reloaded = new AccessStore(file);
    assert.equal(reloaded.isGroupEnabled('oc_1'), true);
    reloaded.disableGroup('oc_1');
    assert.equal(reloaded.isGroupEnabled('oc_1'), false);
    assert.equal(new AccessStore(file).isGroupEnabled('oc_1'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('群访客开关 defaultEnabled：默认全开，可显式关闭单群为例外', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lark-access-default-test-'));
  try {
    const file = join(dir, 'access.json');
    const store = new AccessStore(file, { defaultEnabled: true });
    assert.equal(store.isGroupEnabled('oc_any'), true);
    store.disableGroup('oc_blocked');
    assert.equal(store.isGroupEnabled('oc_blocked'), false);
    const reloaded = new AccessStore(file, { defaultEnabled: true });
    assert.equal(reloaded.isGroupEnabled('oc_any'), true);
    assert.equal(reloaded.isGroupEnabled('oc_blocked'), false);
    reloaded.enableGroup('oc_blocked', 'ou_owner');
    assert.equal(reloaded.isGroupEnabled('oc_blocked'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
