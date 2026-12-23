import { log as defaultLog } from '../log.js';
import { handleAllowRevoke, handleApproval } from './access.js';
import { handleCollaboration } from './collaboration.js';
import { handleCron } from './cron.js';
import { handleHelp } from './help.js';
import { handleLinear } from './linear.js';
import { handleModel } from './model.js';
import { handleCd, handleNew, handleStatus, handleStop } from './session.js';

const COMMANDS = {
  help: { ownerOnly: false, run: handleHelp },
  status: { ownerOnly: false, run: handleStatus },
  new: { ownerOnly: false, run: handleNew },
  reset: { ownerOnly: false, run: handleNew },
  stop: { ownerOnly: false, run: handleStop },
  cd: { ownerOnly: true, run: handleCd },
  allow: { ownerOnly: true, run: (ctx, arg, deps) => handleAllowRevoke(ctx, arg, deps, 'allow') },
  revoke: { ownerOnly: true, run: (ctx, arg, deps) => handleAllowRevoke(ctx, arg, deps, 'revoke') },
  approve: { ownerOnly: true, run: (ctx, arg, deps) => handleApproval(ctx, arg, deps, 'approve') },
  deny: { ownerOnly: true, run: (ctx, arg, deps) => handleApproval(ctx, arg, deps, 'deny') },
  linear: { ownerOnly: true, run: handleLinear },
  collab: { ownerOnly: true, run: handleCollaboration },
  model: { ownerOnly: true, run: handleModel },
  cron: { ownerOnly: true, run: handleCron },
};

export const OWNER_COMMANDS = new Set(
  Object.entries(COMMANDS)
    .filter(([, def]) => def.ownerOnly)
    .map(([name]) => name),
);

export function createCommandHandler(deps) {
  const log = deps.log ?? defaultLog;
  return async function handleCommand(ctx, text) {
    const match = /^\/([A-Za-z][\w-]*)(?:\s+([\s\S]*))?$/.exec(text);
    if (!match) return false;
    const cmd = match[1].toLowerCase();
    const def = COMMANDS[cmd];
    if (!def) return false;
    const arg = (match[2] ?? '').trim();
    if (def.ownerOnly && !ctx.isOwner) {
      await deps.reply(ctx, '该命令仅本人可用。');
      return true;
    }
    log.info('执行命令', { cmd, scope: ctx.scope, hasArg: Boolean(arg), guest: ctx.guest });
    const handled = await def.run(ctx, arg, { ...deps, log, st: deps.getScope(ctx.scope) });
    return handled !== false;
  };
}
