/** Claude MCP 与 DSH guard 插件共用的工具描述、参数 schema 与结果格式化。 */

export const TOOL_SPECS = {
  feishu_read_doc: {
    description:
      '读取飞书/Lark 云文档内容。传入文档 URL（docx/wiki/sheets 等）。读取他人私有文档可能需要本人授权；已对本群聊开放的文档免授权。只读，不会修改文档。',
    properties: { url: { type: 'string', description: '飞书文档 URL' } },
    required: ['url'],
  },
  feishu_search_messages: {
    description:
      '以本人身份按关键词搜索飞书消息（只读，不会发送消息）。返回摘要、发送人、群聊、时间、message_id 和可用的原文链接 message_app_link；缺少原链或需要完整正文时，用返回的 message_id 调用 feishu_read_message。本人直接可用，访客结果会自动脱敏并做出口审计，命中敏感内容需本人授权。',
    properties: {
      query: { type: 'string', description: '搜索关键词' },
      limit: { type: 'number', description: '返回条数（默认 10，最大 20）' },
    },
    required: ['query'],
  },
  feishu_read_message: {
    description:
      '按 message_id 读取一条飞书消息的完整正文（含交互卡片展开文本、话题回复等）。可按搜索返回的 message_id 回查，原文链接仅使用对应消息的 message_app_link（如有），不得自行拼接。本人直接可用，访客结果会自动脱敏并做出口审计，命中敏感内容需本人授权。',
    properties: {
      message_id: { type: 'string', description: '飞书消息 message_id（om_ 开头）' },
    },
    required: ['message_id'],
  },
  get_recent_notices: {
    description:
      '查看当前聊天最近由定时任务自动推送的通报/报告（默认最近 3 条，7 天内）。当用户说「这个/它/刚才那个」等指代、而消息里没有引用上文时，先调用它补齐上下文再回答；正常问题不需要调用。',
    properties: {
      limit: { type: 'number', description: '返回条数（默认 3，最大 3）' },
    },
  },
  feishu_update_doc: {
    description:
      '修改飞书/Lark 云文档（docx/wiki）：title 只改文档标题，replacements 只匹配原始正文，不连锁替换。重叠时优先最靠前、同起点最长的原文。替换会保留未命中的文字、样式与非文本元素（如 @ 提及），支持跨多个文本片段匹配；不支持增删块、改图片等结构改动。访客只能修改自己发来或已对本群开放的文档，其它文档需本人授权。',
    properties: {
      url: { type: 'string', description: '飞书文档 URL' },
      title: { type: 'string', description: '可选：新的文档标题' },
      replacements: {
        type: 'array',
        description: '文本替换列表：old_text 必须是文档中现有原文，new_text 是替换后的内容',
        items: {
          type: 'object',
          properties: {
            old_text: { type: 'string', description: '文档中现有原文' },
            new_text: { type: 'string', description: '替换后的新文本（可为空字符串表示删除）' },
          },
          required: ['old_text', 'new_text'],
          additionalProperties: false,
        },
      },
    },
    required: ['url'],
  },
  send_attachment: {
    description:
      '把本机图片/文件发送到当前飞书聊天（群聊会发在当前话题）。传入本机已存在的绝对路径；支持多张图片/多个文件，可带一段说明。',
    properties: {
      images: { type: 'array', items: { type: 'string' }, description: '图片绝对路径列表' },
      files: { type: 'array', items: { type: 'string' }, description: '文件绝对路径列表' },
      caption: { type: 'string', description: '可选说明文字' },
    },
  },
  list_peers: {
    description:
      '列出本群可协作的其它 bot 名称（仅本人发起的任务可用）。需要其它 bot 验证或分担工作时，先用它确认名字，再调用 ask_peer。',
    properties: {},
  },
  ask_peer: {
    description:
      '向一个或多个其它 bot 请求协作并等待回答（仅本人发起的任务可用）。asks 为 { peer, message } 列表，可并行分发多个任务。',
    properties: {
      asks: {
        type: 'array',
        description: '协作任务列表',
        items: {
          type: 'object',
          properties: {
            peer: { type: 'string', description: '目标 bot 名称' },
            message: { type: 'string', description: '要对方验证或处理的任务' },
          },
          required: ['peer', 'message'],
          additionalProperties: false,
        },
      },
    },
    required: ['asks'],
  },
};

