/**
 * Broker-side #1799 attempt records: advisory, fail-open emission on terminal
 * transitions and the read-only same-attempt-history preflight with its
 * operator diagnostics.
 *
 * Moved out of core/broker.ts unchanged (#2620): the fields and every method
 * body are the originals; `brokerId` and the optional store arrive through the
 * constructor. InMemoryA2ABroker keeps one-line delegators, so its public API
 * and every call site are unchanged.
 */
import type { TaskRecord } from "../core/types.js";
import { isTerminalTaskStatus } from "../core/broker-status-predicates.js";
import {
  recordBrokerTerminalAttempt,
  type TaskAttemptStoreSurface,
} from "./producer.js";
import {
  buildTaskAttemptHistoryPreflight,
  validateTaskAttemptHistoryQuery,
  type TaskAttemptHistoryPreflightResponseV1,
} from "./views.js";

export class BrokerTaskAttemptRecorder {
  private taskAttemptRecordCounts = { emitted: 0, replayed: 0, conflicted: 0, skipped: 0 };
  private taskAttemptRecordLastSkipReason?: string;
  private taskAttemptReadCounts = {
    served: 0,
    rejectedQueries: 0,
    readErrors: 0,
    unusableRecords: 0,
    truncatedEntries: 0,
  };
  private taskAttemptReadLastRejectReason?: string;

  constructor(
    /** #1799 slice 1: optional injected attempt-record store; absent ⇒ off. */
    private readonly taskAttemptRecordStore: TaskAttemptStoreSurface | undefined,
    private readonly brokerId: string | undefined,
  ) {}

  /**
   * #1799 slice 1: advisory, fail-open attempt-record emission on terminal
   * transitions. Off unless a store was injected. Errors and unmappable
   * snapshots are counted, never thrown — recording must not change task
   * execution (spec §6/§9). Idempotent per task, so the terminal wrappers'
   * already-terminal early returns re-emit harmlessly as replays.
   */
  emitTaskAttemptRecord(task: TaskRecord): void {
    const store = this.taskAttemptRecordStore;
    if (store === undefined) return;
    if (!isTerminalTaskStatus(task.status)) return;
    try {
      const outcome = recordBrokerTerminalAttempt(store, {
        localTaskId: task.id,
        localBrokerId: this.brokerId ?? "broker-local",
        status: task.status,
        cancellationKind: task.cancellation?.kind,
        everClaimed: task.claimedBy !== undefined,
        retryOfLocalTaskId: task.retryOfTaskId,
      });
      if (outcome.status === "accepted") this.taskAttemptRecordCounts.emitted += 1;
      else if (outcome.status === "idempotent_replay") this.taskAttemptRecordCounts.replayed += 1;
      else if (outcome.status === "same_key_payload_conflict") this.taskAttemptRecordCounts.conflicted += 1;
      else {
        // Remaining union members (contract_rejected | skipped) both carry a reason.
        this.taskAttemptRecordCounts.skipped += 1;
        this.taskAttemptRecordLastSkipReason = outcome.reason;
      }
    } catch (error) {
      this.taskAttemptRecordCounts.skipped += 1;
      this.taskAttemptRecordLastSkipReason = "emit_error:" + String((error as Error)?.message ?? error);
    }
  }

  /** Operator-visible #1799 recording diagnostics (no silent failure — #1081 lesson). */
  taskAttemptRecordDiagnostics(): {
    enabled: boolean;
    emitted: number;
    replayed: number;
    conflicted: number;
    skipped: number;
    lastSkipReason?: string;
  } {
    return {
      enabled: this.taskAttemptRecordStore !== undefined,
      ...this.taskAttemptRecordCounts,
      lastSkipReason: this.taskAttemptRecordLastSkipReason,
    };
  }

  /**
   * spec §8 dispatcher same-attempt-history preflight (#1799 slice 2).
   *
   * **Advisory only.** The response pins `automaticDeny=false`,
   * `retryAuthority=not_provided`, `finalizerVerdict=not_provided`,
   * `successEvidence=false`, `automaticDispatchPolicy=none`. A caller MUST NOT
   * turn presence, absence, count, class, or code into automatic denial,
   * retry, finalization, success, or dispatch behavior.
   *
   * Returns the **public-safe closed view only** — read diagnostics stay on
   * {@link taskAttemptReadDiagnostics}, because unusable-row and truncation
   * counts describe broker-local store health, not the shared contract.
   *
   * `undefined` means "no usable view" — surface off, unusable query, or a
   * store read that failed. It never means "no prior failures"; that is an
   * empty `priorFailures` on a returned view. Conflating the two is how an
   * advisory read starts making claims it cannot support.
   *
   * Fail-open per spec §9: this never throws and never changes task execution.
   */
  taskAttemptHistoryPreflight(query: unknown): TaskAttemptHistoryPreflightResponseV1 | undefined {
    const store = this.taskAttemptRecordStore;
    if (store === undefined) return undefined;
    const parsed = validateTaskAttemptHistoryQuery(query);
    if (!parsed.ok) {
      this.taskAttemptReadCounts.rejectedQueries += 1;
      this.taskAttemptReadLastRejectReason = parsed.reason;
      return undefined;
    }
    try {
      const records = store.listByRetryRoot(parsed.query.brokerOfRecord, parsed.query.retryRootTaskId);
      const { preflight, diagnostics } = buildTaskAttemptHistoryPreflight(records, parsed.query);
      this.taskAttemptReadCounts.served += 1;
      this.taskAttemptReadCounts.unusableRecords += diagnostics.unusableRecords;
      this.taskAttemptReadCounts.truncatedEntries += diagnostics.truncatedEntries;
      return preflight;
    } catch (error) {
      this.taskAttemptReadCounts.readErrors += 1;
      this.taskAttemptReadLastRejectReason = "read_error:" + String((error as Error)?.message ?? error);
      return undefined;
    }
  }

  /**
   * Operator-only read diagnostics for the #1799 advisory views.
   *
   * Deliberately separate from the public projection: unusable-row and
   * truncation counts are broker-local store health, and the spec §7/§8 views
   * are closed shapes with nowhere to put them. Keeping them here is the
   * public/operator projection split — and keeps truncation from being silent.
   */
  taskAttemptReadDiagnostics(): {
    enabled: boolean;
    served: number;
    rejectedQueries: number;
    readErrors: number;
    unusableRecords: number;
    truncatedEntries: number;
    lastRejectReason?: string;
  } {
    return {
      enabled: this.taskAttemptRecordStore !== undefined,
      ...this.taskAttemptReadCounts,
      lastRejectReason: this.taskAttemptReadLastRejectReason,
    };
  }
}
