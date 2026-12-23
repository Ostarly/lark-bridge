import { errorMessage } from './log.js';

/**
 * 卡片生命周期封装：保证终态只写一次、结束后忽略迟到更新、卡片更新失败不抛出。
 */
export function createCardSession({ channel, chatId, sendOpts, log, onMessage }) {
  let closed = false;
  let terminalUpdated = false;
  let terminalAccepted = false;
  let streamCompleted = false;
  let messageId = null;
  let controller = null;
  let updateSeq = 0;
  const errors = [];

  let updates = Promise.resolve();

  function recordError(label, err) {
    const message = errorMessage(err);
    if (!errors.includes(message) && errors.length < 10) errors.push(message);
    log.warn(label, { error: message });
  }

  function safeUpdate(card, { terminal = false } = {}) {
    if (closed || terminalUpdated || !controller) return Promise.resolve(false);
    if (terminal) terminalUpdated = true;
    updateSeq += 1;
    updates = updates.then(async () => {
      try {
        await controller.update(card);
        if (terminal) terminalAccepted = true;
        return true;
      } catch (err) {
        if (terminal) terminalAccepted = false;
        recordError(terminal ? '卡片最终更新失败' : '卡片更新失败', err);
        return false;
      }
    });
    return updates;
  }

  async function run(initial, producer) {
    let produced = false;
    try {
      await channel.stream(chatId, {
        card: {
          initial,
          producer: async (ctrl) => {
            controller = ctrl;
            messageId = ctrl.messageId ?? null;
            onMessage?.(messageId);
            await producer({
              messageId,
              update: (card) => { void safeUpdate(card); },
              finish: (card) => safeUpdate(card, { terminal: true }),
              isTerminal: () => terminalUpdated || closed,
            });
            await updates;
            produced = true;
          },
        },
      }, sendOpts);
      streamCompleted = true;
    } catch (err) {
      // SDK 在 producer 成功后还会 flush；此时失败不能反转任务结果。
      if (!produced) throw err;
      recordError('卡片提交失败', err);
    }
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
    /** 只有最终更新被接受且流完成 flush 才算主卡已确认。 */
    get delivered() {
      return terminalAccepted && streamCompleted;
    },
  };
}
