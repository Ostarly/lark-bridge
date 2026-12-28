import { getTimeConfig, getZonedParts, inQuietHours, getReportConfig } from './schedule.mjs';
import { parseTask, getEtaMs, isBlocked, invalidateStaleFeedback, readAssociations } from './observations.mjs';
import { unverifiedLabel, reportBuckets, classifyTask, buildReportText } from './report.mjs';

export async function checkGroup({
  chatId,
  group,
  chat,
  now,
  canSend,
  save,
  readTask,
  sendThread,
  history = new Map(),
}) {
  const allowed = () => (typeof canSend === 'function' ? Boolean(canSend()) : false);
  const result = { chatId, checked: 0, followups: [], reportSent: false };
  if (!chatId || !chat || typeof chat !== 'object') return result;
  if (group && group.enabled === false) return result;
  if (!Number.isFinite(now)) return result;
  if (!allowed()) return result;
  const timeConfig = getTimeConfig(group);
  if (timeConfig.invalidTimezone) return result;
  const timing = getZonedParts(now, timeConfig.timezone);
  const isWorkday = timeConfig.workdays.includes(timing.weekday);
  const quiet = inQuietHours(timing.minutes, timeConfig.quietHours);
  const inWorkHours =
    timing.minutes >= timeConfig.workStart && timing.minutes <= timeConfig.workEnd;
  const followupWindow = isWorkday && !quiet && inWorkHours;
  const reportConfig = getReportConfig(
    group,
    chatId,
    timing,
    timeConfig,
    chat,
    isWorkday,
    quiet,
  );
  if (!followupWindow && !reportConfig) return result;

  const buckets = reportBuckets();
  let disabled = false;
  const include = (guid, association) => {
    if (reportConfig || association.local?.feedbackBy) return true;
    if (association.followupStopped || association.lastFollowupWorkday === timing.date ||
        association.followupClaims?.[timing.date]) return false;
    const last = history.get(guid);
    return last === undefined || now < last || now - last >= 15 * 60_000;
  };

  for await (const { guid, association, result: read, prefetched } of readAssociations(chat, readTask, allowed, include)) {
    if (!allowed()) return result;
    let raw = read.value;
    let task = parseTask(raw, guid);
    result.checked += 1;
    // 同批慢请求和前一条发送都可能让预读过期。重新读取后再判断改派、阻塞和截止时间。
    if (prefetched && followupWindow && task && !task.completed && !task.isAllDay &&
        now > task.dueMs && !association.followupStopped && association.lastFollowupWorkday !== timing.date) {
      try {
        raw = await readTask(guid);
      } catch {
        raw = null;
      }
      if (!allowed()) return result;
      task = parseTask(raw, guid);
    }
    if (task?.completedAt && getZonedParts(task.completedAt, timeConfig.timezone).date < timing.date) {
      history.set(guid, now);
    } else {
      history.delete(guid);
    }
    if (!task) {
      if (reportConfig) buckets.unverified.push(unverifiedLabel(raw, guid));
      continue;
    }
    if (invalidateStaleFeedback(association, task)) {
      try {
        save();
      } catch {
        // 本地状态保存失败时仍按失效后的内存反馈判定本次跟进。
      }
    }
    if (reportConfig) classifyTask(buckets, task, association, now, timing.date, timeConfig.timezone);
    if (!followupWindow) continue;
    if (task.completed || task.isAllDay) continue;
    if (association.followupStopped === true) continue;
    if (isBlocked(association)) continue;
    if (association.lastFollowupWorkday === timing.date) continue;
    if (association.followupClaims && association.followupClaims[timing.date]) continue;
    if (!(now > task.dueMs)) continue;
    const eta = getEtaMs(association);
    if (Number.isNaN(eta)) continue;
    if (eta !== null && !(now > eta)) continue;
    if (task.assignees.length !== 1) continue;
    const rootId = association.rootId;
    if (typeof rootId !== 'string' || !/^om_/.test(rootId)) continue;
    if (!allowed()) {
      disabled = true;
      break;
    }
    const previous = {
      lastFollowupWorkday: association.lastFollowupWorkday,
      lastFollowupAt: association.lastFollowupAt,
      lastFollowupStatus: association.lastFollowupStatus,
    };
    association.lastFollowupWorkday = timing.date;
    association.lastFollowupAt = now;
    association.lastFollowupStatus = 'sending';
    try {
      save();
    } catch {
      Object.assign(association, previous);
      continue;
    }
    if (!allowed()) {
      disabled = true;
      break;
    }
    const assignee = task.assignees[0];
    const text = `逾期提醒：任务「${task.summary}」已超过截止时间，请负责人反馈进度或预计完成时间（ETA）。`;
    try {
      const sent = await sendThread({
        chatId,
        rootId,
        text,
        mentions: [{ openId: assignee.openId, name: assignee.name || '' }],
      });
      if (sent?.error === 'root_lookup_failed') {
        // 尚未 POST，下一轮可重新核验原话题。错群、已删除和回执不明仍保留占位。
        Object.assign(association, previous);
        save();
        continue;
      }
      if (sent === false || (sent && typeof sent === 'object' && sent.ok === false)) {
        throw new Error('send failed');
      }
      association.lastFollowupStatus = 'sent';
      association.lastFollowupSentAt = now;
      if (sent && typeof sent === 'object' && typeof sent.messageId === 'string') {
        association.lastFollowupMessageId = sent.messageId;
      }
      try {
        save();
      } catch {
        // 已发送；保留去重记录。
      }
      result.followups.push(guid);
    } catch {
      association.lastFollowupStatus = 'failed';
      try {
        save();
      } catch {
        // 保留去重记录，失败不重发。
      }
    }
    if (!allowed()) {
      disabled = true;
      break;
    }
  }
  if (disabled || !reportConfig) return result;
  if (!allowed()) return result;
  const reportText = buildReportText({
    buckets,
    today: timing.date,
    timeZone: timeConfig.timezone,
  });
  if (!reportText) return result;
  if (!chat.plans || typeof chat.plans !== 'object' || Array.isArray(chat.plans)) {
    chat.plans = {};
  }
  const plans = chat.plans;
  if (plans[reportConfig.claimKey]) return result;
  const claim = {
    messageId: reportConfig.claimKey,
    items: [],
    reportWorkday: timing.date,
    reportChatId: chatId,
    reportRootMessageId: reportConfig.rootMessageId,
    reportStatus: 'sending',
    claimedAt: now,
  };
  plans[reportConfig.claimKey] = claim;
  try {
    save();
  } catch {
    delete plans[reportConfig.claimKey];
    return result;
  }
  if (!allowed()) return result;
  try {
    const sent = await sendThread({
      chatId,
      rootId: reportConfig.rootMessageId,
      text: reportText,
      mentions: [],
    });
    if (sent?.error === 'root_lookup_failed') {
      delete plans[reportConfig.claimKey];
      save();
      return result;
    }
    if (sent === false || (sent && typeof sent === 'object' && sent.ok === false)) {
      throw new Error('send failed');
    }
    claim.reportStatus = 'sent';
    claim.reportSentAt = now;
    if (sent && typeof sent === 'object' && typeof sent.messageId === 'string') {
      claim.reportMessageId = sent.messageId;
    }
    try {
      save();
    } catch {
      // 已发送。
    }
    result.reportSent = true;
  } catch {
    claim.reportStatus = 'failed';
    try {
      save();
    } catch {
      // 保留去重记录，失败不重发。
    }
  }
  return result;
}
