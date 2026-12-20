import { spawn } from 'node:child_process';
import { errorMessage } from '../log.js';

const EXEC_OUTPUT_LIMIT = 64 * 1024;

function killProcessGroup(child, signal) {
  if (!child) return;
  if (child.pid && process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // 进程组可能已退出，降级为直接杀子进程。
    }
  }
  try {
    child.kill(signal);
  } catch {
    // 已退出。
  }
}

/** 执行 exec 任务；超时时杀掉整个进程组，避免留下子进程。 */
export function runExecJob(job, { workspace, profile }) {
  return new Promise((resolve, reject) => {
    const timeoutMs = job.timeoutMinutes * 60 * 1000;
    const cwd = job.cwd || workspace;
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    let timedOut = false;
    let killTimer = null;
    let child;
    try {
      child = spawn('/bin/zsh', ['-lc', job.command], {
        cwd,
        env: {
          ...process.env,
          ...(job.env ?? {}),
          LARK_BRIDGE_CRON_JOB: job.id,
          LARK_BRIDGE_PROFILE: profile,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      reject(new Error(`启动命令失败：${errorMessage(err)}`));
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child, 'SIGTERM');
      killTimer = setTimeout(() => {
        killTimer = null;
        killProcessGroup(child, 'SIGKILL');
      }, 2000);
      killTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (chunk) => {
      if (stdoutLen >= EXEC_OUTPUT_LIMIT) return;
      const text = chunk.toString();
      stdoutChunks.push(text);
      stdoutLen += text.length;
    });
    child.stderr.on('data', (chunk) => {
      if (stderrLen >= EXEC_OUTPUT_LIMIT) return;
      const text = chunk.toString();
      stderrChunks.push(text);
      stderrLen += text.length;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      reject(new Error(`启动命令失败：${errorMessage(err)}`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (killTimer) {
        // 父进程已退出不代表整组退出：重定向过 stdio 的后代不会阻止 close。
        clearTimeout(killTimer);
        killProcessGroup(child, 'SIGKILL');
      }
      const stdout = stdoutChunks.join('').trim();
      const stderr = stderrChunks.join('').trim();
      if (timedOut) {
        reject(new Error(`执行超时（${job.timeoutMinutes} 分钟）`));
        return;
      }
      if (code !== 0) {
        const detail = stderr ? `：${stderr.slice(-1000)}` : '';
        reject(new Error(`退出码 ${code ?? signal ?? '未知'}${detail}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}
