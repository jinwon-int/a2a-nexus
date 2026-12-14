/**
 * #2499 budgets, part 1 of 2: budget records (create/update, queued-write
 * settlement, load/index, lookups), the enforcement mode and per-period
 * enforcement state, budget evaluation and scope resolution, budget read
 * failures and the enforcement counters.
 *
 * Moved out of core/broker.ts unchanged (#2620 step 4, owner approval
 * 2026-12-14): fields, doc comments, module helpers and method bodies are the
 * originals. Broker state arrives through the constructor under the broker's
 * own field names (BrokerBudgetDeps), so no method body changed. Edits are
 * limited to visibility: a member the subclass or the broker uses lost
 * `private` (`protected` / public). The enforcement-mode check runs in the
 * constructor at the same point of the broker constructor and throws the same
 * message. InMemoryA2ABroker keeps one-line delegators, so its public API and
 * every call site are unchanged.
 *
 * Part 2 (admission decisions, goal limits, late metering, alerts) is
 * BrokerBudgetControl in broker-budget-control.ts. Domain: budget.
 */
import type { BrokerStateChange } from "../broker-contracts.js";
import { BrokerError } from "../broker-error.js";
import { isoNow } from "../broker-helpers.js";
import * as taskAdmission from "../dispatch/broker-task-admission.js";
import type { BudgetEnforcementState } from "../dispatch/broker-task-admission.js";
import { BUDGET_DEFAULT_WARN_PCT, BUDGET_ENFORCE_ACTIONS, BUDGET_MAX_LIMIT_USD, BUDGET_PERIODS, BUDGET_SCOPE_ID_PATTERN, BUDGET_SCOPE_TYPES, GOAL_ID_PATTERN, spendLedgerPeriodComplete } from "../store-schemas.js";
import { PendingHotStateBuffer } from "../store/pending-hot-state-buffer.js";
import type { BrokerStateStore } from "../store/store.js";
import type { AuditAction, AuditEvent, BudgetEnforceAction, BudgetEnforcementCounters, BudgetEnforcementMode, BudgetEvaluation, BudgetListFilters, BudgetRecord, BudgetScopeType, CreateBudgetRequest, CreateTaskRequest, GoalListFilters, GoalRecord, SpendTopRow, TaskRecord, UpdateBudgetRequest } from "../types.js";
import { randomUUID } from "node:crypto";

/** #2499 slice 3b: budgets loaded at startup (all of them; more refuses startup). */
const BUDGET_LOAD_LIMIT = 10_000;

/** #2499 slice 3b: default `listBudgets` bound. */
const DEFAULT_BUDGET_LIST_LIMIT = 1_000;

/**
 * #2499 slice 3b-2: per-call budget read state (period, enforcement, memoized
 * reads). `failed` remembers budget ids (and `cost:<worker>` probes) whose read
 * already failed in this call, so a listing counts a failure once per scope.
 */
export interface BudgetReadContext {
  periodKey: string;
  enforcement: { state: BudgetEnforcementState; failed: boolean };
  memo: { evaluations: Map<string, BudgetEvaluation>; reportsCost: Map<string, boolean>; failed: Set<string> };
}

/** #2499 slice 3b-2: a read that already failed earlier in the same call (counted once; fail-open). */
class MemoizedBudgetReadFailure extends Error {
  constructor() {
    super("budget read failed earlier in this call");
  }
}

/** #2499 slice 3b-2: whether a stored budget row is the record a write produced (field by field). */
function sameBudgetRecord(a: BudgetRecord, b: BudgetRecord): boolean {
  return a.id === b.id
    && a.scopeType === b.scopeType
    && a.scopeId === b.scopeId
    && a.period === b.period
    // #2499 slice 4: a missing limit compares equal to a cleared one.
    && (a.limitUsd ?? null) === (b.limitUsd ?? null)
    && (a.limitTokens ?? null) === (b.limitTokens ?? null)
    && a.warnPct === b.warnPct
    && a.enforce === b.enforce
    && a.createdBy === b.createdBy
    && a.createdAt === b.createdAt;
}

function budgetScopeKey(scopeType: BudgetScopeType, scopeId: string, period: string): string {
  return `${scopeType}\u0000${scopeId}\u0000${period}`;
}

/** The store surface budgets need (#2499 slice 3b): the SQLite store. */
type BudgetCapableStore = Required<Pick<
  BrokerStateStore,
  | "readBudget"
  | "listBudgets"
  | "readSpendScopeUsage"
  | "hasCostReportingSpend"
  | "listTopSpendRows"
>>;

