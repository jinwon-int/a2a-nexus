/**
 * #2499 budgets, part 2 of 2: admission decisions (claim, create and the
 * queued worker listing), the goal budget limits sweep with its goal
 * transitions, the lost-late-metering restage pass, and the budget alerts.
 *
 * Moved out of core/broker.ts unchanged (#2620 step 4): fields, doc comments,
 * module helpers and method bodies are the originals. It extends
 * BrokerBudgetRecords (part 1) so the bodies keep reading the shared budget
 * state as `this.*`. InMemoryA2ABroker holds one instance (`budgetControl`)
 * and keeps one-line delegators. Domain: budget.
 */
import { BrokerBudgetRecords, BudgetReadContext } from "./broker-budget-records.js";
import { BrokerError } from "../broker-error.js";
import { isoNow } from "../broker-helpers.js";
import * as taskTerminal from "../completion/broker-task-terminal.js";
import * as taskAdmission from "../dispatch/broker-task-admission.js";
import type { ClaimBudgetEvaluation } from "../dispatch/broker-task-admission.js";
import { type Alert, projectBudgetAlert } from "../observability/alert-projection.js";
import type { CreateTaskRequest, GoalRecord, GoalStatusEvent, SpendLateMeteringRecord, TaskRecord } from "../types.js";
import { randomUUID } from "node:crypto";

/** #2499 slice 3b-2: goal budgets evaluated per goal-limit sweep, and tasks checked per lost-late-metering pass. */
const GOAL_BUDGET_SWEEP_LIMIT = 200;

const LATE_METERING_PASS_LIMIT = 200;

/** #2499 slice 4: failed restage saves of one task before the pass settles it anyway (with a log line). */
const LATE_METERING_MAX_ATTEMPTS = 3;

/**
 * #2499 slice 4: budgets evaluated per budget-alert sweep (one aggregate
 * each): changed budgets first, then round-robin by id. With the 10 000
 * budget load cap a full round takes 50 sweeps; the others keep their
 * previous result meanwhile.
 */
const BUDGET_ALERT_SWEEP_LIMIT = 200;

/**
 * #2520: at most this share of a budget-alert sweep (at least one budget)
 * retries budgets whose last evaluation failed, oldest failure first; the
 * others failing stay in the round-robin.
 */
const BUDGET_ALERT_RETRY_SHARE = 0.25;

/** #2499 slice 3b-2: one queued task's place in a worker listing. */
export type QueuedListingBudgetDecision = "keep" | "omit" | "would_omit";

/**
 * #2499 slice 3b-2: the worker queued-listing budget predicate
 * (InMemoryA2ABroker.createQueuedListingBudgetFilter). One instance per
 * listing: it memoizes the budget reads and the cost probe. `record` adds a
 * listing's result to the `listing` counters (`live`: one SSE event, which
 * does not replace `lastOmittedCount`).
 */
export interface QueuedListingBudgetFilter {
  decide(taskId: string): QueuedListingBudgetDecision;
  record(counts: { omitted: number; wouldOmit: number; live?: boolean }): void;
}

/** #2499 slice 3b-2: the reason of the goal's latest transition into `budget_limited`. */
function lastGoalLimitReason(goal: GoalRecord): GoalStatusEvent["reason"] | undefined {
  for (let index = goal.history.length - 1; index >= 0; index -= 1) {
    const event = goal.history[index]!;
    if (event.to === "budget_limited") return event.reason;
  }
  return undefined;
}

export class BrokerBudgetControl extends BrokerBudgetRecords {
  /** #2499 slice 3b-2: last goal budget id the previous goal-limit sweep evaluated (undefined: start). */
  private goalBudgetSweepCursor: string | undefined;
  /**
   * #2499 slice 3b-2: the lost-late-metering pass: the candidate ids of the
   * current pass (a snapshot), the next index into it, and the tasks checked.
   */
  private lateMeteringKeys: string[] = [];
  private lateMeteringIndex = 0;
  private readonly lateMeteringSettled = new Set<string>();
  /**
   * #2499 slice 4: restaged tasks whose queued (worker-thread) save has not
   * settled yet, and failed restage saves per task (settled after
   * LATE_METERING_MAX_ATTEMPTS).
   */
  private readonly lateMeteringInFlight = new Set<string>();
  private readonly lateMeteringAttempts = new Map<string, number>();
  /** #2499 slice 4: shadow would-limit decisions already counted, per goal, for `goalWouldLimitPeriod`. */
  private goalWouldLimitPeriod: string | undefined;
  private readonly goalWouldLimitCounted = new Set<string>();
  /**
   * #2499 slice 4: budget alerts. One entry per budget: the period it was
   * evaluated for and its alert (null: below warn). Computed only by the
   * stale-reaper sweep (and once at startup); getBudgetAlerts serves it to
   * the alert projection from memory. `budgetAlertDirty` holds budgets
   * written since their last evaluation (evaluated first).
   * #2520: `budgetAlertFailed` holds budgets whose last evaluation failed,
   * oldest failure first; at most BUDGET_ALERT_RETRY_SHARE of a sweep goes
   * to them, so budgets that always fail cannot starve the others.
   */
  private readonly budgetAlertEntries = new Map<string, { periodKey: string; alert: Alert | null }>();
  private budgetAlertCursor: string | undefined;
  private budgetAlertIdsKey = "";

