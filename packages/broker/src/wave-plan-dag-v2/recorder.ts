/**
 * Broker-side WavePlanDagV2 surfaces (#1800 slice 5, B-2 and the §11.1.3
 * completion amendment): rehearsal-evidence recording, stage-to-task binding,
 * receipt-payload retention and the §6 stage-frontier projections.
 *
 * Moved out of core/broker.ts unchanged (#2620): the fields, the constructor
 * validation and every method body are the originals. The only edits replace
 * the broker's task reads with the injected host — `taskStatusOf` for
 * `getTask(id)?.status`, and `tasks()` / `hasTask()` for the broker's task
 * map. InMemoryA2ABroker keeps one-line delegators, so its public API and
 * every call site are unchanged.
 *
 * No core import: the host is typed structurally, so this module stays in the
 * WavePlanDagV2 library next to the store and planners it drives.
 */
import { classifyWavePlanIntake } from "./dispatch-boundary.js";
import {
  admitWavePlanDagManifestV2,
} from "./manifest.js";
import { runWavePlanDagDryRunV2 } from "./dry-run.js";
import { type WavePlanDagV2RejectionReason } from "./errors.js";
import {
  createWavePlanDagV2RecordStore,
  wavePlanDagV2ManifestAdmissionEntry,
  wavePlanDagV2ReceiptPayloadEntry,
  wavePlanDagV2RehearsalOutcomeEntry,
  type WavePlanDagV2RecordStore,
  type WavePlanDagV2StoredEntry,
  type WavePlanDagV2StoreAppendOk,
  type WavePlanDagV2StoreRejectionReason,
} from "./record-store.js";
import {
  planWavePlanDagV2StageBinding,
  wavePlanDagStageFrontierProjectionV1,
  type WavePlanDagStageFrontierProjectionV1,
  type WavePlanDagStageFrontierPublicV1,
  type WavePlanDagV2ReceiptEvidenceV1,
  type WavePlanDagV2StageBindingWriteResult,
  type WavePlanDagV2TaskStatusReader,
} from "./stage-task-binding.js";

/**
 * Admission on an isolated snapshot: the caller's object cannot be mutated by
 * validation, and a later mutation of the caller's payload cannot retroactively
 * change what this method stored. Mirrors the boundary classifier's isolation.
 */
function admitIsolated(payload: unknown) {
  return admitWavePlanDagManifestV2(
    payload === null || typeof payload !== "object" ? payload : structuredClone(payload),
  );
}

/** The broker reads this recorder needs; supplied by InMemoryA2ABroker. */
export interface WavePlanDagV2RecorderHost {
  /** Live task status from the broker's task read source; never cached (contract §5). */
  readonly taskStatusOf: WavePlanDagV2TaskStatusReader;
  /** The broker's visible task universe: id and canonical parent link. */
  readonly tasks: () => Iterable<{ readonly id: string; readonly parentTaskId?: string }>;
  readonly hasTask: (taskId: string) => boolean;
}

/** The broker options this recorder reads (structurally a subset of BrokerOptions). */
export interface WavePlanDagV2RecorderOptions {
  readonly wavePlanDagV2Mode?: "off" | "record";
  readonly wavePlanDagV2RecordStore?: WavePlanDagV2RecordStore;
}

export class WavePlanDagV2Recorder {
  private readonly wavePlanDagV2Mode: "off" | "record";
  /** Present in record mode once first used; absent store surfaces nothing. */
  private wavePlanDagV2Store?: WavePlanDagV2RecordStore;
  private wavePlanDagV2Counts = { appends: 0, duplicates: 0, rejected: 0, skipped: 0 };
  private wavePlanDagV2LastSkipReason?: string;

  constructor(
    options: WavePlanDagV2RecorderOptions,
    private readonly host: WavePlanDagV2RecorderHost,
  ) {
    this.wavePlanDagV2Mode = options.wavePlanDagV2Mode ?? "off";
    if (this.wavePlanDagV2Mode !== "off" && this.wavePlanDagV2Mode !== "record") {
      throw new Error(
        `invalid wavePlanDagV2Mode '${String(this.wavePlanDagV2Mode)}' (expected off | record)`,
      );
    }
    this.wavePlanDagV2Store = options.wavePlanDagV2RecordStore;
    if (this.wavePlanDagV2Mode === "off" && options.wavePlanDagV2RecordStore !== undefined) {
      throw new Error("wavePlanDagV2RecordStore requires wavePlanDagV2Mode 'record'");
    }
  }

