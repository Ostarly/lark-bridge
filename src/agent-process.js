import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

/**
 * 启动一个按 JSONL 输出事件的 agent 子进程（Claude Code / Codex）。
 * 返回 { pid, done, stop }；done 在进程退出时 resolve，不 reject。
 */
export function runJsonlProcess({
  executable,
  args,
  cwd,
  env,
  task,
  onEvent,
  onStderr,
  log,
  label = 'agent',
}) {
  const child = spawn(executable, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  child.stdin.on('error', () => {});
  child.stdin.end(task ?? '');

  const stderrLines = [];
  const rl = createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      log?.warn(`${label} 非 JSON stdout`, { line: line.slice(0, 200) });
      return;
    }
    try {
      onEvent?.(event);
    } catch (err) {
      log?.error(`处理 ${label} 事件失败`, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  let stderrBuf = '';
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
    let nl;
    while ((nl = stderrBuf.indexOf('\n')) !== -1) {
      const line = stderrBuf.slice(0, nl).trimEnd();
      stderrBuf = stderrBuf.slice(nl + 1);
      if (!line) continue;
      stderrLines.push(line);
      if (stderrLines.length > 20) stderrLines.shift();
      onStderr?.(line);
    }
  });

  let exited = false;
  let stopTimer = null;
  const done = new Promise((resolve) => {
    child.on('error', (err) => {
      exited = true;
      resolve({ code: null, signal: null, stderrTail: stderrLines.join('\n'), spawnError: err.message });
    });
    child.on('close', (code, signal) => {
      exited = true;
      if (stopTimer) clearTimeout(stopTimer);
      if (stderrBuf.trim()) {
        stderrLines.push(stderrBuf.trim());
        if (stderrLines.length > 20) stderrLines.shift();
      }
      resolve({ code, signal, stderrTail: stderrLines.join('\n') });
    });
  });

  const signalTree = (signal) => {
    try {
      if (process.platform === 'win32' || !child.pid) {
        child.kill(signal);
      } else {
        process.kill(-child.pid, signal);
      }
    } catch {
      try {
        child.kill(signal);
      } catch {
        // 进程已退出。
      }
    }
  };

  const stop = (graceMs = 5000) => {
    if (exited) return;
    signalTree('SIGTERM');
    stopTimer = setTimeout(() => signalTree('SIGKILL'), graceMs);
    stopTimer.unref?.();
  };

  return { pid: child.pid, done, stop };
}
