/**
 * PR-B 提供 SQLite 存储基础；业务表按阶段在后续迁移中追加。
 * 每个迁移必须只包含可重复校验的 SQL，且在事务内完成。
 */
export const MIGRATIONS = Object.freeze([
  {
    version: 1,
    name: 'init_metadata',
    statements: [
      `CREATE TABLE IF NOT EXISTS db_metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    ],
  },
]);

export function normalizeMigrations(migrations = MIGRATIONS) {
  if (!Array.isArray(migrations)) throw new Error('数据库迁移配置必须是数组');
  const seen = new Set();
  const normalized = migrations.map((item) => {
    const version = Number(item?.version);
    if (!Number.isInteger(version) || version <= 0) throw new Error('数据库迁移版本必须是正整数');
    if (seen.has(version)) throw new Error(`数据库迁移版本重复：${version}`);
    seen.add(version);
    const statements = Array.isArray(item.statements)
      ? item.statements
      : [item.sql];
    if (!statements.length || statements.some((sql) => typeof sql !== 'string' || !sql.trim())) {
      throw new Error(`数据库迁移 ${version} 缺少 SQL`);
    }
    return {
      version,
      name: String(item.name || `migration_${version}`),
      statements,
    };
  });
  return normalized.sort((a, b) => a.version - b.version);
}