  // --- WavePlanDagV2 rehearsal-evidence recording (#1800 slice 5) ------------
  // Mode-gated (off default), opt-in store, and ONE write entry point. Nothing
  // in the broker calls these methods automatically: recording happens only
  // when an operator/hub explicitly invokes them, mirroring v1's privileged
  // advance posture (spec §1 — recording is never authority). The boundary
  // classifier (#1994) runs before anything is stored, so a V2-shaped payload
  // that fails admission never reaches the store, and non-V2 payloads are
  // passed through untouched with a counted skip.

  /**
   * Classify one intake through the version boundary; when it yields V2
   * evidence (admission ± rehearsal), append it to the record store.
   * Returns `undefined` untouched for off-mode/store-absent/v1-routed
   * payloads so callers can distinguish "nothing configured" from results.
   */
  recordWavePlanDagV2Intake(payload: unknown, request?: unknown): WavePlanDagV2StoredEntry[] | undefined {
    if (this.wavePlanDagV2Mode === "off") return undefined;
    const store = (this.wavePlanDagV2Store ??= createWavePlanDagV2RecordStore());

    // Boundary first: non-V2 payloads pass through untouched with a counted
    // skip — the classifier guarantees it read nothing but `kind`.
    const classified = classifyWavePlanIntake(payload);
    if (classified.routesTo === "v1_wave_plan_spec") {
      this.wavePlanDagV2Counts.skipped += 1;
      this.wavePlanDagV2LastSkipReason = "routed_to_v1_wave_plan_spec";
      return undefined;
    }

    // Admissions are derived ONLY from the canonical builder over an isolated
    // snapshot so stored digests can never be caller-fabricated, then the
    // optional request is rehearsed for its receipt. A payload that fails
    // admission is recorded as an operator-counter skip, NOT as a store row:
    // the store's flow-ordering contract (slice 4) requires every rehearsal
    // record to reference an admitted manifest, and a rejected proposal has
    // no admitted digest to reference — keying one synthetically would risk
    // colliding with a later legitimate admission. The §5 reason and message
    // land in wavePlanDagV2RecordDiagnostics() instead.
    const admission = admitIsolated(payload);
    if (!admission.ok) {
      this.rejectWavePlanDagV2(`manifest_rejected:${admission.reason}`);
      return undefined;
    }
    const entries: WavePlanDagV2StoredEntry[] = [
      wavePlanDagV2ManifestAdmissionEntry(admission),
    ];
    if (request !== undefined) {
      const run = runWavePlanDagDryRunV2(admission, structuredClone(request));
      entries.push(wavePlanDagV2RehearsalOutcomeEntry(run, admission.manifest.manifestDigest));
    }

    const result = store.append(entries);
    if (!result.ok) {
      this.rejectWavePlanDagV2(`${result.reason}:${result.message}`);
      return undefined;
    }
    this.commitWavePlanDagV2(result);
    return entries;
  }

  /** Count one V2 rejection in the operator diagnostics and record its reason. */
  private rejectWavePlanDagV2(reason: string): void {
    this.wavePlanDagV2Counts.rejected += 1;
    this.wavePlanDagV2LastSkipReason = reason;
  }

  /** Count one successful V2 ledger append (new rows + collapsed duplicates). */
  private commitWavePlanDagV2(result: WavePlanDagV2StoreAppendOk): void {
    this.wavePlanDagV2Counts.appends += result.committed;
    this.wavePlanDagV2Counts.duplicates += result.skippedDuplicates;
  }

  wavePlanDagV2RecordDiagnostics(): {
    mode: "off" | "record";
    enabled: boolean;
    appends: number;
    duplicates: number;
    rejected: number;
    skipped: number;
    lastSkipReason?: string;
  } {
    return {
      mode: this.wavePlanDagV2Mode,
      enabled: this.wavePlanDagV2Mode === "record",
      ...this.wavePlanDagV2Counts,
      lastSkipReason: this.wavePlanDagV2LastSkipReason,
    };
  }

