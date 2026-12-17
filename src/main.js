import { join } from 'node:path';
import { createLarkChannel } from '@larksuite/channel';
import { AccessStore } from './access.js';
import { ApprovalManager } from './approvals.js';
import { createBridge } from './bridge.js';
import { loadConfig, resolveStateDir } from './config.js';
import { prepareDshHome, resolveDsh } from './dsh.js';
import { startGuardServer } from './guard-server.js';
import { errorMessage, initLog, log } from './log.js';
import { SessionStore } from './sessions.js';
import { fetchModelPricing } from './pricing.js';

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

async function main() {
  const stateDir = resolveStateDir();
  const config = loadConfig(stateDir);
  initLog(join(stateDir, 'logs'));
  const dsh = resolveDsh(config, stateDir);
  prepareDshHome(dsh);

  log.info('bridge 启动', {
    appId: config.appId,
    domain: config.domain,
    workspace: config.workspace,
    permissionMode: config.permissionMode,
    model: `${dsh.provider}/${dsh.model}`,
  });

  const pricing = await fetchModelPricing({
    dshHome: dsh.home,
    provider: dsh.provider,
    model: dsh.model,
    log,
  });
  if (pricing) log.info('模型单价已加载', { model: `${dsh.provider}/${dsh.model}`, ...pricing });
  else log.warn('未获取到模型单价，卡片将显示暂不可用', { model: `${dsh.provider}/${dsh.model}` });

  const store = new SessionStore(join(stateDir, 'sessions.json'));
  const access = new AccessStore(join(stateDir, 'access.json'));
  const channel = createLarkChannel({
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
    },
    safety: { chatQueue: { enabled: false } },
    resolveSenderNames: true,
    outbound: { streamThrottleMs: 400 },
    handshakeTimeoutMs: 8_000,
    httpTimeoutMs: 30_000,
    respectProxyEnv: true,
  });

  let bridge;
  const approvals = new ApprovalManager({
    channel,
    getOwnerId: () => bridge?.getOwnerId() ?? config.ownerOpenId,
    timeoutMs: config.guest?.approvalTimeoutMs,
  });
  const guard = await startGuardServer({ approvals, config, log });
  bridge = createBridge({
    config,
    channel,
    dsh,
    store,
    access,
    approvals,
    guardUrl: guard.url,
    pricing: pricing ?? null,
  });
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
  await channel.connect();
  log.info('飞书长连接已建立', { bot: channel.botIdentity?.name ?? '未知' });

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    log.info('正在退出', { signal });
    bridge.shutdown();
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
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (err) => {
    log.error('unhandledRejection', { error: errorMessage(err) });
  });
}

main().catch((err) => {
  console.error(`启动失败：${errorMessage(err)}`);
  process.exit(1);
});
