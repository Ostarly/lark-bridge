import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expandHome } from './config.js';
import { computeCost, formatUsd } from './pricing.js';

const RESULT_START = '<!-- lark-bridge:result:start -->';
const RESULT_END = '<!-- lark-bridge:result:end -->';

function messageOf(err) {
  return err instanceof Error ? err.message : String(err);
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function excerpt(text, max) {
  const s = String(text ?? '').trim();
  if (!s) return '';
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function replaceResultSection(description, section) {
  const source = String(description ?? '');
  const start = source.indexOf(RESULT_START);
  const end = source.indexOf(RESULT_END);
  if (start !== -1 && end > start) {
    return `${source.slice(0, start)}${section}${source.slice(end + RESULT_END.length)}`;
  }
  return `${source.trimEnd()}\n\n${section}\n`;
}

function readPendingFile(file) {
  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.issues && typeof parsed.issues === 'object') {
        return parsed;
      }
    }
  } catch {
    // 损坏/缺失按空状态处理。
  }
  return { version: 1, issues: {} };
}

function writePendingFile(file, pending) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(pending, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function readLinearApiKey({ config, rootDir, env = process.env } = {}) {
  const lc = config?.linear ?? {};
  const envName = lc.apiKeyEnv || 'LINEAR_API_KEY';
  const fromEnv = env?.[envName];
  if (typeof fromEnv === 'string' && fromEnv.trim()) {
    return { key: fromEnv.trim(), source: `env:${envName}` };
  }
  const file = lc.apiKeyFile ? expandHome(lc.apiKeyFile) : join(rootDir ?? '', 'linear.secret');
  try {
    if (existsSync(file)) {
      const key = readFileSync(file, 'utf8').trim();
      if (key) return { key, source: `file:${file}` };
    }
  } catch {
    // 读取失败时按没有 key 处理。
  }
  return null;
}

const ISSUE_FIELDS = `
  id
  identifier
  url
  title
  description
  createdAt
  completedAt
  canceledAt
  state { id name type }
`;

// Linear 会按请求的 first 值估算复杂度；把 teams/projects/states 全嵌套放大会触发
// “Query too complex”。先取团队列表，再逐个团队取项目和状态，避免一次性展开。
const DISCOVER_QUERY = `
  query LinearDiscover {
    viewer { id name email }
    teams(first: 100) {
      nodes {
        id
        name
        key
      }
    }
  }
`;

const TEAM_DETAIL_QUERY = `
  query LinearTeamDetail($teamId: String!) {
    team(id: $teamId) {
      id
      name
      key
      projects(first: 100) { nodes { id name } }
      states(first: 100) { nodes { id name type } }
    }
  }
`;

const TEAM_LABELS_QUERY = `
  query LinearTeamLabels($teamId: String!) {
    team(id: $teamId) {
      labels(first: 100) { nodes { id name } }
    }
  }
`;

const ISSUE_GET_QUERY = `
  query LinearIssueGet($id: String!) {
    issue(id: $id) { ${ISSUE_FIELDS} }
  }
`;

const ISSUE_CREATE_MUTATION = `
  mutation LinearIssueCreate($input: IssueCreateInput!) {
    issueCreate(input: $input) {
      success
      issue { ${ISSUE_FIELDS} }
    }
  }
`;

const ISSUE_UPDATE_MUTATION = `
  mutation LinearIssueUpdate($id: String!, $input: IssueUpdateInput!) {
    issueUpdate(id: $id, input: $input) {
      success
      issue { ${ISSUE_FIELDS} }
    }
  }
`;

function isRetryableGraphqlError(error) {
  const code = error?.extensions?.code;
  return code === 'RATELIMITED' || code === 'INTERNAL_ERROR' || code === 'RATE_LIMIT';
}

/** Linear GraphQL 客户端（personal API key；不打印 key）。 */
function createLinearClient({ apiKey, endpoint, fetchImpl = fetch, log }) {
  async function request(query, variables, { retries = 2 } = {}) {
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      let response;
      try {
        const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(12000) : undefined;
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: apiKey,
            'user-agent': 'lark-bridge',
          },
          body: JSON.stringify({ query, variables }),
          signal,
        });
      } catch (err) {
        lastError = new Error(`Linear 网络请求失败：${messageOf(err)}`);
        lastError.retryable = true;
        if (attempt < retries) {
          await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
          continue;
        }
        throw lastError;
      }
      const text = await response.text();
      let payload;
      try {
        payload = text ? JSON.parse(text) : {};
      } catch {
        payload = null;
      }
      if (!response.ok) {
        const msg = payload?.errors?.[0]?.message || payload?.message || text.slice(0, 200) || `HTTP ${response.status}`;
        const retryable = response.status === 429 || response.status >= 500;
        lastError = new Error(`Linear HTTP ${response.status}：${msg}`);
        if (retryable) {
          lastError.retryable = true;
          if (attempt < retries) {
            await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
            continue;
          }
        }
        throw lastError;
      }
      if (!payload) {
        lastError = new Error('Linear 返回了非 JSON 响应');
        lastError.retryable = true;
        if (attempt < retries) continue;
        throw lastError;
      }
      if (Array.isArray(payload.errors) && payload.errors.length > 0) {
        const first = payload.errors[0];
        lastError = new Error(`Linear GraphQL 错误：${first?.message || '未知错误'}`);
        if (isRetryableGraphqlError(first)) {
          lastError.retryable = true;
          if (attempt < retries) {
            await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
            continue;
          }
        }
        throw lastError;
      }
      return payload.data ?? {};
    }
    throw lastError ?? new Error('Linear 请求失败');
  }

  async function fetchIssue(id) {
    const data = await request(ISSUE_GET_QUERY, { id });
    return data?.issue ?? null;
  }

  return {
    async discover() {
      const base = await request(DISCOVER_QUERY, {});
      const nodes = [];
      for (const team of base?.teams?.nodes ?? []) {
        if (!team?.id) {
          nodes.push(team);
          continue;
        }
        const detail = await request(TEAM_DETAIL_QUERY, { teamId: team.id });
        nodes.push({
          ...team,
          projects: detail?.team?.projects ?? { nodes: [] },
          states: detail?.team?.states ?? { nodes: [] },
        });
      }
      return { ...base, teams: { ...(base?.teams ?? {}), nodes } };
    },
    async teamLabels(teamId) {
      const data = await request(TEAM_LABELS_QUERY, { teamId });
      return data?.team?.labels?.nodes ?? [];
    },
    async getIssue(id) {
      return fetchIssue(id);
    },
    async updateIssue(id, input) {
      const data = await request(ISSUE_UPDATE_MUTATION, { id, input });
      if (!data?.issueUpdate?.success || !data.issueUpdate.issue) {
        throw new Error('Linear issueUpdate 未成功');
      }
      return data.issueUpdate.issue;
    },
    async createIssue(input) {
      const issueInput = { ...input, id: input.id || randomUUID() };
      let lastError;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const data = await request(ISSUE_CREATE_MUTATION, { input: issueInput }, { retries: 0 });
          if (!data?.issueCreate?.success || !data.issueCreate.issue) {
            throw new Error('Linear issueCreate 未成功');
          }
          return data.issueCreate.issue;
        } catch (err) {
          lastError = err;
          // 服务端可能已经落单，只是响应丢失。客户端 UUID 让回查和重试都指向同一张 issue。
          try {
            const existing = await fetchIssue(issueInput.id);
            if (existing) return existing;
          } catch {
            // 查询也失败时，仍可用同一 UUID 重试，不会产生重复 issue。
          }
          if (!err.retryable || attempt === 2) throw err;
          await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
        }
      }
      throw lastError ?? new Error('Linear issueCreate 未成功');
    },
  };
}