function validateBudgetLimitUsd(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > BUDGET_MAX_LIMIT_USD) {
    throw new BrokerError("bad_request", `limitUsd must be a finite number > 0 and <= ${BUDGET_MAX_LIMIT_USD}`);
  }
  return value;
}

function validateBudgetLimitTokens(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new BrokerError("bad_request", "limitTokens must be an integer > 0 and <= Number.MAX_SAFE_INTEGER");
  }
  return value;
}

function validateBudgetWarnPct(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 100) {
    throw new BrokerError("bad_request", "warnPct must be an integer from 1 to 100");
  }
  return value;
}

function validateBudgetEnforce(value: unknown): BudgetEnforceAction {
  if (typeof value !== "string" || !(BUDGET_ENFORCE_ACTIONS as readonly string[]).includes(value)) {
    throw new BrokerError("bad_request", `enforce must be one of ${BUDGET_ENFORCE_ACTIONS.join(", ")}`);
  }
  return value as BudgetEnforceAction;
}

/** The broker state and helpers the budget code reads, under the broker's own names. */
export interface BrokerBudgetDeps {
  readonly stateStore: BrokerStateStore | undefined;
  readonly pendingHot: PendingHotStateBuffer;
  readonly tasks: Map<string, TaskRecord>;
  readonly goals: Map<string, GoalRecord>;
  /** Shared with the goal reads on the broker (#2499 slice 3b-2 overlay). */
  readonly goalUpdates: Map<string, GoalRecord>;
  readonly auditEvents: Map<string, AuditEvent>;
  readonly appendAuditEvent: (input: {
    actorId: string;
    action: AuditAction;
    targetType: AuditEvent["targetType"];
    targetId: string;
    proposalId?: string;
    note?: string;
  }) => AuditEvent;
  readonly commitMutation: <T>(fn: () => T) => T;
  readonly persistState: (change?: BrokerStateChange, options?: { forceFull?: boolean }) => void;
  readonly getGoal: (goalId: string) => GoalRecord | undefined;
  readonly listGoals: (filters?: GoalListFilters) => GoalRecord[];
  readonly goalStore: () => Required<Pick<BrokerStateStore, "insertGoal" | "readGoal" | "listGoals" | "countGoalTasksByStatus">> | undefined;
  readonly getTask: (id: string) => TaskRecord | null;
  readonly normalizeCreateTaskRequest: (request: CreateTaskRequest) => { request: CreateTaskRequest };
  readonly hasSpendLedger: () => boolean;
  readonly budgetPeriodKey: (at?: string | Date) => string;
  /** The broker's rate-limited log writer, shared with the spend ledger. */
  readonly warnRateLimited: (key: string, payload: Record<string, unknown>) => void;
  /** Generic queued-write helpers; they stay on the broker (goal writes use them too). */
  readonly queuedWriteSince: (before: Promise<unknown> | undefined) => Promise<unknown> | undefined;
  readonly latestQueuedWrite: () => Promise<unknown> | undefined;
}