/** DSH defineTool 的 parameters 格式：required 放在每个属性上并递归。 */
export function toDshParameters(spec) {
  function convert(schema) {
    if (!schema || typeof schema !== 'object') return schema;
    const { required: reqArr, ...rest } = schema;
    const out = { ...rest };
    if (schema.properties) {
      const reqSet = new Set(Array.isArray(reqArr) ? reqArr : []);
      out.properties = Object.fromEntries(
        Object.entries(schema.properties).map(([key, child]) => {
          const converted = convert(child);
          if (reqSet.has(key)) converted.required = true;
          return [key, converted];
        }),
      );
    }
    if (out.items) out.items = convert(out.items);
    // DSH 要求每个对象（包括数组项）显式声明是否接受额外字段。
    if (out.type === 'object') out.additionalProperties = schema.additionalProperties === true;
    else delete out.additionalProperties;
    return out;
  }
  const params = convert({ ...spec, required: spec.required ?? [] });
  return params.properties ?? {};
}

export function formatNotice(notice) {
  const time = notice?.sentAt
    ? new Date(notice.sentAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
    : '未知时间';
  const title = notice?.jobName || notice?.jobId || '定时任务';
  return `【${time} · ${title}】\n${notice?.text || ''}`;
}

export function formatDocUpdateResult(r) {
  const parts = [];
  if (r.titleUpdated) parts.push('标题已更新');
  const blocks = Array.isArray(r.updatedBlocks) ? r.updatedBlocks : [];
  if (blocks.length > 0) parts.push(`已更新 ${blocks.length} 个文本块`);
  const notFound = Array.isArray(r.notFound) ? r.notFound : [];
  if (notFound.length > 0) parts.push(`未找到原文：${notFound.join('；')}`);
  const errors = Array.isArray(r.errors) ? r.errors : [];
  if (errors.length > 0) parts.push(`部分失败：${errors.join('；')}`);
  if (r.status === 'partial' && parts.length > 0) parts.push('（部分完成）');
  return parts.length > 0 ? parts.join('；') : '已更新文档';
}

export function formatAttachmentResult(r) {
  if (!r.ok) {
    const errors = Array.isArray(r.errors) && r.errors.length > 0 ? `（${r.errors.join('；')}）` : '';
    return `发送失败：${r.error || '未知错误'}${errors}`;
  }
  const count = Array.isArray(r.sent) ? r.sent.length : 0;
  const extra =
    Array.isArray(r.errors) && r.errors.length > 0 ? `；部分项失败：${r.errors.join('；')}` : '';
  return `已发送 ${count} 项${extra}`;
}

export function formatPeersResult(r) {
  if (!r.ok) return `获取可协作 bot 失败：${r.error || '未知错误'}`;
  const names = (Array.isArray(r.peers) ? r.peers : []).map((item) => item?.name).filter(Boolean);
  return names.length ? names.join('\n') : '本群没有可协作的 bot。';
}

export function formatAskPeersResult(r) {
  const list = Array.isArray(r.results) ? r.results : [];
  if (list.length > 0) {
    return list
      .map((item) =>
        item.ok
          ? `【${item.peer}】\n${item.answer || '（没有返回内容）'}`
          : `【${item.peer}】失败：${item.error || '未知错误'}`,
      )
      .join('\n\n');
  }
  return `协作请求失败：${r.error || '未知错误'}`;
}

/** 两端共用的内置工具名集合：动态插件工具不得重名或覆盖内置工具。 */
export const BUILTIN_TOOL_NAMES = new Set([
  'read',
  'read_image',
  'glob',
  'grep',
  'read_file',
  'bash',
  'write',
  'edit',
  'multi_edit',
  'apply_patch',
  'notebook_edit',
  'list_dir',
  'web_search',
  'web_fetch',
  'skill',
  'todo_write',
  'feishu_read_doc',
  'feishu_search_messages',
  'feishu_read_message',
  'get_recent_notices',
  'feishu_update_doc',
  'send_attachment',
  'list_peers',
  'ask_peer',
]);

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

const PLUGIN_TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

function validateSchemaNode(node, { root = false, depth = 0 } = {}) {
  if (!isPlainObject(node) || depth > 8) return false;
  if (root && node.type !== 'object') return false;
  if (node.type !== undefined) {
    if (typeof node.type !== 'string' || !SCHEMA_TYPES.has(node.type)) return false;
  }
  if (node.properties !== undefined) {
    if (!isPlainObject(node.properties)) return false;
    for (const child of Object.values(node.properties)) {
      if (!validateSchemaNode(child, { depth: depth + 1 })) return false;
    }
  }
  if (node.items !== undefined) {
    if (!validateSchemaNode(node.items, { depth: depth + 1 })) return false;
  }
  if (node.required !== undefined) {
    if (!Array.isArray(node.required)) return false;
    const seen = new Set();
    for (const key of node.required) {
      if (typeof key !== 'string' || !key || key.trim() !== key || seen.has(key)) return false;
      if (node.properties !== undefined) {
        if (!isPlainObject(node.properties) || !Object.hasOwn(node.properties, key)) return false;
      } else if (node.required.length > 0) {
        return false;
      }
      seen.add(key);
    }
  }
  return true;
}

/** 只允许主程序生成的 http://127.0.0.1:端口，无密码/路径/query/hash。 */
function normalizeGuardOrigin(raw) {
  if (typeof raw !== 'string') return null;
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(raw);
  if (!match) return null;
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return raw;
}

/**
 * owner 直连使用全部动态插件工具；guest 仅当本轮环境明确标记为受信成员工具描述时生效。
 * guard URL/token 与角色必须同时有效。
 * 返回快照 { role, guardUrl, guardToken } 或 null。
 */
export function resolvePluginGuardEnv(env = process.env) {
  const role = env?.LARK_DSH_GUARD_ROLE;
  if (role !== 'owner' && role !== 'guest') return null;
  if (role === 'guest' && env?.LARK_BRIDGE_PLUGIN_TOOLS_TRUSTED !== 'guest') return null;
  const guardUrl = normalizeGuardOrigin(env.LARK_DSH_GUARD_URL);
  const token =
    typeof env.LARK_DSH_GUARD_TOKEN === 'string' ? env.LARK_DSH_GUARD_TOKEN.trim() : '';
  if (!guardUrl || !token) return null;
  return { role, guardUrl, guardToken: token };
}

/** 校验已解析的工具描述列表（桥端下发授权前与两端入口复用同一套协议）。 */
export function validatePluginTools(list, { builtinNames = BUILTIN_TOOL_NAMES } = {}) {
  if (!Array.isArray(list)) return [];
  const reserved = builtinNames instanceof Set ? builtinNames : new Set(builtinNames);
  const valid = [];
  for (const item of list) {
    if (!isPlainObject(item)) continue;
    const name = item.name;
    if (typeof name !== 'string' || !PLUGIN_TOOL_NAME_RE.test(name)) continue;
    if (typeof item.description !== 'string' || !item.description.trim()) continue;
    if (!isPlainObject(item.inputSchema)) continue;
    if (!validateSchemaNode(item.inputSchema, { root: true })) continue;
    if (reserved.has(name)) continue;
    valid.push({ name, description: item.description, inputSchema: item.inputSchema });
  }
  const counts = new Map();
  for (const tool of valid) {
    counts.set(tool.name, (counts.get(tool.name) || 0) + 1);
  }
  return valid.filter((tool) => counts.get(tool.name) === 1);
}

/** 解析本轮 LARK_BRIDGE_PLUGIN_TOOLS；非法/重名/撞内置/字段缺失条目一律不注册。 */
export function parsePluginTools(raw, options = {}) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  let list;
  try {
    list = JSON.parse(raw);
  } catch {
    return [];
  }
  return validatePluginTools(list, options);
}