  /**
   * Claim-time budget decision (#2499 slice 3b; called from claimTask and
   * the queued-listing filter since slice 3b-2).
   * `workerId` is the claiming worker. It is both the agent scope key and
   * the cost-reporting probe: the ledger's `agent_id` is the worker that did
   * the work, which for a claim is the claimant. Looks up the month budget of
   * the agent, lane and goal scopes (in memory), evaluates each against the
   * current period (one indexed aggregate each), and decides per scope with
   * decideClaimBudgetScope: tokens refuse any worker, USD refuses only a
   * worker with a `cost_known` row this period (Decision 4; at most one
   * probe per call), `pause` budgets never refuse at claim. `refuse` is
   * `wouldRefuse` in effective mode `on`; `shadow` only reports. Callers
   * should skip the call in mode `off`.
   *
   * Fail-open (decision 13): any read failure returns `checkFailed: true`
   * with no refusal, counts the failure in memory (shown in budget status)
   * and logs `broker.budget.check_failed` at most once per minute. #2499
   * slice 3b-2: a failed enforcement-metadata read is a check failure too.
   */
  evaluateClaimBudget(input: {
    workerId: string;
    lane?: string | null;
    goalId?: string | null;
  }): ClaimBudgetEvaluation {
    return this.evaluateClaimBudgetIn(input, this.budgetReadContext());
  }

  private evaluateClaimBudgetIn(
    input: { workerId: string; lane?: string | null; goalId?: string | null },
    context: BudgetReadContext,
  ): ClaimBudgetEvaluation {
    const { periodKey } = context;
    const enforcement = context.enforcement.state;
    // No budget table (non-SQLite store, always mode off): nothing to check.
    if (!this.budgetStore()) return { periodKey, enforcement, checkFailed: false, scopes: [], wouldRefuse: false, refuse: false };
    if (context.enforcement.failed) return { periodKey, enforcement, checkFailed: true, scopes: [], wouldRefuse: false, refuse: false };
    try {
      const decisions = this.decideBudgetScopes(
        this.budgetsForScopes(input),
        input.workerId,
        context,
        (evaluation, workerReportsCost) => taskAdmission.decideClaimBudgetScope(evaluation, workerReportsCost),
      );
      const wouldRefuse = decisions.some((decision) => decision.refuse);
      return {
        periodKey,
        enforcement,
        checkFailed: false,
        scopes: decisions,
        wouldRefuse,
        refuse: wouldRefuse && enforcement.effectiveMode === "on",
      };
    } catch (error) {
      this.noteBudgetReadFailure(error, { source: "claim", workerId: input.workerId });
      return { periodKey, enforcement, checkFailed: true, scopes: [], wouldRefuse: false, refuse: false };
    }
  }

  /**
   * #2499 slice 3b-2: the claim-time refusal, called from claimTask after the
   * status check and before any mutation. Mode `off` (or no budget for the
   * task's scopes, in memory) reads nothing. Effective `on` with an exhausted
   * scope throws `policy_denied` (HTTP 403) with `details.reason`
   * `budget_exhausted` and `details.scopes`; the task stays `queued`.
   * `shadow` (and `on` while the period is incomplete) counts the would-refuse
   * and lets the claim through; a failed read fails open (counted in
   * `checkFailed` by the evaluator). Both decisions log one rate-limited
   * line (`broker.budget.claim_refused` / `broker.budget.would_refuse`).
   */
  assertClaimBudget(task: TaskRecord, workerId: string): void {
    this.applyClaimBudget({ workerId, lane: task.intent, goalId: task.goalId ?? null }, { taskId: task.id, countShadow: true });
  }

  /**
   * #2499 slice 3b-2: the claim decision for a task that does not exist yet
   * (the JSON-RPC default-agent inline claim, checked before the send creates
   * anything). Effective `on` with a refusing scope throws the claim's
   * `policy_denied` / `budget_exhausted` (counted and logged like a claim
   * refusal); otherwise nothing is counted (the real claim counts).
   * #2520: takes the create request the send is about to submit and
   * normalizes it exactly as createTask does (like assertCreateBudgetAllowed),
   * so the claim scopes are the created task's: lane = its intent, goal = its
   * goalId, claimant = its assigned worker (else its target).
   */
  assertClaimBudgetAllowed(request: CreateTaskRequest): void {
    const normalized = this.normalizeCreateTaskRequest(request).request;
    this.applyClaimBudget(
      {
        workerId: normalized.assignedWorkerId ?? normalized.target.id,
        lane: normalized.intent,
        goalId: normalized.goalId ?? null,
      },
      { countShadow: false },
    );
  }

  private applyClaimBudget(
    input: { workerId: string; lane: string; goalId: string | null },
    options: { taskId?: string; countShadow: boolean },
  ): void {
    if (this.budgetEnforcementMode === "off" || this.budgets.size === 0) return;
    if (this.budgetsForScopes(input).length === 0) return;
    const decision = this.evaluateClaimBudget(input);
    if (decision.checkFailed || !decision.wouldRefuse) return;
    if (!decision.refuse && !options.countShadow) return;
    const scopes = taskAdmission.budgetRefusalScopes(decision.scopes);
    const counters = this.budgetCounters.claims;
    counters.lastAt = isoNow();
    const line = {
      ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
      workerId: input.workerId,
      scopes: scopes.map((scope) => scope.budgetId),
    };
    if (decision.refuse) {
      counters.refusedTotal += 1;
      this.warnRateLimited("broker.budget.claim_refused", { event: "broker.budget.claim_refused", ...line });
      throw new BrokerError("policy_denied", "claim refused: a monthly budget of this task's scope is exhausted", {
        reason: "budget_exhausted",
        periodKey: decision.periodKey,
        scopes,
      });
    }
    counters.wouldRefuseTotal += 1;
    this.warnRateLimited("broker.budget.would_refuse", { event: "broker.budget.would_refuse", ...line });
  }

