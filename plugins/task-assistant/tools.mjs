export const TASK_SUMMARY = Object.freeze({
  name: 'task_summary', description: '汇总本群可见任务，范围和日期由当前消息确定。',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
});

export const guestTools = Object.freeze([
  'task_summary',
  'task_assigned_query',
  'task_assigned_update',
]);

export const TASK_CREATE_TOOL = Object.freeze({
  name: 'task_create',
  description:
    '在本群批量创建飞书任务。仅限本人直接群消息使用；人员只能写群成员唯一姓名、我/本人或本轮可信@提及，拒绝任意ID与重名；due 必须是带时区的 ISO 时间（模型按群时区解析，有歧义先追问）。',
  inputSchema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            summary: { type: 'string' },
            assignee: { type: 'string' },
            followers: { type: 'array', items: { type: 'string' } },
            due: { type: 'string' },
          },
          required: ['summary', 'assignee', 'due'],
        },
      },
    },
    required: ['items'],
  },
});

export const TASK_QUERY_TOOL = Object.freeze({
  name: 'task_query',
  description:
    '跨话题实时核对本群关联任务和本人已核验的创建回执。readOnly 仅供查询，不能维护；inTasklist 表示是否加入清单，不代表个人面板可见性。未核实不等于没有任务。',
  inputSchema: {
    type: 'object',
    properties: {},
  },
});

export const TASK_UPDATE_TOOL = Object.freeze({
  name: 'task_update',
  description:
    '维护本群已关联任务：complete 完成、reschedule 正式改期（due 为带时区 ISO，保留 originalDue）、stop_followup 仅本地停止催办、feedback 当前负责人本地反馈进度/ETA/阻塞原因（不改飞书任务或 due）、reassign 改派负责人（先加后核实再移旧）、add_follower 增加关注人、cancel_request 生成取消预览与短确认码；目标成员仅接受群唯一姓名、可信@或我，取消仅能由原请求人在原话题后续直接消息“确认删除 <确认码>”完成。',
  inputSchema: {
    type: 'object',
    properties: {
      taskGuid: { type: 'string' },
      action: {
        type: 'string',
        enum: [
          'complete',
          'reschedule',
          'stop_followup',
          'feedback',
          'reassign',
          'add_follower',
          'cancel_request',
        ],
      },
      due: { type: 'string' },
      progress: { type: 'string' },
      eta: { type: 'string' },
      blocked: { type: 'boolean' },
      reason: { type: 'string' },
      target: { type: 'string' },
    },
    required: ['taskGuid', 'action'],
  },
});

export const TASK_CONFIRM_DELETE_TOOL = Object.freeze({
  name: 'task_confirm_delete',
  description:
    '确认删除本群关联任务：仅当用户后续直接消息原文精确为“确认删除 <确认码>”时暴露；无参数，确认码只从原始消息文本提取，禁止由参数伪造。',
  inputSchema: {
    type: 'object',
    properties: {},
  },
});

export const TASK_ASSIGNED_QUERY_TOOL = Object.freeze({
  name: 'task_assigned_query',
  description:
    '成员查询：仅返回当前群已关联、实时 GET 成功且本人当前担任负责人或关注人的任务最小信息，不暴露无关或未知任务。',
  inputSchema: {
    type: 'object',
    properties: {},
  },
});

export const TASK_ASSIGNED_UPDATE_TOOL = Object.freeze({
  name: 'task_assigned_update',
  description:
    '成员更新：仅支持对本人当前负责的本群关联任务反馈进度/ETA/阻塞（feedback）或由当前唯一负责人明确完成（complete）；其他动作拒绝，不接受操作者身份参数。',
  inputSchema: {
    type: 'object',
    properties: {
      taskGuid: { type: 'string' },
      action: { type: 'string', enum: ['feedback', 'complete'] },
      progress: { type: 'string' },
      eta: { type: 'string' },
      blocked: { type: 'boolean' },
      reason: { type: 'string' },
    },
    required: ['taskGuid', 'action'],
  },
});
