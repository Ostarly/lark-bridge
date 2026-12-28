export function settleOps({ run, finalStatus, actualCostUsd, now }) {
  return [
    {
      method: 'assertChange',
      sql: `UPDATE runs
              SET status = ?, ended_at = ?, duration_ms = ?, cost_spent_usd = ?,
                  cost_state = CASE WHEN ? IS NULL THEN 'unknown' ELSE 'settled' END, updated_at = ?
              WHERE run_id = ? AND status = 'running' AND lease_generation = ?`,
      params: [
        finalStatus, now, Math.max(0, now - run.started_at), actualCostUsd, actualCostUsd,
        now, run.run_id, run.lease_generation,
      ],
      message: 'run_not_running',
    },
    {
      method: 'assertChange',
      sql: `UPDATE projects
              SET budget_reserved_usd = MAX(0, budget_reserved_usd - ?),
                  budget_spent_usd = budget_spent_usd + ?,
                  updated_at = ?
              WHERE project_id = ? AND budget_reserved_usd + 0.000001 >= ?`,
      params: [
        run.cost_reserved_usd, actualCostUsd ?? 0, now, run.project_id, run.cost_reserved_usd,
      ],
      message: 'budget_settle_failed',
    },
  ];
}
