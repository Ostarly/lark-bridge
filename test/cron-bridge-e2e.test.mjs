import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ActiveRunStore } from '../src/active-runs.js';
import { runJsonlProcess } from '../src/agent-process.js';
import { ApprovalManager } from '../src/approvals.js';
import { createBridge } from '../src/bridge.js';
import { createClaudeTranslator } from '../src/claude.js';
import { createCronScheduler } from '../src/cron.js';
import { SessionStore } from '../src/sessions.js';

const log = { info() {}, warn() {}, error() {} };
// 只模拟外部模型和飞书网络；进程组、JSONL、执行队列、调度与落盘均走实际实现。
const childScript = `
  process.stdin.resume();
  process.stdin.once('end', () => {
    console.log(JSON.stringify({type:'result', session_id:'local-session', result:'OK', is_error:false}));
    if (process.argv[1] === 'hang') setTimeout(() => {}, 8000);
    if (process.argv[1] === 'nonzero') process.exitCode = 7;
  });
`;

for (const [mode, color, success] of [['ok', 'green', true], ['nonzero', 'red', false], ['hang', 'orange', false]]) {
  test(`离线 E2E：定时任务 → 本地 JSONL 进程 → 终态 → 调度重启 → 下游（${mode}）`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-e2e-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const common = { schedule: '0 10 * * *', chatId: 'oc_test' };
    writeFileSync(join(dir, 'cron-jobs.json'), JSON.stringify({ version: 1, jobs: [
      { ...common, id: 'downstream', action: 'exec', command: 'printf delivered', dependsOn: ['report'] },
      { ...common, id: 'report', action: 'prompt', prompt: 'local report', expectPattern: '^OK$', timeoutMinutes: mode === 'hang' ? 0.01 : 1 },
    ] }));
    const terminal = [];
    const messages = [];
    const pids = [];
    const channel = {
      on() {},
      async send(_, input) { messages.push(input.markdown); },
      async stream(_, { card }) {
        await card.producer({ messageId: 'local-card', async update(snapshot) {
          if (!snapshot.config.streaming_mode) terminal.push(snapshot.header.template);
        } });
        if (mode === 'ok') throw Error('offline flush failed');
      },
    };
    const agent = {
      label: 'Local', type: 'local',
      runTask({ task, cwd, onEvent }) {
        const translate = createClaudeTranslator();
        const run = runJsonlProcess({
          executable: process.execPath, args: ['-e', childScript, mode], cwd, env: {}, task, log,
          onEvent(raw) { for (const event of translate(raw)) onEvent(event); },
        });
        pids.push(run.pid);
        return run;
      },
    };
    const activeRuns = new ActiveRunStore(join(dir, 'active-runs.json'));
    const bridge = createBridge({
      config: { ownerOpenId: 'ou_test', workspace: dir, relay: { enabled: false } },
      store: new SessionStore(join(dir, 'sessions.json')), channel, agent, activeRuns, stateDir: dir,
      approvals: new ApprovalManager({ channel, getOwnerId: () => 'ou_test' }),
    });
    t.after(() => bridge.shutdown());
    await bridge.init();
    let now = new Date(2026, 11, 20, 9, 59).getTime();
    const startScheduler = () => createCronScheduler({
      stateDir: dir, workspace: dir, log, now: () => now,
      runPrompt: (job) => bridge.runCronPrompt({ ...job, jobId: job.id, jobName: job.name }),
      sendText: (_, markdown) => channel.send(_, { markdown }),
    });
    const before = startScheduler();
    before.tick();
    now += 60_000;
    before.tick();
    await before.idle();
    before.stop();
    assert.deepEqual(terminal, [color]);
    assert.equal(pids.length, 1);
    assert.throws(() => process.kill(pids[0], 0), { code: 'ESRCH' });
    assert.deepEqual(activeRuns.list(), []);
    assert.equal(before.getJobState('downstream').pendingDueAt, now);
    const after = startScheduler();
    for (let i = 0; i < 2; i++) {
      now += 20_000;
      after.tick();
      await after.idle();
    }
    after.stop();
    assert.equal(after.getHistory('report').length, 1);
    const [report] = after.getHistory('report');
    assert.equal(report.status, success ? 'ok' : 'error');
    if (success) assert.deepEqual(report.notificationErrors, ['offline flush failed']);
    if (mode === 'hang') assert.match(report.error, /timed_out/);
    if (mode === 'nonzero') assert.match(report.error, /退出码 7/);
    assert.deepEqual(after.getHistory('downstream').map((entry) => entry.status), [success ? 'ok' : 'blocked']);
    assert.equal(messages.filter((m) => m === 'delivered').length, success ? 1 : 0);
    assert.equal(pids.length, 1);
  });
}
