export function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function parseDueIso(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/.exec(
      raw,
    );
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? 0);
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > maxDay) return null;
  const tz = match[8];
  if (tz !== 'Z') {
    const offsetHour = Number(tz.slice(1, 3));
    const offsetMinute = Number(tz.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) return null;
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  return { iso: raw, ms };
}

export function responseCode(response) {
  const data =
    response && response.data && typeof response.data === 'object' && !Array.isArray(response.data)
      ? response.data
      : null;
  return response && typeof response === 'object' ? response.code ?? data?.code : undefined;
}

export function responseHttpStatus(response) {
  if (!response || typeof response !== 'object') return NaN;
  return Number(response.status ?? response.statusCode ?? response.response?.status);
}

export function extractTask(response) {
  if (!response || typeof response !== 'object') {
    return { ok: false, definite: false, error: '任务接口响应无效' };
  }
  const status = responseHttpStatus(response);
  if (Number.isFinite(status) && status >= 500) {
    return { ok: false, definite: false, error: '任务接口结果未知，未自动重试' };
  }
  const code = responseCode(response);
  if (status >= 400 || (code !== undefined && code !== 0 && code !== '0')) {
    return { ok: false, definite: true, error: '任务接口失败' };
  }
  const data =
    response.data && typeof response.data === 'object' && !Array.isArray(response.data)
      ? response.data
      : null;
  for (const candidate of [data?.task, response.task, data, response]) {
    if (
      candidate &&
      typeof candidate === 'object' &&
      !Array.isArray(candidate) &&
      typeof candidate.guid === 'string' &&
      candidate.guid
    ) {
      return { ok: true, task: candidate };
    }
  }
  return { ok: false, definite: false, error: '任务接口结果未知，未自动重试' };
}

export function apiResult(response) {
  if (!response || typeof response !== 'object') {
    return { ok: false, status: 'unknown', error: '接口结果未明确成功，未自动重试' };
  }
  const status = responseHttpStatus(response);
  if (Number.isFinite(status) && status >= 500) {
    return { ok: false, status: 'unknown', error: '接口结果未明确成功，未自动重试' };
  }
  const code = responseCode(response);
  if (Number.isFinite(status) && status >= 400) {
    return { ok: false, status: 'failed', error: '接口请求失败' };
  }
  if (code === 0 || code === '0') return { ok: true };
  if (code !== undefined && code !== null && code !== '' && Number(code) !== 0) {
    return { ok: false, status: 'failed', error: '接口请求失败' };
  }
  // `{}` 或缺少明确 code=0 的响应不可当作成功。
  return { ok: false, status: 'unknown', error: '接口结果未明确成功，未自动重试' };
}

export function classifyError(err) {
  const status = responseHttpStatus(err);
  const unknown = { status: 'unknown', error: '接口结果未知，未自动重试' };
  const failed = { status: 'failed', error: '接口请求失败' };
  if (Number.isFinite(status) && status >= 500) return unknown;
  if (Number.isFinite(status) && status >= 400) return failed;
  const data = err?.response?.data ?? err?.data;
  if (data?.code !== undefined && Number(data.code) !== 0) return failed;
  if (typeof err?.code !== 'number' || err.code === 0 || (err.code >= 500 && err.code < 600)) return unknown;
  return failed;
}

export function readState(store) {
  try {
    return { ok: true, state: store.read() };
  } catch {
    return { ok: false, error: '本地状态不可用', code: 'state_invalid' };
  }
}

export function writeState(store, state) {
  try {
    store.write(state);
    return true;
  } catch {
    return false;
  }
}

export async function liveGet({ taskGuid, context, canSend }) {
  if (!canSend()) {
    return { ok: false, status: 'disabled', error: '任务助手已停用或绑定已撤销' };
  }
  try {
    const response = await requestTask(context.channel, taskGuid);
    const parsed = extractTask(response);
    if (!parsed.ok) {
      return { ok: false, status: parsed.definite ? 'failed' : 'unknown', error: parsed.error };
    }
    if (parsed.task.guid !== taskGuid) {
      return { ok: false, status: 'failed', error: '任务接口返回的任务标识不一致' };
    }
    return { ok: true, task: parsed.task };
  } catch (err) {
    const failure = classifyError(err);
    return { ok: false, status: failure.status, error: failure.error };
  }
}

export function requestTask(channel, guid) {
  return channel.rawClient.request({
    method: 'GET',
    url: `/open-apis/task/v2/tasks/${encodeURIComponent(guid)}`,
    params: { user_id_type: 'open_id' },
  });
}
