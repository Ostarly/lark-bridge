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
  {
    version: 2,
    name: 'teams_and_bots',
    statements: [
      `CREATE TABLE IF NOT EXISTS bots (
        bot_id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL UNIQUE,
        profile TEXT NOT NULL,
        runtime TEXT NOT NULL,
        display_name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
        max_concurrency INTEGER NOT NULL DEFAULT 1 CHECK (max_concurrency >= 1),
        heartbeat_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS bot_capabilities (
        bot_id TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE,
        capability TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('runtime', 'plugin', 'label')),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        verified_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (bot_id, capability)
      )`,
      `CREATE TABLE IF NOT EXISTS teams (
        team_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        manager_bot_id TEXT NOT NULL REFERENCES bots(bot_id),
        policy_json TEXT NOT NULL,
        config_version INTEGER NOT NULL DEFAULT 1 CHECK (config_version >= 1),
        management_generation INTEGER NOT NULL DEFAULT 1 CHECK (management_generation >= 1),
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'closed')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (tenant_id, chat_id)
      )`,
      `CREATE TABLE IF NOT EXISTS team_bot_roles (
        team_id TEXT NOT NULL REFERENCES teams(team_id) ON DELETE CASCADE,
        bot_id TEXT NOT NULL REFERENCES bots(bot_id),
        role TEXT NOT NULL CHECK (role IN ('worker', 'reviewer')),
        created_at INTEGER NOT NULL,
        PRIMARY KEY (team_id, bot_id, role)
      )`,
      `CREATE TABLE IF NOT EXISTS team_proposals (
        proposal_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'cancelled')),
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        confirmed_at INTEGER
      )`,
      'CREATE INDEX IF NOT EXISTS idx_team_bot_roles_bot ON team_bot_roles (bot_id)',
      'CREATE INDEX IF NOT EXISTS idx_teams_manager ON teams (manager_bot_id)',
      'CREATE INDEX IF NOT EXISTS idx_team_proposals_scope ON team_proposals (tenant_id, chat_id, status)',
      `CREATE TRIGGER IF NOT EXISTS teams_identity_immutable
       BEFORE UPDATE OF team_id, tenant_id, chat_id, owner_user_id ON teams
       WHEN NEW.team_id <> OLD.team_id
         OR NEW.tenant_id <> OLD.tenant_id
         OR NEW.chat_id <> OLD.chat_id
         OR NEW.owner_user_id <> OLD.owner_user_id
       BEGIN
         SELECT RAISE(ABORT, 'team identity and owner are immutable');
       END`,
    ],
  },
  {
    version: 3,
    name: 'workflow_and_outbox',
    statements: [
      `CREATE TABLE IF NOT EXISTS projects (
        project_id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL REFERENCES teams(team_id),
        requester_user_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        thread_root_message_id TEXT,
        title TEXT NOT NULL,
        requirement_text TEXT NOT NULL,
        requirement_version INTEGER NOT NULL DEFAULT 1 CHECK (requirement_version >= 1),
        budget_limit_usd REAL NOT NULL DEFAULT 0 CHECK (budget_limit_usd >= 0),
        budget_reserved_usd REAL NOT NULL DEFAULT 0 CHECK (budget_reserved_usd >= 0),
        budget_spent_usd REAL NOT NULL DEFAULT 0 CHECK (budget_spent_usd >= 0),
        status TEXT NOT NULL CHECK (status IN (
          'PLANNING', 'RUNNING', 'REVIEWING', 'ACCEPTED', 'DELIVERED',
          'PAUSED', 'BLOCKED', 'FAILED', 'CANCELLED', 'CANCEL_REQUESTED'
        )),
        status_version INTEGER NOT NULL DEFAULT 1,
        blocked_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS work_items (
        work_item_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        team_id TEXT NOT NULL REFERENCES teams(team_id),
        title TEXT NOT NULL,
        objective TEXT NOT NULL,
        contract_json TEXT NOT NULL,
        required_capabilities_json TEXT NOT NULL DEFAULT '[]',
        worker_bot_id TEXT NOT NULL REFERENCES bots(bot_id),
        reviewer_bot_ids_json TEXT NOT NULL DEFAULT '[]',
        review_mode TEXT NOT NULL DEFAULT 'single' CHECK (review_mode IN ('single', 'all')),
        repository TEXT,
        status TEXT NOT NULL CHECK (status IN (
          'CREATED', 'READY', 'DISPATCHED', 'ACKED', 'RUNNING', 'SUBMITTED',
          'REVIEWING', 'ACCEPTED', 'REWORK', 'BLOCKED', 'FAILED', 'CANCELLED',
          'PAUSED', 'INTERRUPTED', 'RECOVERING', 'CANCEL_REQUESTED'
        )),
        current_attempt INTEGER NOT NULL DEFAULT 0 CHECK (current_attempt >= 0),
        reworks INTEGER NOT NULL DEFAULT 0 CHECK (reworks >= 0),
        max_reworks INTEGER NOT NULL DEFAULT 2 CHECK (max_reworks >= 0),
        status_version INTEGER NOT NULL DEFAULT 1,
        blocked_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS task_dependencies (
        project_id TEXT NOT NULL,
        work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,
        depends_on_work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (work_item_id, depends_on_work_item_id),
        CHECK (work_item_id <> depends_on_work_item_id)
      )`,
      `CREATE TABLE IF NOT EXISTS attempts (
        attempt_id TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        attempt_number INTEGER NOT NULL CHECK (attempt_number >= 1),
        worker_bot_id TEXT NOT NULL REFERENCES bots(bot_id),
        requirement_version INTEGER NOT NULL,
        base_revision TEXT,
        status TEXT NOT NULL CHECK (status IN (
          'ready', 'running', 'submitted', 'reviewing', 'accepted',
          'rework', 'blocked', 'cancelled', 'failed'
        )),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (work_item_id, attempt_number)
      )`,
      `CREATE TABLE IF NOT EXISTS jobs (
        job_id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL REFERENCES teams(team_id),
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        work_item_id TEXT REFERENCES work_items(work_item_id) ON DELETE CASCADE,
        attempt_id TEXT REFERENCES attempts(attempt_id) ON DELETE CASCADE,
        assignment_id TEXT,
        target_bot_id TEXT NOT NULL REFERENCES bots(bot_id),
        job_type TEXT NOT NULL CHECK (job_type IN ('worker', 'reviewer', 'manager')),
        status TEXT NOT NULL CHECK (status IN (
          'pending', 'claimed', 'acked', 'running', 'submitted', 'completed',
          'failed', 'cancelled', 'cancel_requested', 'interrupted'
        )),
        available_at INTEGER NOT NULL DEFAULT 0,
        lease_generation INTEGER NOT NULL DEFAULT 0 CHECK (lease_generation >= 0),
        lease_owner TEXT,
        lease_expires_at INTEGER,
        retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
        max_retries INTEGER NOT NULL DEFAULT 2 CHECK (max_retries >= 0),
        repository TEXT,
        estimated_cost_usd REAL NOT NULL DEFAULT 0 CHECK (estimated_cost_usd >= 0),
        idempotency_key TEXT NOT NULL UNIQUE,
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
        team_id TEXT NOT NULL REFERENCES teams(team_id),
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        work_item_id TEXT,
        attempt_id TEXT,
        role TEXT NOT NULL CHECK (role IN ('manager', 'worker', 'reviewer')),
        bot_id TEXT NOT NULL REFERENCES bots(bot_id),
        lease_generation INTEGER NOT NULL DEFAULT 0,
        session_key TEXT,
        status TEXT NOT NULL CHECK (status IN (
          'running', 'completed', 'failed', 'interrupted', 'cancelled'
        )),
        cost_reserved_usd REAL NOT NULL DEFAULT 0 CHECK (cost_reserved_usd >= 0),
        cost_spent_usd REAL,
        cost_state TEXT NOT NULL DEFAULT 'reserved' CHECK (cost_state IN ('reserved', 'settled', 'unknown')),
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        duration_ms INTEGER,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS review_assignments (
        assignment_id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL REFERENCES teams(team_id),
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id),
        attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id) ON DELETE CASCADE,
        reviewer_bot_id TEXT NOT NULL REFERENCES bots(bot_id),
        required INTEGER NOT NULL DEFAULT 1 CHECK (required IN (0, 1)),
        status TEXT NOT NULL CHECK (status IN (
          'pending', 'submitted', 'failed', 'superseded'
        )),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (attempt_id, reviewer_bot_id)
      )`,
      `CREATE TABLE IF NOT EXISTS reviews (
        review_id TEXT PRIMARY KEY,
        assignment_id TEXT NOT NULL UNIQUE REFERENCES review_assignments(assignment_id),
        team_id TEXT NOT NULL REFERENCES teams(team_id),
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id),
        attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id),
        reviewer_bot_id TEXT NOT NULL REFERENCES bots(bot_id),
        verdict TEXT NOT NULL CHECK (verdict IN ('PASS', 'REWORK', 'BLOCKED')),
        findings_json TEXT NOT NULL DEFAULT '[]',
        evidence_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS artifacts (
        artifact_id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL REFERENCES teams(team_id),
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id),
        attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id),
        kind TEXT NOT NULL,
        location TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        checksum TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        UNIQUE (attempt_id, kind, version)
      )`,
      `CREATE TABLE IF NOT EXISTS events (
        event_id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL REFERENCES teams(team_id),
        project_id TEXT,
        work_item_id TEXT,
        attempt_id TEXT,
        type TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        reason TEXT,
        version INTEGER,
        idempotency_key TEXT UNIQUE,
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS outbox (
        outbox_id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL REFERENCES teams(team_id),
        project_id TEXT,
        event_type TEXT NOT NULL,
        target_chat_id TEXT NOT NULL,
        target_thread_id TEXT,
        format TEXT NOT NULL CHECK (format IN ('card', 'markdown', 'text')),
        content_json TEXT NOT NULL,
        chunk_index INTEGER NOT NULL DEFAULT 0 CHECK (chunk_index >= 0),
        chunk_count INTEGER NOT NULL DEFAULT 1 CHECK (chunk_count >= 1),
        status TEXT NOT NULL CHECK (status IN (
          'pending', 'sending', 'confirmed', 'unknown', 'failed', 'superseded'
        )),
        remote_message_id TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
        idempotency_key TEXT NOT NULL UNIQUE,
        dedupe_key TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        confirmed_at INTEGER,
        UNIQUE (dedupe_key, chunk_index)
      )`,
      `CREATE TRIGGER IF NOT EXISTS task_dependencies_same_project
       BEFORE INSERT ON task_dependencies
       WHEN (SELECT project_id FROM work_items WHERE work_item_id = NEW.work_item_id) <> NEW.project_id
         OR (SELECT project_id FROM work_items WHERE work_item_id = NEW.depends_on_work_item_id) <> NEW.project_id
       BEGIN
         SELECT RAISE(ABORT, 'dependency must be in the same project');
       END`,
      'CREATE INDEX IF NOT EXISTS idx_jobs_target_status ON jobs (target_bot_id, status, available_at)',
      'CREATE INDEX IF NOT EXISTS idx_jobs_team_status ON jobs (team_id, status)',
      'CREATE INDEX IF NOT EXISTS idx_jobs_project ON jobs (project_id, status)',
      'CREATE INDEX IF NOT EXISTS idx_jobs_repository ON jobs (repository, status)',
      'CREATE INDEX IF NOT EXISTS idx_attempts_work ON attempts (work_item_id, attempt_number)',
      'CREATE INDEX IF NOT EXISTS idx_review_assignments_attempt ON review_assignments (attempt_id, status)',
      'CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox (status, dedupe_key, chunk_index)',
      'CREATE INDEX IF NOT EXISTS idx_events_project ON events (project_id, created_at)',
      'CREATE INDEX IF NOT EXISTS idx_runs_job ON runs (job_id, lease_generation)',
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