  /** Read-only store accessors (absent surface when not enabled). */
  listWavePlanDagV2Admissions(): Extract<WavePlanDagV2StoredEntry, { entryType: "manifest_admitted" }>[] {
    if (this.wavePlanDagV2Mode === "off") return [];
    return this.wavePlanDagV2Store?.admissions() ?? [];
  }

  listWavePlanDagV2Rehearsals(manifestDigest: string): WavePlanDagV2StoredEntry[] {
    if (this.wavePlanDagV2Mode === "off") return [];
    return this.wavePlanDagV2Store?.rehearsalsOf(manifestDigest) ?? [];
  }

  // --- WavePlanDagV2 stage-to-task binding (#1800 B-2, default off) ---------
  // Contract: docs/specs/wave-plan-dag-v2/stage-task-binding.md §4–§7 (adopted
  // by operator ruling 2026-09-14). Same posture as slice 5: mode-gated
  // (`off` default), ONE explicit write entry that nothing in the broker ever
  // invokes automatically (D3 — binding is evidence, not authority), read-only
  // accessors, and inherited ledger semantics (fail-closed restore, semantic
  // idempotency). The slice-3 intake-record union stays action-free (§8):
  // binding evidence is never a routing input.

  /**
   * The single explicit binding write entry (§7). Performs the §4.2
   * preconditions in contract order — fresh admission + digest equality +
   * ledger admission (`manifest_not_known`), stage membership
   * (`unknown_stage`), live task resolution (`task_unknown`/`task_not_open`),
   * and the §5 mandatory refusal (`duplicate_open_binding`) — then appends
   * the binding row to the store. Returns `undefined` when off; rejections
   * and no-ops are always counted in the operator diagnostics.
   */
  recordWavePlanDagV2StageBinding(request: {
    /** Presented manifest payload; re-admitted fresh per §4.2 step 1. */
    manifest: unknown;
    manifestDigest: string;
    stageId: string;
    taskId: string;
    bindingSource: "operator" | "hub";
  }): WavePlanDagV2StageBindingWriteResult | undefined {
    if (this.wavePlanDagV2Mode === "off") return undefined;
    const store = (this.wavePlanDagV2Store ??= createWavePlanDagV2RecordStore());

    const admission = admitIsolated(request.manifest);
    const manifestAdmittedOnLedger =
      admission.ok && store.admissions().some((row) => row.manifestDigest === admission.manifest.manifestDigest);
    const boundTaskIds = manifestAdmittedOnLedger
      ? store
          .bindingsOf(admission.manifest.manifestDigest)
          .filter((row) => row.stageId === request.stageId)
          .map((row) => row.taskId)
      : [];

    const plan = planWavePlanDagV2StageBinding({
      request: {
        manifestDigest: request.manifestDigest,
        stageId: request.stageId,
        taskId: request.taskId,
        bindingSource: request.bindingSource,
      },
      admission,
      manifestAdmittedOnLedger,
      boundTaskIds,
      // Status is read live from the broker's task read source on every
      // call — never cached in the ledger (contract §5).
      taskStatusOf: (taskId) => this.host.taskStatusOf(taskId),
    });
    if (!plan.ok) {
      this.rejectWavePlanDagV2(`stage_binding_rejected:${plan.reason}:${plan.message}`);
      return plan;
    }

    const result = store.append([plan.entry]);
    if (!result.ok) {
      this.rejectWavePlanDagV2(`stage_binding_rejected:${result.reason}:${result.message}`);
      return { ok: false, reason: result.reason, message: result.message };
    }
    this.commitWavePlanDagV2(result);
    return {
      ok: true,
      entry: plan.entry,
      followUp: plan.followUp,
      duplicated: result.skippedDuplicates > 0,
    };
  }

  /** Read-only binding listing for one manifest (absent surface when off). */
  listWavePlanDagV2StageBindings(manifestDigest: string): Extract<WavePlanDagV2StoredEntry, { entryType: "stage_task_binding_recorded" }>[] {
    if (this.wavePlanDagV2Mode === "off") return [];
    return this.wavePlanDagV2Store?.bindingsOf(manifestDigest) ?? [];
  }