export async function discoverLinear({ apiKey, endpoint, fetchImpl = fetch } = {}) {
  if (!apiKey) throw new Error('缺少 Linear API key');
  const client = createLinearClient({ apiKey, endpoint: endpoint || 'https://api.linear.app/graphql', fetchImpl });
  return client.discover();
}

function resolveSettings({ data, linear, log }) {
  const teams = data?.teams?.nodes ?? [];
  const viewer = data?.viewer ?? null;
  const wantTeam = linear.team;
  const wantProject = linear.project;
  const team = teams.find(
    (item) =>
      item.id === wantTeam ||
      item.key?.toLowerCase() === wantTeam?.toLowerCase() ||
      item.name?.toLowerCase() === wantTeam?.toLowerCase(),
  );
  if (!team) throw new Error(`找不到 Linear 团队「${wantTeam}」`);
  const projects = team.projects?.nodes ?? [];
  const project = projects.find(
    (item) =>
      item.id === wantProject || item.name?.toLowerCase() === wantProject?.toLowerCase(),
  );
  if (!project) throw new Error(`团队「${team.name}」下找不到 Linear 项目「${wantProject}」`);

  const stateNodes = team.states?.nodes ?? [];
  const roleTypes = {
    todo: ['unstarted'],
    inProgress: ['started'],
    done: ['completed'],
    canceled: ['canceled'],
  };
  const states = {};
  for (const [role, types] of Object.entries(roleTypes)) {
    const override = linear.states?.[role];
    let found = null;
    if (override) {
      found = stateNodes.find(
        (state) =>
          state.id === override || state.name?.toLowerCase() === override.toLowerCase(),
      );
      if (!found) {
        log?.warn?.('Linear 状态覆盖未找到，回退到按类型选择', { role, override });
      }
    }
    if (!found) {
      for (const type of types) {
        found = stateNodes.find((state) => state.type === type);
        if (found) break;
      }
    }
    states[role] = found || null;
  }

  let assigneeId = null;
  if (linear.assignee && linear.assignee !== 'none') {
    if (linear.assignee === 'viewer') assigneeId = viewer?.id ?? null;
    else assigneeId = linear.assignee;
  }

  return { viewer, team, project, states, assigneeId };
}

