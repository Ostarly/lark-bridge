import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createLarkChannel } from '@larksuite/channel';
import { AccessStore } from './access.js';
import { ActiveRunStore } from './active-runs.js';
import { ApprovalManager } from './approvals.js';
import { createBridge } from './bridge.js';
import { createCollaborationService } from './collaboration/service.js';
import { expandHome, loadConfig } from './config.js';
import { createCronScheduler } from './cron.js';
import { resolveAgentRuntime } from './agent-runtime.js';
import { checkStartup } from './startup-check.js';
import { startGuardServer } from './guard-server.js';
import { InstanceLock } from './lock.js';
import { cleanupOldMedia } from './media.js';
import { createLinearService } from './linear.js';
import { errorMessage, initLog, log } from './log.js';
import { appendNotice } from './notices.js';
import { createPricingCatalog } from './pricing.js';
import { createPlugins } from './plugins/loader.js';
import { ensureRelaySecret } from './relay.js';
import { resolveProfile } from './profiles.js';
import { SessionStore } from './sessions.js';

function sdkLogger() {
  const stringify = (args) =>
    args
      .map((a) => {
        if (typeof a === 'string') return a;
        try {
          return JSON.stringify(a);
        } catch {
          return String(a);
        }
      })
      .join(' ');
  return {
    error: (...args) => log.warn('sdk', { message: stringify(args) }),
    warn: (...args) => log.warn('sdk', { message: stringify(args) }),
    info: (...args) => log.debug('sdk', { message: stringify(args) }),
    debug: (...args) => log.debug('sdk', { message: stringify(args) }),
    trace: (...args) => log.debug('sdk', { message: stringify(args) }),
  };
}

/**
 * 启动一个 profile 的桥。返回后进程保持运行（WS 连接/定时器），直到收到退出信号。
 */
