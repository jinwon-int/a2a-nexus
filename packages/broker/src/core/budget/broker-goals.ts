/**
 * #2499 goals (slice 1, plus the slice 3b-2 overlay): the goal state (the
 * in-memory goal map for stores without a goal table, and the overlay of
 * goals this broker transitioned), goal create/read/list, the goal-link
 * checks, and the snapshot goal validation/import.
 *
 * Moved out of core/broker.ts unchanged (#2620 step 5, option A, owner
 * decision 2026-12-14): fields, doc comments, module helpers and method bodies
 * are the originals. Broker state arrives through the constructor under the
 * broker's own names (a subset of BrokerBudgetDeps), so no method body
 * changed. Edits are visibility only: the two maps and the four methods the
 * broker calls lost `private`. InMemoryA2ABroker keeps one-line delegators and
 * private `goals` / `goalUpdates` getters, so its code, the budget wiring and
 * the tests that read `broker["goalUpdates"]` are unchanged.
 *
 * The budget goal transitions (transitionGoalForBudget) stay in
 * BrokerBudgetControl and write these maps by reference (design option A on
 * #2620). Domain: budget.
 */
import type { BrokerBudgetDeps } from "./broker-budget-records.js";
import { BrokerError } from "../broker-error.js";
import { isoNow } from "../broker-helpers.js";
import { GOAL_ID_PATTERN, GOAL_OBJECTIVE_MAX_LENGTH, GOAL_TITLE_MAX_LENGTH, goalMatchesListFilters, goalRecordSchema } from "../store-schemas.js";
import { HOT_READ_HARD_MAX_LIMIT } from "../store/store-hot-select-projections.js";
import type { BrokerStateStore } from "../store/store.js";
import type { CreateGoalRequest, GoalListFilters, GoalRecord } from "../types.js";
import { randomUUID } from "node:crypto";

/** Default bound for goal listings on stores without a goal table (matches the SQLite hot-read default). */
const DEFAULT_GOAL_LIST_LIMIT = 1_000;

/** The broker state the goal code reads, under the broker's own names. */
export type BrokerGoalsDeps = Pick<BrokerBudgetDeps, "stateStore" | "tasks" | "auditEvents" | "appendAuditEvent" | "commitMutation" | "persistState">;

// GoalRecord / GoalStatus from types.ts are the only goal model. A goal is
// created `pursuing`; tasks link to it through `goalId` at create time.
// #2499 slice 3b-2: the only status transitions are the goal budget limits
// (applyGoalBudgetLimits: pursuing <-> budget_limited).
export class BrokerGoals {
  /**
   * Goals for stores without a goal table (#2499 slice 1). Stores that
   * implement the goal methods (SQLite `broker_goals`) are the authority and
   * this map stays empty.
   */
  readonly goals = new Map<string, GoalRecord>();
  /**
   * #2499 slice 3b-2: goals this broker transitioned (budget_limited and
   * back), served ahead of the goal table so a queued worker-thread write
   * cannot be read back stale. Only this process updates goals.
   */
  readonly goalUpdates = new Map<string, GoalRecord>();
  private readonly stateStore: BrokerGoalsDeps["stateStore"];
  private readonly tasks: BrokerGoalsDeps["tasks"];
  private readonly auditEvents: BrokerGoalsDeps["auditEvents"];
  private readonly appendAuditEvent: BrokerGoalsDeps["appendAuditEvent"];
  private readonly commitMutation: BrokerGoalsDeps["commitMutation"];
  private readonly persistState: BrokerGoalsDeps["persistState"];

  constructor(deps: BrokerGoalsDeps) {
    this.stateStore = deps.stateStore;
    this.tasks = deps.tasks;
    this.auditEvents = deps.auditEvents;
    this.appendAuditEvent = deps.appendAuditEvent;
    this.commitMutation = deps.commitMutation;
    this.persistState = deps.persistState;
  }

  /** The store's goal table when it has one (SQLite), else undefined. */
  goalStore(): Required<Pick<BrokerStateStore, "insertGoal" | "readGoal" | "listGoals" | "countGoalTasksByStatus">> | undefined {
    const store = this.stateStore;
    if (store?.insertGoal && store.readGoal && store.listGoals && store.countGoalTasksByStatus) {
      return {
        insertGoal: (goal) => store.insertGoal!(goal),
        readGoal: (id) => store.readGoal!(id),
        listGoals: (filters) => store.listGoals!(filters),
        countGoalTasksByStatus: (goalId) => store.countGoalTasksByStatus!(goalId),
      };
    }
    return undefined;
  }