  /**
   * #2499 slice 3b-2 (spec "Claim retry loop"): the worker queued-listing
   * predicate, shared by the poll route (`GET /tasks?assignedWorkerId=W&status=queued`,
   * which applies it before its page cut), the SSE `worker-assignment-snapshot`
   * and the live / replayed `worker-assignment` events, so all of them list
   * the same tasks. `decide`: effective `on` omits a task whose claim by
   * `workerId` would be refused; `shadow` keeps it as `would_omit`; a task
   * without a budget for its scopes, without a record, or whose read failed
   * (fail-open, counted once per scope per filter in `checkFailed`) is kept.
   * One aggregate read per budget and one cost probe per filter (memo).
   * Undefined in mode `off` or without budgets: nothing is read.
   */
  createQueuedListingBudgetFilter(workerId: string): QueuedListingBudgetFilter | undefined {
    if (this.budgetEnforcementMode === "off" || this.budgets.size === 0) return undefined;
    let context: BudgetReadContext | undefined;
    const counters = this.budgetCounters.listing;
    return {
      decide: (taskId) => {
        const task = this.getTask(taskId);
        const input = { workerId, lane: task?.intent ?? null, goalId: task?.goalId ?? null };
        if (!task || this.budgetsForScopes(input).length === 0) return "keep";
        context ??= this.budgetReadContext();
        const decision = this.evaluateClaimBudgetIn(input, context);
        return decision.refuse ? "omit" : decision.wouldRefuse ? "would_omit" : "keep";
      },
      record: ({ omitted, wouldOmit, live }) => {
        counters.omittedTotal += omitted;
        if (omitted > 0) counters.lastOmittedAt = isoNow();
        if (!live) counters.lastOmittedCount = omitted;
        counters.wouldOmitTotal += wouldOmit;
      },
    };
  }

  /**
   * #2499 slice 3b-2: createQueuedListingBudgetFilter over a whole listing
   * (no page cut: the SSE snapshot). Records the listing's counts once.
   */
  filterQueuedListingForWorker<T extends { id: string }>(workerId: string, items: readonly T[]): T[] {
    const filter = this.createQueuedListingBudgetFilter(workerId);
    if (!filter) return [...items];
    const kept: T[] = [];
    let omitted = 0;
    let wouldOmit = 0;
    for (const item of items) {
      const decision = filter.decide(item.id);
      if (decision === "omit") {
        omitted += 1;
        continue;
      }
      if (decision === "would_omit") wouldOmit += 1;
      kept.push(item);
    }
    filter.record({ omitted, wouldOmit });
    return kept;
  }

  /**
   * #2499 slice 3b-2: the create-time `pause` refusal, called from
   * createTask before anything is created. Only `pause` budgets of the
   * task's lane (intent), goal and agent count (decideCreateBudgetScope:
   * token-exhausted refuses; USD-exhausted only for a cost-reporting
   * worker). The agent is `assignedWorkerId`, else the target when it is a
   * node (a worker); any other target kind has no agent scope and no cost
   * probe. Effective `on`: `policy_denied` with `details.reason`
   * `budget_paused` and `details.scopes`; `shadow`: counted
   * (`creates.wouldRefuseTotal`) and logged. A failed read fails open.
   * The fail -> retry task materialized inside failTask never comes through
   * createTask, so a terminal transition never fails on a budget.
   */
  assertCreateBudget(request: CreateTaskRequest, goalId: string | undefined, options: { countShadow?: boolean } = {}): void {
    if (this.budgetEnforcementMode === "off" || this.budgets.size === 0) return;
    const workerId = request.assignedWorkerId ?? (request.target?.kind === "node" ? request.target.id : undefined);
    const budgets = this.budgetsForScopes({ workerId, lane: request.intent, goalId: goalId ?? null })
      .filter((budget) => budget.enforce === "pause");
    if (budgets.length === 0) return;
    const context = this.budgetReadContext();
    if (context.enforcement.failed) return;
    let decisions: taskAdmission.CreateBudgetScopeDecision[];
    try {
      decisions = this.decideBudgetScopes(budgets, workerId, context, (evaluation, workerReportsCost) =>
        taskAdmission.decideCreateBudgetScope(evaluation, workerReportsCost));
    } catch (error) {
      this.noteBudgetReadFailure(error, { source: "create", ...(workerId !== undefined ? { workerId } : {}) });
      return;
    }
    const scopes = taskAdmission.budgetRefusalScopes(decisions);
    if (scopes.length === 0) return;
    const on = context.enforcement.state.effectiveMode === "on";
    if (!on && options.countShadow === false) return;
    const counters = this.budgetCounters.creates;
    counters.lastAt = isoNow();
    const line = { ...(workerId !== undefined ? { workerId } : {}), lane: request.intent, scopes: scopes.map((scope) => scope.budgetId) };
    if (on) {
      counters.refusedTotal += 1;
      this.warnRateLimited("broker.budget.create_refused", { event: "broker.budget.create_refused", ...line });
      throw new BrokerError("policy_denied", "task create refused: a paused monthly budget of this task's scope is exhausted", {
        reason: "budget_paused",
        periodKey: context.periodKey,
        scopes,
      });
    }
    counters.wouldRefuseTotal += 1;
    this.warnRateLimited("broker.budget.create_would_refuse", { event: "broker.budget.create_would_refuse", ...line });
  }

