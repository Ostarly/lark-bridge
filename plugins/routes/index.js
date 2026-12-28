// 受限路由是纯策略，不加载业务实例。插件缺失或启动失败时仍需识别受限消息。
import * as taskAssistant from './task-assistant.js';

export const policies = { 'task-assistant': taskAssistant };
