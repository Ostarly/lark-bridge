import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

function emptyState() {
  return { version: 1, chats: {} };
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function stateError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function normalizeState(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyState();
  const rawChats =
    parsed.chats && typeof parsed.chats === 'object' && !Array.isArray(parsed.chats)
      ? parsed.chats
      : {};
  const chats = {};
  for (const [chatId, rawChat] of Object.entries(rawChats)) {
    if (!rawChat || typeof rawChat !== 'object' || Array.isArray(rawChat)) continue;
    const associations =
      rawChat.associations &&
      typeof rawChat.associations === 'object' &&
      !Array.isArray(rawChat.associations)
        ? rawChat.associations
        : {};
    const plans =
      rawChat.plans && typeof rawChat.plans === 'object' && !Array.isArray(rawChat.plans)
        ? rawChat.plans
        : {};
    chats[chatId] = { associations, plans };
  }
  return {
    version: 1,
    ...(typeof parsed.appId === 'string' ? { appId: parsed.appId } : {}),
    ...(typeof parsed.profile === 'string' ? { profile: parsed.profile } : {}),
    chats,
  };
}

export class TaskAssistantStore {
  constructor(stateDir, { appId, profile } = {}) {
    this.stateDir = stateDir;
    this.appId = appId;
    this.profile = profile;
    this.file = join(stateDir, 'state.json');
  }

  read() {
    let text;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return {
          ...emptyState(),
          ...(this.appId !== undefined ? { appId: this.appId } : {}),
          ...(this.profile !== undefined ? { profile: this.profile } : {}),
        };
      }
      throw stateError('state_invalid', 'state file unreadable');
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw stateError('state_invalid', 'state file corrupt');
    }
    if (!isPlainObject(parsed) || !isPlainObject(parsed.chats)) {
      throw stateError('state_invalid', 'invalid state structure');
    }
    if (
      typeof parsed.appId !== 'string' ||
      !parsed.appId ||
      typeof parsed.profile !== 'string' ||
      !parsed.profile
    ) {
      throw stateError('state_invalid', 'state identity missing');
    }
    if (
      (this.appId !== undefined && parsed.appId !== this.appId) ||
      (this.profile !== undefined && parsed.profile !== this.profile)
    ) {
      throw stateError('state_invalid', 'state identity mismatch');
    }
    const chats = {};
    for (const [chatId, rawChat] of Object.entries(parsed.chats)) {
      if (!isPlainObject(rawChat)) {
        throw stateError('state_invalid', 'invalid chat state');
      }
      const associations =
        rawChat.associations === undefined ? {} : rawChat.associations;
      const plans = rawChat.plans === undefined ? {} : rawChat.plans;
      if (!isPlainObject(associations) || !isPlainObject(plans)) {
        throw stateError('state_invalid', 'invalid chat state');
      }
      for (const plan of Object.values(plans)) {
        if (!isPlainObject(plan) || !Array.isArray(plan.items)) {
          throw stateError('state_invalid', 'invalid plan state');
        }
        for (const item of plan.items) {
          if (!isPlainObject(item) || typeof item.status !== 'string') {
            throw stateError('state_invalid', 'invalid plan item');
          }
        }
      }
      chats[chatId] = { associations, plans };
    }
    return {
      version: 1,
      appId: parsed.appId,
      profile: parsed.profile,
      chats,
    };
  }

  write(state) {
    mkdirSync(this.stateDir, { recursive: true });
    const next = normalizeState({
      ...state,
      ...(this.appId !== undefined ? { appId: this.appId } : {}),
      ...(this.profile !== undefined ? { profile: this.profile } : {}),
    });
    const payload = `${JSON.stringify(next, null, 2)}\n`;
    const tmp = `${this.file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    writeFileSync(tmp, payload, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
    try {
      chmodSync(this.file, 0o600);
    } catch {
      // 保持最佳努力；文件已原子落盘。
    }
  }
}

export function createStore(stateDir, options) {
  return new TaskAssistantStore(stateDir, options);
}

export function createTaskStore(stateDir, options) {
  return new TaskAssistantStore(stateDir, options);
}
