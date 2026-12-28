import { parsePluginTools, validatePluginTools } from '../../dsh-plugin/lark-dsh-guard-shared.mjs';

export const MAX_PLUGIN_TOOL_BYTES = 64 * 1024;

function serialize(list) {
  const json = JSON.stringify(list);
  return typeof json === 'string' && Buffer.byteLength(json, 'utf8') <= MAX_PLUGIN_TOOL_BYTES ? json : null;
}

export function toolListBytes(list) {
  try {
    return Buffer.byteLength(JSON.stringify(list), 'utf8');
  } catch {
    return Infinity;
  }
}

// 下发前对原始描述和过滤后的快照都检查大小，隔离插件返回的可变对象。
export function acceptPluginTools(list) {
  if (!Array.isArray(list) || !list.length) return [];
  try {
    const filtered = parsePluginTools(serialize(list));
    const snapshot = filtered.length && serialize(filtered);
    return snapshot ? JSON.parse(snapshot) : [];
  } catch {
    return [];
  }
}

// 调用时重验已下发和当前可用的工具列表。
export function validPluginTools(list) {
  const valid = validatePluginTools(Array.isArray(list) ? list : []);
  try {
    return valid.length && serialize(valid) ? valid : [];
  } catch {
    return [];
  }
}