  /**
   * The single explicit receipt-payload retention entry (§11.1.3 completion
   * amendment). Re-admits the presented manifest fresh, requires the ledger
   * to already hold its `manifest_admitted` row (flow ordering), re-runs the
   * deterministic dry-run over the presented request, then preserves the
   * verified receipt payload as a `rehearsal_receipt_payload_recorded` store
   * row — every field derives from the typed result, never caller strings.
   * Rehearsal receipts recorded without this entry stay digest-only rows;
   * the stage-frontier GET reports them as `receipt_payload_not_retained`
   * instead of guessing. Returns `undefined` when off; rejections and
   * idempotent replays are always counted in the operator diagnostics.
   */
  recordWavePlanDagV2ReceiptPayload(payload: unknown, request: unknown):
    | {
        ok: true;
        entry: Extract<WavePlanDagV2StoredEntry, { entryType: "rehearsal_receipt_payload_recorded" }>;
        /** True when this call was an identical redelivery (counted no-op). */
        duplicated: boolean;
      }
    | { ok: false; reason: WavePlanDagV2RejectionReason | WavePlanDagV2StoreRejectionReason; message: string }
    | undefined {
    if (this.wavePlanDagV2Mode === "off") return undefined;
    const store = (this.wavePlanDagV2Store ??= createWavePlanDagV2RecordStore());

    const admission = admitIsolated(payload);
    if (!admission.ok) {
      this.rejectWavePlanDagV2(`receipt_payload_rejected:${admission.reason}`);
      return { ok: false, reason: admission.reason, message: admission.message };
    }
    // Flow ordering: retention extends evidence the ledger already holds, so
    // the manifest must have been admitted here first (§4.2 step 1 posture).
    const manifestAdmittedOnLedger = store.admissions().some(
      (row) => row.manifestDigest === admission.manifest.manifestDigest,
    );
    if (!manifestAdmittedOnLedger) {
      const reason: WavePlanDagV2StoreRejectionReason = "manifest_not_known";
      this.rejectWavePlanDagV2(`receipt_payload_rejected:${reason}`);
      return {
        ok: false,
        reason,
        message: `no admitted manifest ${admission.manifest.manifestDigest} precedes this retention`,
      };
    }
    const run = runWavePlanDagDryRunV2(admission, structuredClone(request));
    if (!run.ok) {
      this.rejectWavePlanDagV2(`receipt_payload_rejected:${run.reason}`);
      return { ok: false, reason: run.reason, message: run.message };
    }
    const entry = wavePlanDagV2ReceiptPayloadEntry(run.receipt);
    const result = store.append([entry]);
    if (!result.ok) {
      this.rejectWavePlanDagV2(`receipt_payload_rejected:${result.reason}:${result.message}`);
      return { ok: false, reason: result.reason, message: result.message };
    }
    this.commitWavePlanDagV2(result);
    return { ok: true, entry, duplicated: result.skippedDuplicates > 0 };
  }

  /**
   * §6 frontier projection (read-only, in-process operator surface). The
   * presented receipt evidence must be the manifest's latest recorded
   * rehearsal, per §6 `receipt_stale`; `null` is accepted only while the
   * manifest is admitted-unrehearsed (`receipt_missing`) or the latest
   * payload is not retained (`receipt_payload_not_retained`). Returns
   * `undefined` when off. The §11.1.3 stage-frontier GET is served by
   * {@link wavePlanDagV2StageFrontierProjectionFromLedger}, which sources its
   * evidence from the store's retained receipt payload.
   */
  wavePlanDagV2StageFrontierProjection(
    manifestDigest: string,
    presentedReceipt: WavePlanDagV2ReceiptEvidenceV1 | null,
  ): { operator: WavePlanDagStageFrontierProjectionV1; public: WavePlanDagStageFrontierPublicV1 } | undefined {
    if (this.wavePlanDagV2Mode === "off") return undefined;
    const { inputs } = this.wavePlanDagV2FrontierInputs(manifestDigest);
    return wavePlanDagStageFrontierProjectionV1({ ...inputs, presentedReceipt });
  }