export async function initLinear({ config, rootDir, stateDir, log, fetchImpl = fetch } = {}) {
  const linear = config?.linear;
  if (!linear) throw new Error('缺少 linear 配置');
  if (!linear.enabled) throw new Error('Linear 未启用');
  if (!linear.team || !linear.project) {
    throw new Error('linear.team / linear.project 未配置');
  }
  const keyInfo = readLinearApiKey({ config, rootDir });
  if (!keyInfo) {
    throw new Error('未找到 Linear API key（设置 LINEAR_API_KEY 或 ~/.lark-dsh-bridge/linear.secret）');
  }
  const endpoint = linear.endpoint || 'https://api.linear.app/graphql';
  const client = createLinearClient({ apiKey: keyInfo.key, endpoint, fetchImpl, log });
  const data = await client.discover();
  const resolved = resolveSettings({ data, linear, log });

  const labelIds = [];
  if (Array.isArray(linear.labels) && linear.labels.length > 0) {
    try {
      const nodes = await client.teamLabels(resolved.team.id);
      for (const wanted of linear.labels) {
        const found = nodes.find(
          (label) => label.id === wanted || label.name?.toLowerCase() === wanted.toLowerCase(),
        );
        if (found) labelIds.push(found.id);
        else log?.warn?.('未找到 Linear label，已跳过', { label: wanted });
      }
    } catch (err) {
      log?.warn?.('获取 Linear labels 失败，忽略 labels 配置', { error: messageOf(err) });
    }
  }

  const pendingFile = join(stateDir ?? rootDir ?? '.', 'linear-pending.json');
  let pending = readPendingFile(pendingFile);
  const inflight = new Set();
  const track = (promise) => {
    inflight.add(promise);
    promise.finally(() => inflight.delete(promise));
  };
  const service = {
    enabled: true,
    log,
    team: resolved.team,
    project: resolved.project,
    states: resolved.states,
    labels: labelIds,
    assigneeId: resolved.assigneeId,
    viewer: resolved.viewer,
    resultExcerptChars: linear.resultExcerptChars || 1500,
    pendingFile,
    track,
    async flush() {
      while (inflight.size > 0) {
        await Promise.allSettled([...inflight]);
      }
    },
    pendingCount: () => Object.keys(pending.issues).length,
    addPending(issue, title) {
      if (!issue?.id) return;
      pending.issues[issue.id] = {
        issueId: issue.id,
        identifier: issue.identifier,
        url: issue.url,
        title: title ?? issue.title ?? '',
        createdAt: issue.createdAt,
        updatedAt: Date.now(),
      };
      writePendingFile(pendingFile, pending);
    },
    updatePending(issueId, patch) {
      const cur = pending.issues[issueId];
      if (!cur) return;
      pending.issues[issueId] = { ...cur, ...patch, updatedAt: Date.now() };
      writePendingFile(pendingFile, pending);
    },
    removePending(issueId) {
      if (!(issueId in pending.issues)) return;
      delete pending.issues[issueId];
      writePendingFile(pendingFile, pending);
    },
    async createIssue(details) {
      const input = {
        teamId: resolved.team.id,
        projectId: resolved.project.id,
        title: details.title,
        description: details.description,
      };
      if (resolved.states.todo?.id) input.stateId = resolved.states.todo.id;
      if (labelIds.length > 0) input.labelIds = labelIds;
      if (resolved.assigneeId) input.assigneeId = resolved.assigneeId;
      if (details.parentIssue?.id) input.parentId = details.parentIssue.id;
      return client.createIssue(input);
    },
    getIssue(id) {
      return client.getIssue(id);
    },
    updateIssue(id, input) {
      return client.updateIssue(id, input);
    },
    createRunHandle(details) {
      return new LinearRunHandle(service, details);
    },
    async reconcilePending() {
      const entries = Object.values(pending.issues).map((entry) => ({ ...entry }));
      if (entries.length === 0) return { total: 0, reconciled: 0 };
      log?.info?.('Linear 对账开始', { count: entries.length });
      let reconciled = 0;
      for (const entry of entries) {
        try {
          const issue = await client.getIssue(entry.issueId);
          if (!issue) {
            service.removePending(entry.issueId);
            continue;
          }
          const type = issue.state?.type;
          if (type === 'completed' || type === 'canceled') {
            // 人工或远端已经是终态：保留远端状态和描述，只移除本地待写回记录。
            service.removePending(entry.issueId);
            continue;
          }
          const localTerminal =
            entry.terminal === 'done' || entry.terminal === 'canceled' ? entry.terminal : null;
          let footer;
          let stateId;
          if (localTerminal) {
            stateId = resolved.states[localTerminal]?.id;
            footer = typeof entry.footer === 'string' ? entry.footer : null;
            if (!footer) {
              log?.warn?.('Linear 终态记录缺少 footer，仅补状态', {
                issue: entry.identifier || entry.issueId,
                terminal: localTerminal,
              });
            }
          } else {
            stateId = resolved.states.canceled?.id;
            const now = Date.now();
            const createdMs = Date.parse(issue.createdAt || '') || now;
            const endMs = Math.max(now, createdMs);
            footer = [
              RESULT_START,
              '---',
              '**执行结果**：已取消（桥重启，任务已中止）',
              `**创建时间**：${issue.createdAt || '—'}`,
              `**取消时间**：${new Date(endMs).toISOString()}`,
              `**总耗时**：${formatDuration(Math.max(0, endMs - createdMs))}（含排队）`,
              '**执行耗时**：—',
              '**结果摘要**：桥重启，任务未完成',
              RESULT_END,
            ].join('\n');
          }
          const input = {};
          if (stateId) input.stateId = stateId;
          if (footer) input.description = replaceResultSection(issue.description || '', footer);
          await client.updateIssue(entry.issueId, input);
          service.removePending(entry.issueId);
          reconciled += 1;
        } catch (err) {
          log?.warn?.('Linear 对账失败，保留待下次处理', {
            issue: entry.identifier || entry.issueId,
            error: messageOf(err),
          });
        }
      }
      log?.info?.('Linear 对账完成', { total: entries.length, reconciled });
      return { total: entries.length, reconciled };
    },
  };

  log?.info?.('Linear 已启用', {
    team: resolved.team.name,
    project: resolved.project.name,
    states: Object.fromEntries(
      Object.entries(resolved.states).map(([role, state]) => [role, state?.name || null]),
    ),
    assignee: resolved.assigneeId ? 'configured' : 'none',
  });
  return service;
}