// SQLite only, like the spend ledger. Create/update/list plus the
// evaluator wiring. #2499 slice 3b-2: the claim-time refusal
// (assertClaimBudget), the queued-listing filter
// (filterQueuedListingForWorker), the create-time `pause` refusal
// (assertCreateBudget) and the goal budget limits (applyGoalBudgetLimits).
//
// The broker keeps every budget in memory (`budgets` by id, `budgetIdsByScope`
// by scope and period), loaded once at startup. That map is the duplicate
// check and the read source (routes, status, evaluator): the broker is
// single-threaded, so it cannot lag a queued write. Rows reach SQLite only
// through the save hints, in the same transaction as their audit event.
export class BrokerBudgetRecords {
  /** #2499 slice 3b: configured budget enforcement mode (startup only). */
  protected readonly budgetEnforcementMode: BudgetEnforcementMode;
  /** #2499 slice 3b: every budget, by id and by scope key (loaded at startup; see loadBudgets). */
  protected readonly budgets = new Map<string, BudgetRecord>();
  private readonly budgetIdsByScope = new Map<string, string>();
  /**
   * #2499 slice 3b: failed budget reads (fail-open), kept in memory for budget
   * status. #2499 slice 3b-2: `consecutive` counts failures since the last
   * successful budget read (reset by it); enforcement stays fail-open.
   */
  protected budgetCheckFailures: { count: number; lastAt: string | null; consecutive: number } = {
    count: 0,
    lastAt: null,
    consecutive: 0,
  };
  /** #2499 slice 3b-2: enforcement decisions since startup (in memory; `GET /budgets/status`). */
  protected readonly budgetCounters: BudgetEnforcementCounters = {
    claims: { refusedTotal: 0, wouldRefuseTotal: 0, lastAt: null },
    listing: { omittedTotal: 0, lastOmittedAt: null, lastOmittedCount: 0, wouldOmitTotal: 0 },
    creates: { refusedTotal: 0, wouldRefuseTotal: 0, lastAt: null },
    goals: { limitedTotal: 0, resumedTotal: 0, wouldLimitTotal: 0, lastAt: null },
  };
  /** #2499 slice 4: keyset cursor of the not-`on` goal resume pass (undefined: start). */
  protected goalResumeCursor: { updatedAt: string; id: string } | undefined;
  /**
   * #2520: a goal may be budget-limited by a budget that is no longer in
   * memory (a rolled-back or resynced goal-budget write, or a write that did
   * not survive a restart). Set at startup and whenever a goal-scope budget
   * leaves memory; cleared when a goal resume pass has walked every
   * budget_limited goal (applyGoalBudgetLimits).
   */
  protected goalBudgetOrphanCheck = true;
  /** #2520: a resume in the current resume walk failed (the orphan check then stays set). */
  protected goalResumeWalkFailed = false;
  protected readonly budgetAlertDirty = new Set<string>();
  protected readonly budgetAlertFailed = new Set<string>();
  /**
   * #2499 slice 4: bumped on every in-memory budget change (getBudgetRevision).
   * #2520: also when the alert sweep sees a budget become exhausted or stop
   * being exhausted.
   */
  protected budgetRevision = 0;
  /**
   * #2499 slice 3b-2: the newest budget write per id (generation, its audit
   * event, the record written), so a failed queued write's resync neither
   * overwrites a newer queued change nor keeps the failed write's audit event.
   */
  private budgetWriteGeneration = 0;
  private readonly budgetPendingWrites = new Map<string, Array<{ generation: number; auditEventId: string; record: BudgetRecord }>>();
  protected readonly stateStore: BrokerBudgetDeps["stateStore"];
  protected readonly pendingHot: BrokerBudgetDeps["pendingHot"];
  protected readonly tasks: BrokerBudgetDeps["tasks"];
  protected readonly goals: BrokerBudgetDeps["goals"];
  protected readonly goalUpdates: BrokerBudgetDeps["goalUpdates"];
  protected readonly auditEvents: BrokerBudgetDeps["auditEvents"];
  protected readonly appendAuditEvent: BrokerBudgetDeps["appendAuditEvent"];
  protected readonly commitMutation: BrokerBudgetDeps["commitMutation"];
  protected readonly persistState: BrokerBudgetDeps["persistState"];
  protected readonly getGoal: BrokerBudgetDeps["getGoal"];
  protected readonly listGoals: BrokerBudgetDeps["listGoals"];
  protected readonly goalStore: BrokerBudgetDeps["goalStore"];
  protected readonly getTask: BrokerBudgetDeps["getTask"];
  protected readonly normalizeCreateTaskRequest: BrokerBudgetDeps["normalizeCreateTaskRequest"];
  protected readonly hasSpendLedger: BrokerBudgetDeps["hasSpendLedger"];
  protected readonly budgetPeriodKey: BrokerBudgetDeps["budgetPeriodKey"];
  protected readonly warnRateLimited: BrokerBudgetDeps["warnRateLimited"];
  protected readonly queuedWriteSince: BrokerBudgetDeps["queuedWriteSince"];
  protected readonly latestQueuedWrite: BrokerBudgetDeps["latestQueuedWrite"];

  constructor(budgetEnforcementMode: BudgetEnforcementMode, deps: BrokerBudgetDeps) {
    this.stateStore = deps.stateStore;
    this.pendingHot = deps.pendingHot;
    this.tasks = deps.tasks;
    this.goals = deps.goals;
    this.goalUpdates = deps.goalUpdates;
    this.auditEvents = deps.auditEvents;
    this.appendAuditEvent = deps.appendAuditEvent;
    this.commitMutation = deps.commitMutation;
    this.persistState = deps.persistState;
    this.getGoal = deps.getGoal;
    this.listGoals = deps.listGoals;
    this.goalStore = deps.goalStore;
    this.getTask = deps.getTask;
    this.normalizeCreateTaskRequest = deps.normalizeCreateTaskRequest;
    this.hasSpendLedger = deps.hasSpendLedger;
    this.budgetPeriodKey = deps.budgetPeriodKey;
    this.warnRateLimited = deps.warnRateLimited;
    this.queuedWriteSince = deps.queuedWriteSince;
    this.latestQueuedWrite = deps.latestQueuedWrite;
    // #2499 slice 3b (decision 13): enforcement needs the spend ledger.
    this.budgetEnforcementMode = budgetEnforcementMode;
    if (this.budgetEnforcementMode !== "off" && !this.hasSpendLedger()) {
      throw new Error(
        `A2A_BUDGET_ENFORCEMENT_MODE='${this.budgetEnforcementMode}' requires the spend ledger (SQLite state store); `
          + "use off on this store",
      );
    }
  }
  /** The store's budget table and evaluator reads when it has them (SQLite), else undefined. */
  protected budgetStore(): BudgetCapableStore | undefined {
    const store = this.stateStore;
    if (
      store?.readBudget && store.listBudgets
      && store.readSpendScopeUsage && store.hasCostReportingSpend && store.listTopSpendRows && this.hasSpendLedger()
    ) {
      return store as BudgetCapableStore;
    }
    return undefined;
  }

