/**
 * #2499 spend ledger (slices 2-3b, record only): spend rows staged at terminal
 * transitions and late metering, ledger coverage, the startup metadata sync
 * and the create-only reconciliation.
 *
 * Moved out of core/broker.ts unchanged (#2620 step 3): the fields, their doc
 * comments and every method body are the originals. The broker state these
 * methods read keeps its field name here (`stateStore`, `pendingHot`,
 * `tasks`, `warnRateLimited`) and arrives through the constructor, so no body
 * needed an edit; only `stageTaskSpendEvent`, `stageLateSpendMetering` and
 * `initializeSpendLedger` lost `private` because the broker delegates to them.
 * InMemoryA2ABroker keeps one-line delegators, so its public API, the
 * stageTerminalSpend / stageLateSpend context bindings and every call site are
 * unchanged. `warnRateLimited` stays on the broker: the budget code shares it.
 *
 * Domain: budget (#2620, owner decision 2026-12-14 on #2619 item 4). It may
 * import kernel up to store; transport, the facade and test support may
 * import it (docs/ops/broker-core-domain-map.json).
 */
import * as taskTerminal from "../completion/broker-task-terminal.js";
import { isTerminalTaskStatus } from "../broker-status-predicates.js";
import { budgetPeriodKey } from "../store-schemas.js";
import type { PendingHotStateBuffer } from "../store/pending-hot-state-buffer.js";
import type { BrokerStateStore } from "../store/store.js";
import type {
  SpendEventRecord,
  SpendLedgerCoverage,
  SpendTotalsQuery,
  SpendTotalsResult,
  TaskRecord,
} from "../types.js";

/** Ids per spend reconciliation page and rows per repair write (#2499 slice 3a). */
const SPEND_RECONCILE_PAGE_SIZE = 200;

/** The broker state the ledger reads, under the broker's own field names. */
export interface BrokerSpendLedgerDeps {
  readonly stateStore: BrokerStateStore | undefined;
  readonly pendingHot: Pick<PendingHotStateBuffer, "stageSpendEvent" | "stageSpendMetering">;
  readonly tasks: ReadonlyMap<string, TaskRecord>;
  /** The broker's rate-limited log writer, shared with the budget code. */
  readonly warnRateLimited: (key: string, payload: Record<string, unknown>) => void;
}

export class BrokerSpendLedger {
  /** #2499 slice 2: validated IANA zone for spend-ledger `period_key`. */
  private readonly budgetPeriodTimeZone: string;
  /**
   * #2499 slice 3a: periodic spend reconciliation state. The cursor is the
   * last id the previous periodic run read (undefined: start of a pass); the
   * pass total accumulates unrepairable ids across the sweeps of one pass;
   * the logged total is the last pass total written to the log.
   */
  private spendReconcileCursor: string | undefined;
  private spendReconcilePassUnrepairable = 0;
  private spendReconcileLoggedUnrepairable = 0;
  /**
   * #2499 slice 3b: the start cursor ("" = first page) of a page whose
   * periodic write failed; the next periodic run retries it row by row.
   */
  private spendReconcileRowRetry: string | undefined;
  private readonly stateStore: BrokerStateStore | undefined;
  private readonly pendingHot: BrokerSpendLedgerDeps["pendingHot"];
  private readonly tasks: ReadonlyMap<string, TaskRecord>;
  private readonly warnRateLimited: BrokerSpendLedgerDeps["warnRateLimited"];

  constructor(budgetPeriodTimeZone: string, deps: BrokerSpendLedgerDeps) {
    this.budgetPeriodTimeZone = budgetPeriodTimeZone;
    this.stateStore = deps.stateStore;
    this.pendingHot = deps.pendingHot;
    this.tasks = deps.tasks;
    this.warnRateLimited = deps.warnRateLimited;
  }

  /** The validated IANA zone spend periods are computed in. */
  getBudgetPeriodTimeZone(): string {
    return this.budgetPeriodTimeZone;
  }

  /** `YYYY-MM` for `at` (default: now) in the budget period time zone. */
  budgetPeriodKey(at: string | Date = new Date()): string {
    return budgetPeriodKey(at, this.budgetPeriodTimeZone);
  }

  /** Whether the store keeps a spend ledger (SQLite `broker_spend_events`). */
  hasSpendLedger(): boolean {
    return typeof this.stateStore?.readSpendTotals === "function";
  }

  /**
   * Spend totals for a period from the ledger, or undefined when the store
   * has none (JSON-file and injected snapshot stores: spend is SQLite-only).
   * No limits are evaluated here; budgets arrive in slice 3.
   */
  readSpendTotals(query: SpendTotalsQuery): SpendTotalsResult | undefined {
    return this.stateStore?.readSpendTotals?.(query);
  }

