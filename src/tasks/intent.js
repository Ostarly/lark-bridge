// 只看直接消息；引用、附件及上轮模型输出不能选择权限模式。
export function summaryIntent(text) {
  const input = String(text ?? '').replace(/[\s，。！？、,!?]/g, '').replace(/^(?:请)?(?:帮我|给我|麻烦|请)?/, '');
  if (/^(?:今天|今日)?谁还?有(?:哪些)?任务(?:没|未)完成$/.test(input)) return 'assignees';
  if (/^(?:总结|汇总|统计|查看|看一下|查一下|列出)(?:一下)?(?:本群|群里|我的|我负责的|今天|今日|的){0,3}任务(?:情况|进度|概览)?$/.test(input) ||
      /^(?:本群|我的|今天|今日|的){0,3}任务(?:总结|汇总|日报|概览)$/.test(input)) {
    return /我的|我负责/.test(input) ? 'mine' : 'group';
  }
  return null;
}

export function taskIntent(text, previousTask = false) {
  const input = String(text ?? '').trim();
  if (summaryIntent(input)) return 'summary';
  if (/^(?:请|帮我|麻烦|看下|麻烦你|先|再|继续|你|看看|\s)*(?:调试|排查|修复|开发|审查|查日志|分析代码|查看日志|诊断)/.test(input)) return null;
  if (/^(?:请|帮我|麻烦|继续|你|\s)*(?:实现|编写|重构|改进|优化|修改|测试|启动).{0,14}(?:插件|项目|代码|接口|模块)/.test(input)) return null;
  if (/^确认删除 [A-Z0-9]{6}$/.test(input) || /任务|待办|催办|改派|停催|延期到|截止时间|我负责的|我关注的|批量创建|逾期未完|\b(?:tasks?|todos?|task_\w+)\b/i.test(input)) return 'task';
  if (previousTask && /完成|进度|预计|阻塞|到期|截止|改期|延期|取消|删除|确认|关注|负责人|改成|改到|查一下|继续|刚才|第[一二三四五六七八九十\d]+[条项个]|那条|这条/.test(input)) return 'task';
  return null;
}