  /**
   * Shared ledger reads behind both §6 frontier projections: the manifest's
   * latest recorded rehearsal digest, its binding rows, and the live task
   * status / subtree readers over the broker's visible task universe.
   */
  private wavePlanDagV2FrontierInputs(manifestDigest: string): {
    store: WavePlanDagV2RecordStore | undefined;
    inputs: Omit<
      Parameters<typeof wavePlanDagStageFrontierProjectionV1>[0],
      "presentedReceipt" | "latestReceiptPayloadRetained"
    >;
  } {
    const store = this.wavePlanDagV2Store;
    const receiptRows = (store?.rehearsalsOf(manifestDigest) ?? []).filter(
      (row): row is Extract<WavePlanDagV2StoredEntry, { entryType: "rehearsal_receipt_recorded" }> =>
        row.entryType === "rehearsal_receipt_recorded",
    );
    const latestReceiptDigest = receiptRows.length > 0
      ? receiptRows[receiptRows.length - 1].receiptDigest
      : null;
    const childTasksByParent = this.wavePlanDagV2ChildTasksByParent();
    return {
      store,
      inputs: {
        manifestDigest,
        bindings: store?.bindingsOf(manifestDigest) ?? [],
        latestReceiptDigest,
        taskStatusOf: (taskId) => this.host.taskStatusOf(taskId),
        subtreeLeafTaskIds: (taskId) =>
          this.wavePlanDagV2SubtreeLeafTaskIds(taskId, childTasksByParent),
      },
    };
  }

  /**
   * §6 frontier projection driven entirely by the ledger — the basis of the
   * §11.1.3 stage-frontier GET. Evidence comes from the manifest's latest
   * retained `rehearsal_receipt_payload_recorded` row when it matches the
   * latest recorded rehearsal digest; a recorded latest rehearsal without a
   * retained payload refuses as `receipt_payload_not_retained` (never a
   * guess), and an admitted-unrehearsed manifest refuses as
   * `receipt_missing`. Returns `undefined` when off.
   */
  wavePlanDagV2StageFrontierProjectionFromLedger(
    manifestDigest: string,
  ): { operator: WavePlanDagStageFrontierProjectionV1; public: WavePlanDagStageFrontierPublicV1 } | undefined {
    if (this.wavePlanDagV2Mode === "off") return undefined;
    const { store, inputs } = this.wavePlanDagV2FrontierInputs(manifestDigest);
    const { latestReceiptDigest } = inputs;
    const latestPayload = store?.latestReceiptPayloadOf(manifestDigest);
    const retained =
      latestPayload !== undefined
      && latestReceiptDigest !== null
      && latestPayload.receiptDigest === latestReceiptDigest;
    const presentedReceipt: WavePlanDagV2ReceiptEvidenceV1 | null =
      latestPayload !== undefined && retained
        ? {
            manifestDigest: latestPayload.manifestDigest,
            receiptDigest: latestPayload.receiptDigest,
            stages: latestPayload.stages,
          }
        : null;
    return wavePlanDagStageFrontierProjectionV1({
      ...inputs,
      presentedReceipt,
      latestReceiptPayloadRetained: retained,
    });
  }

  /** Parent→children map over the broker's visible task universe. */
  private wavePlanDagV2ChildTasksByParent(): Map<string, string[]> {
    const childTasksByParent = new Map<string, string[]>();
    for (const task of this.host.tasks()) {
      if (!task.parentTaskId) continue;
      const siblings = childTasksByParent.get(task.parentTaskId);
      if (siblings) siblings.push(task.id);
      else childTasksByParent.set(task.parentTaskId, [task.id]);
    }
    return childTasksByParent;
  }

  /**
   * Visible subtree leaves of one task via canonical `parentTaskId` ancestry,
   * bounded at 1024 visited nodes so a malformed graph cannot inflate the
   * projection (surface counts clamp independently). `null` when the task
   * itself does not resolve.
   */
  private wavePlanDagV2SubtreeLeafTaskIds(
    rootTaskId: string,
    childTasksByParent: Map<string, string[]>,
  ): string[] | null {
    if (!this.host.hasTask(rootTaskId)) return null;
    const leaves: string[] = [];
    const visited = new Set<string>([rootTaskId]);
    const queue = [rootTaskId];
    while (queue.length > 0 && visited.size <= 1024) {
      const taskId = queue.shift() as string;
      const children = childTasksByParent.get(taskId) ?? [];
      if (children.length === 0) {
        leaves.push(taskId);
        continue;
      }
      for (const childId of children) {
        if (!visited.has(childId)) {
          visited.add(childId);
          queue.push(childId);
        }
      }
    }
    return leaves;
  }
}