  /** Whether budgets are available (the SQLite store). */
  hasBudgets(): boolean {
    return this.budgetStore() !== undefined;
  }

  private requireBudgetStore(): BudgetCapableStore {
    const store = this.budgetStore();
    if (!store) {
      throw new BrokerError("unsupported_operation", "budgets require the SQLite state store (spend ledger)");
    }
    return store;
  }

  /**
   * Once at construction: every budget row into memory. The table is
   * bounded by operator writes; past BUDGET_LOAD_LIMIT rows startup is
   * refused (the duplicate check and the evaluator need all of them). A read
   * failure propagates: a broker that cannot see its budgets does not start.
   */
  loadBudgets(): void {
    const store = this.budgetStore();
    if (!store) return;
    const rows = store.listBudgets({ limit: BUDGET_LOAD_LIMIT + 1 });
    if (rows.length > BUDGET_LOAD_LIMIT) {
      throw new Error(`broker_budgets holds more than ${BUDGET_LOAD_LIMIT} budgets; the broker loads all of them at startup`);
    }
    for (const budget of rows) this.indexBudget(budget);
    if (rows.length > 0) {
      console.warn(JSON.stringify({ event: "broker.budget.loaded", count: rows.length }));
    }
  }

  private indexBudget(budget: BudgetRecord): void {
    this.budgets.set(budget.id, budget);
    this.budgetIdsByScope.set(budgetScopeKey(budget.scopeType, budget.scopeId, budget.period), budget.id);
    // #2499 slice 4: re-evaluated first by the next alert sweep (#2520: a
    // write also lifts it out of the capped failed retries).
    this.budgetRevision += 1;
    this.budgetAlertDirty.add(budget.id);
    this.budgetAlertFailed.delete(budget.id);
  }

  private unindexBudget(id: string): void {
    const budget = this.budgets.get(id);
    if (!budget) return;
    this.budgets.delete(id);
    this.budgetRevision += 1;
    // #2520: a goal this budget limited would otherwise stay budget_limited;
    // the next resume pass walks every budget_limited goal from the start.
    if (budget.scopeType === "goal") {
      this.goalBudgetOrphanCheck = true;
      this.goalResumeCursor = undefined;
      this.goalResumeWalkFailed = false;
    }
    const key = budgetScopeKey(budget.scopeType, budget.scopeId, budget.period);
    if (this.budgetIdsByScope.get(key) === id) this.budgetIdsByScope.delete(key);
  }

