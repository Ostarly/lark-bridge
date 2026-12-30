import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isMap, isSeq, parseDocument } from 'yaml';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

export const DEFAULT_PROVIDER = 'magpie';
export const DEFAULT_MODEL = 'nag-lumosolo/deepseek-flash';

function parseYamlScalar(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  if (value.startsWith('"')) {
    let end = -1;
    for (let i = 1; i < value.length; i += 1) {
      if (value[i] === '"' && value[i - 1] !== '\\') {
        end = i;
        break;
      }
    }
    if (end > 0) {
      const quoted = value.slice(0, end + 1);
      try {
        return JSON.parse(quoted);
      } catch {
        return quoted.slice(1, -1);
      }
    }
  }
  if (value.startsWith("'")) {
    let end = -1;
    for (let i = 1; i < value.length; i += 1) {
      if (value[i] === "'") {
        if (value[i + 1] === "'") {
          i += 1;
          continue;
        }
        end = i;
        break;
      }
    }
    if (end > 0) return value.slice(1, end).replace(/''/g, "'");
  }
  return value.replace(/\s+#.*$/, '').trim();
}

/**
 * 读取 DSH settings.yaml 中某个 provider 的模型列表（只识别 block 形式的 id/name）。
 * 最多用来给 /model 提供可选项；解析失败返回空数组，不阻塞主流程。
 */
export function parseProviderModels(settingsText, provider) {
  const lines = String(settingsText ?? '').split('\n');
  let providersIndent = -1;
  let providerIndent = -1;
  let providerStart = -1;
  let providerEnd = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    if (providersIndent < 0) {
      if (/^\s*providers:\s*(?:#.*)?$/.test(raw)) providersIndent = indent;
      continue;
    }
    if (providerStart < 0) {
      if (indent <= providersIndent) break;
      const m = /^(\s*)([A-Za-z0-9_.-]+):\s*(?:#.*)?$/.exec(raw);
      if (m && m[2] === provider) {
        providerStart = i;
        providerIndent = m[1].length;
      }
      continue;
    }
    if (indent <= providerIndent) {
      providerEnd = i;
      break;
    }
  }
  if (providerStart < 0) return [];

  let modelsIndent = -1;
  let itemIndent = -1;
  const items = [];
  let current = null;
  const pushCurrent = () => {
    if (current?.id) items.push(current);
    current = null;
  };
  for (let i = providerStart + 1; i < providerEnd; i += 1) {
    const raw = lines[i];
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    if (modelsIndent < 0) {
      if (indent > providerIndent && /^\s*models:\s*(?:#.*)?$/.test(raw)) {
        modelsIndent = indent;
      }
      continue;
    }
    if (indent <= modelsIndent) break;
    const itemMatch = /^(\s*)-\s*(.*)$/.exec(raw);
    if (itemMatch && (itemIndent < 0 || itemMatch[1].length === itemIndent)) {
      if (itemIndent < 0) itemIndent = itemMatch[1].length;
      pushCurrent();
      current = {};
      const rest = itemMatch[2].trim();
      const prop = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(rest);
      if (prop && prop[1] === 'id') current.id = parseYamlScalar(prop[2]);
      else if (prop && prop[1] === 'name') current.name = parseYamlScalar(prop[2]);
      else if (rest) current.id = parseYamlScalar(rest);
      continue;
    }
    if (!current || itemIndent < 0 || indent < itemIndent) continue;
    const prop = /^(\s*)([A-Za-z0-9_.-]+):\s*(.*)$/.exec(raw);
    if (!prop || prop[1].length !== itemIndent + 2) continue;
    if (prop[2] === 'id') current.id = parseYamlScalar(prop[3]);
    else if (prop[2] === 'name') current.name = parseYamlScalar(prop[3]);
  }
  pushCurrent();
  const seen = new Set();
  return items.filter((item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

/** 读取桥 DSH_HOME 或桌面 ~/.dsh 的当前 settings.yaml 文本。 */
export function readDshSettingsText(dsh) {
  const candidates = [
    ...(dsh?.home
      ? [join(dsh.home, 'settings.yaml'), join(dsh.home, 'settings.yaml.imported')]
      : []),
    join(homedir(), '.dsh', 'settings.yaml'),
  ];
  for (const candidate of candidates) {
    try {
      return readFileSync(candidate, 'utf8');
    } catch {
      // 尝试下一个候选路径。
    }
  }
  return null;
}

function readSettingsProviders(settingsText) {
  if (!settingsText) return null;
  try {
    const doc = parseDocument(settingsText, { prettyErrors: false, logLevel: 'silent' });
    if (doc.errors.length || doc.warnings.length) return null;
    const data = doc.toJSON();
    const providers = data?.['llm-pi-ai']?.providers;
    if (!providers || typeof providers !== 'object' || Array.isArray(providers)) return null;
    return providers;
  } catch {
    return null;
  }
}

/** 列出当前 DSH 设置中可用的模型（优先默认 provider），供 /model 选择。 */
export function listDshModels(dsh) {
  const text = readDshSettingsText(dsh);
  if (!text) return [];
  const providers = readSettingsProviders(text);
  if (!providers) {
    return parseProviderModels(text, dsh.provider).map((item) => ({
      model: item.id,
      label: item.name || item.id,
    }));
  }
  const order = [dsh.provider, ...Object.keys(providers).filter((name) => name !== dsh.provider)];
  const seen = new Set();
  const out = [];
  for (const name of order) {
    const models = providers[name]?.models;
    if (!Array.isArray(models)) continue;
    for (const item of models) {
      if (!item || typeof item.id !== 'string' || !item.id || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push({ model: item.id, label: item.name || item.id });
    }
  }
  return out;
}

/** 查找模型所在 provider，未找到时回退到默认 provider。 */
export function resolveModelProvider(dsh, model) {
  // 只读取本 profile 的 settings（prepareDshHome 已负责把用户设置软链进来），
  // 避免测试或未导入设置的 profile 误读全局 ~/.dsh。
  const localSettings = dsh?.home
    ? ['settings.yaml', 'settings.yaml.imported'].map((name) => {
      try { return readFileSync(join(dsh.home, name), 'utf8'); } catch { return null; }
    }).find((value) => value != null)
    : null;
  const providers = readSettingsProviders(localSettings);
  if (!providers || !model) return dsh.provider;
  const inProvider = (name) => Array.isArray(providers[name]?.models) &&
    providers[name].models.some((item) => item?.id === model);
  if (inProvider(dsh.provider)) return dsh.provider;
  for (const name of Object.keys(providers)) {
    if (inProvider(name)) return name;
  }
  return dsh.provider;
}

const APP_DIR_CANDIDATES = [
  '/Applications/DeepSeek Harness.app',
  join(homedir(), 'Applications/DeepSeek Harness.app'),
];

/** 定位 DSH 桌面安装与桥自己的 DSH_HOME。 */
export function resolveDsh(config, stateDir) {
  const appDir =
    config.dsh?.appDir || APP_DIR_CANDIDATES.find((p) => existsSync(p)) || undefined;
  const executable =
    config.dsh?.executable ||
    process.env.DSH_NODE_EXECUTABLE ||
    (appDir && join(appDir, 'Contents/MacOS/DeepSeek Harness'));
  const installDir =
    config.dsh?.installDir ||
    process.env.DSH_INSTALL_DIR ||
    (appDir && join(appDir, 'Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh'));
  if (!executable) {
    throw new Error('找不到 DeepSeek Harness 可执行文件；请在 config.json 的 dsh.executable 指定');
  }
  if (!installDir) {
    throw new Error('找不到 DSH 安装目录；请在 config.json 的 dsh.installDir 指定');
  }
  return {
    executable,
    installDir,
    home: config.dsh?.home || join(stateDir, 'dsh-home'),
    provider: config.dsh?.provider || DEFAULT_PROVIDER,
    model: config.dsh?.model || DEFAULT_MODEL,
  };
}

// DSH 也会把已导入的供应商写进这个文件，桥维护默认模型、守卫和最新 provider 列表。
function updateHeadlessPatch(file, dsh) {
  const original = existsSync(file) ? readFileSync(file, 'utf8') : '[]';
  const invalid = () => new Error('DSH headless patch 格式异常，已保留原文件');
  const doc = parseDocument(original, { prettyErrors: false, logLevel: 'silent' });
  if (doc.errors.length || doc.warnings.length || !isSeq(doc.contents)) throw invalid();
  let model;
  let guard;
  let llmRow;
  for (const row of doc.contents.items) {
    if (!isMap(row)) throw invalid();
    if (row.get('id') === 'agent-default-model') {
      if (model || !isMap(row.get('config'))) throw invalid();
      model = row.get('config');
    }
    if (row.get('id') === 'llm-pi-ai' || row.get('name') === '@deepseek-ai/dsh-llm-pi-ai') {
      if (!llmRow) llmRow = row;
    }
    if (!row.has('insert')) continue;
    const entries = row.get('insert');
    if (!isSeq(entries)) throw invalid();
    for (const entry of entries.items) {
      if (!isMap(entry) || entry.get('id') !== 'lark-dsh-guard') continue;
      if (guard || entry.get('disabled') === true) throw invalid();
      guard = entry;
    }
  }
  // 模型定义属于用户级 DSH 设置；Bridge 启动时同步到 headless patch，
  // 这样 Magpie/桌面 DSH 新增模型或 provider（如 magpie-responses）无需重装。
  const providers = readSettingsProviders(readDshSettingsText(dsh));
  let providersChanged = false;
  if (providers && Object.keys(providers).length > 0) {
    if (llmRow) {
      const llmConfig = llmRow.get('config');
      if (!isMap(llmConfig)) throw invalid();
      const current = llmConfig.get('providers');
      const plain = current && typeof current.toJSON === 'function' ? current.toJSON() : current;
      if (!isDeepStrictEqual(plain, providers)) {
        llmConfig.set('providers', providers);
        providersChanged = true;
      }
    } else {
      doc.add({ id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers } });
      providersChanged = true;
    }
  }
  const name = './lark-dsh-guard.mjs';
  const config = { provider: dsh.provider, model: dsh.model };
  const modelChanged = !(model?.get('provider') === config.provider && model.get('model') === config.model &&
      guard?.get('name') === name);
  if (!modelChanged && !providersChanged) return;
  if (model) {
    model.set('provider', config.provider);
    model.set('model', config.model);
  } else {
    doc.add({ id: 'agent-default-model', config });
  }
  if (guard) guard.set('name', name);
  else doc.add({ insert: [{ id: 'lark-dsh-guard', name }] });
  doc.contents.flow = false;
  const tmp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(tmp, doc.toString({ lineWidth: 0 }), { mode: 0o600, flag: 'wx' });
  renameSync(tmp, file);
}

/** 准备桥专用的 DSH_HOME，沿用桌面环境与首次导入的模型配置。 */
export function prepareDshHome(dsh) {
  const profileDir = join(dsh.home, 'profiles', 'headless');
  mkdirSync(profileDir, { recursive: true });

  const desktopHome = join(homedir(), '.dsh');
  for (const name of ['settings.yaml', '.env']) {
    const src = join(desktopHome, name);
    const dst = join(dsh.home, name);
    if (name === 'settings.yaml' && existsSync(`${dst}.imported`)) continue;
    if (existsSync(src) && !existsSync(dst)) {
      try {
        symlinkSync(src, dst);
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
      }
    }
  }

  // 安装访客权限守卫插件（相对 patch 文件的本地模块，DSH loader 直接加载）。
  for (const [sourceName, destName] of [
    ['guard.mjs', 'lark-dsh-guard.mjs'],
    ['lark-dsh-guard-shared.mjs', 'lark-dsh-guard-shared.mjs'],
  ]) {
    const source = fileURLToPath(new URL(`../dsh-plugin/${sourceName}`, import.meta.url));
    const dest = join(profileDir, destName);
    const code = readFileSync(source, 'utf8');
    if (!existsSync(dest) || readFileSync(dest, 'utf8') !== code) {
      writeFileSync(dest, code);
    }
  }

  updateHeadlessPatch(join(profileDir, 'cordis.patch.yml'), dsh);
}

/**
 * 跑一次 DSH headless 任务。任务通过 stdin 传入，stdout 是一行一条的 JSON 事件。
 * 返回 { pid, done, stop }；done 在进程退出时 resolve，不会 reject。
 */
export function runDshTask(dsh, opts) {
  const {
    task,
    cwd,
    sessionId,
    model,
    permissionMode,
    approvalPolicy,
    guard,
    runEnv,
    pathPrepend,
    onEvent,
    onStderr,
    log,
  } = opts;
  const activeModel = typeof model === 'string' && model.trim() ? model.trim() : dsh.model;
  let patchDir = null;
  let patchPath = null;
  if (activeModel && activeModel !== dsh.model) {
    const activeProvider = resolveModelProvider(dsh, activeModel);
    patchDir = mkdtempSync(join(tmpdir(), 'lark-dsh-model-'));
    patchPath = join(patchDir, 'model.patch.yml');
    const patch = [
      '# generated by lark-dsh-bridge — per-run model override',
      '- id: agent-default-model',
      '  config:',
      `    provider: ${JSON.stringify(activeProvider)}`,
      `    model: ${JSON.stringify(activeModel)}`,
      '',
    ].join('\n');
    writeFileSync(patchPath, patch, { mode: 0o600 });
  }
  const args = ['--profile', 'headless'];
  if (patchPath) args.push('--patch', patchPath);
  args.push('--json');
  if (sessionId) args.push('--session-id', sessionId);
  if (permissionMode) args.push('--permission-mode', permissionMode);
  if (approvalPolicy) args.push('--approval-policy', approvalPolicy);

  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: dsh.home };
  delete env.DSH_PROFILE;
  delete env.LARK_DSH_GUARD_ROLE;
  delete env.LARK_DSH_GUARD_URL;
  delete env.LARK_DSH_GUARD_TOKEN;
  delete env.LARK_BRIDGE_RUN_URL;
  delete env.LARK_BRIDGE_RUN_TOKEN;
  delete env.LARK_BRIDGE_BIN;
  delete env.LARK_BRIDGE_PROFILE;
  if (guard) {
    env.LARK_DSH_GUARD_ROLE = guard.role;
    env.LARK_DSH_GUARD_URL = guard.url;
    env.LARK_DSH_GUARD_TOKEN = guard.token;
  }
  if (runEnv && typeof runEnv === 'object') Object.assign(env, runEnv);
  if (pathPrepend) env.PATH = env.PATH ? `${pathPrepend}:${env.PATH}` : pathPrepend;

  const restricted = env.LARK_BRIDGE_TASK_ONLY === '1';
  const requireGuard = opts.probe || opts.role === 'guest' || guard?.role === 'guest' || restricted;
  delete env.LARK_DSH_READY_FD;
  if (requireGuard) env.LARK_DSH_READY_FD = '3';
  const cleanupPatch = () => {
    if (!patchDir) return;
    try {
      rmSync(patchDir, { recursive: true, force: true });
    } catch {
      // 临时文件清理失败不影响任务。
    }
  };
  let child;
  try {
    child = spawn(
      dsh.executable,
      [join(dsh.installDir, 'lib', 'bin.js'), ...args],
      {
        cwd,
        env,
        stdio: requireGuard ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      },
    );
  } catch (err) {
    cleanupPatch();
    throw err;
  }
  // 子进程可能早退，stdin 写入的 EPIPE 不应变成未捕获异常。
  child.stdin.on('error', () => {});
  let ready = !requireGuard;
  let guardError = requireGuard ? '权限守卫未就绪，已阻止执行' : null;
  let readyTimer;
  if (!requireGuard) child.stdin.end(task);

  const stderrLines = [];
  const rl = createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    if (!ready || opts.probe || !line.trim()) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      log?.warn('dsh 非 JSON stdout', { line: line.slice(0, 200) });
      return;
    }
    try {
      onEvent?.(event);
    } catch (err) {
      log?.error('处理 dsh 事件失败', { error: err instanceof Error ? err.message : String(err) });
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
      clearTimeout(readyTimer);
      exited = true;
      cleanupPatch();
      resolve({ code: null, signal: null, stderrTail: stderrLines.join('\n'), spawnError: err.message });
    });
    child.on('close', (code, signal) => {
      clearTimeout(readyTimer);
      exited = true;
      cleanupPatch();
      if (stopTimer) clearTimeout(stopTimer);
      if (stderrBuf.trim()) {
        stderrLines.push(stderrBuf.trim());
        if (stderrLines.length > 20) stderrLines.shift();
      }
      const stderrTail = stderrLines.join('\n');
      if (guardError) return resolve({ code, signal, spawnError: guardError });
      if (/\bNO_ADAPTER\b/.test(stderrTail)) {
        return resolve({ code, signal, spawnError: '模型适配器不可用，请联系管理员检查模型配置' });
      }
      resolve({ code, signal, stderrTail });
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

  let stopping = false;
  const stop = (graceMs = 5000) => {
    if (exited || stopping) return;
    stopping = true;
    clearTimeout(readyTimer);
    signalTree('SIGTERM');
    stopTimer = setTimeout(() => signalTree('SIGKILL'), graceMs);
    stopTimer.unref?.();
  };

  if (requireGuard) {
    const pipe = child.stdio[3];
    const lines = createInterface({ input: pipe });
    readyTimer = setTimeout(() => stop(500), 12_000);
    readyTimer.unref?.();
    pipe.on('error', () => { if (!ready) stop(500); });
    lines.on('error', () => { if (!ready) stop(500); });
    lines.once('line', (line) => {
      if (exited || stopping) return;
      try {
        const reply = JSON.parse(line);
        if (reply.ready !== true || !Array.isArray(reply.tools)) return stop(500);
        if (restricted) {
          const tools = JSON.parse(env.LARK_BRIDGE_PLUGIN_TOOLS);
          const noTools = env.LARK_BRIDGE_COLLAB_NO_TOOLS === '1' && tools.length === 0 && reply.tools.length === 0;
          if (!noTools && (!tools.length || !tools.every(({ name }) => reply.tools.includes(name)))) {
            guardError = '任务工具未完整加载，已阻止执行';
            return stop(500);
          }
        }
      } catch {
        return stop(500);
      }
      clearTimeout(readyTimer);
      ready = true;
      guardError = null;
      if (opts.probe) stop(500);
      else child.stdin.end(task);
    });
  }
  return { pid: child.pid, done, stop };
}
