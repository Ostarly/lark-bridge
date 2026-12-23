import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const SERVICE_PREFIX = 'com.ostarly.lark-bridge';
export const DEFAULT_RESTART_DELAY_SEC = 8;

export function serviceLabel(profile) {
  return `${SERVICE_PREFIX}.${profile}`;
}

export function userLaunchAgentsDir(homeDir = homedir()) {
  return join(homeDir, 'Library', 'LaunchAgents');
}

export function plistPath(profile, { homeDir = homedir() } = {}) {
  return join(userLaunchAgentsDir(homeDir), `${serviceLabel(profile)}.plist`);
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function defaultPathEnv({
  nodePath,
  repoDir,
  homeDir = homedir(),
  envPath = process.env.PATH,
} = {}) {
  const dirs = [
    nodePath ? dirname(nodePath) : '',
    join(repoDir, 'bin'),
    ...(envPath ? envPath.split(':') : []),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(homeDir, '.local/bin'),
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ].filter(Boolean);
  return [...new Set(dirs)].join(':');
}

export function buildPlist({
  profile,
  stateDir,
  rootDir,
  repoDir,
  nodePath,
  pathEnv,
  homeDir = homedir(),
}) {
  const label = serviceLabel(profile);
  const cli = join(repoDir, 'bin', 'lark-bridge');
  const logDir = join(stateDir, 'logs');
  const envEntries = [
    ['HOME', homeDir],
    ['PATH', pathEnv],
    ['LARK_DSH_BRIDGE_HOME', rootDir],
  ];
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xmlEscape(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...[nodePath, cli, 'run', '--profile', profile].map(
      (arg) => `    <string>${xmlEscape(arg)}</string>`,
    ),
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${xmlEscape(repoDir)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...envEntries.map(
      ([key, value]) =>
        `    <key>${xmlEscape(key)}</key>\n    <string>${xmlEscape(value)}</string>`,
    ),
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>ThrottleInterval</key>',
    '  <integer>10</integer>',
    '  <key>StandardOutPath</key>',
    `  <string>${xmlEscape(join(logDir, 'launchd.out.log'))}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xmlEscape(join(logDir, 'launchd.err.log'))}</string>`,
    '</dict>',
    '</plist>',
    '',
  ];
  return lines.join('\n');
}

function launchUid() {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('当前环境不支持 launchd');
  return `gui/${uid}`;
}

function runLaunchctl(args, { ignoreFailure = false } = {}) {
  try {
    const stdout = execFileSync('/bin/launchctl', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout: stdout ?? '', stderr: '' };
  } catch (err) {
    const stdout = String(err?.stdout ?? '');
    const stderr = String(err?.stderr ?? err?.message ?? '');
    if (!ignoreFailure) {
      throw new Error(`launchctl ${args.join(' ')} 失败：${(stderr || stdout || err?.message || '').trim()}`);
    }
    return { ok: false, stdout, stderr };
  }
}

function assertMacOS() {
  if (process.platform !== 'darwin') throw new Error('launchd 服务仅支持 macOS');
}

/**
 * 写入 LaunchAgent 并启动。dryRun 只返回生成的 plist，不接触系统服务。
 */
export function installService({
  profile,
  stateDir,
  rootDir,
  repoDir,
  nodePath,
  pathEnv,
  homeDir = homedir(),
  dryRun = false,
}) {
  assertMacOS();
  const label = serviceLabel(profile);
  const file = plistPath(profile, { homeDir });
  const content = buildPlist({
    profile,
    stateDir,
    rootDir,
    repoDir,
    nodePath,
    pathEnv,
    homeDir,
  });
  if (dryRun) return { label, plistPath: file, content, installed: false };

  mkdirSync(dirname(file), { recursive: true });
  mkdirSync(join(stateDir, 'logs'), { recursive: true });
  writeFileSync(file, content, { mode: 0o644 });
  chmodSync(file, 0o644);

  const domain = launchUid();
  runLaunchctl(['bootout', `${domain}/${label}`], { ignoreFailure: true });
  runLaunchctl(['enable', `${domain}/${label}`], { ignoreFailure: true });
  runLaunchctl(['bootstrap', domain, file]);
  return { label, plistPath: file, content, installed: true };
}

export function startService({ profile, homeDir = homedir() } = {}) {
  assertMacOS();
  const domain = launchUid();
  const label = serviceLabel(profile);
  const file = plistPath(profile, { homeDir });
  const kicked = runLaunchctl(['kickstart', '-k', `${domain}/${label}`], { ignoreFailure: true });
  if (kicked.ok) return { label, started: true, output: kicked.stdout };
  if (!existsSync(file)) throw new Error(`未找到 launchd plist：${file}，先执行 service install`);
  const boot = runLaunchctl(['bootstrap', domain, file]);
  return { label, started: true, output: boot.stdout };
}

/**
 * 构造一次性延迟重启命令：detached 的 sh 睡够延迟后直接 kickstart，
 * 而不是 launchctl submit（submit 创建的任务会被 launchd 保活，反复触发重启）。
 */
export function restartServiceCommand({
  profile,
  delaySec = DEFAULT_RESTART_DELAY_SEC,
  uid = process.getuid?.(),
} = {}) {
  if (!/^[A-Za-z0-9._-]+$/.test(String(profile ?? ''))) {
    throw new Error('profile 名称不合法');
  }
  const delay = delaySec === undefined ? DEFAULT_RESTART_DELAY_SEC : Number(delaySec);
  if (!Number.isInteger(delay) || delay < 0 || delay > 300) {
    throw new Error('--delay 需为 0–300 的整数秒');
  }
  const label = serviceLabel(profile);
  return {
    label,
    delaySec: delay,
    file: '/bin/sh',
    args: [
      '-c',
      'sleep "$1"; exec /bin/launchctl kickstart -k "$2"',
      'lark-bridge-restart',
      String(delay),
      `gui/${uid}/${label}`,
    ],
  };
}

export function restartService({
  profile,
  delaySec = DEFAULT_RESTART_DELAY_SEC,
  uid = process.getuid?.(),
  spawnImpl = spawn,
} = {}) {
  assertMacOS();
  const spec = restartServiceCommand({ profile, delaySec, uid });
  const child = spawnImpl(spec.file, spec.args, { detached: true, stdio: 'ignore' });
  child?.unref?.();
  return { label: spec.label, delaySec: spec.delaySec, scheduled: true };
}

export function stopService({ profile } = {}) {
  assertMacOS();
  const domain = launchUid();
  const label = serviceLabel(profile);
  const res = runLaunchctl(['bootout', `${domain}/${label}`], { ignoreFailure: true });
  if (!res.ok) {
    return { label, stopped: false, output: (res.stderr || res.stdout || '').trim() };
  }
  return { label, stopped: true, output: res.stdout };
}

export function uninstallService({ profile, homeDir = homedir() } = {}) {
  assertMacOS();
  const domain = launchUid();
  const label = serviceLabel(profile);
  const file = plistPath(profile, { homeDir });
  runLaunchctl(['bootout', `${domain}/${label}`], { ignoreFailure: true });
  let removed = false;
  if (existsSync(file)) {
    unlinkSync(file);
    removed = true;
  }
  return { label, plistPath: file, removed };
}

export function statusService({ profile } = {}) {
  assertMacOS();
  const domain = launchUid();
  const label = serviceLabel(profile);
  const res = runLaunchctl(['print', `${domain}/${label}`], { ignoreFailure: true });
  return { label, running: res.ok, output: (res.stdout || res.stderr || '').trim() };
}

function tailLines(text, count) {
  const lines = String(text ?? '').split('\n');
  return lines.slice(-Math.max(1, count)).join('\n');
}

export function logsService({ profile, stateDir, lines = 80 } = {}) {
  const label = serviceLabel(profile);
  const outPath = join(stateDir, 'logs', 'launchd.out.log');
  const errPath = join(stateDir, 'logs', 'launchd.err.log');
  const read = (file) => {
    try {
      return tailLines(readFileSync(file, 'utf8'), lines);
    } catch {
      return '';
    }
  };
  return { label, outPath, errPath, out: read(outPath), err: read(errPath) };
}