  /**
   * Stage the task's spend-ledger row at its terminal transition (#2499
   * slice 2). Bound as `stageTerminalSpend` into the terminal, cancellation
   * and stale-sweep contexts; the four writers of a terminal status
   * (completeTask, failTask incl. a retry-scheduling fail, cancelTaskRecord
   * for direct cancels, cascades and checkpoint expiry, and the stale-sweep
   * dead-letter) call it inside their `commitMutation`, after the terminal
   * task row is set and before `persistState`. The row rides the same save
   * hints as the terminal task row, so the store commits both in one
   * transaction. `claimant` is the pre-cancel `claimedBy` (cancellation
   * clears it). Only stores with a spend ledger get rows; a non-terminal
   * task is ignored.
   */
  stageTaskSpendEvent(task: TaskRecord, attribution?: { claimant?: string }): void {
    if (!this.hasSpendLedger() || !isTerminalTaskStatus(task.status)) return;
    const built = taskTerminal.buildTaskSpendEvent(task, {
      timeZone: this.budgetPeriodTimeZone,
      claimant: attribution?.claimant,
    });
    this.logSpendTelemetryDiagnostics(task, built);
    this.pendingHot.stageSpendEvent(built.event);
  }

  /**
   * Content-free telemetry diagnostics, one line each (reason code only;
   * telemetry values are never echoed). `broker.spend.telemetry_malformed`:
   * telemetry was present but no carrier parsed (the row is recorded, or
   * the late metering skipped, unmetered). `broker.spend.telemetry_fallback`
   * (#2499 slice 3a): a higher-precedence carrier was malformed and a later
   * one metered the row. A row is built once per task, so each fires at most
   * once per task and path; `marker` tags the late-evidence path
   * (`late: true`) and reconciled rows (`reconciled: true`).
   */
  private logSpendTelemetryDiagnostics(
    task: TaskRecord,
    built: { malformed?: string; fallback?: string; nearCap?: string[]; late?: { malformed?: string; fallback?: string } },
    marker: { late?: true; reconciled?: true } = {},
  ): void {
    // #2499 slice 3b: a reconciled cancel's late diagnostics, tagged like the live late path.
    if (built.late) this.logSpendTelemetryDiagnostics(task, built.late, { ...marker, late: true });
    // #2499 slice 3b (outliers): field names only, never the values.
    for (const field of built.nearCap ?? []) {
      console.warn(JSON.stringify({ event: "broker.spend.near_cap", taskId: task.id, field, ...marker }));
    }
    if (built.malformed) {
      console.warn(
        JSON.stringify({
          event: "broker.spend.telemetry_malformed",
          taskId: task.id,
          status: task.status,
          reason: built.malformed,
          ...marker,
        }),
      );
    }
    if (built.fallback) {
      console.warn(
        JSON.stringify({
          event: "broker.spend.telemetry_fallback",
          taskId: task.id,
          status: task.status,
          reason: built.fallback,
          ...marker,
        }),
      );
    }
  }

  /**
   * #2499 slice 3a (G1): stage the one-time late metering of a canceled
   * task's unmetered spend row from the late complete/fail evidence just
   * recorded on it. Bound as `stageLateSpend` into the terminal context;
   * recordLateEvidenceAfterCancel calls it once per task, inside its
   * commitMutation before persistState, so the update rides the same save
   * hints (and the same store transaction, on both topologies) as the task
   * row. The store applies it only to a row that is still unmetered and
   * attributed to the late poster; a missing row (G2) is a no-op here and
   * the reconciliation builds it from the task record instead.
   */
  stageLateSpendMetering(task: TaskRecord): void {
    if (!this.hasSpendLedger()) return;
    const built = taskTerminal.buildLateSpendMetering(task);
    this.logSpendTelemetryDiagnostics(task, built, { late: true });
    if (!built.metering) return;
    // Logged when staged, before the store guard: whether a row changed is
    // the guarded UPDATE's decision (still unmetered, same agent).
    console.warn(
      JSON.stringify({
        event: "broker.spend.late_metering_staged",
        taskId: task.id,
        kind: task.lateEvidenceAfterCancel?.kind,
        costKnown: built.metering.costKnown,
      }),
    );
    this.pendingHot.stageSpendMetering(built.metering);
  }

  /**
   * Ledger coverage for `GET /budgets/status` (#2499 slice 3a): the stored
   * first period and zone, and the live count of terminal task rows with no
   * spend row. Undefined when the store keeps no spend ledger. A read the
   * store does not support, or one that throws, is null rather than a
   * guess, so the status route still answers with its other fields.
   */
  readSpendLedgerCoverage(): SpendLedgerCoverage | undefined {
    if (!this.hasSpendLedger()) return undefined;
    const store = this.stateStore;
    let metadata: { firstPeriod?: string; timeZone?: string } = {};
    try {
      metadata = store?.readSpendLedgerMetadata?.() ?? {};
    } catch {
      // Unknown coverage: firstPeriod null, so periodComplete stays false.
    }
    let missingSpendRows: number | null = null;
    try {
      missingSpendRows = store?.countTerminalTasksMissingSpend ? store.countTerminalTasksMissingSpend() : null;
    } catch {
      missingSpendRows = null;
    }
    return {
      firstPeriod: metadata.firstPeriod ?? null,
      timeZone: metadata.timeZone ?? null,
      missingSpendRows,
    };
  }

