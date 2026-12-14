// The #2499 goal, spend-ledger and budget rows, moved out of store.ts (#2620
// step 5b). Pure move: method bodies, doc comments and the module-level
// helpers are the originals. The store passes its statement cache in as
// `stmt`, so the bodies still read `this.stmt(...)`. SqliteBrokerStateStore
// keeps one-line delegators for the BrokerStateStore surface and calls the
// four `*Unsafe` writers from its save transactions. This module imports
// nothing from store.js, so there is no import cycle.
import type { StatementSync } from "node:sqlite";

import { BrokerError } from "../broker-error.js";
import { BUDGET_SCOPE_TYPES, goalRecordSchema } from "../store-schemas.js";
import { TERMINAL_TASK_STATUSES } from "../types.js";
import type {
  BudgetListFilters,
  BudgetRecord,
  BudgetScopeType,
  GoalListFilters,
  GoalRecord,
  SpendEventRecord,
  SpendLateMeteringRecord,
  SpendScopeTotals,
  SpendTopRow,
  SpendTotals,
  SpendTotalsQuery,
  SpendTotalsResult,
} from "../types.js";
import { coerceSqliteCount, parseHotEntityPayloadSafe } from "./store-hot-diagnostics-read.js";
import { normalizeBoundedSqliteLimit } from "./store-hot-select-projections.js";

export class SqliteGoalBudgetRepository {
  constructor(private readonly stmt: (sql: string) => StatementSync) {}

