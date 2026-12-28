import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { applyDshEvent, createRunState } from '../card.js';
import { taskCostUsd } from '../pricing.js';
import { SessionStore } from '../sessions.js';
import { buildInvocation } from '../tasks/runner.js';

/**
 * 真实 Runtime 适配器：协作 Job 使用独立的 session 记录文件与 sessionKey，
 * 不接入群聊会话；角色以受限访客方式运行，权限按合同角色只读/受控写入。
 */
export function createRuntimeExecutor({
  runtime, config, stateDir, profile, guardUrl, approvals, pricingSnapshot, log, delegation,
} = {}) {
  if (!runtime?.runTask) throw new Error('createRuntimeExecutor 需要 agent runtime');
  const sessions = new SessionStore(join(stateDir, 'collaboration', 'collab-sessions.json'));
  const active = new Map();
  let closing = false;

  async function execute(ctx) {
    const token = randomBytes(16).toString('hex');
    const ephemeral = ctx.role === 'intent' || ctx.role === 'permission';
    const delegated = delegation?.bind(ctx, () => active.has(token));
    const saved = ephemeral ? {} : sessions.get(ctx.sessionKey) || {};
    const cwd = ctx.workdir || runtime.guestCwd || config.workspace;
    const state = createRunState({
      cwd,
      model: runtime.model,
      pricing: undefined,
      stopId: ctx.sessionKey,
      agentLabel: runtime.label,
    });
    if (pricingSnapshot) {
      try {
        state.priceForModel = await pricingSnapshot();
        state.pricing = state.priceForModel(runtime.model);
      } catch {
        state.pricing = undefined;
      }
    }
    if (closing) throw Object.assign(new Error('协作运行已停止'), { code: 'runtime_closed_before_start' });
    const runCtx = {
      taskOnly: true,
      delegated,
      token,
      stopId: ctx.sessionKey,
      role: 'guest',
      scope: ctx.sessionKey,
      chatId: '',
      threadId: null,
      guest: { openId: 'collab', name: 'collaboration' },
      groupName: null,
      chatType: 'collab',
      cwd,
      sendOpts: {},
      attachments: [],
      attachmentDir: null,
      relayChain: [],
      requester: { openId: 'collab', name: 'collaboration' },
      peerWaiters: new Map(),
      guestAccessCheck: () => false,
      roundAllowed: new Set(),
      updateCard: null,
      requestStop: () => {},
      onPendingChange: () => {},
      onPeerPendingChange: () => {},
      startedAt: Date.now(),
      directOwnerMessageId: null,
      requestText: '',
    };
    let finalEvent = null;
    let runError = null;
    let timedOut = false;
    let run = null;
    const stopRun = () => run?.stop?.();
    active.set(token, { stop: stopRun });
    let timer = null;
    try {
      approvals?.registerRun?.(token, runCtx);
      const invocation = buildInvocation({
        runtime,
        ctx: { taskOnly: true },
        cwd,
        agentCwd: cwd,
        sessionId: saved.sessionId,
        role: 'guest',
        model: runtime.model,
        permissionMode: ctx.permissionMode,
        approvalPolicy: ctx.approvalPolicy ?? 'never',
        guardUrl,
        token,
        profile,
        pluginTools: delegated?.tools || [],
        task: delegated ? `${ctx.prompt}\n只使用随任务提供的材料、本轮草稿与公开资料。冻结成果全文已在输入中，不要搜索本机或个人消息。必要的额外飞书文档通过 collab_document 向 Manager 申请，拒绝后不要重试。` : ctx.prompt,
        onEvent: (event) => {
          if (!event || typeof event !== 'object') return;
          if (!ephemeral && event.sessionId && ['session', 'final', 'error'].includes(event.type)) {
            sessions.patch(ctx.sessionKey, { sessionId: event.sessionId, cwd, agentType: runtime.type });
          }
          if (event.type === 'session') return;
          if (event.type === 'final' || event.type === 'error') {
            if (finalEvent?.type !== 'error') finalEvent = event;
            return;
          }
          applyDshEvent(state, event);
        },
        onStderr: (line) => log?.debug?.('collab runtime stderr', {
          sessionKey: ctx.sessionKey, line: String(line).slice(0, 300),
        }),
        log,
      });
      invocation.runEnv.LARK_BRIDGE_COLLAB_WEB = delegated ? '1' : '';
      invocation.runEnv.LARK_BRIDGE_COLLAB_NO_TOOLS = delegated ? '' : '1';
      run = runtime.runTask(invocation);
      active.set(token, { jobId: ctx.job?.jobId, stop: () => run.stop?.() });
      if (Number.isFinite(ctx.timeoutMs) && ctx.timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          run.stop?.();
        }, ctx.timeoutMs);
        timer.unref?.();
      }
      const exit = await run.done;
      if (timedOut) throw new Error('协作运行超时');
      if (exit?.spawnError) throw new Error(exit.spawnError);
      if (exit?.signal) throw new Error(`协作运行被信号中断：${exit.signal}`);
      if (finalEvent?.type === 'error') {
        throw new Error(finalEvent.message || finalEvent.reason?.error?.message || '协作运行失败');
      }
      if (finalEvent?.reason?.kind === 'error') {
        throw new Error(finalEvent.reason?.error?.message || '协作运行失败');
      }
      if (typeof exit?.code === 'number' && exit.code !== 0) {
        throw new Error(`协作运行退出码 ${exit.code}`);
      }
      const cost = taskCostUsd(state);
      return {
        text: typeof finalEvent?.text === 'string' ? finalEvent.text : '',
        costUsd: Number.isFinite(cost) ? cost : null,
      };
    } catch (err) {
      runError = err;
      const cost = taskCostUsd(state);
      if (Number.isFinite(cost) && err instanceof Error) err.costUsd = cost;
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      active.delete(token);
      approvals?.finishRun?.(token);
      if (runError && log?.warn) {
        log.warn('协作运行失败', { sessionKey: ctx.sessionKey, error: runError.message });
      }
    }
  }

  execute.stopJob = (jobId) => {
    for (const item of active.values()) if (item.jobId === jobId) item.stop();
  };
  execute.stopAll = () => {
    closing = true;
    for (const item of active.values()) {
      try { item.stop?.(); } catch { /* 尽力停止 */ }
    }
  };
  execute.sessions = sessions;
  return execute;
}