export async function startBridge({ profile = 'default', stateDir: stateDirOverride } = {}) {
  const profileInfo = resolveProfile(profile);
  const stateDir = stateDirOverride ? resolve(stateDirOverride) : profileInfo.stateDir;
  const config = loadConfig(stateDir);

  const lock = new InstanceLock(stateDir);
  const held = lock.acquire();
  if (!held.ok) {
    throw new Error(
      `profile ${profileInfo.name} 已有 bridge 在运行（pid ${held.holder?.pid ?? '未知'}）；先停掉旧进程再启动`,
    );
  }

  let channel;
  let guard;
  let bridge;
  let pluginRegistry = null;
  let collaboration = null;
  try {
    initLog(join(stateDir, 'logs'));
    const cleanedMedia = cleanupOldMedia(join(stateDir, 'media'), config.attachments.ttlDays);
    if (cleanedMedia > 0) log.info('清理过期附件目录', { count: cleanedMedia });
    let relaySecret = null;
    if (config.relay?.enabled) {
      const secretFile = config.relay.secretFile
        ? expandHome(config.relay.secretFile)
        : join(profileInfo.rootDir, 'relay.secret');
      try {
        relaySecret = ensureRelaySecret(secretFile, { log });
      } catch (err) {
        log.warn('初始化 bot 协作密钥失败，协作功能已禁用', { error: errorMessage(err) });
      }
    }
    const linear = await createLinearService({
      config,
      rootDir: profileInfo.rootDir,
      stateDir,
      log,
    });
    const agent = resolveAgentRuntime({ config, stateDir });

    log.info('bridge 启动', {
      profile: profileInfo.name,
      stateDir,
      appId: config.appId,
      domain: config.domain,
      workspace: config.workspace,
      permissionMode: config.permissionMode,
      agent: agent.type,
      model: agent.modelLabel,
      timeouts: config.timeouts,
      relay: Boolean(relaySecret),
      linear: Boolean(linear),
    });

    const pricingSnapshot = createPricingCatalog({
      dshHome: agent.dsh?.home ?? join(homedir(), '.dsh'),
      provider: agent.dsh?.provider ?? config.dsh?.provider ?? 'magpie',
      log,
    });
    const defaultPrice = (await pricingSnapshot())(agent.model);
    if (defaultPrice) log.info('默认模型单价已加载', { model: agent.modelLabel, ...defaultPrice });
    else log.warn('未获取到默认模型单价', { model: agent.modelLabel });

    const store = new SessionStore(join(stateDir, 'sessions.json'));
    const access = new AccessStore(join(stateDir, 'access.json'), {
      defaultEnabled: config.guest.openAllGroups,
    });
    const activeRuns = new ActiveRunStore(join(stateDir, 'active-runs.json'));
    const staleRuns = activeRuns.list();

    channel = createLarkChannel({
      appId: config.appId,
      appSecret: config.appSecret,
      domain: config.domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn',
      source: 'lark-dsh-bridge',
      logger: sdkLogger(),
      loggerLevel: process.env.LARK_DSH_DEBUG === '1' ? 4 : 3,
      policy: {
        dmMode: 'open',
        requireMention: true,
        respondToMentionAll: false,
        botLoopGuard: {
          enabled: true,
          windowMs: 60_000,
          maxBotMentions: 30,
          scope: 'chat+sender',
          onTrip: 'reject',
        },
      },
      safety: { chatQueue: { enabled: false } },
      resolveSenderNames: true,
      outbound: {
        streamThrottleMs: 400,
        // 发送本地附件（guard /attachment）时必须配置；该端点已限定仅本人可用，
        // 所以默认放行本人目录与临时目录，/etc、/proc、/sys、/dev 仍由库内置黑名单拦截。
        allowedFileDirs: [homedir(), config.workspace, stateDir, tmpdir(), '/tmp', '/private/tmp'],
      },
      handshakeTimeoutMs: 8_000,
      httpTimeoutMs: 30_000,
      respectProxyEnv: true,
    });

    try {
      pluginRegistry = createPlugins({
        rootDir: profileInfo.rootDir,
        stateDir,
        profile: profileInfo.name,
        appId: config.appId,
        channel,
        log,
      });
    } catch {
      log.warn('初始化插件加载失败，插件功能已禁用', { profile: profileInfo.name });
      pluginRegistry = { taskConfigured: () => true, taskExpected: true, start: async () => false, stop: async () => {} };
    }

    let bridgeRef = null;
    const cron = createCronScheduler({
      stateDir,
      profile: profileInfo.name,
      workspace: config.workspace,
      log,
      runPrompt: async (job) => {
        if (!bridgeRef) throw new Error('bridge 尚未就绪');
        return bridgeRef.runCronPrompt({
          chatId: job.chatId,
          chatType: job.chatType,
          prompt: job.prompt,
          jobId: job.id,
          jobName: job.name,
          timeoutMinutes: job.timeoutMinutes,
        });
      },
      sendText: async (chatId, markdown, job) => {
        await channel.send(chatId, { markdown }, {});
        try {
          appendNotice(stateDir, {
            chatId,
            jobId: job?.id,
            jobName: job?.name,
            text: markdown,
          });
        } catch (err) {
          log.warn('保存定时任务通报失败', { job: job?.id, error: errorMessage(err) });
        }
      },
    });
    const approvals = new ApprovalManager({
      channel,
      getOwnerId: () => bridge?.getOwnerId() ?? config.ownerOpenId,
      timeoutMs: config.guest?.approvalTimeoutMs,
    });
    guard = await startGuardServer({ approvals, config, log, channel, stateDir, pluginRegistry });
    try {
      collaboration = await createCollaborationService({
        config, agent, channel, approvals, guardUrl: guard.url, pricingSnapshot,
        profileInfo, stateDir, profile: profileInfo.name, log,
      });
    } catch (err) {
      log.warn('初始化协作引擎失败，协作功能已禁用', { error: errorMessage(err) });
      collaboration = null;
    }
    bridge = createBridge({
      config,
      channel,
      agent,
      store,
      access,
      approvals,
      guardUrl: guard.url,
      pricingSnapshot,
      activeRuns,
      timeouts: config.timeouts,
      profile: profileInfo.name,
      stateDir,
      relaySecret: relaySecret ?? null,
      rootDir: profileInfo.rootDir,
      linear,
      cron,
      pluginRegistry,
      collaboration,
    });
    bridgeRef = bridge;
    await bridge.init();
    if (process.env.LARK_DSH_DEBUG === '1') {
      channel.onRawEvent('im.message.receive_v1', (raw) => {
        try {
          log.debug('raw im.message.receive_v1', {
            chatId: raw?.message?.chat_id,
            messageId: raw?.message?.message_id,
            senderType: raw?.sender?.sender_type,
            msgType: raw?.message?.message_type,
            content:
              typeof raw?.message?.content === 'string'
                ? raw.message.content.replace(/"text":"([^"]{0,40})[^"]*"/, '"text":"$1…"')
                : undefined,
          });
        } catch {
          // 诊断日志失败不影响主流程。
        }
      });
    }
    if (linear) {
      try {
        await linear.reconcilePending();
      } catch (err) {
        log.warn('Linear 对账失败', { error: errorMessage(err) });
      }
    }

    await channel.connect();
    if (collaboration) {
      try {
        collaboration.start();
        log.info('协作引擎已启动', {
          botId: collaboration.localBotId,
          dbPath: collaboration.dbPath,
          isolation: {
            readOnlyReady: collaboration.isolation.readOnlyReady,
            writeReady: collaboration.isolation.writeReady,
          },
        });
      } catch (err) {
        log.warn('启动协作引擎失败，协作功能已禁用', { error: errorMessage(err) });
        await collaboration.stop().catch(() => {});
        collaboration = null;
      }
    }
    log.info('飞书长连接已建立', {
      profile: profileInfo.name,
      bot: channel.botIdentity?.name ?? '未知',
    });

    void checkStartup({
      agent, pluginRegistry, channel, ownerId: bridge.getOwnerId(), profile: profileInfo.name,
      cwd: config.workspace, log,
    }).catch(() => log.warn('启动自检异常', { profile: profileInfo.name }));

    try {
      await bridge.registerRelayPeer?.();
    } catch (err) {
      log.warn('注册 relay peer 失败', { error: errorMessage(err) });
    }

    try {
      await bridge.recoverActiveRuns(staleRuns);
    } catch (err) {
      log.warn('清理上一轮遗留任务失败', { error: errorMessage(err) });
    }

    cron.start();

    let closing = false;
    const shutdown = async (signal) => {
      if (closing) return;
      closing = true;
      log.info('正在退出', { profile: profileInfo.name, signal });
      cron.stop();
      bridge.shutdown();
      if (collaboration) {
        try {
          await collaboration.stop();
        } catch (err) {
          log.warn('停止协作引擎失败', { error: errorMessage(err) });
        }
      }
      if (pluginRegistry) {
        try {
          await pluginRegistry.stop();
        } catch {
          log.warn('停止插件失败', { profile: profileInfo.name });
        }
      }
      try {
        await channel.disconnect();
      } catch {
        // 尽力而为。
      }
      try {
        await guard.close();
      } catch {
        // 尽力而为。
      }
      if (linear?.flush) {
        let timedOut = false;
        try {
          await Promise.race([
            linear.flush(),
            new Promise((resolve) => {
              setTimeout(() => {
                timedOut = true;
                resolve();
              }, 5000);
            }),
          ]);
        } catch (err) {
          log.warn('等待 Linear 同步失败', { error: errorMessage(err) });
        }
        if (timedOut) log.warn('等待 Linear 同步超时，留待下次启动补写');
      }
      lock.release();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown('SIGINT'));
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
    process.on('uncaughtException', (err) => {
      log.error('uncaughtException', { profile: profileInfo.name, error: errorMessage(err) });
      lock.release();
      process.exit(1);
    });
    process.on('unhandledRejection', (err) => {
      log.error('unhandledRejection', { profile: profileInfo.name, error: errorMessage(err) });
    });
    return { bridge, channel, guard, cron, pluginRegistry, stateDir, profile: profileInfo.name };
  } catch (err) {
    if (collaboration) {
      try {
        await collaboration.stop();
      } catch {
        // 尽力而为。
      }
    }
    if (pluginRegistry) {
      try {
        await pluginRegistry.stop();
      } catch {
        // 尽力而为。
      }
    }
    try {
      await guard?.close?.();
    } catch {
      // ignore
    }
    try {
      await channel?.disconnect?.();
    } catch {
      // ignore
    }
    lock.release();
    throw err;
  }
}

const isDirect =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isDirect) {
  startBridge({ profile: process.env.LARK_BRIDGE_PROFILE || 'default' }).catch((err) => {
    console.error(`启动失败：${errorMessage(err)}`);
    process.exit(1);
  });
}