  /**
   * Create a monthly budget (operator write). Validation is `bad_request`
   * (400, never trimmed); a goal scope must name an existing goal (404); a
   * duplicate id or a second budget for the same (scope, period) is
   * `invalid_transition` (409), checked against the in-memory map; a store
   * without budgets is `unsupported_operation` (409). The row (staged in the
   * save hints), its `budget.created` audit event and the persist run in one
   * commitMutation, so they commit in one store transaction on both
   * topologies; a throw undoes the map entry, the staged row and the
   * in-memory audit event (SQLite rolls its rows back in process).
   */
  createBudget(request: CreateBudgetRequest): BudgetRecord {
    if (!request || typeof request !== "object") throw new BrokerError("bad_request", "budget create requires an object");
    if (request.id !== undefined && (typeof request.id !== "string" || !GOAL_ID_PATTERN.test(request.id))) {
      throw new BrokerError("bad_request", `budget id must match ${GOAL_ID_PATTERN.source}`);
    }
    if (typeof request.scopeType !== "string" || !(BUDGET_SCOPE_TYPES as readonly string[]).includes(request.scopeType)) {
      throw new BrokerError("bad_request", `scopeType must be one of ${BUDGET_SCOPE_TYPES.join(", ")}`);
    }
    // Goal scopes use the goal id pattern (and must exist); agent and lane
    // scopes the pattern the ledger and the status/list filters accept.
    const scopePattern = request.scopeType === "goal" ? GOAL_ID_PATTERN : BUDGET_SCOPE_ID_PATTERN;
    if (typeof request.scopeId !== "string" || !scopePattern.test(request.scopeId)) {
      throw new BrokerError("bad_request", `scopeId must match ${scopePattern.source}`);
    }
    if (typeof request.period !== "string" || !(BUDGET_PERIODS as readonly string[]).includes(request.period)) {
      throw new BrokerError("bad_request", `period must be one of ${BUDGET_PERIODS.join(", ")}`);
    }
    if (typeof request.createdBy !== "string" || request.createdBy === "") {
      throw new BrokerError("bad_request", "budget createdBy is required");
    }
    const limitUsd = validateBudgetLimitUsd(request.limitUsd);
    const limitTokens = validateBudgetLimitTokens(request.limitTokens);
    if (limitUsd === null && limitTokens === null) {
      throw new BrokerError("bad_request", "a budget needs limitUsd, limitTokens, or both");
    }
    const warnPct = request.warnPct === undefined ? BUDGET_DEFAULT_WARN_PCT : validateBudgetWarnPct(request.warnPct);
    const enforce = request.enforce === undefined ? "refuse" : validateBudgetEnforce(request.enforce);
    this.requireBudgetStore();
    if (request.scopeType === "goal" && !this.getGoal(request.scopeId)) {
      throw new BrokerError("not_found", "goal not found", { goalId: request.scopeId });
    }
    const id = request.id ?? randomUUID();
    if (this.budgets.has(id)) {
      throw new BrokerError("invalid_transition", `budget '${id}' already exists`, { budgetId: id });
    }
    const existingId = this.budgetIdsByScope.get(budgetScopeKey(request.scopeType, request.scopeId, request.period));
    if (existingId !== undefined) {
      throw new BrokerError(
        "invalid_transition",
        `a ${request.period} budget for ${request.scopeType} '${request.scopeId}' already exists`,
        { budgetId: existingId, scopeType: request.scopeType, scopeId: request.scopeId, period: request.period },
      );
    }
    const budget: BudgetRecord = {
      id,
      scopeType: request.scopeType,
      scopeId: request.scopeId,
      period: request.period,
      limitUsd,
      limitTokens,
      warnPct,
      enforce,
      createdBy: request.createdBy,
      createdAt: isoNow(),
    };
    this.commitBudgetWrite("budget.created", budget, budget.createdBy, `${budget.scopeType}:${budget.scopeId}`);
    return structuredClone(budget);
  }

