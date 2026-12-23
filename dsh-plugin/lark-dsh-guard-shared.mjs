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
    delete out.additionalProperties;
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
