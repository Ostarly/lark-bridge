import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { latestNoticeForJob } from './notices.js';
import { createMeegoClient, planNodes } from './business-meego.js';

const ttl = 15 * 60_000;
const toast = (content, type = 'error') => ({ toast: { type, content } });
const plain = content => ({ tag: 'plain_text', content });

function intent(text) {
  if (/^(?:请|帮我)?(?:确认流转|流转确认|流转节点|确认提审流转|提审流转)[。！!]*$/.test(text)) return 'transition';
  if (/^(?:请|帮我)?(?:确认|查看|查询|核对|查一下)?(?:项目状态|流转状态|提审未流转|提审状态)[。？?]*$/.test(text)) return 'status';
  if (/^(?:请|帮我|请帮我)?(?:生成|起|取|想|给我)(?:一批|一些|几个|\d+个)?(?:项目名称|项目名|包名|主标题|副标题)/.test(text)) return 'naming';
}

function grantFor(stateDir, appId, chatId, senderId, action) {
  try {
    const file = join(stateDir, 'business-grants.json');
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 64_000) return null;
    const { grants, meegleProfiles } = JSON.parse(readFileSync(file, 'utf8'));
    const matches = grants.filter(g => g.appId === appId && g.chatId === chatId && g.senderId === senderId &&
      Array.isArray(g.actions) && g.actions.includes(action) && typeof g.projectKey === 'string' && /^[\w-]{1,80}$/.test(g.projectKey));
    if (matches.length !== 1) return null;
    const profile = meegleProfiles?.[chatId];
    if (profile != null && (typeof profile !== 'string' || !/^[a-zA-Z0-9_-]{1,40}$/.test(profile))) return null;
    return profile ? { ...matches[0], meegleProfile: profile } : matches[0];
  } catch { return null; }
}

function reportFor(stateDir, chatId) {
  const report = latestNoticeForJob(stateDir, chatId, 'daily-report', 24 * 60 * 60_000);
  if (!report || typeof report.text !== 'string' || !report.text.startsWith('📋 **多包每日通报**')) return null;
  return report;
}

function parseReport(text) {
  const section = text.split('**②')[0].split('**① 提审未流转（');
  if (section.length !== 2) return [];
  const [header, ...lines] = section[1].trim().split('\n');
  const count = Number(header.match(/^(\d+) 个）\*\*$/)?.[1]);
  if (!count || count !== lines.length || count > 20) throw new Error('通报不完整');
  return lines.map(line => {
    const row = line.match(/^- (.+?) (\d+\.\d+)(?:\.\d+)* · \d\d-\d\d \d\d:\d\d 提审 — Meego (.+)$/);
    if (!row) throw new Error('无法解析提审项');
    const [, , version, detail] = row;
    const label = line.slice(2, line.indexOf(' · '));
    const match = detail.match(/^工作项「([^「」]+)」未流转，节点「([^「」]+)」状态：/);
    if (!match || !['1.0', '1.1'].includes(version)) return { label };
    const [, name, target] = match;
    return { label, name, target, version, template: `iOS 多包${version}` };
  });
}

async function preview(client, report) {
  const rows = parseReport(report.text);
  const names = [...new Set(rows.map(r => r.name).filter(Boolean))];
  const items = names.length ? await client.items(names) : [];
  const lines = [], plans = [];
  for (const row of rows) {
    const matches = items.filter(i => i.name === row.name && i.template === row.template);
    if (!row.name || matches.length !== 1 || plans.some(p => p.id === matches[0].id)) {
      lines.push(`${row.label}：跳过，缺少唯一匹配的受支持工作项。`);
      continue;
    }
    const item = matches[0];
    const { path, steps } = planNodes(await client.nodes(item.id), row.version);
    const target = path.at(-1);
    if (target.name !== row.target) throw new Error('目标不符');
    const detail = steps.length ? `待确认：${steps.map(n => n.name).join(' → ')}` : '目标已完成，无需流转';
    lines.push(`${row.label} · ${item.name} #${item.id}（${item.status}）\n${target.name}：${target.status}。${detail}`);
    if (steps.length) plans.push({ ...row, id: item.id, path, steps });
  }
  return { lines, plans };
}

function card(id, text, actionable, title) {
  const button = (choice, label) => ({ tag: 'button', type: choice === 'confirm' ? 'primary' : 'default', text: plain(label),
    behaviors: [{ type: 'callback', value: { cmd: 'business_transition', id, choice } }] });
  return { schema: '2.0', config: { update_multi: true },
    header: { title: plain(title ?? (actionable ? 'Meego 流转草稿 · 尚未执行' : 'Meego 流转结果')), template: 'blue' },
    body: { elements: [{ tag: 'div', text: plain(text) },
      ...(actionable ? [button('confirm', '确认完成上述节点'), button('cancel', '取消')] : [])] } };
}