/** 统一入口校验：无授权（非 owner / 缺 guard URL/token）或描述非法时不注册任何插件工具。 */
export function resolvePluginTools(env = process.env, options = {}) {
  if (!resolvePluginGuardEnv(env)) return [];
  return parsePluginTools(env?.LARK_BRIDGE_PLUGIN_TOOLS, options);
}

/** 统一 POST /plugin/tool {token, tool, args}；身份只来自入参 token，错误固定脱敏。 */
export async function invokePluginTool({
  guardUrl,
  guardToken,
  tool,
  args,
  signal,
  timeoutMs = tool === 'collab_document' ? 180000 : 10000,
  fetchImpl = fetch,
}) {
  const failText = '插件工具调用失败';
  let timer = null;
  let onAbort = null;
  try {
    if (
      !normalizeGuardOrigin(guardUrl) ||
      typeof guardToken !== 'string' ||
      !guardToken ||
      typeof tool !== 'string' ||
      !tool ||
      (signal && signal.aborted)
    ) {
      return { ok: false, text: failText };
    }
    const controller = new AbortController();
    const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 10000;
    timer = setTimeout(() => controller.abort(), limit);
    if (signal) {
      onAbort = () => controller.abort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const res = await fetchImpl(`${guardUrl}/plugin/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: guardToken, tool, args: args ?? {} }),
      redirect: 'manual',
      signal: controller.signal,
    });
    if (!res || !res.ok) return { ok: false, text: failText };
    let data;
    try {
      data = await res.json();
    } catch {
      return { ok: false, text: failText };
    }
    if (!data || data.ok !== true) return { ok: false, text: failText };
    const result = data.result;
    if (typeof result === 'string') return { ok: true, text: result };
    try {
      const text = JSON.stringify(result ?? null);
      return { ok: true, text: typeof text === 'string' ? text : failText };
    } catch {
      return { ok: false, text: failText };
    }
  } catch {
    return { ok: false, text: failText };
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort && signal) signal.removeEventListener('abort', onAbort);
  }
}
