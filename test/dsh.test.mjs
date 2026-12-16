import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runDshTask } from '../src/dsh.js';

function makeFakeDsh(dir, body) {
  const file = join(dir, 'fake-dsh');
  writeFileSync(file, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

const ECHO_BODY = `
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const task = Buffer.concat(chunks).toString('utf8').trim();
  const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  emit({ type: 'session', sessionId: 'session-fake', cwd: process.cwd() });
  emit({ type: 'thinking', text: 'argv=' + JSON.stringify(process.argv.slice(2)) });
  emit({ type: 'text', text: 'ECHO:' + task });
  emit({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 2, outputTokens: 1 } });
  emit({ type: 'final', sessionId: 'session-fake', reason: { kind: 'completed' }, text: 'ECHO:' + task });
  process.stderr.write('fake-dsh: done\\n');
});
`;

test('DSH 任务通过 stdin 传入，参数与事件流正确', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lark-dsh-test-'));
  try {
    const dsh = {
      executable: makeFakeDsh(dir, ECHO_BODY),
      installDir: join(dir, 'install'),
      home: join(dir, 'home'),
      provider: 'p',
      model: 'm',
    };
    const events = [];
    const stderr = [];
    const run = runDshTask(dsh, {
      task: 'ping',
      cwd: dir,
      sessionId: 'session-abc',
      permissionMode: 'workspace-write',
      onEvent: (e) => events.push(e),
      onStderr: (line) => stderr.push(line),
    });
    const exit = await run.done;
    assert.equal(exit.code, 0);
    assert.equal(events[0].type, 'session');
    assert.equal(events.find((e) => e.type === 'final').text, 'ECHO:ping');

    const argv = events.find((e) => e.type === 'thinking').text;
    assert.ok(argv.includes('--profile'));
    assert.ok(argv.includes('headless'));
    assert.ok(argv.includes('--json'));
    assert.ok(argv.includes('--session-id'));
    assert.ok(argv.includes('session-abc'));
    assert.ok(argv.includes('--permission-mode'));
    assert.ok(argv.includes('workspace-write'));
    assert.ok(exit.stderrTail.includes('fake-dsh: done'));
    assert.equal(stderr.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stop() 能终止 DSH 子进程', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lark-dsh-test-'));
  try {
    const dsh = {
      executable: makeFakeDsh(
        dir,
        `process.stdout.write(JSON.stringify({ type: 'session', sessionId: 's', cwd: process.cwd() }) + '\\n');
setInterval(() => {}, 1000);`,
      ),
      installDir: join(dir, 'install'),
      home: join(dir, 'home'),
      provider: 'p',
      model: 'm',
    };
    const run = runDshTask(dsh, { task: 'hang', cwd: dir });
    run.stop(200);
    const exit = await run.done;
    assert.ok(exit.signal === 'SIGTERM' || exit.signal === 'SIGKILL' || exit.code !== 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
