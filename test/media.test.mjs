import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  cleanupOldMedia,
  downloadInboundAttachments,
  formatBytes,
  mediaScopeDir,
  safeSegment,
  sanitizeFileName,
} from '../src/media.js';

class FakeDownloadChannel {
  constructor(files = {}) {
    this.files = files;
    this.calls = [];
  }
  async downloadResourceToFile(messageId, fileKey, type, destPath) {
    this.calls.push({ messageId, fileKey, type, destPath });
    const entry = this.files[fileKey];
    if (!entry) throw new Error(`no resource ${fileKey}`);
    const data = Buffer.from(entry.data ?? '');
    writeFileSync(destPath, data);
    return { contentType: entry.contentType, bytesWritten: data.length };
  }
}

test('sanitizeFileName / safeSegment / formatBytes', () => {
  assert.equal(sanitizeFileName('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeFileName('a\u0000b\nc.txt'), 'abc.txt');
  assert.equal(sanitizeFileName('', 'fallback.bin'), 'fallback.bin');
  assert.equal(sanitizeFileName('.hidden'), 'hidden');
  assert.ok(sanitizeFileName(`${'x'.repeat(200)}.txt`).length <= 120);
  assert.equal(safeSegment('oc_a:om_b'), 'oc_a_om_b');
  assert.equal(safeSegment('', 'x'), 'x');
  assert.equal(formatBytes(123), '123B');
  assert.equal(formatBytes(2048), '2.0KB');
  assert.equal(formatBytes(2 * 1024 * 1024), '2.0MB');
});

test('mediaScopeDir 稳定且按 scope 隔离', () => {
  const a = mediaScopeDir('/root', 'oc_1:om_1');
  const b = mediaScopeDir('/root', 'oc_1:om_1');
  const c = mediaScopeDir('/root', 'oc_1:om_2');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.ok(a.startsWith('/root/'));
});

test('downloadInboundAttachments：图片/文件落盘与扩展名', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-media-'));
  try {
    const channel = new FakeDownloadChannel({
      img: { data: 'PNGDATA', contentType: 'image/png' },
      doc: { data: 'hello', contentType: 'text/plain' },
    });
    const result = await downloadInboundAttachments({
      channel,
      msg: {
        messageId: 'om_1',
        resources: [
          { type: 'image', fileKey: 'img', fileName: 'photo' },
          { type: 'file', fileKey: 'doc', fileName: 'report' },
        ],
      },
      scope: 'oc_1:om_1',
      mediaRoot: join(dir, 'media'),
      limits: { maxInboundMb: 50, maxTotalMb: 100, maxPerMessage: 10 },
    });
    assert.equal(result.files.length, 2);
    assert.equal(result.errors.length, 0);
    assert.ok(result.files[0].path.endsWith('/1-photo.png'));
    assert.ok(result.files[1].path.endsWith('/2-report.txt'));
    assert.equal(result.files[0].name, 'photo');
    assert.equal(channel.calls[0].type, 'image');
    assert.equal(channel.calls[1].type, 'file');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadInboundAttachments：数量/大小/下载失败都只进 errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-media-'));
  try {
    const channel = new FakeDownloadChannel({
      a: { data: '0123456789', contentType: 'text/plain' },
      b: { data: '0123456789', contentType: 'text/plain' },
    });
    const msg = {
      messageId: 'om_2',
      resources: [
        { type: 'file', fileKey: 'a', fileName: 'a.txt' },
        { type: 'file', fileKey: 'b', fileName: 'b.txt' },
      ],
    };
    const count = await downloadInboundAttachments({
      channel,
      msg,
      scope: 'oc_1',
      mediaRoot: join(dir, 'media'),
      limits: { maxInboundMb: 50, maxTotalMb: 100, maxPerMessage: 1 },
    });
    assert.equal(count.files.length, 1);
    assert.ok(count.errors.some((e) => e.includes('数量超过 1 个')));

    const big = await downloadInboundAttachments({
      channel,
      msg,
      scope: 'oc_1',
      mediaRoot: join(dir, 'media'),
      limits: { maxInboundMb: 0.000001, maxTotalMb: 100, maxPerMessage: 10 },
    });
    assert.equal(big.files.length, 0);
    assert.ok(big.errors.join('；').includes('超过大小限制'));

    const missing = await downloadInboundAttachments({
      channel,
      msg: { messageId: 'om_3', resources: [{ type: 'file', fileKey: 'nope' }] },
      scope: 'oc_1',
      mediaRoot: join(dir, 'media'),
      limits: { maxInboundMb: 50, maxTotalMb: 100, maxPerMessage: 10 },
      log: { warn() {} },
    });
    assert.equal(missing.files.length, 0);
    assert.ok(missing.errors.join('；').includes('下载失败'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cleanupOldMedia 清理超 TTL 目录，保留新目录', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-media-'));
  try {
    const oldDir = join(dir, 'scope-old', 'om_old');
    const newDir = join(dir, 'scope-new', 'om_new');
    mkdirSync(oldDir, { recursive: true });
    mkdirSync(newDir, { recursive: true });
    writeFileSync(join(oldDir, 'old.txt'), 'old');
    writeFileSync(join(newDir, 'new.txt'), 'new');
    const now = Date.now();
    const old = new Date(now - 10 * 24 * 60 * 60 * 1000);
    utimesSync(oldDir, old, old);
    utimesSync(join(dir, 'scope-old'), old, old);
    const removed = cleanupOldMedia(dir, 7, { now });
    assert.equal(removed, 1);
    assert.equal(cleanupOldMedia(dir, 0, { now }), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