  /**
   * Update a budget's limits, warn threshold or enforce action (operator
   * write). An omitted field is unchanged; a null limit clears it, and the
   * result must keep at least one limit (400). An update that changes no
   * field (`{}`) is 400. Unknown id 404. Appends a `budget.updated` audit
   * event (note: the changed field names), atomically with the row.
   */
  updateBudget(id: string, request: UpdateBudgetRequest): BudgetRecord {
    if (typeof id !== "string" || !GOAL_ID_PATTERN.test(id)) {
      throw new BrokerError("bad_request", `budget id must match ${GOAL_ID_PATTERN.source}`);
    }
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new BrokerError("bad_request", "budget update requires an object");
    }
    if (typeof request.actorId !== "string" || request.actorId === "") {
      throw new BrokerError("bad_request", "budget update actorId is required");
    }
    this.requireBudgetStore();
    const existing = this.budgets.get(id);
    if (!existing) throw new BrokerError("not_found", "budget not found", { budgetId: id });
    const changed: string[] = [];
    const next: BudgetRecord = { ...existing };
    if (request.limitUsd !== undefined) {
      next.limitUsd = validateBudgetLimitUsd(request.limitUsd);
      changed.push("limitUsd");
    }
    if (request.limitTokens !== undefined) {
      next.limitTokens = validateBudgetLimitTokens(request.limitTokens);
      changed.push("limitTokens");
    }
    if (request.warnPct !== undefined) {
      next.warnPct = validateBudgetWarnPct(request.warnPct);
      changed.push("warnPct");
    }
    if (request.enforce !== undefined) {
      next.enforce = validateBudgetEnforce(request.enforce);
      changed.push("enforce");
    }
    if (changed.length === 0) throw new BrokerError("bad_request", "budget update changes nothing");
    if (next.limitUsd === null && next.limitTokens === null) {
      throw new BrokerError("bad_request", "a budget must keep at least one of limitUsd and limitTokens");
    }
    this.commitBudgetWrite("budget.updated", next, request.actorId, changed.join(","));
    return structuredClone(next);
  }

  /**
   * The map entry, the staged row, its audit event and the persist in one
   * commitMutation. On a throw everything in memory is undone: the previous
   * record (or none) is restored, the staged row is dropped, and the audit
   * events this attempt added are removed (found by difference: with an
   * audit repository the event is in the map before the repository write
   * can throw).
   */
  private commitBudgetWrite(
    action: "budget.created" | "budget.updated",
    budget: BudgetRecord,
    actorId: string,
    note: string,
  ): void {
    const previous = this.budgets.get(budget.id);
    // #2499 slice 3b-2: a row staged by an earlier write that has not been
    // flushed yet is restored (not dropped) when this write rolls back.
    const previousStaged = this.pendingHot.stagedBudget(budget.id);
    const isThisAudit = (event: AuditEvent) =>
      event.action === action && event.targetType === "budget" && event.targetId === budget.id;
    const earlier = new Set([...this.auditEvents.values()].filter(isThisAudit).map((event) => event.id));
    const writeBefore = this.latestQueuedWrite();
    let auditEventId: string | undefined;
    try {
      this.commitMutation(() => {
        this.indexBudget(budget);
        this.pendingHot.stageBudget(budget);
        auditEventId = this.appendAuditEvent({ actorId, action, targetType: "budget", targetId: budget.id, note }).id;
        this.persistState();
      });
    } catch (error) {
      this.unindexBudget(budget.id);
      if (previous) this.indexBudget(previous);
      this.pendingHot.unstageBudget(budget.id, previousStaged);
      for (const [eventId, event] of this.auditEvents) {
        if (isThisAudit(event) && !earlier.has(eventId)) this.auditEvents.delete(eventId);
      }
      throw error;
    }
    // #2499 slice 3b-2: every write still in the persistence queue is kept
    // (oldest first) until its queued save settles; an in-process save is
    // durable already, so nothing is kept.
    this.budgetWriteGeneration += 1;
    const generation = this.budgetWriteGeneration;
    const queued = this.queuedWriteSince(writeBefore);
    if (queued) {
      const pending = this.budgetPendingWrites.get(budget.id) ?? [];
      pending.push({ generation, auditEventId: auditEventId!, record: structuredClone(budget) });
      this.budgetPendingWrites.set(budget.id, pending);
      // A failed save keeps its entry for the route's resync.
      queued.then(() => this.settleBudgetWrite(budget.id, generation), () => undefined);
    }
  }

  private settleBudgetWrite(id: string, generation: number): void {
    const pending = this.budgetPendingWrites.get(id);
    if (!pending) return;
    const rest = pending.filter((entry) => entry.generation !== generation);
    if (rest.length > 0) this.budgetPendingWrites.set(id, rest);
    else this.budgetPendingWrites.delete(id);
  }

  /**
   * #2499 slice 3b-2: the generation of the newest write of a budget (the
   * route reads it right after its write, before awaiting the queued save),
   * for reloadBudgetFromStore.
   */
  getBudgetWriteGeneration(id: string): number | undefined {
    const pending = this.budgetPendingWrites.get(id);
    return pending?.[pending.length - 1]?.generation;
  }

  /**
   * Re-read one budget row into memory (#2499 slice 3b). On the
   * worker-thread topology a budget write commits in the queued save; when
   * the route's durable-ack wait reports that save failed, the row (and its
   * audit row) did not commit, so the route calls this to drop (or restore)
   * the in-memory entry instead of serving a budget SQLite does not hold.
   *
   * #2499 slice 3b-2: with `generation` (the route's write): when the
   * stored row is not the record this write produced (field by field), the
   * write did not land, so its in-memory `budget.*` audit event is removed,
   * also when a newer write of the same budget is still queued. A newer
   * queued write keeps the in-memory record (nothing is re-read); its own
   * route resyncs if it fails.
   */
  reloadBudgetFromStore(id: string, generation?: number): void {
    const store = this.budgetStore();
    if (!store) return;
    const stored = store.readBudget(id);
    const pending = this.budgetPendingWrites.get(id) ?? [];
    if (generation !== undefined) {
      const entry = pending.find((candidate) => candidate.generation === generation);
      if (entry) {
        // The write did not land unless the stored row is its record: its
        // in-memory audit event goes, even when a newer write is pending.
        if (!stored || !sameBudgetRecord(stored, entry.record)) this.auditEvents.delete(entry.auditEventId);
        this.settleBudgetWrite(id, generation);
      }
      // A newer queued write holds the current in-memory record; its own
      // route resyncs if it fails.
      if ((this.budgetPendingWrites.get(id) ?? []).some((candidate) => candidate.generation > generation)) return;
    }
    this.unindexBudget(id);
    if (stored) this.indexBudget(stored);
  }

  /** #2499 slice 3b-2: budget reads return copies, never the in-memory map objects. */
  getBudget(id: string): BudgetRecord | undefined {
    const budget = this.hasBudgets() ? this.budgets.get(id) : undefined;
    return budget ? structuredClone(budget) : undefined;
  }

  /** The month budget of one scope, from memory (a copy). */
  findBudgetForScope(scopeType: BudgetScopeType, scopeId: string, period: BudgetRecord["period"] = "month"): BudgetRecord | undefined {
    const budget = this.budgetForScope(scopeType, scopeId, period);
    return budget ? structuredClone(budget) : undefined;
  }

  protected budgetForScope(scopeType: BudgetScopeType, scopeId: string, period: BudgetRecord["period"] = "month"): BudgetRecord | undefined {
    const id = this.budgetIdsByScope.get(budgetScopeKey(scopeType, scopeId, period));
    return id === undefined ? undefined : this.budgets.get(id);
  }

  /**
   * From memory, ordered by scope type, scope id, period, id (code-unit
   * order, like SQLite's binary collation); `limit` defaults to
   * DEFAULT_BUDGET_LIST_LIMIT. Undefined when the store keeps no budgets
   * (routes report `available: false`).
   */
  listBudgets(filters: BudgetListFilters = {}): BudgetRecord[] | undefined {
    if (!this.hasBudgets()) return undefined;
    const limit = filters.limit !== undefined && filters.limit > 0 ? Math.floor(filters.limit) : DEFAULT_BUDGET_LIST_LIMIT;
    const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    return [...this.budgets.values()]
      .filter((budget) => (filters.scopeType === undefined || budget.scopeType === filters.scopeType)
        && (filters.scopeId === undefined || budget.scopeId === filters.scopeId))
      .sort((a, b) => compare(a.scopeType, b.scopeType) || compare(a.scopeId, b.scopeId) || compare(a.period, b.period) || compare(a.id, b.id))
      .slice(0, limit)
      .map((budget) => structuredClone(budget));
  }

  /** The configured mode (`A2A_BUDGET_ENFORCEMENT_MODE`, read at startup). */
  getBudgetEnforcementMode(): BudgetEnforcementMode {
    return this.budgetEnforcementMode;
  }

  /**
   * Configured and effective mode for a period (decision 9: `on` runs as
   * `shadow` while the period is not complete; `spendLedgerPeriodComplete`
   * is the same computation as `ledger.periodComplete` in budget status).
   * Only the stored first period is read (one metadata lookup). A read that
   * throws counts as a budget check failure (`checkFailed`, rate-limited
   * `broker.budget.check_failed`) and as an incomplete period, which can only
   * weaken `on` to `shadow`. Never throws.
   */
  getBudgetEnforcement(periodKey: string = this.budgetPeriodKey()): BudgetEnforcementState {
    return this.resolveBudgetEnforcement(periodKey).state;
  }

  /** getBudgetEnforcement plus whether its metadata read failed (#2499 slice 3b-2: surfaced as `checkFailed`). */
  protected resolveBudgetEnforcement(periodKey: string): { state: BudgetEnforcementState; failed: boolean } {
    let firstPeriod: string | null = null;
    let failed = false;
    try {
      firstPeriod = this.stateStore?.readSpendLedgerMetadata?.().firstPeriod ?? null;
    } catch (error) {
      failed = true;
      this.recordBudgetCheckFailure(error, { source: "enforcement" });
    }
    return {
      state: taskAdmission.resolveEffectiveBudgetEnforcement(this.budgetEnforcementMode, spendLedgerPeriodComplete(periodKey, firstPeriod)),
      failed,
    };
  }

  /** One budget against one period of the ledger (one indexed aggregate). Throws when the read fails. */
  evaluateBudget(budget: BudgetRecord, periodKey: string = this.budgetPeriodKey()): BudgetEvaluation {
    const store = this.requireBudgetStore();
    const usage = store.readSpendScopeUsage({ periodKey, scopeType: budget.scopeType, scopeId: budget.scopeId });
    return taskAdmission.evaluateBudgetUsage(budget, usage, periodKey);
  }

  /** The largest rows of one scope in a period (outliers). Throws when the read fails. */
  listTopSpendRows(query: { periodKey: string; scopeType: BudgetScopeType; scopeId: string; limit: number }): {
    byCost: SpendTopRow[];
    byTokens: SpendTopRow[];
  } {
    // The scope type picks a SQL column: validated here too, not only by the route.
    if (typeof query.scopeType !== "string" || !(BUDGET_SCOPE_TYPES as readonly string[]).includes(query.scopeType)) {
      throw new BrokerError("bad_request", `scopeType must be one of ${BUDGET_SCOPE_TYPES.join(", ")}`);
    }
    if (typeof query.scopeId !== "string") throw new BrokerError("bad_request", "scopeId must be a string");
    const store = this.requireBudgetStore();
    return {
      byCost: store.listTopSpendRows({ ...query, by: "cost" }),
      byTokens: store.listTopSpendRows({ ...query, by: "tokens" }),
    };
  }

  /** The month budgets of a task's agent, lane and goal scopes, from memory (map objects). */
  protected budgetsForScopes(input: { workerId?: string | null; lane?: string | null; goalId?: string | null }): BudgetRecord[] {
    const scopes: Array<[BudgetScopeType, string | null | undefined]> = [
      ["agent", input.workerId],
      ["lane", input.lane],
      ["goal", input.goalId],
    ];
    const found: BudgetRecord[] = [];
    for (const [scopeType, scopeId] of scopes) {
      if (typeof scopeId !== "string" || scopeId === "") continue;
      const budget = this.budgetForScope(scopeType, scopeId);
      if (budget) found.push(budget);
    }
    return found;
  }

  /**
   * #2499 slice 3b-2: evaluate the given budgets with a per-call memo: one
   * aggregate read per budget and one cost-reporting probe per worker for a
   * whole listing. A read that fails is remembered too: later uses in the
   * same call throw MemoizedBudgetReadFailure (not counted again). Throws
   * when a read fails.
   */
  protected decideBudgetScopes<D>(
    budgets: readonly BudgetRecord[],
    workerId: string | null | undefined,
    context: BudgetReadContext,
    decide: (evaluation: BudgetEvaluation, workerReportsCost: () => boolean) => D,
  ): D[] {
    const store = this.requireBudgetStore();
    const { memo } = context;
    const workerReportsCost = (): boolean => {
      if (typeof workerId !== "string" || workerId === "") return false;
      const failedKey = `cost:${workerId}`;
      if (memo.failed.has(failedKey)) throw new MemoizedBudgetReadFailure();
      let reports = memo.reportsCost.get(workerId);
      if (reports === undefined) {
        try {
          reports = store.hasCostReportingSpend({ periodKey: context.periodKey, agentId: workerId });
        } catch (error) {
          memo.failed.add(failedKey);
          throw error;
        }
        memo.reportsCost.set(workerId, reports);
      }
      return reports;
    };
    const decisions = budgets.map((budget) => {
      if (memo.failed.has(budget.id)) throw new MemoizedBudgetReadFailure();
      let evaluation = memo.evaluations.get(budget.id);
      if (!evaluation) {
        try {
          evaluation = this.evaluateBudget(budget, context.periodKey);
        } catch (error) {
          memo.failed.add(budget.id);
          throw error;
        }
        memo.evaluations.set(budget.id, evaluation);
      }
      return decide(evaluation, workerReportsCost);
    });
    // A full evaluation succeeded: the run of consecutive failures ends.
    if (budgets.length > 0) this.budgetCheckFailures.consecutive = 0;
    return decisions;
  }

  protected budgetReadContext(): BudgetReadContext {
    const periodKey = this.budgetPeriodKey();
    return {
      periodKey,
      enforcement: this.resolveBudgetEnforcement(periodKey),
      memo: { evaluations: new Map(), reportsCost: new Map(), failed: new Set() },
    };
  }

  /** Count a failed budget read, unless it was already counted earlier in the same call. */
  protected noteBudgetReadFailure(error: unknown, context: { source: "claim" | "create" | "goal"; workerId?: string }): void {
    if (!(error instanceof MemoizedBudgetReadFailure)) this.recordBudgetCheckFailure(error, context);
  }

  protected recordBudgetCheckFailure(
    error: unknown,
    context: { source: "claim" | "enforcement" | "create" | "goal" | "alert"; workerId?: string },
  ): void {
    this.budgetCheckFailures = {
      count: this.budgetCheckFailures.count + 1,
      lastAt: isoNow(),
      consecutive: this.budgetCheckFailures.consecutive + 1,
    };
    this.warnRateLimited("broker.budget.check_failed", {
      event: "broker.budget.check_failed",
      source: context.source,
      ...(context.workerId !== undefined ? { workerId: context.workerId } : {}),
      count: this.budgetCheckFailures.count,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  /**
   * Failed budget reads since startup (in memory; served even when a status
   * read fails). #2499 slice 3b-2: `consecutive` is the run of failures since
   * the last successful budget evaluation; enforcement stays fail-open.
   */
  getBudgetCheckFailures(): { count: number; lastAt: string | null; consecutive: number } {
    return { ...this.budgetCheckFailures };
  }

  /** #2499 slice 3b-2: enforcement counters since startup (a copy; `GET /budgets/status`). */
  getBudgetEnforcementCounters(): BudgetEnforcementCounters {
    return structuredClone(this.budgetCounters);
  }
}