export async function createLinearService(opts) {
  const linear = opts?.config?.linear;
  if (!linear || !linear.configured || !linear.enabled) return null;
  try {
    return await initLinear(opts);
  } catch (err) {
    opts?.log?.warn?.('Linear 初始化失败，本次不创建 task issue', { error: messageOf(err) });
    return null;
  }
}

class LinearRunHandle {
  constructor(service, { title, description, parentIssue, kind }) {
    this.service = service;
    this.kind = kind || 'owner';
    this.title = title;
    this.description = description;
    this.parentIssue = parentIssue || null;
    this.issue = null;
    this.terminal = false;
    this.terminalState = null;
    this.reason = null;
    this.runState = null;
    this.finishedAt = null;
    this.childIssues = new Map();
    this.chain = Promise.resolve();
    this.enqueue(() => this._create(), 'create');
  }

  enqueue(task, label) {
    this.chain = this.chain
      .then(task)
      .catch((err) => {
        this.service.log?.warn?.('Linear 同步失败', {
          label,
          issue: this.issue?.identifier || null,
          error: messageOf(err),
        });
      });
    this.service.track?.(this.chain);
    return this.chain;
  }

  idle() {
    return this.chain;
  }

  issueRef() {
    return this.issue
      ? { id: this.issue.id, identifier: this.issue.identifier, url: this.issue.url }
      : null;
  }