  /**
   * Goal persistence (#2499 slice 1): create one `broker_goals` row per
   * GoalRecord. Create-only — an existing id is never overwritten; the
   * primary-key conflict surfaces as `invalid_transition` (HTTP 409), the
   * same code the broker's own duplicate check uses. One statement on this
   * connection, like {@link consumeLiveApprovalKey}: it joins an open
   * `runBatch` transaction, otherwise it autocommits, and on the
   * worker-thread topology the proxy inherits it, so the row is durable
   * when this returns.
   */
  insertGoal(goal: GoalRecord): void {
    const result = this
      .stmt(
        `INSERT INTO broker_goals (id, status, created_at, updated_at, payload)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .run(goal.id, goal.status, goal.createdAt, goal.updatedAt, JSON.stringify(goal));
    if (Number(result.changes) !== 1) {
      throw new BrokerError("invalid_transition", `goal '${goal.id}' already exists`, { goalId: goal.id });
    }
  }

  /**
   * #2499 slice 3b-2: goal status updates from the save hints (the goal
   * budget limits), called only inside the save transactions so each row
   * commits with its `goal.status_changed` audit row. Updates the existing
   * row by id; never inserts (goals are created by insertGoal).
   */
  updateGoalsUnsafe(goals: GoalRecord[] | undefined): void {
    if (!goals || goals.length === 0) return;
    const update = this.stmt("UPDATE broker_goals SET status = ?, updated_at = ?, payload = ? WHERE id = ?");
    for (const goal of goals) {
      update.run(goal.status, goal.updatedAt, JSON.stringify(goal), goal.id);
    }
  }

  readGoal(id: string): GoalRecord | undefined {
    const row = this.stmt("SELECT payload FROM broker_goals WHERE id = ?").get(id);
    if (!row) return undefined;
    return parseHotEntityPayloadSafe(row, goalRecordSchema, "broker_goals")[0] as GoalRecord | undefined;
  }

  /** Newest first (`updated_at DESC, id ASC`), bounded like the other hot reads. */
  listGoals(filters: GoalListFilters = {}): GoalRecord[] {
    const limit = normalizeBoundedSqliteLimit(filters.limit);
    // #2499 slice 4: the same filters as goalMatchesListFilters (status and
    // the keyset cursor), in SQL. Fixed statement texts, so stmt() caches them.
    const where: string[] = [];
    const params: string[] = [];
    if (filters.status) {
      where.push("status = ?");
      params.push(filters.status);
    }
    if (filters.after) {
      where.push("(updated_at < ? OR (updated_at = ? AND id > ?))");
      params.push(filters.after.updatedAt, filters.after.updatedAt, filters.after.id);
    }
    const rows = this
      .stmt(`SELECT payload FROM broker_goals${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC, id ASC LIMIT ?`)
      .all(...params, limit);
    return rows.flatMap((row) => parseHotEntityPayloadSafe(row, goalRecordSchema, "broker_goals")) as GoalRecord[];
  }

  /** Linked task counts per status: one query over the `(goal_id, status)` index. */
  countGoalTasksByStatus(goalId: string): Record<string, number> {
    const rows = this
      .stmt("SELECT status, COUNT(*) AS count FROM broker_tasks WHERE goal_id = ? GROUP BY status")
      .all(goalId) as Array<{ status: string; count: number | bigint }>;
    const counts: Record<string, number> = {};
    for (const row of rows) counts[row.status] = coerceSqliteCount(row);
    return counts;
  }

  /**
   * Spend ledger write (#2499 slice 2). Called only from inside the save
   * transactions (`saveSnapshot` / `saveHotEntityHints`), so each row commits
   * atomically with the terminal task row staged in the same hints — and on
   * the worker-thread topology with the same queued write. Insert-once: a
   * replayed or repeated terminal write for a task already in the ledger is
   * a no-op, so spend is never counted twice.
   */
  insertSpendEventsUnsafe(events: SpendEventRecord[] | undefined): void {
    if (!events || events.length === 0) return;
    const insert = this.stmt(
      `INSERT INTO broker_spend_events
        (task_id, recorded_at, period_key, agent_id, lane, goal_id, cost_usd, input_tokens, output_tokens, cost_known)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(task_id) DO NOTHING`,
    );
    for (const event of events) {
      insert.run(
        event.taskId,
        event.recordedAt,
        event.periodKey,
        event.agentId,
        event.lane,
        event.goalId,
        event.costKnown ? event.costUsd : 0,
        event.inputTokens,
        event.outputTokens,
        event.costKnown ? 1 : 0,
      );
    }
  }

  /**
   * Late metering of canceled tasks' spend rows (#2499 slice 3a, G1). Called
   * only from the save transactions, after insertSpendEventsUnsafe, so the
   * update commits with the task row that recorded the late evidence. One
   * statement per row over the `task_id` primary key; it touches a row only
   * while it is still unmetered (`cost_known = 0`, zero tokens) and
   * attributed to the late poster, so a replayed or second metering is a
   * no-op, an already metered row is never overwritten, and a missing row
   * (G2) is left to the reconciliation. `period_key` and `recorded_at` are
   * not touched: the spend stays in the cancel's period.
   */
  applySpendMeteringsUnsafe(meterings: SpendLateMeteringRecord[] | undefined): void {
    if (!meterings || meterings.length === 0) return;
    const update = this.stmt(
      `UPDATE broker_spend_events
          SET cost_usd = ?, input_tokens = ?, output_tokens = ?, cost_known = ?
        WHERE task_id = ? AND cost_known = 0 AND input_tokens = 0 AND output_tokens = 0 AND agent_id IS ?`,
    );
    for (const metering of meterings) {
      update.run(
        metering.costKnown ? metering.costUsd : 0,
        metering.inputTokens,
        metering.outputTokens,
        metering.costKnown ? 1 : 0,
        metering.taskId,
        metering.agentId,
      );
    }
  }

  /**
   * Terminal task rows with no spend row (#2499 slice 3a, G2/G3), ascending
   * by id after `afterId`. One anti-join: the `broker_tasks` status column
   * and the `broker_spend_events` primary key; `payload` is never read. The
   * status set is TERMINAL_TASK_STATUSES, the one isTerminalTaskStatus uses
   * (bound as parameters; the SQL text is fixed, so it stays memoized).
   */
  listTerminalTasksMissingSpend(options: { limit: number; afterId?: string }): string[] {
    const limit = normalizeBoundedSqliteLimit(options.limit);
    const rows = this
      .stmt(
        `SELECT t.id AS id FROM broker_tasks t
           LEFT JOIN broker_spend_events s ON s.task_id = t.id
          WHERE t.status IN (${SPEND_TERMINAL_STATUS_PLACEHOLDERS}) AND s.task_id IS NULL AND t.id > ?
          ORDER BY t.id ASC LIMIT ?`,
      )
      .all(...TERMINAL_TASK_STATUSES, options.afterId ?? "", limit) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  countTerminalTasksMissingSpend(): number {
    const row = this
      .stmt(
        `SELECT COUNT(*) AS count FROM broker_tasks t
           LEFT JOIN broker_spend_events s ON s.task_id = t.id
          WHERE t.status IN (${SPEND_TERMINAL_STATUS_PLACEHOLDERS}) AND s.task_id IS NULL`,
      )
      .get(...TERMINAL_TASK_STATUSES) as { count: number | bigint } | undefined;
    return row ? coerceSqliteCount(row) : 0;
  }

  /** #2499 slice 3b-2: one spend row's metering columns (primary key point read). */
  readSpendEventMetering(taskId: string): { agentId: string | null; costKnown: boolean; inputTokens: number; outputTokens: number } | undefined {
    const row = this
      .stmt("SELECT agent_id, cost_known, input_tokens, output_tokens FROM broker_spend_events WHERE task_id = ?")
      .get(taskId) as { agent_id: string | null; cost_known: number; input_tokens: number; output_tokens: number } | undefined;
    if (!row) return undefined;
    return {
      agentId: row.agent_id,
      costKnown: Number(row.cost_known) === 1,
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
    };
  }

  /**
   * Spend totals for one period (#2499 slice 2). Each query is one indexed
   * aggregate over `broker_spend_events` (`(period_key, agent_id|lane|goal_id)`
   * indexes); nothing scans `broker_tasks.payload`. Rows whose scope column is
   * NULL (a goal-less task, an unattributed cancel) count toward the period
   * total but belong to no scope. Groups are ordered by scope id and bounded
   * by `limit` per scope type.
   *
   * Overflow: token sums are read as BigInt (`setReadBigInts`), so a period
   * total above 2^53 stays exact instead of throwing ERR_OUT_OF_RANGE; SQLite's
   * integer SUM itself is exact up to 2^63 - 1, i.e. at least ~9.2 million
   * rows at the 1e12 per-row token cap in one period. USD uses TOTAL(), a
   * float sum that cannot overflow. Counts are row counts and fit a number.
   */
  readSpendTotals(query: SpendTotalsQuery): SpendTotalsResult {
    const limit = normalizeBoundedSqliteLimit(query.limit);
    const aggregates = `
      TOTAL(CASE WHEN cost_known = 1 THEN cost_usd ELSE 0 END) AS usd,
      COALESCE(SUM(input_tokens), 0) AS input_tokens,
      COALESCE(SUM(output_tokens), 0) AS output_tokens,
      COUNT(*) AS task_count,
      COALESCE(SUM(CASE WHEN cost_known = 0 THEN 1 ELSE 0 END), 0) AS cost_unknown,
      COALESCE(SUM(CASE WHEN cost_known = 0 AND input_tokens = 0 AND output_tokens = 0 THEN 1 ELSE 0 END), 0) AS unmetered`;
    type Row = Record<string, unknown>;
    const read = (sql: string): StatementSync => {
      const statement = this.stmt(sql);
      statement.setReadBigInts(true);
      return statement;
    };
    const toTotals = (row: Row | undefined): SpendTotals => ({
      usdKnownTotal: Math.round(sqliteNumber(row?.usd) * 1e6) / 1e6,
      inputTokensTotal: sqliteBigInt(row?.input_tokens),
      outputTokensTotal: sqliteBigInt(row?.output_tokens),
      taskCount: sqliteNumber(row?.task_count),
      costUnknownTaskCount: sqliteNumber(row?.cost_unknown),
      unmeteredTaskCount: sqliteNumber(row?.unmetered),
    });
    const total = toTotals(
      read(`SELECT ${aggregates} FROM broker_spend_events WHERE period_key = ?`).get(query.periodKey) as Row | undefined,
    );
    const scopeTypes: readonly BudgetScopeType[] = query.scopeType ? [query.scopeType] : BUDGET_SCOPE_TYPES;
    const scopes: SpendScopeTotals[] = [];
    let truncated = false;
    for (const scopeType of scopeTypes) {
      // Closed mapping from the validated scope type; never caller text.
      const column = spendScopeColumn(scopeType);
      const rows = (query.scopeId !== undefined
        ? read(`SELECT ${column} AS scope_id, ${aggregates} FROM broker_spend_events
                 WHERE period_key = ? AND ${column} = ? GROUP BY ${column}`)
          .all(query.periodKey, query.scopeId)
        : read(`SELECT ${column} AS scope_id, ${aggregates} FROM broker_spend_events
                 WHERE period_key = ? AND ${column} IS NOT NULL
                 GROUP BY ${column} ORDER BY ${column} ASC LIMIT ?`)
          .all(query.periodKey, limit + 1)) as Row[];
      if (rows.length > limit) {
        truncated = true;
        rows.length = limit;
      }
      for (const row of rows) {
        scopes.push({ scopeType, scopeId: String(row.scope_id), ...toTotals(row) });
      }
    }
    return { total, scopes, truncated };
  }

  /**
   * #2499 slice 3b: one scope's spend in a period, the budget evaluator's
   * read. One indexed aggregate (`(period_key, agent_id|lane|goal_id)`);
   * USD over `cost_known` rows only (Decision 4), tokens as exact BigInt.
   */
  readSpendScopeUsage(query: { periodKey: string; scopeType: BudgetScopeType; scopeId: string }): {
    usdSpent: number;
    tokensSpent: bigint;
  } {
    const column = spendScopeColumn(query.scopeType);
    const statement = this.stmt(
      `SELECT TOTAL(CASE WHEN cost_known = 1 THEN cost_usd ELSE 0 END) AS usd,
              COALESCE(SUM(input_tokens), 0) + COALESCE(SUM(output_tokens), 0) AS tokens
         FROM broker_spend_events WHERE period_key = ? AND ${column} = ?`,
    );
    statement.setReadBigInts(true);
    const row = statement.get(query.periodKey, query.scopeId) as Record<string, unknown> | undefined;
    return {
      usdSpent: Math.round(sqliteNumber(row?.usd) * 1e6) / 1e6,
      tokensSpent: sqliteBigInt(row?.tokens),
    };
  }

  /**
   * #2499 slice 3b (Decision 4): whether `agentId` has at least one
   * `cost_known` row in the period, i.e. runs a cost-reporting runtime. One
   * probe over the `(period_key, agent_id)` index.
   */
  hasCostReportingSpend(query: { periodKey: string; agentId: string }): boolean {
    const row = this
      .stmt("SELECT 1 AS hit FROM broker_spend_events WHERE period_key = ? AND agent_id = ? AND cost_known = 1 LIMIT 1")
      .get(query.periodKey, query.agentId);
    return row !== undefined;
  }

  /**
   * #2499 slice 3b (outliers): the `limit` largest rows of one scope in a
   * period, by cost (`cost_known` rows only) or by input + output tokens.
   * The `(period_key, <scope>)` index selects the scope's rows; the order is
   * a sort over those rows only (no index on cost or tokens: no new DDL).
   */
  listTopSpendRows(query: {
    periodKey: string;
    scopeType: BudgetScopeType;
    scopeId: string;
    by: "cost" | "tokens";
    limit: number;
  }): SpendTopRow[] {
    const column = spendScopeColumn(query.scopeType);
    const limit = Math.max(1, Math.min(Math.floor(query.limit), 100));
    const sql = query.by === "cost"
      ? `SELECT task_id, agent_id, lane, goal_id, cost_usd, cost_known, input_tokens + output_tokens AS tokens, recorded_at
           FROM broker_spend_events WHERE period_key = ? AND ${column} = ? AND cost_known = 1
          ORDER BY cost_usd DESC, task_id ASC LIMIT ?`
      : `SELECT task_id, agent_id, lane, goal_id, cost_usd, cost_known, input_tokens + output_tokens AS tokens, recorded_at
           FROM broker_spend_events WHERE period_key = ? AND ${column} = ?
          ORDER BY tokens DESC, task_id ASC LIMIT ?`;
    const statement = this.stmt(sql);
    // Token sums as BigInt (two per-row values up to 1e12 each are safe, but
    // the read stays exact like the other spend aggregates).
    statement.setReadBigInts(true);
    const rows = statement.all(query.periodKey, query.scopeId, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      taskId: String(row.task_id),
      agentId: row.agent_id === null ? null : String(row.agent_id),
      lane: row.lane === null ? null : String(row.lane),
      goalId: row.goal_id === null ? null : String(row.goal_id),
      costUsd: sqliteNumber(row.cost_usd),
      costKnown: sqliteNumber(row.cost_known) === 1,
      tokens: sqliteBigInt(row.tokens),
      recordedAt: String(row.recorded_at),
    }));
  }

  /**
   * Budget rows from the save hints (#2499 slice 3b). Called only from
   * inside the save transactions (`saveSnapshot` / `saveHotEntityHints`),
   * like the spend ledger, so a budget row commits in the same transaction
   * as its `budget.created` / `budget.updated` audit row: the commitMutation
   * batch in process, the same queued write on the worker-thread topology.
   * Upsert by id; scope, period, creator and creation time never change on
   * update. The broker's in-memory budget map is the duplicate check; the
   * primary key and `broker_budgets_scope_unique_idx` are the backstop (a
   * second id for the same scope and period fails the transaction), and the
   * table CHECK keeps at least one limit.
   */
  upsertBudgetsUnsafe(budgets: BudgetRecord[] | undefined): void {
    if (!budgets || budgets.length === 0) return;
    const upsert = this.stmt(
      `INSERT INTO broker_budgets
         (id, scope_type, scope_id, period, limit_usd, limit_tokens, warn_pct, enforce, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         limit_usd = excluded.limit_usd,
         limit_tokens = excluded.limit_tokens,
         warn_pct = excluded.warn_pct,
         enforce = excluded.enforce`,
    );
    for (const budget of budgets) {
      upsert.run(
        budget.id,
        budget.scopeType,
        budget.scopeId,
        budget.period,
        budget.limitUsd,
        budget.limitTokens,
        budget.warnPct,
        budget.enforce,
        budget.createdBy,
        budget.createdAt,
      );
    }
  }

  readBudget(id: string): BudgetRecord | undefined {
    const row = this.stmt(`SELECT ${BUDGET_COLUMNS} FROM broker_budgets WHERE id = ?`).get(id);
    return row ? budgetFromRow(row as Record<string, unknown>) : undefined;
  }

  /** Ordered by scope (type, id), period, id; bounded like the other hot reads. */
  listBudgets(filters: BudgetListFilters = {}): BudgetRecord[] {
    const limit = normalizeBoundedSqliteLimit(filters.limit);
    const order = "ORDER BY scope_type ASC, scope_id ASC, period ASC, id ASC LIMIT ?";
    const rows = filters.scopeType !== undefined && filters.scopeId !== undefined
      ? this
        .stmt(`SELECT ${BUDGET_COLUMNS} FROM broker_budgets WHERE scope_type = ? AND scope_id = ? ${order}`)
        .all(filters.scopeType, filters.scopeId, limit)
      : filters.scopeType !== undefined
        ? this.stmt(`SELECT ${BUDGET_COLUMNS} FROM broker_budgets WHERE scope_type = ? ${order}`).all(filters.scopeType, limit)
        : filters.scopeId !== undefined
          ? this.stmt(`SELECT ${BUDGET_COLUMNS} FROM broker_budgets WHERE scope_id = ? ${order}`).all(filters.scopeId, limit)
          : this.stmt(`SELECT ${BUDGET_COLUMNS} FROM broker_budgets ${order}`).all(limit);
    return rows.map((row) => budgetFromRow(row as Record<string, unknown>));
  }
}

/** `?, ?, ?` for the TERMINAL_TASK_STATUSES IN-list (#2499 slice 3a). */
const SPEND_TERMINAL_STATUS_PLACEHOLDERS = TERMINAL_TASK_STATUSES.map(() => "?").join(", ");

/** Spend-ledger column per budget scope type (#2499 slice 2); a closed map. */
const SPEND_SCOPE_COLUMNS: Record<BudgetScopeType, "agent_id" | "lane" | "goal_id"> = {
  agent: "agent_id",
  lane: "lane",
  goal: "goal_id",
};

/**
 * The column for a scope type, from the closed map only (#2499 slice 3b):
 * an own-property lookup, so an unvalidated value (`"__proto__"`,
 * `"toString"`) throws instead of reaching the SQL text.
 */
function spendScopeColumn(scopeType: BudgetScopeType): "agent_id" | "lane" | "goal_id" {
  if (!Object.hasOwn(SPEND_SCOPE_COLUMNS, scopeType)) {
    throw new BrokerError("bad_request", `unknown budget scope type '${String(scopeType)}'`);
  }
  return SPEND_SCOPE_COLUMNS[scopeType];
}

/** `broker_budgets` columns read into a BudgetRecord (#2499 slice 3b). */
const BUDGET_COLUMNS = "id, scope_type, scope_id, period, limit_usd, limit_tokens, warn_pct, enforce, created_by, created_at";

function budgetFromRow(row: Record<string, unknown>): BudgetRecord {
  const nullableNumber = (value: unknown): number | null => (value === null || value === undefined ? null : sqliteNumber(value));
  return {
    id: String(row.id),
    scopeType: String(row.scope_type) as BudgetScopeType,
    scopeId: String(row.scope_id),
    period: String(row.period) as BudgetRecord["period"],
    limitUsd: nullableNumber(row.limit_usd),
    limitTokens: nullableNumber(row.limit_tokens),
    warnPct: sqliteNumber(row.warn_pct),
    enforce: String(row.enforce) as BudgetRecord["enforce"],
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
  };
}

function sqliteNumber(value: unknown): number {
  if (typeof value === "bigint") return Number(value);
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** An INTEGER aggregate read with `setReadBigInts(true)`, exactly. */
function sqliteBigInt(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  return typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : 0n;
}
