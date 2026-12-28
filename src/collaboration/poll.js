import { closeSync, constants, futimesSync, openSync, watch } from 'node:fs';

// 每次空扫描后退避。新通知合并成一次扫描，漏掉通知时仍会定期查库。
export function createPoller(interval, tick, failed) {
  let timer, active, again = false, stopped = true, delay = interval;
  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(run, ms);
    timer.unref?.();
  }
  function run() {
    if (stopped) return;
    if (active) { again = true; return; }
    active = Promise.resolve().then(tick).then(busy => {
      delay = busy ? interval : Math.min(delay * 2, interval * 8);
    }).catch(failed).finally(() => {
      active = null;
      if (!stopped) schedule(again ? 0 : delay);
      again = false;
    });
  }
  return {
    start() { if (stopped) { stopped = false; run(); } },
    wake() {
      if (stopped) return;
      delay = interval;
      if (active) again = true;
      else schedule(0);
    },
    stop() { stopped = true; clearTimeout(timer); return active; },
  };
}

// 唤醒只提示重新扫描，任务、身份与执行权始终由 SQLite 决定。
export function createWakeSignal(dbPath, wake, log) {
  let fd, watcher;
  const path = `${dbPath}.wake`;
  const warn = () => log?.warn?.('协作唤醒不可用，使用定时轮询');
  return {
    start() {
      try {
        fd = openSync(path, constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
        watcher = watch(path, { persistent: false }, wake);
        watcher.on('error', warn);
      } catch { warn(); }
    },
    notify() {
      wake();
      if (fd == null) return;
      const now = new Date();
      try { futimesSync(fd, now, now); } catch { warn(); }
    },
    stop() {
      watcher?.close();
      if (fd != null) closeSync(fd);
      fd = undefined;
    },
  };
}