  addChildIssue(ref) {
    if (!ref || (!ref.id && !ref.identifier)) return;
    const key = ref.identifier || ref.id;
    this.childIssues.set(key, {
      id: ref.id,
      identifier: ref.identifier,
      url: ref.url,
    });
  }

  async _create() {
    const issue = await this.service.createIssue({
      title: this.title,
      description: this.description,
      parentIssue: this.parentIssue,
    });
    this.issue = issue;
    this.service.addPending(issue, this.title);
    if (this.terminal) this._persistTerminal();
    this.service.log?.info?.('Linear issue 已创建', {
      issue: issue.identifier,
      url: issue.url,
      kind: this.kind,
    });
  }

  async _applyState(role, issueId) {
    const stateId = this.service.states[role]?.id;
    if (!stateId) return;
    const issue = await this.service.updateIssue(issueId, { stateId });
    this.issue = { ...this.issue, ...issue };
    this.service.updatePending(issueId, { state: role });
  }

  _persistTerminal() {
    if (!this.issue || !this.terminalState) return;
    this.service.updatePending(this.issue.id, {
      terminal: this.terminalState,
      footer: this._buildFooter(this.issue, null),
      finishedAt: this.finishedAt ?? Date.now(),
    });
  }

  started() {
    if (this.terminal) return;
    this.enqueue(async () => {
      if (!this.issue) return;
      await this._applyState('inProgress', this.issue.id);
    }, 'started');
  }

  finished(state) {
    if (this.terminal) return;
    this.terminal = true;
    this.runState = state || null;
    this.finishedAt = state?.finishedAt ?? Date.now();
    this.terminalState = state?.terminal === 'done' ? 'done' : 'canceled';
    if (this.terminalState === 'canceled') {
      if (state?.terminal === 'error') this.reason = `出错：${state.error || '未知错误'}`;
      else if (state?.terminal === 'timeout') this.reason = `超时：${state.timeoutText || '已超时'}`;
      else if (state?.terminal === 'interrupted') this.reason = '任务已中止';
      else this.reason = '运行失败';
    }
    this._persistTerminal();
    this.enqueue(() => this._finish(), 'finished');
  }

