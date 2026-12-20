import { errorMessage } from './log.js';

/**
 * 卡片生命周期封装：保证终态只写一次、结束后忽略迟到更新、卡片更新失败不抛出。
 */
export function createCardSession({ channel, chatId, sendOpts, log, onMessage }) {
  let closed = false;
  let terminalUpdated = false;
  let messageId = null;
  let controller = null;
  let updateSeq = 0;
  const errors = [];

  function safeUpdate(card, { terminal = false } = {}) {
    if (closed) return Promise.resolve(false);
    if (terminalUpdated) return Promise.resolve(false);
    if (!controller) return Promise.resolve(false);
    if (terminal) terminalUpdated = true;
    updateSeq += 1;
    return Promise.resolve(controller.update(card))
      .then(() => true)
      .catch((err) => {
        errors.push(errorMessage(err));
        log.warn(terminal ? '卡片最终更新失败' : '卡片更新失败', { error: errorMessage(err) });
        return false;
      });
  }

  async function run(initial, producer) {
    await channel.stream(
      chatId,
      {
        card: {
          initial,
          producer: async (ctrl) => {
            controller = ctrl;
            messageId = ctrl.messageId ?? null;
            onMessage?.(messageId);
            await producer({
              messageId,
              update: (card) => {
                void safeUpdate(card);
              },
              finish: (card) => safeUpdate(card, { terminal: true }),
              isTerminal: () => terminalUpdated || closed,
            });
          },
        },
      },
      sendOpts,
    );
  }

  return {
    run,
    update: (card) => {
      void safeUpdate(card);
    },
    finish: (card) => safeUpdate(card, { terminal: true }),
    close() {
      closed = true;
    },
    get messageId() {
      return messageId;
    },
    get updateCount() {
      return updateSeq;
    },
    errors,
    get isTerminal() {
      return terminalUpdated || closed;
    },
  };
}