// 单 profile 单实例。只在内存中保存短期草稿，重启、过期或撤权后旧按钮不能执行。
export function createBusinessGrants({ stateDir, appId, channel, access, client, log, isClosed }) {
  const drafts = new Map(), seen = new Map(), busy = new Set();
  function allowed(chatId, senderId, action) {
    if (isClosed() || access.isGroupEnabled(chatId) !== true) return null;
    return grantFor(stateDir, appId, chatId, senderId, action);
  }
  function sameAccount(grant, expected) {
    return grant?.projectKey === expected.projectKey && grant.meegleProfile === expected.meegleProfile;
  }
  function current(draft) {
    const grant = allowed(draft.chatId, draft.senderId, 'transition');
    const report = reportFor(stateDir, draft.chatId);
    return draft.expires > Date.now() && sameAccount(grant, draft) &&
      report?.sentAt === draft.report.sentAt && report.text === draft.report.text;
  }
  function prune() {
    for (const [key, expires] of seen) if (expires <= Date.now()) seen.delete(key);
    for (const [key, d] of drafts) if (d.expires <= Date.now()) drafts.delete(key);
  }
  async function handle(ctx) {
    const { msg, chatId, senderId, text, sendOpts } = ctx;
    if (!stateDir || !ctx.guest || ctx.pluginSource !== 'user' || msg.chatType !== 'group' ||
        msg.senderType !== 'user' || msg.senderIsBot || !msg.messageId || !senderId || !chatId || !appId ||
        msg.senderId !== senderId || msg.chatId !== chatId || msg.resources?.length) return false;
    const action = intent(text);
    if (!action) return false;
    const grant = allowed(chatId, senderId, action);
    if (!grant) return false;
    if (action === 'naming') {
      ctx.namingOnly = true;
      ctx.noRelay = true;
      ctx.scope += ':naming';
      return false;
    }
    prune();
    const key = JSON.stringify([chatId, senderId, msg.messageId]);
    if (seen.has(key)) return true;
    if (busy.has(grant.projectKey)) {
      await channel.send(chatId, { markdown: '正在流转，请稍后再核对状态。' }, sendOpts);
      return true;
    }
    seen.set(key, Date.now() + ttl);
    const say = markdown => channel.send(chatId, { markdown }, sendOpts);
    const report = reportFor(stateDir, chatId);
    if (!report) { await say('本群没有有效的当日通报，未执行流转。'); return true; }
    try {
      const api = client ?? createMeegoClient(grant.projectKey, undefined, grant.meegleProfile);
      const { plans, lines } = await preview(api, report);
      if (!sameAccount(allowed(chatId, senderId, action), grant)) return true;
      if (action === 'status' || !plans.length) {
        await say(`${lines.join('\n\n') || '本期没有待流转项。'}\n\n仅查询，未执行流转。`);
        return true;
      }
      const id = randomUUID();
      const draft = { chatId, senderId, projectKey: grant.projectKey, meegleProfile: grant.meegleProfile,
        plans, report, api, sendOpts, expires: Date.now() + ttl };
      if (!current(draft)) throw new Error('旧通报');
      const body = `${lines.join('\n\n')}\n\n仅在确认以上前置工作均已完成后点击。15 分钟内仅本人有效。`;
      const sent = await channel.send(chatId, { card: card(id, body, true) }, sendOpts);
      draft.cardId = typeof sent === 'string' ? sent : sent?.messageId;
      if (!draft.cardId) throw new Error('无法绑定卡片');
      drafts.set(id, draft);
    } catch {
      await say('未能核对完整通报、节点或确认卡，未执行流转。请稍后重试。');
    }
    return true;
  }

  async function finish(d, result) {
    try { await channel.updateCard(d.cardId, card(null, result, false)); }
    catch { await channel.send(d.chatId, { markdown: result }, d.sendOpts); }
  }

  async function execute(d) {
    const verified = [];
    let active = '';
    try {
      const fresh = await preview(d.api, d.report);
      if (JSON.stringify(fresh.plans) !== JSON.stringify(d.plans)) throw new Error('计划已变化');
      for (const plan of d.plans) {
        const remaining = plan.steps.map(s => s.key);
        const structure = path => JSON.stringify(path.map(({ key, parents }) => [key, parents]));
        const read = async () => {
          const now = planNodes(await d.api.nodes(plan.id), plan.version);
          if (structure(now.path) !== structure(plan.path) || JSON.stringify(now.steps.map(s => s.key)) !== JSON.stringify(remaining)) {
            throw new Error('依赖或状态变化');
          }
          return now;
        };
        let now = await read();
        for (const step of plan.steps) {
          active = `${plan.name} · ${step.name}`;
          if (now.steps[0]?.status !== 'doing' || !current(d)) throw new Error('不可操作');
          await d.api.confirm(plan.id, step.key);
          remaining.shift();
          now = await read();
          verified.push(active);
          active = '';
        }
      }
    } catch {
      return finish(d, `已停止，未确认全部成功。${active ? `请核对：${active}。` : '请重新核对通报、授权与节点。'}\n回读通过：${verified.join('、') || '无'}。未自动重试。`);
    }
    await finish(d, `已完成并回读验证：\n${verified.join('\n')}\n仅处理已确认的工作项。`);
  }

  function action(evt) {
    prune();
    const { id, choice } = evt.action.value;
    const d = drafts.get(id);
    if (!d || d.chatId !== evt.chatId || d.cardId !== evt.messageId || d.senderId !== evt.operator?.openId ||
        !['confirm', 'cancel'].includes(choice) || !current(d)) return toast('无权操作或草稿失效，请重新查询');
    if (busy.has(d.projectKey)) return toast('空间正在流转，请稍后重新核对');
    drafts.delete(id);
    const failed = () => log.warn('业务流转结果通知失败');
    if (choice === 'cancel') {
      void finish(d, '已取消，未执行流转。').catch(failed);
      return toast('已取消', 'success');
    }
    for (const [otherId, other] of drafts) {
      if (other.projectKey === d.projectKey && other.plans.some(a => d.plans.some(b => a.id === b.id))) drafts.delete(otherId);
    }
    busy.add(d.projectKey);
    void (async () => {
      try { await channel.updateCard(d.cardId, card(null, '处理中···', false, 'Meego 流转处理中')); } catch { }
      await execute(d);
    })().catch(failed).finally(() => busy.delete(d.projectKey));
    return toast('正在核对并执行，请以回读结果为准', 'success');
  }
  return { handle, action, namingAllowed: ctx => Boolean(allowed(ctx.chatId, ctx.senderId, 'naming')) };
}