  cancel(reason) {
    if (this.terminal) return;
    this.terminal = true;
    this.terminalState = 'canceled';
    this.reason = reason || '排队中被停止';
    this.finishedAt = Date.now();
    this.runState = null;
    this._persistTerminal();
    this.enqueue(() => this._finish(), 'cancel');
  }

  _buildFooter(issue, current) {
    const createdIso = current?.createdAt || issue?.createdAt || new Date().toISOString();
    const createdMs = Date.parse(createdIso);
    const createdMsSafe = Number.isFinite(createdMs) ? createdMs : this.finishedAt;
    const localEndMs = this.finishedAt ?? Date.now();
    const endMs = Math.max(localEndMs, createdMsSafe);
    const endIso =
      (this.terminalState === 'done' ? current?.completedAt : current?.canceledAt) ||
      new Date(endMs).toISOString();
    const totalMs = Math.max(0, endMs - createdMsSafe);
    const state = this.runState;
    const execMs =
      state?.startedAt && state?.finishedAt ? Math.max(0, state.finishedAt - state.startedAt) : null;
    const statusText =
      this.terminalState === 'done'
        ? '已完成'
        : `已取消（${this.reason || '任务未成功'}）`;
    const lines = [
      RESULT_START,
      '---',
      `**执行结果**：${statusText}`,
      `**创建时间**：${createdIso}`,
      this.terminalState === 'done' ? `**完成时间**：${endIso}` : `**取消时间**：${endIso}`,
      `**总耗时**：${formatDuration(totalMs)}（含排队）`,
      `**执行耗时**：${execMs === null ? '—' : formatDuration(execMs)}`,
    ];
    if (state?.pricing !== undefined) {
      if (state.pricing === null) lines.push('**费用**：暂不可用（未取到模型单价）');
      else lines.push(`**费用**：${formatUsd(computeCost(state.usageTotals, state.pricing))}`);
    }
    if (this.terminalState === 'done') {
      const lastText = [...(state?.blocks ?? [])].reverse().find((b) => b.kind === 'text' && b.content.trim());
      const result = (state?.finalText || '').trim() || lastText?.content?.trim() || '（没有返回内容）';
      lines.push('**结果摘要**：', excerpt(result, this.service.resultExcerptChars || 1500));
    } else if (state?.finalText) {
      lines.push('**结果摘要**：', excerpt(state.finalText, this.service.resultExcerptChars || 1500));
    }
    if (this.childIssues.size > 0) {
      lines.push('**协作子任务**：');
      for (const child of this.childIssues.values()) {
        const label = child.identifier || child.id || 'subtask';
        lines.push(child.url ? `- [${label}](${child.url})` : `- ${label}`);
      }
    }
    lines.push(RESULT_END);
    return lines.join('\n');
  }

  async _finish() {
    if (!this.issue) return;
    this._persistTerminal();
    const issueId = this.issue.id;
    let current = null;
    try {
      current = await this.service.getIssue(issueId);
    } catch (err) {
      this.service.log?.warn?.('获取 Linear issue 当前描述失败，保留待下次补写', {
        issue: this.issue.identifier,
        error: messageOf(err),
      });
      return;
    }
    const footer = this._buildFooter(this.issue, current);
    const input = {};
    const stateId =
      this.terminalState === 'done'
        ? this.service.states.done?.id
        : this.service.states.canceled?.id;
    if (stateId) input.stateId = stateId;
    if (current !== null) {
      input.description = replaceResultSection(current.description || this.description, footer);
    }
    const updated = await this.service.updateIssue(issueId, input);
    this.issue = { ...this.issue, ...updated };
    this.service.removePending(issueId);
    this.service.log?.info?.('Linear issue 已更新', {
      issue: this.issue.identifier,
      status: this.terminalState,
    });
  }
}