  /**
   * #2499 slice 3a: once at startup, after the state load. Records the
   * ledger coverage metadata (first period written once; the zone follows
   * the configuration, with one warning when it changed: rows already
   * written keep their `period_key`), then runs the reconciliation.
   * Non-fatal: a failed metadata write logs
   * `broker.spend.ledger_metadata_failed` and the reconciliation still runs;
   * an absent first period reads as null, so no period is reported complete.
   */
  initializeSpendLedger(): void {
    const store = this.stateStore;
    if (!this.hasSpendLedger()) return;
    if (store?.syncSpendLedgerMetadata) {
      try {
        const previous = store.syncSpendLedgerMetadata({
          periodKey: this.budgetPeriodKey(),
          timeZone: this.budgetPeriodTimeZone,
        });
        if (previous.previousTimeZone !== undefined && previous.previousTimeZone !== this.budgetPeriodTimeZone) {
          console.warn(
            JSON.stringify({
              event: "broker.spend.time_zone_changed",
              previous: previous.previousTimeZone,
              current: this.budgetPeriodTimeZone,
            }),
          );
        }
      } catch (error) {
        console.warn(
          JSON.stringify({
            event: "broker.spend.ledger_metadata_failed",
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    }
    this.reconcileSpendLedger();
  }

  /**
   * Create-only spend ledger reconciliation (#2499 slice 3a, G2 + G3). Pages
   * through terminal `broker_tasks` rows that have no spend row (one indexed
   * anti-join per page; ids and status only, never the payload) and inserts
   * each one's row built from the in-memory task record with the same
   * builder as a terminal transition, so its `period_key` derives from the
   * terminal time as usual. This one mechanism repairs a row lost with a
   * failed save (G2) and backfills terminal tasks from before slice 2 that
   * are still in the hot table (G3). An id with no terminal in-memory record
   * (not hydrated, or a status mismatch) is counted `unrepairable` and left
   * alone; non-terminal tasks are never listed.
   *
   * Two modes. A full run (no `maxPages`; the startup run) walks every page
   * from the first id and leaves the periodic cursor reset. A periodic run
   * (`maxPages`, the stale-reaper sweep) continues after the last id the
   * previous periodic run read, so a full page of unrepairable ids sorting
   * first cannot pin it to the same page forever; a page shorter than the
   * page size ends the pass and resets the cursor to the start.
   *
   * Write path: a dedicated `saveHotEntities({ spendEvents })` call per page,
   * not persistState. The repair changes no in-memory record, so it needs no
   * staging, snapshot export or retention pass (persistState would also
   * announce a state change to listeners for nothing), and a throw here must
   * not leave half-drained pending hints behind. saveHotEntities is the
   * store's own hints transaction in process (a failure throws into the
   * catch below). On the worker-thread topology it is the queued write: it
   * returns before the row commits, and a rejection is not seen here;
   * WorkerThreadProxyStore.trackWrite logs it (`[worker-thread-persistence]
   * background write failed`) and keeps it for the next
   * awaitDurablePersistenceAck caller. The insert is
   * `ON CONFLICT(task_id) DO NOTHING`, so a repeat (or a race with a
   * terminal-time insert) never duplicates or overwrites a row. Hence
   * `submitted` counts rows submitted for insert, not rows known inserted.
   *
   * Non-fatal: a throw logs `broker.spend.reconcile_failed` (at most one
   * line per minute, #2499 slice 3b) and returns undefined; the cursor stays
   * at the failing page. #2499 slice 3b: when the page's write failed (a
   * listing failure does not count), the next periodic run retries that page
   * row by row: each row is its own write, a row whose write fails is skipped
   * (`broker.spend.reconcile_row_skipped` {taskId}, rate-limited) and the
   * cursor then moves past the page, so one bad row cannot pin the periodic
   * run; a skipped row is tried again on the next pass. One
   * `broker.spend.reconciled` line (`passEnded` marks a pass total;
   * `rowsSkipped` when rows were skipped) when rows were submitted or
   * skipped, or when a pass ends with an unrepairable total different from
   * the last one logged, so a stable set of unrepairable ids logs once per
   * process, not every sweep. Per-row telemetry diagnostics are logged after
   * the row's write was submitted (slice 3b), so a retried page does not log
   * twice. `pageSize` is an internal/test-only override.
   */
  reconcileSpendLedger(
    options: { maxPages?: number; pageSize?: number } = {},
  ): { submitted: number; unrepairable: number } | undefined {
    const store = this.stateStore;
    if (!this.hasSpendLedger() || !store?.listTerminalTasksMissingSpend || !store.saveHotEntities) return undefined;
    const save = (events: SpendEventRecord[]) => store.saveHotEntities!.call(store, { spendEvents: events });
    const pageSize = Math.max(1, Math.floor(options.pageSize ?? SPEND_RECONCILE_PAGE_SIZE));
    const periodic = options.maxPages !== undefined;
    let submitted = 0;
    let unrepairable = 0;
    let rowsSkipped = 0;
    // #2499 slice 3b: unrepairable ids of pages that completed in this run,
    // kept in the pass accumulator when a later page throws.
    let completedUnrepairable = 0;
    let passEnded = false;
    let afterId = periodic ? this.spendReconcileCursor : undefined;
    // Set while a page's (bulk) write runs: only such a failure arms the row-by-row retry.
    let pageWriting = false;
    try {
      for (let page = 0; page < (options.maxPages ?? Number.POSITIVE_INFINITY); page += 1) {
        const pageKey = afterId ?? "";
        const ids = store.listTerminalTasksMissingSpend({ limit: pageSize, afterId });
        const built: Array<{ task: TaskRecord; build: ReturnType<typeof taskTerminal.buildReconciledSpendEvent> }> = [];
        let pageUnrepairable = 0;
        for (const id of ids) {
          const task = this.tasks.get(id);
          if (!task || !isTerminalTaskStatus(task.status)) {
            pageUnrepairable += 1;
            unrepairable += 1;
            continue;
          }
          built.push({ task, build: taskTerminal.buildReconciledSpendEvent(task, { timeZone: this.budgetPeriodTimeZone }) });
        }
        if (periodic && this.spendReconcileRowRetry === pageKey) {
          // The previous periodic write of this page failed: one write per row.
          this.spendReconcileRowRetry = undefined;
          for (const { task, build } of built) {
            try {
              save([build.event]);
            } catch (error) {
              rowsSkipped += 1;
              this.warnRateLimited("broker.spend.reconcile_row_skipped", {
                event: "broker.spend.reconcile_row_skipped",
                taskId: task.id,
                error: error instanceof Error ? error.message : String(error),
              });
              continue;
            }
            submitted += 1;
            this.logSpendTelemetryDiagnostics(task, build, { reconciled: true });
          }
        } else {
          if (built.length > 0) {
            pageWriting = true;
            save(built.map(({ build }) => build.event));
            pageWriting = false;
            submitted += built.length;
          }
          // #2499 slice 3b: logged once the page write was submitted, so a page
          // that throws and is retried on a later sweep does not log twice.
          for (const { task, build } of built) {
            this.logSpendTelemetryDiagnostics(task, build, { reconciled: true });
          }
        }
        completedUnrepairable += pageUnrepairable;
        afterId = ids[ids.length - 1] ?? afterId;
        if (ids.length < pageSize) {
          passEnded = true;
          break;
        }
      }
    } catch (error) {
      if (periodic) {
        this.spendReconcilePassUnrepairable += completedUnrepairable;
        this.spendReconcileCursor = afterId;
        if (pageWriting) this.spendReconcileRowRetry = afterId ?? "";
      }
      this.warnRateLimited("broker.spend.reconcile_failed", {
        event: "broker.spend.reconcile_failed",
        submitted,
        unrepairable: completedUnrepairable,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
    // A full run is one whole pass; a periodic run accumulates its pass
    // across sweeps until a short page ends it.
    const passUnrepairable = (periodic ? this.spendReconcilePassUnrepairable : 0) + unrepairable;
    let unrepairableChanged = false;
    if (passEnded) {
      this.spendReconcileCursor = undefined;
      this.spendReconcilePassUnrepairable = 0;
      unrepairableChanged = passUnrepairable !== this.spendReconcileLoggedUnrepairable;
      this.spendReconcileLoggedUnrepairable = passUnrepairable;
    } else {
      this.spendReconcileCursor = afterId;
      this.spendReconcilePassUnrepairable = passUnrepairable;
    }
    if (submitted > 0 || rowsSkipped > 0 || unrepairableChanged) {
      console.warn(
        JSON.stringify({
          event: "broker.spend.reconciled",
          submitted,
          // At the end of a pass (`passEnded`): the pass total; mid-pass:
          // this run's count (#2499 slice 3b: the flag makes it unambiguous).
          unrepairable: passEnded ? passUnrepairable : unrepairable,
          passEnded,
          ...(rowsSkipped > 0 ? { rowsSkipped } : {}),
        }),
      );
    }
    return { submitted, unrepairable };
  }
}