  /**
   * #2499 slice 3b-2: the create-time `pause` decision for a task a caller
   * is about to create (the JSON-RPC send checks it before it starts an
   * exchange, so a refusal leaves nothing behind). Throws the create's
   * `budget_paused` refusal in effective `on`; counts nothing otherwise.
   */
  assertCreateBudgetAllowed(request: CreateTaskRequest): void {
    // #2499 slice 4: the same normalization as createTask.
    const normalized = this.normalizeCreateTaskRequest(request).request;
    this.assertCreateBudget(normalized, normalized.goalId, { countShadow: false });
  }

  /**
   * #2499 slice 3b-2 (spec "Enforcement points", goal scope): run on every
   * stale-reaper sweep. For each goal-scope month budget (from memory, at
   * most GOAL_BUDGET_SWEEP_LIMIT per sweep, round-robin by budget id) the
   * goal's budget is evaluated against the current period; either limit
   * exhausted counts (a goal's state is not a per-worker decision, so
   * Decision 4 does not apply). Effective `on`: a `pursuing` goal with an
   * exhausted budget moves to `budget_limited` (history reason
   * `budget_exhausted`); a `budget_limited` goal that a budget limited
   * (its last limiting event has reason `budget_exhausted`) whose budget is
   * no longer exhausted (limit raised, or the period rolled) moves back to
   * `pursuing` (history reason `operator_requested`, note `budget_available`).
   * When the effective mode is not `on` (`off`, `shadow`, or `on` in an
   * incomplete period), every goal a budget limited is resumed the same way
   * (note `budget_enforcement_not_on`) without a spend read, and `shadow`
   * counts would-limit decisions (`goals.wouldLimitTotal`) only. Goals in any
   * other state are never touched; `outcome` is not set. A failed
   * enforcement-metadata read skips the sweep (no flapping on a transient
   * failure). Never throws: a failed read counts in `checkFailed`, a failed
   * transition logs a rate-limited line.
   *
   * #2499 slice 4: the not-`on` resume pass walks `budget_limited` goals
   * with a keyset cursor, so goals limited for another reason cannot pin it
   * and more than `limit` budget-limited goals are all resumed over sweeps.
   * Shadow counts `goals.wouldLimitTotal` once per goal per period.
   *
   * #2520: budgets are never deleted by an operator, but a goal budget can
   * leave memory (a rolled-back write, a failed queued write resynced from
   * the store, or a write that did not survive a restart), and a goal it
   * limited would then stay `budget_limited`. So, once per process start and
   * again after a goal-scope budget leaves memory (goalBudgetOrphanCheck),
   * the resume pass also runs in effective `on` and resumes the goals a
   * budget limited that no longer have a goal budget in memory (note
   * `budget_available`). Without any goal budget only that pass runs (one
   * goal-list read per page, no enforcement metadata or spend read), with
   * note `budget_enforcement_not_on` when the configured mode is not `on`;
   * once it has walked every budget_limited goal without a failed resume
   * nothing is read (a failed resume keeps the check for the next sweep).
   */
  applyGoalBudgetLimits(options: { limit?: number } = {}): { limited: string[]; resumed: string[] } | undefined {
    if (!this.budgetStore()) return undefined;
    const limited: string[] = [];
    const resumed: string[] = [];
    let hasGoalBudget = false;
    for (const budget of this.budgets.values()) {
      if (budget.scopeType === "goal") {
        hasGoalBudget = true;
        break;
      }
    }
    if (!hasGoalBudget && !this.goalBudgetOrphanCheck) return { limited, resumed };
    const limit = Math.max(1, Math.floor(options.limit ?? GOAL_BUDGET_SWEEP_LIMIT));
    const counters = this.budgetCounters.goals;
    let context: BudgetReadContext | undefined;
    if (hasGoalBudget && this.budgetEnforcementMode !== "off") {
      context = this.budgetReadContext();
      if (context.enforcement.failed) return { limited, resumed };
    }
    const on = context?.enforcement.state.effectiveMode === "on";
    const transition = (goal: GoalRecord, toLimit: boolean, budgetId: string | undefined, note: string): boolean => {
      const line = { goalId: goal.id, ...(budgetId !== undefined ? { budgetId } : {}) };
      try {
        if (toLimit) {
          this.transitionGoalForBudget(goal, "budget_limited", "budget_exhausted", note);
          counters.limitedTotal += 1;
          limited.push(goal.id);
        } else {
          this.transitionGoalForBudget(goal, "pursuing", "operator_requested", note);
          counters.resumedTotal += 1;
          resumed.push(goal.id);
        }
        counters.lastAt = isoNow();
        const event = toLimit ? "broker.budget.goal_limited" : "broker.budget.goal_resumed";
        console.warn(JSON.stringify({ event, ...line, note }));
        return true;
      } catch (error) {
        this.warnRateLimited("broker.budget.goal_transition_failed", {
          event: "broker.budget.goal_transition_failed",
          ...line,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    };
    if (!on || this.goalBudgetOrphanCheck) {
      // Enforcement is not on: no goal stays limited by a budget. In `on`
      // (orphan check only): a goal whose goal budget left memory.
      // Without any goal budget the effective mode is not read: the
      // configured mode names the note.
      const notOn = hasGoalBudget ? !on : this.budgetEnforcementMode !== "on";
      const orphanOnly = hasGoalBudget && on;
      try {
        const cursor = this.goalResumeCursor;
        const page = this.listGoals({ status: "budget_limited", limit, ...(cursor ? { after: cursor } : {}) });
        const last = page[page.length - 1];
        this.goalResumeCursor = page.length === limit && last ? { updatedAt: last.updatedAt, id: last.id } : undefined;
        for (const goal of page) {
          if (lastGoalLimitReason(goal) !== "budget_exhausted") continue;
          if (orphanOnly && this.budgetForScope("goal", goal.id)) continue;
          if (!transition(goal, false, undefined, notOn ? "budget_enforcement_not_on" : "budget_available")) {
            this.goalResumeWalkFailed = true;
          }
        }
        // Every budget_limited goal has been walked once. #2520: the orphan
        // check ends only when no resume in that walk failed; otherwise the
        // next sweep walks again from the start and retries.
        if (this.goalResumeCursor === undefined) {
          if (!this.goalResumeWalkFailed) this.goalBudgetOrphanCheck = false;
          this.goalResumeWalkFailed = false;
        }
      } catch (error) {
        this.warnRateLimited("broker.budget.goal_transition_failed", {
          event: "broker.budget.goal_transition_failed",
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (!context) return { limited, resumed };
    }
    const cursor = this.goalBudgetSweepCursor;
    const page = [...this.budgets.values()]
      .filter((budget) => budget.scopeType === "goal" && budget.period === "month" && (cursor === undefined || budget.id > cursor))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, limit);
    this.goalBudgetSweepCursor = page.length === limit ? page[page.length - 1]!.id : undefined;
    for (const budget of page) {
      let goal: GoalRecord | undefined;
      let exhausted: boolean;
      try {
        goal = this.getGoal(budget.scopeId);
        const limitedByBudget = goal?.status === "budget_limited" && lastGoalLimitReason(goal) === "budget_exhausted";
        if (!goal || (goal.status !== "pursuing" && !(on && limitedByBudget))) continue;
        const [evaluation] = this.decideBudgetScopes([budget], null, context!, (value) => value);
        exhausted = evaluation!.usdExhausted || evaluation!.tokensExhausted;
      } catch (error) {
        this.noteBudgetReadFailure(error, { source: "goal" });
        continue;
      }
      const toLimit = goal.status === "pursuing" && exhausted;
      const toResume = goal.status === "budget_limited" && !exhausted;
      if (!toLimit && !toResume) continue;
      if (!on) {
        // #2499 slice 4: once per goal per period, not once per sweep.
        if (this.goalWouldLimitPeriod !== context!.periodKey) {
          this.goalWouldLimitPeriod = context!.periodKey;
          this.goalWouldLimitCounted.clear();
        }
        if (this.goalWouldLimitCounted.has(goal.id)) continue;
        this.goalWouldLimitCounted.add(goal.id);
        counters.wouldLimitTotal += 1;
        counters.lastAt = isoNow();
        this.warnRateLimited("broker.budget.goal_would_limit", { event: "broker.budget.goal_would_limit", goalId: goal.id, budgetId: budget.id });
        continue;
      }
      transition(goal, toLimit, budget.id, toLimit ? "budget_exhausted" : "budget_available");
    }
    return { limited, resumed };
  }

  /**
   * #2499 slice 3b-2: one goal status transition with its history event and
   * `goal.status_changed` audit event, in one commitMutation (the goal row
   * rides the save hints with the audit row on SQLite; a store without a goal
   * table keeps goals in the snapshot, so it needs a full persist). A throw
   * undoes the in-memory record, the staged row and the audit event. The
   * goal overlay (goalUpdates) is dropped as soon as the row is durable:
   * right away after an in-process save, when the queued write settles on
   * the worker-thread topology. A failed queued write drops the overlay
   * (reads go back to the stored row) and the transition's in-memory audit
   * event, and logs `broker.budget.goal_write_failed`.
   */
  private transitionGoalForBudget(
    goal: GoalRecord,
    to: GoalRecord["status"],
    reason: GoalStatusEvent["reason"],
    note: string,
  ): void {
    const now = isoNow();
    const next: GoalRecord = {
      ...structuredClone(goal),
      status: to,
      updatedAt: now,
      history: [
        ...structuredClone(goal.history),
        { id: randomUUID(), goalId: goal.id, from: goal.status, to, reason, createdAt: now, note },
      ],
    };
    const store = this.goalStore();
    const previousUpdate = this.goalUpdates.get(goal.id);
    const previousStaged = this.pendingHot.stagedGoal(goal.id);
    const writeBefore = this.latestQueuedWrite();
    let auditEventId: string | undefined;
    try {
      this.commitMutation(() => {
        if (store) {
          this.goalUpdates.set(goal.id, next);
          this.pendingHot.stageGoal(next);
        } else {
          this.goals.set(goal.id, next);
        }
        auditEventId = this.appendAuditEvent({
          actorId: "broker",
          action: "goal.status_changed",
          targetType: "goal",
          targetId: goal.id,
          note: `${goal.status}->${to}:${reason}`,
        }).id;
        if (store) this.persistState();
        else this.persistState(undefined, { forceFull: true });
      });
    } catch (error) {
      if (store) {
        if (previousUpdate) this.goalUpdates.set(goal.id, previousUpdate);
        else this.goalUpdates.delete(goal.id);
        this.pendingHot.unstageGoal(goal.id, previousStaged);
      } else {
        this.goals.set(goal.id, goal);
      }
      if (auditEventId) this.auditEvents.delete(auditEventId);
      throw error;
    }
    if (!store) return;
    const dropOverlay = () => {
      if (this.goalUpdates.get(goal.id) === next) this.goalUpdates.delete(goal.id);
    };
    const queued = this.queuedWriteSince(writeBefore);
    if (!queued) {
      dropOverlay();
      return;
    }
    queued.then(dropOverlay, () => {
      dropOverlay();
      // #2523 x #2520: a resume whose queued write failed leaves the goal
      // budget_limited on disk, though the walk counted it as resumed and may
      // have ended the orphan check. Re-arm it, so a sweep after the recovery
      // save walks the budget_limited goals again (a failed limit needs
      // nothing: the regular budget pass re-evaluates it).
      if (to === "pursuing") {
        this.goalBudgetOrphanCheck = true;
        this.goalResumeCursor = undefined;
        this.goalResumeWalkFailed = false;
      }
      if (auditEventId) this.auditEvents.delete(auditEventId);
      this.warnRateLimited("broker.budget.goal_write_failed", { event: "broker.budget.goal_write_failed", goalId: goal.id });
    });
  }

  /**
   * #2499 slice 3b-2: a late metering lost with a failed save. The G1 late
   * metering rides the late-evidence save; when that save fails, the task
   * keeps its late evidence in memory but the spend row stays unmetered, and
   * a worker retry is idempotent (no second staging). On every stale-reaper
   * sweep, in every enforcement mode (ledger correctness, like the 3a late
   * metering), this pass checks at most LATE_METERING_PASS_LIMIT canceled
   * tasks with late evidence (one primary-key read each) and restages the
   * same guarded metering (buildLateSpendMetering + the store's
   * still-unmetered, same-agent guard) for rows that are still unmetered.
   * A pass walks a snapshot of the candidate ids taken when it starts, so a
   * sweep continues where the previous one stopped. A task with nothing to
   * restage is settled after its read; a missing row is the
   * reconciliation's job. #2499 slice 4: a restaged task is settled only
   * once its repair save succeeded (in process: after the synchronous save;
   * worker-thread: when the queued write acks). A failed save leaves it for
   * the next pass, up to LATE_METERING_MAX_ATTEMPTS failures, then it is
   * settled with one `broker.spend.late_metering_restage_abandoned` line; a
   * pass that holds a task whose save failed before writes row by row.
   * Returns undefined when a read or a save failed. Settled ids whose task
   * left the task map are evicted when a pass starts. Written with direct
   * saveHotEntities calls (one per pass, or one per row after a failed
   * save), like the reconciliation. Never throws.
   */
  restageLostLateMeterings(options: { limit?: number } = {}): { restaged: number; checked: number } | undefined {
    const store = this.stateStore;
    if (!this.hasSpendLedger() || !store?.readSpendEventMetering || !store.saveHotEntities) return undefined;
    const limit = Math.max(1, Math.floor(options.limit ?? LATE_METERING_PASS_LIMIT));
    const pendingOrSettled = (id: string) => this.lateMeteringSettled.has(id) || this.lateMeteringInFlight.has(id);
    if (this.lateMeteringIndex >= this.lateMeteringKeys.length) {
      for (const id of this.lateMeteringSettled) {
        if (!this.tasks.has(id)) this.lateMeteringSettled.delete(id);
      }
      for (const id of this.lateMeteringAttempts.keys()) {
        if (!this.tasks.has(id)) this.lateMeteringAttempts.delete(id);
      }
      this.lateMeteringKeys = [];
      for (const [id, task] of this.tasks) {
        if (task.status === "canceled" && task.lateEvidenceAfterCancel && !pendingOrSettled(id)) this.lateMeteringKeys.push(id);
      }
      this.lateMeteringIndex = 0;
    }
    const settle = (id: string) => {
      this.lateMeteringSettled.add(id);
      this.lateMeteringAttempts.delete(id);
    };
    const saveFailed = (ids: readonly string[]) => {
      for (const id of ids) {
        const attempts = (this.lateMeteringAttempts.get(id) ?? 0) + 1;
        if (attempts < LATE_METERING_MAX_ATTEMPTS) {
          this.lateMeteringAttempts.set(id, attempts);
          continue;
        }
        settle(id);
        console.warn(JSON.stringify({ event: "broker.spend.late_metering_restage_abandoned", taskId: id, attempts }));
      }
    };
    const meterings: SpendLateMeteringRecord[] = [];
    const meteredIds: string[] = [];
    let checked = 0;
    try {
      while (this.lateMeteringIndex < this.lateMeteringKeys.length && checked < limit) {
        const id = this.lateMeteringKeys[this.lateMeteringIndex]!;
        const task = this.tasks.get(id);
        if (!task || task.status !== "canceled" || !task.lateEvidenceAfterCancel || pendingOrSettled(id)) {
          this.lateMeteringIndex += 1;
          continue;
        }
        checked += 1;
        const row = store.readSpendEventMetering(id);
        this.lateMeteringIndex += 1;
        const unmetered = row !== undefined && !row.costKnown && row.inputTokens === 0 && row.outputTokens === 0;
        const built = unmetered && row.agentId === task.lateEvidenceAfterCancel.submittedBy
          ? taskTerminal.buildLateSpendMetering(task)
          : undefined;
        if (built?.metering) {
          meterings.push(built.metering);
          meteredIds.push(id);
        } else {
          settle(id);
        }
      }
    } catch (error) {
      this.warnRateLimited("broker.spend.late_metering_restage_failed", {
        event: "broker.spend.late_metering_restage_failed",
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
    if (meterings.length > 0) {
      // One write per pass; once a task's save failed, its pass writes row by
      // row, so one bad row cannot hold back the others.
      const submit = (batch: SpendLateMeteringRecord[], ids: string[]): boolean => {
        const writeBefore = this.latestQueuedWrite();
        try {
          store.saveHotEntities!.call(store, { spendMeterings: batch });
        } catch (error) {
          saveFailed(ids);
          this.warnRateLimited("broker.spend.late_metering_restage_failed", {
            event: "broker.spend.late_metering_restage_failed",
            error: error instanceof Error ? error.message : String(error),
          });
          return false;
        }
        const queued = this.queuedWriteSince(writeBefore);
        if (!queued) {
          for (const id of ids) settle(id);
          return true;
        }
        for (const id of ids) this.lateMeteringInFlight.add(id);
        queued.then(
          () => {
            for (const id of ids) {
              this.lateMeteringInFlight.delete(id);
              settle(id);
            }
          },
          () => {
            for (const id of ids) this.lateMeteringInFlight.delete(id);
            saveFailed(ids);
          },
        );
        return true;
      };
      let submitted = 0;
      if (meteredIds.some((id) => this.lateMeteringAttempts.has(id))) {
        meterings.forEach((metering, index) => {
          if (submit([metering], [meteredIds[index]!])) submitted += 1;
        });
      } else if (submit(meterings, meteredIds)) {
        submitted = meterings.length;
      }
      if (submitted > 0) {
        this.warnRateLimited("broker.spend.late_metering_restaged", {
          event: "broker.spend.late_metering_restaged",
          count: submitted,
        });
      }
      if (submitted < meterings.length) return undefined;
    }
    return { restaged: meterings.length, checked };
  }

  /**
   * #2499 slice 4: evaluate budget alerts (spec "Alerts and read surfaces").
   * Run by every stale-reaper sweep (after the reconciliation and the goal
   * limits) and once at startup (bounded by BUDGET_ALERT_STARTUP_LIMIT; every
   * loaded budget starts queued). Each evaluated budget gets one aggregate
   * read (evaluateBudget) against the current period; its alert
   * (projectBudgetAlert: `budget_exhausted`, else `budget_warn`, else none)
   * is cached for getBudgetAlerts. Per call at most `limit`
   * (BUDGET_ALERT_SWEEP_LIMIT) budgets: budgets written since their last
   * evaluation first, by id; then (#2520) budgets whose last evaluation
   * failed, oldest failure first, at most a quarter of `limit` (at least
   * one); then round-robin by id over every other budget (failed ones past
   * that share included); the rest keep their previous result. Alerts are
   * visibility only, so they are computed in every enforcement mode, but
   * only on a store with a spend ledger. Mode `off` reads no enforcement
   * metadata; nothing is read without budgets.
   *
   * #2520: each budget's read, projection and cache update run in one try.
   * A budget whose evaluation fails keeps its previous alert (no flapping),
   * stays queued as a failed retry for the next calls (moved behind the
   * other failed retries, so budgets that always fail take turns and never
   * take more than the retry share) and counts in `checkFailed`
   * (`source: "alert"`). Only a call in which every evaluation
   * succeeded ends the run of consecutive failures, so a failure that
   * recurs on every sweep is not masked by the other budgets' successes.
   * A same-id alert keeps its first `detectedAt` for as long as it stays
   * open (a failed read does not close it); an alert that resolved and opens
   * again gets the time of the sweep that re-opened it, like its new
   * `operator-alert-opened` event. A budget that becomes exhausted, or stops
   * being exhausted, bumps the budget revision (getBudgetRevision).
   * `changed`: the projected alert set (ids) differs from the previous call.
   * Never throws.
   */
  evaluateBudgetAlerts(options: { limit?: number } = {}): { evaluated: number; failed: number; changed: boolean } | undefined {
    if (!this.budgetStore() || !this.hasSpendLedger()) return undefined;
    let evaluated = 0;
    let failed = 0;
    try {
      if (this.budgets.size === 0) {
        this.budgetAlertEntries.clear();
        this.budgetAlertDirty.clear();
        this.budgetAlertFailed.clear();
      } else {
        const periodKey = this.budgetPeriodKey();
        const enforcement = this.budgetEnforcementMode === "off"
          ? { state: taskAdmission.resolveEffectiveBudgetEnforcement("off", false), failed: false }
          : this.resolveBudgetEnforcement(periodKey);
        const modes = {
          configuredMode: enforcement.state.configuredMode,
          effectiveMode: enforcement.failed ? null : enforcement.state.effectiveMode,
        };
        for (const id of this.budgetAlertEntries.keys()) {
          if (!this.budgets.has(id)) this.budgetAlertEntries.delete(id);
        }
        const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
        const limit = Math.max(1, Math.floor(options.limit ?? BUDGET_ALERT_SWEEP_LIMIT));
        for (const id of this.budgetAlertFailed) {
          if (!this.budgets.has(id)) this.budgetAlertFailed.delete(id);
        }
        const dirty = [...this.budgetAlertDirty]
          .filter((id) => this.budgets.has(id) && !this.budgetAlertFailed.has(id))
          .sort(byId)
          .slice(0, limit);
        const retryCap = Math.min(limit - dirty.length, Math.max(1, Math.floor(limit * BUDGET_ALERT_RETRY_SHARE)));
        const retries = [...this.budgetAlertFailed].slice(0, Math.max(0, retryCap));
        const picked = new Set([...dirty, ...retries]);
        // Round-robin over the other budgets by id, continuing after the
        // cursor and wrapping to the start within the same sweep.
        const cursor = this.budgetAlertCursor;
        const others = [...this.budgets.keys()].filter((id) => !picked.has(id)).sort(byId);
        const start = cursor === undefined ? 0 : others.findIndex((id) => id > cursor);
        const rotated = start <= 0 ? others : [...others.slice(start), ...others.slice(0, start)];
        const rest = rotated.slice(0, limit - picked.size);
        if (rest.length > 0) this.budgetAlertCursor = rest[rest.length - 1];
        const page = [...dirty, ...retries, ...rest].map((id) => this.budgets.get(id)!);
        const now = isoNow();
        for (const budget of page) {
          try {
            const evaluation = this.evaluateBudget(budget, periodKey);
            const previous = this.budgetAlertEntries.get(budget.id)?.alert ?? null;
            let alert = projectBudgetAlert({ evaluation, enforcement: modes, detectedAt: now });
            // Same alert (same id: kind, budget, period) keeps its first detection time.
            if (alert && previous && previous.id === alert.id) alert = { ...alert, detectedAt: previous.detectedAt };
            this.budgetAlertEntries.set(budget.id, { periodKey, alert });
            this.budgetAlertDirty.delete(budget.id);
            this.budgetAlertFailed.delete(budget.id);
            if ((previous?.kind === "budget_exhausted") !== (alert?.kind === "budget_exhausted")) this.budgetRevision += 1;
            evaluated += 1;
          } catch (error) {
            failed += 1;
            this.budgetAlertDirty.delete(budget.id);
            // Behind the other failed retries (insertion order).
            this.budgetAlertFailed.delete(budget.id);
            this.budgetAlertFailed.add(budget.id);
            this.recordBudgetCheckFailure(error, { source: "alert" });
          }
        }
        if (evaluated > 0 && failed === 0) this.budgetCheckFailures.consecutive = 0;
      }
    } catch (error) {
      this.warnRateLimited("broker.budget.alert_evaluation_failed", {
        event: "broker.budget.alert_evaluation_failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const idsKey = this.getBudgetAlerts().map((alert) => alert.id).join("\n");
    const changed = idsKey !== this.budgetAlertIdsKey;
    this.budgetAlertIdsKey = idsKey;
    return { evaluated, failed, changed };
  }

  /**
   * #2499 slice 4: the cached budget alerts for the alert projection (copies,
   * by id). From memory only, no store read: entries evaluated for an
   * earlier period are not served, so an alert resolves when the period
   * rolls. Empty without a spend ledger.
   */
  getBudgetAlerts(): Alert[] {
    if (this.budgetAlertEntries.size === 0 || !this.hasSpendLedger()) return [];
    const periodKey = this.budgetPeriodKey();
    const alerts: Alert[] = [];
    for (const [id, entry] of this.budgetAlertEntries) {
      if (entry.alert && entry.periodKey === periodKey && this.budgets.has(id)) alerts.push(structuredClone(entry.alert));
    }
    return alerts.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /**
   * #2499 slice 4: changes whenever a budget changes in memory or the period
   * rolls; nothing else can make a budget-omitted task claimable again (the
   * mode is fixed at startup and spend only grows). #2520: it also changes
   * when the alert sweep sees a budget become exhausted (spend reached a
   * limit) or stop being exhausted, so a scope that just ran out is noticed
   * the next time the sweep evaluates that budget: the next sweep with up to
   * BUDGET_ALERT_SWEEP_LIMIT budgets, otherwise within one round-robin
   * cycle (a budget written since its last evaluation goes first). The
   * worker assignment stream sends a fresh, filtered
   * snapshot when it changes.
   */
  getBudgetRevision(): string {
    return `${this.budgetRevision}:${this.budgetPeriodKey()}`;
  }

  /** Rate-limited diagnostic for a failed budget status read (the route still answers 200). */
  noteBudgetStatusReadFailure(error: unknown): void {
    this.warnRateLimited("broker.budget.status_read_failed", {
      event: "broker.budget.status_read_failed",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
