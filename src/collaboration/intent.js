// 只从真人当前消息识别授权。引用、模型输出和卡片展示文案均不是授权来源。
const negative = /不要|不用|别让|暂不|先不|不必|无需|禁止|不允许|不希望|不需要|别执行|别启动|先别|不想|不准|不能让|不执行|别派单|别开工|别协作|不启动|不协作|不让|暂缓|等我|先问我|仅讨论|讨论一下|自己(?:来|做|处理)|单独处理|独自|你一个人|仅由/;
const discussion = /先.{0,5}(?:评估|讨论|分析|聊聊|看看|判断|建议)|只(?:是|想|需|要)?(?:问|讨论|评估|聊|分析)|仅供参考|举个例子|比如说|翻译|原话|示例|例如|假如|假设|如果|曾经|刚刚|上次|回顾|请解释|能否|是否合适|可不可以|要不要|为什么|为啥|怎么让|如何让|能不能|[？?]|[吗么呢]$/;
export function discussionOnly(text) {
  return negative.test(text) || discussion.test(text);
}

const teamOrder = /^(?:请|麻烦|让)?(?:你们(?:[两三四五六七八九十\d]+个)?|团队|大家)(?:一起|共同)?(?:协作|合作|分工|协同)(?:完成|处理|执行|开发|设计|实现|研究|写|做|解决|推进)|^(?:请|麻烦)?(?:启动|启用|发起)(?:团队|多人|多\s*Bot)?协作/i;

// 一个成员的职责只在同一分句中匹配；角色反转、同名或只提到姓名均不视为明确分工。
export function assignments(text, members) {
  const named = { worker: new Set(), reviewer: new Set() };
  for (const clause of text.split(/[，,。；;！!、\n]/)) {
    const matched = members.filter(m => clause.includes(m.name));
    if (matched.length !== 1) continue;
    const [person] = matched;
    const responsibility = clause.slice(clause.indexOf(person.name) + person.name.length).trim();
    if (!/负责|交给|让|安排|请|由/.test(clause)) continue;
    if (/^(?:来|负责)?(?:独立|交叉)?(?:审[核查阅]|复核|把关|验收|评审)/.test(responsibility)) named.reviewer.add(person.id);
    if (/^(?:来|负责)?(?:输出|撰写|写|设计|执行|开发|实现|制作|完成|做)/.test(responsibility)) named.worker.add(person.id);
  }
  return { workers: [...named.worker], reviewers: [...named.reviewer] };
}

export function classifyIntent(text, mode = 'smart', members = []) {
  const s = text.trim().replace(/[。！!]+$/, '');
  if (/^(?:先)?(?:暂不执行|取消协作提案|先别执行|不用执行了)$/.test(s)) return 'cancel';
  if (/^(?:(?:按|按照)(?:刚才|之前|上面)的分工)?(?:开始(?:执行)?|确认协作|启用团队协作)(?:吧)?$/.test(s)) return 'confirm';
  if (discussionOnly(s)) return 'ordinary';
  const { workers, reviewers } = assignments(s, members);
  const split = workers.length > 0 && reviewers.length > 0 &&
    workers.every(id => members.some(m => m.id === id && m.worker) && !reviewers.includes(id)) &&
    reviewers.every(id => members.some(m => m.id === id && m.reviewer));
  const named = members.some(m => !m.manager && s.includes(m.name));
  const request = /请|帮我|给我|麻烦|开始|你来|你们|你看|需要你|安排|让|交给|由/.test(s);
  const complex = /复杂|多个模块|跨模块|独立审|交叉审|逻辑漏洞|做完整|完整方案|怎么推进|全面研究|好好研究/.test(s)
    || (/[、，,].*[、，,]/.test(s) && /方案|项目|设计|开发|实现|研究/.test(s));
  const explicit = split || (teamOrder.test(s) && !named);
  const proactive = mode === 'proactive' && !named && complex &&
    /^(?:请|帮我|给我|麻烦|你来)(?:直接|现在|立即)?(?:写|做|开发|实现|设计|完成|输出|制作|制定)/.test(s);
  const uncertain = /[“”「」『』`"]|之前|考虑|建议|可能|适合|打算|可否|想让|最好|以后|届时|再决定/.test(s);
  if (!uncertain && mode !== 'cautious' && (explicit || proactive)) return 'dispatch';
  return explicit || (request && (complex || named || /协作|分工|协同|团队合作/.test(s))) ? 'suggest' : 'ordinary';
}

export function proposalCard(task, state) {
  const plain = content => ({ tag: 'plain_text', content });
  const button = (choice, label, type = 'default') => ({
    tag: 'button', type, text: plain(label),
    behaviors: [{ type: 'callback', value: { cmd: 'collab_task', id: task.id, choice } }],
  });
  const names = role => task.members.filter(m => m[role]).map(m => m.name).join('、');
  const manager = names('manager');
  const description = [
    `任务：${task.requirement.length > 600 ? `${task.requirement.slice(0, 280)}…${task.requirement.slice(-280)}（详见原消息）` : task.requirement}`,
    `Manager · ${manager}：拆解、协调和交付`,
    `Worker · ${names('worker')}：执行及整改`,
    `Reviewer · ${names('reviewer')}：独立审查及复验`,
    '全部工作项通过必要审查后，在本话题交付完整成果。',
    state || '仅发起人可选，30 分钟内有效。未选择不会执行。',
  ];
  return {
    schema: '2.0', config: { update_multi: true },
    header: { title: plain(state ? '协作提案' : '是否启用团队协作？'), template: 'blue' },
    body: { elements: [
      { tag: 'div', text: plain(description.join('\n\n')) },
      ...(state ? [] : [button('team', '启用团队协作', 'primary'), button('solo', `仅由${manager}处理`), button('cancel', '暂不执行')]),
    ] },
  };
}