  /**
   * Create a `pursuing` goal (operator write). A caller-pinned `id` must match
   * {@link GOAL_ID_PATTERN} exactly — it is never trimmed; an omitted id is a
   * broker UUID. `title` (required) and `objective` (defaults to the title)
   * are trimmed and bounded by GOAL_TITLE_MAX_LENGTH /
   * GOAL_OBJECTIVE_MAX_LENGTH. Every violation is `bad_request` (400); an
   * existing id is `invalid_transition` (409). The goal write, its
   * `goal.created` audit event, and the persist run inside one
   * `commitMutation` (a single transaction on the in-process SQLite store;
   * on the worker-thread topology the insert runs first and a conflict
   * throws before any audit event is appended).
   */
  createGoal(request: CreateGoalRequest): GoalRecord {
    if (!request || typeof request !== "object") {
      throw new BrokerError("bad_request", "goal create requires an object");
    }
    if (request.id !== undefined && (typeof request.id !== "string" || !GOAL_ID_PATTERN.test(request.id))) {
      throw new BrokerError(
        "bad_request",
        `goal id must match ${GOAL_ID_PATTERN.source} (1-128 of A-Z a-z 0-9 . _ : -, no whitespace)`,
      );
    }
    const title = typeof request.title === "string" ? request.title.trim() : "";
    if (!title) {
      throw new BrokerError("bad_request", "goal title is required");
    }
    if (title.length > GOAL_TITLE_MAX_LENGTH) {
      throw new BrokerError("bad_request", `goal title must be at most ${GOAL_TITLE_MAX_LENGTH} characters`);
    }
    if (request.objective !== undefined && typeof request.objective !== "string") {
      throw new BrokerError("bad_request", "goal objective must be a string");
    }
    const objective = request.objective?.trim() || title;
    if (objective.length > GOAL_OBJECTIVE_MAX_LENGTH) {
      throw new BrokerError("bad_request", `goal objective must be at most ${GOAL_OBJECTIVE_MAX_LENGTH} characters`);
    }
    if (!request.requester?.id) {
      throw new BrokerError("bad_request", "goal requester.id is required");
    }
    const id = request.id ?? randomUUID();
    if (this.getGoal(id)) {
      throw new BrokerError("invalid_transition", `goal '${id}' already exists`, { goalId: id });
    }
    const now = isoNow();
    const candidate: GoalRecord = {
      id,
      title,
      objective,
      requester: request.requester,
      status: "pursuing",
      createdAt: now,
      updatedAt: now,
      ...(request.budget !== undefined ? { budget: request.budget } : {}),
      taskAttachments: [],
      history: [
        {
          id: randomUUID(),
          goalId: id,
          to: "pursuing",
          reason: "operator_requested",
          createdAt: now,
          actor: request.requester,
        },
      ],
    };
    const parsed = goalRecordSchema.safeParse(candidate);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new BrokerError(
        "bad_request",
        `invalid goal: ${issue?.path.join(".") || "record"}: ${issue?.message ?? "schema error"}`,
      );
    }
    const goal = parsed.data as GoalRecord;
    const store = this.goalStore();
    let inserted = false;
    try {
      this.commitMutation(() => {
        if (store) {
          // Create-only: a concurrent duplicate surfaces here as 409, before
          // the audit event is appended.
          store.insertGoal(goal);
        } else {
          this.goals.set(goal.id, goal);
        }
        inserted = true;
        this.appendAuditEvent({
          actorId: goal.requester.id,
          action: "goal.created",
          targetType: "goal",
          targetId: goal.id,
          note: goal.title,
        });
        // Goals without a goal table live only in the canonical snapshot, so
        // they need a full persist (like wave plans); the goal-table path only
        // has the audit row left to stage.
        if (store) {
          this.persistState();
        } else {
          this.persistState(undefined, { forceFull: true });
        }
      });
    } catch (error) {
      // #2499 slice 2 (review follow-up): a store without a goal table has no
      // transaction to roll back, so a failed save would leave the goal in
      // memory — a retry would then be a misleading 409 and the next
      // unrelated full save would persist a goal the caller saw fail. Undo the
      // in-memory insert; SQLite rolls its own row back with the batch.
      // The `goal.created` audit event is undone too, on every store: the
      // in-memory audit map is not transactional, and the next full save
      // would otherwise persist an audit trail for a goal that does not exist.
      // `inserted` means the id was free (create-only insert succeeded), so
      // every `goal.created` event for it came from this attempt; a 409
      // duplicate never reaches this branch with `inserted` set.
      if (inserted) {
        if (!store) this.goals.delete(goal.id);
        for (const [eventId, event] of this.auditEvents) {
          if (event.action === "goal.created" && event.targetType === "goal" && event.targetId === goal.id) {
            this.auditEvents.delete(eventId);
          }
        }
      }
      throw error;
    }
    return goal;
  }

  getGoal(goalId: string): GoalRecord | undefined {
    const store = this.goalStore();
    if (!store) return this.goals.get(goalId);
    // #2499 slice 3b-2: a goal this broker transitioned wins over a goal row
    // its queued (worker-thread) write may not have reached yet.
    const updated = this.goalUpdates.get(goalId);
    return updated ? structuredClone(updated) : store.readGoal(goalId);
  }

  listGoals(filters: GoalListFilters = {}): GoalRecord[] {
    const store = this.goalStore();
    const limit = filters.limit !== undefined && filters.limit > 0 ? filters.limit : DEFAULT_GOAL_LIST_LIMIT;
    const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    if (store) {
      if (this.goalUpdates.size === 0) return store.listGoals(filters);
      // #2499 slice 3b-2: the same overlay as getGoal, applied before the
      // filters and the limit: a lagging row is replaced by its overlay
      // record (and dropped when that no longer matches), and overlay goals
      // that now match are added. Same order as the store (updated_at DESC,
      // id ASC). #2499 slice 4: every filter (status and the keyset cursor)
      // goes through goalMatchesListFilters, and the store is read past the
      // limit by the overlay size, so overlay records that no longer match
      // cannot leave the page short. #2520: the store clamps one read at
      // HOT_READ_HARD_MAX_LIMIT, so past it the over-fetch continues with
      // keyset reads after the last row until it has `limit` plus the
      // overlay size rows or the table is exhausted.
      const pageLimit = Math.min(limit, HOT_READ_HARD_MAX_LIMIT);
      const wanted = pageLimit + this.goalUpdates.size;
      const rows: GoalRecord[] = [];
      let after = filters.after;
      while (rows.length < wanted) {
        const chunk = Math.min(wanted - rows.length, HOT_READ_HARD_MAX_LIMIT);
        const batch = store.listGoals({ ...filters, limit: chunk, ...(after ? { after } : {}) });
        rows.push(...batch);
        const last = batch[batch.length - 1];
        if (batch.length < chunk || !last) break;
        after = { updatedAt: last.updatedAt, id: last.id };
      }
      const merged = new Map(rows.map((goal) => [goal.id, goal]));
      for (const [id, goal] of this.goalUpdates) merged.set(id, structuredClone(goal));
      return [...merged.values()]
        .filter((goal) => goalMatchesListFilters(goal, filters))
        .sort((a, b) => compare(b.updatedAt, a.updatedAt) || compare(a.id, b.id))
        .slice(0, pageLimit);
    }
    return [...this.goals.values()]
      .filter((goal) => goalMatchesListFilters(goal, filters))
      .sort((a, b) => compare(b.updatedAt, a.updatedAt) || compare(a.id, b.id))
      .slice(0, limit);
  }

  /** Per-status counts of tasks linked to a goal (read model only). */
  countGoalTasksByStatus(goalId: string): Record<string, number> {
    const store = this.goalStore();
    if (store) return store.countGoalTasksByStatus(goalId);
    const counts: Record<string, number> = {};
    for (const task of this.tasks.values()) {
      if (task.goalId === goalId) counts[task.status] = (counts[task.status] ?? 0) + 1;
    }
    return counts;
  }

  /**
   * Create-time goal link check (#2499 slice 1, fail closed). Absent goalId
   * keeps today's behaviour. An unknown goal is `not_found` (404), like the
   * other referenced records checked at create (exchange, worker, proposal);
   * a goal that exists but is not `pursuing` conflicts with the goal's current
   * state and is `invalid_transition` (409). Spend therefore never attaches to
   * a closed goal. The id's shape ({@link GOAL_ID_PATTERN}) was already
   * checked by `assertTaskPayload` (createTaskRequestSchema), before the
   * idempotent-replay branch, so a malformed goalId is 400 even on a replay.
   */
  assertTaskGoalLink(goalId: string | undefined): string | undefined {
    if (goalId === undefined) return undefined;
    const goal = this.getGoal(goalId);
    if (!goal) {
      throw new BrokerError("not_found", "goal not found", { goalId });
    }
    if (goal.status !== "pursuing") {
      throw new BrokerError(
        "invalid_transition",
        `goal '${goalId}' is ${goal.status}; tasks may only attach to a pursuing goal`,
        { goalId, goalStatus: goal.status },
      );
    }
    return goalId;
  }

  /**
   * Validate snapshot-carried goals. `goals` rides through
   * brokerSnapshotSchema's passthrough unvalidated, so each entry is checked
   * here; an invalid entry is dropped with the same
   * `broker.snapshot.record_quarantined` event the snapshot loader emits for
   * its declared collections (the record is included because the next full
   * save no longer carries it).
   */
  validSnapshotGoals(goals: readonly unknown[]): GoalRecord[] {
    const valid: GoalRecord[] = [];
    for (const [index, goal] of goals.entries()) {
      const parsed = goalRecordSchema.safeParse(goal);
      if (parsed.success) {
        valid.push(parsed.data as GoalRecord);
        continue;
      }
      const recordId = (goal as { id?: unknown } | null)?.id;
      console.warn(
        JSON.stringify({
          event: "broker.snapshot.record_quarantined",
          source: "loadSnapshot",
          collection: "goals",
          index,
          recordId: typeof recordId === "string" ? recordId : undefined,
          issues: parsed.error.issues
            .slice(0, 5)
            .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`),
          record: goal,
        }),
      );
    }
    return valid;
  }

  /**
   * #2499 slice 2 (review follow-up): a snapshot that carries `goals` (written
   * by a store without a goal table, e.g. a JSON state file imported into
   * SQLite) loaded into a broker whose store HAS a goal table. The goals used
   * to be ignored and then dropped by the next full save. Now each valid goal
   * is imported create-only into the goal table — an id already there is
   * left untouched, never overwritten — in one batch, and one warning line
   * reports the counts when anything was imported or quarantined. Re-running
   * (every restart until a full save rewrites the canonical snapshot) imports
   * nothing twice and logs nothing new. A failed import never aborts startup
   * (`broker.snapshot.goals_import_failed`; the goals are carried forward).
   */
  importSnapshotGoals(
    store: NonNullable<ReturnType<BrokerGoals["goalStore"]>>,
    goals: readonly unknown[],
  ): void {
    const valid = this.validSnapshotGoals(goals);
    let imported = 0;
    let alreadyPresent = 0;
    try {
      this.commitMutation(() => {
        for (const goal of valid) {
          if (store.readGoal(goal.id)) {
            alreadyPresent += 1;
            continue;
          }
          store.insertGoal(goal);
          imported += 1;
        }
      });
    } catch (error) {
      // Non-fatal: a failed import must not abort broker startup. The batch
      // rolled back, so nothing was imported; the valid goals are carried in
      // this broker's snapshot `goals` field (exportSnapshot) so the next full
      // save keeps them and the next start retries the import.
      for (const goal of valid) this.goals.set(goal.id, goal);
      console.warn(
        JSON.stringify({
          event: "broker.snapshot.goals_import_failed",
          source: "loadSnapshot",
          snapshotGoals: goals.length,
          carriedForward: valid.length,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return;
    }
    // The canonical snapshot keeps its `goals` until a full save rewrites it,
    // so a restart re-runs this (one primary-key read per goal). Log only
    // when something changed, not on every restart.
    if (imported === 0 && valid.length === goals.length) return;
    console.warn(
      JSON.stringify({
        event: "broker.snapshot.goals_imported",
        source: "loadSnapshot",
        snapshotGoals: goals.length,
        imported,
        alreadyPresent,
        quarantined: goals.length - valid.length,
      }),
    );
  }
}
