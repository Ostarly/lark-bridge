import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';

const run = promisify(execFile);
async function invoke(args) {
  const { stdout } = await run('meegle', [...args, '--format', 'json'], {
    timeout: 30_000, maxBuffer: 4 * 1024 * 1024, shell: false,
  });
  const res = JSON.parse(stdout);
  if (!res || res.error || res.success === false || (res.code != null && Number(res.code) !== 0)) {
    throw new Error('Meego 请求失败');
  }
  return res;
}

// 只接受本机配置的空间和日报中的精确名称，不提供任意 MQL、CLI 或回滚入口。
export function createMeegoClient(projectKey, call = invoke, profile = '') {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(projectKey)) throw new Error('无效空间');
  if (profile !== '' && !/^[a-zA-Z0-9_-]{1,40}$/.test(profile)) throw new Error('无效账号');
  const account = profile ? ['--profile', profile] : [];
  const project = ['--project-key', projectKey];
  // 只读查询遇到 CLI 明确的限流错误时退避一次。写入结果不确定绝不能重发。
  async function query(args) {
    try { return await call(args); }
    catch (err) {
      if (!String(err.stderr || '').includes('RPCRateLimit')) throw err;
      await wait(1500);
      return call(args);
    }
  }
  function itemArgs(id) {
    if (!/^\d+$/.test(id)) throw new Error('无效工作项');
    return [...project, '--work-item-id', id];
  }
  return {
    async items(names) {
      if (!names.length || names.length > 20 || names.some(n => !/^[\p{L}\p{N} ._:：·()（）+&-]{1,120}$/u.test(n))) {
        throw new Error('工作项名称不在允许范围');
      }
      const mql = 'SELECT `work_item_id`, `name`, `work_item_status`, `template` FROM `社交业务线`.`Features` ' +
        `WHERE \`name\` IN (${names.map(n => `'${n}'`).join(', ')})`;
      const res = await query([...account, 'workitem', 'query', ...project, '--mql', mql]);
      const rows = res.data?.['1'] ?? [];
      if (!Array.isArray(rows) || rows.length !== Number(res.list?.[0]?.count)) throw new Error('工作项结果不完整');
      return rows.map(row => {
        const fields = Object.fromEntries(row.moql_field_list.map(f => [f.key, f.value]));
        const id = fields.work_item_id?.long_value;
        if (!Number.isSafeInteger(Number(id))) throw new Error('工作项 ID 不可用');
        return { id: String(id), name: fields.name?.string_value, template: fields.template?.key_label_value?.label,
          status: fields.work_item_status?.key_label_value_list?.[0]?.label };
      });
    },
    async nodes(id) {
      const res = await query([...account, 'workflow', 'get-node', ...itemArgs(id), '--node-id-list', '_all', '--field-key-list', '_all']);
      if (!res.list?.length || res.pagination?.has_more || res.list.length !== Number(res.pagination?.total)) {
        throw new Error('节点结果不完整');
      }
      return res.list.map(n => n.basic);
    },
    async confirm(id, key) {
      if (!/^state_\d+$/.test(key)) throw new Error('无效节点');
      await call([...account, 'workflow', 'transition', ...itemArgs(id), '--node-id', key, '--action', 'confirm']);
    },
  };
}

// 只允许已核实模板中通向提审目标的前置节点。未识别的新节点必须先人工核对。
const workflows = {
  '1.0': {
    target: 'state_4', names: { state_4: '1.0版本提审', state_56: '代码相似度对比', state_57: '元数据基础审核',
      state_59: '1.0版本研发', state_62: '条款审核&邮箱配置', state_61: '域名配置', state_52: '是否进入研发', start: '创意提出' },
  },
  '1.1': {
    target: 'state_45', names: { state_45: 'iOS 发版', state_51: '产品验收', state_64: '测试', state_71: '相似度对比',
      state_73: '截图10张APP图片审批', state_26: 'iOS 开发', state_28: 'Server 造假数据', state_48: '是否进入研发', state_7: '1.0版本过审' },
  },
};

export function planNodes(nodes, version) {
  const spec = workflows[version];
  const byKey = new Map(nodes.map(n => [n.node_key, n]));
  if (!spec || byKey.size !== nodes.length) throw new Error('无法确认模板');
  const seen = new Set(), visiting = new Set(), path = [];
  function visit(key) {
    if (seen.has(key)) return;
    const node = byKey.get(key);
    if (visiting.has(key) || !node || !Object.hasOwn(spec.names, key) || spec.names[key] !== node.name ||
        !Array.isArray(node.pre_node_keys) || !['finished', 'doing', 'not_started'].includes(node.status)) {
      throw new Error('依赖异常');
    }
    visiting.add(key);
    for (const parent of node.pre_node_keys) visit(parent);
    visiting.delete(key);
    seen.add(key);
    path.push({ key, name: node.name, parents: node.pre_node_keys, status: node.status });
  }
  visit(spec.target);
  const steps = path.filter(n => n.status !== 'finished');
  if (steps.some(n => n.name.includes('过审'))) throw new Error('过审节点须独立核实');
  if (steps.some(n => n.key === 'start') || (steps.length && steps.at(-1).key !== spec.target)) throw new Error('前置状态异常');
  return { path, steps };
}
