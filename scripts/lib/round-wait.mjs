/**
 * Wait for dispatched lanes and report where the round's time went (#2669 S4).
 *
 * Read-only: it polls `GET /tasks/:id` through the caller's reader and never
 * creates, cancels, retries or acknowledges anything. The stage report carries
 * ids, statuses and durations only, no prompts and no results.
 */
import { setTimeout as delay } from 'node:timers/promises';
import {
  FAILED_STATUSES,
  PENDING_STATUSES,
  SUCCEEDED_STATUSES,
  computeVerdict,
} from '../a2ad-finalizer-gate.mjs';

export const DEFAULT_POLL_MS = 5_000;
// A broker restart is over well within this; longer means nobody answers.
const UNREADABLE_MS = 300_000;
// A status outside the shared vocabulary ends the wait instead of running into
// the timeout. A few reads rule out a glitch.
const UNKNOWN_STATUS_READS = 3;

function statusOf(task) {
  return String(task?.status ?? task?.state ?? '').trim().toLowerCase();
}

/**
 * Poll until every lane is settled, unreadable, in an unknown state, or out of
 * time. `blocked` counts as settled: it waits for an operator, not for time.
 * @param {Array<{id: string, read: () => Promise<object|null>}>} lanes
 */
export async function waitForLanes(lanes, opts) {
  const { timeoutMs, pollMs = DEFAULT_POLL_MS, now = Date.now, sleep = delay, onStatus = () => {} } = opts;
  const startedAt = now();
  const states = lanes.map((lane) => ({ lane, task: null, outcome: null, detectedAt: null, status: null, lastReadAt: startedAt, unknownReads: 0 }));
  for (;;) {
    for (const state of states) {
      if (state.outcome) continue;
      const task = await state.lane.read();
      const at = now();
      if (!task) {
        if (at - state.lastReadAt >= UNREADABLE_MS) state.outcome = 'unreadable';
        continue;
      }
      state.task = task;
      state.lastReadAt = at;
      const status = statusOf(task);
      if (status !== state.status) {
        state.status = status;
        onStatus(state.lane, status, at - startedAt);
      }
      if (SUCCEEDED_STATUSES.has(status) || FAILED_STATUSES.has(status)) {
        state.outcome = 'settled';
        state.detectedAt = at;
      } else if (PENDING_STATUSES.has(status)) {
        state.unknownReads = 0;
      } else {
        state.unknownReads += 1;
        if (state.unknownReads >= UNKNOWN_STATUS_READS) state.outcome = 'unknown-status';
      }
    }
    const open = states.filter((state) => !state.outcome);
    if (open.length === 0) break;
    const leftMs = timeoutMs - (now() - startedAt);
    if (leftMs <= 0) {
      for (const state of open) state.outcome = 'timeout';
      break;
    }
    await sleep(Math.min(pollMs, leftMs));
  }
  return { startedAt, states };
}

function span(from, to) {
  if (from == null || to == null) return null;
  // Clocks of two hosts can disagree. A negative span is unknown, not zero.
  return to >= from ? to - from : null;
}

function instant(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
}

/** One lane's stage durations in milliseconds; null means not known. */
export function stageRow({ lane, task, outcome, status, detectedAt }, { preparedAt, startedAt }) {
  const createdAt = instant(task?.createdAt);
  const claimedAt = instant(task?.claimedAt);
  const completedAt = instant(task?.completedAt);
  const modelMs = task?.result?.output?.executionTelemetry?.elapsedMs;
  return {
    id: lane.id,
    target: lane.target,
    status: status ?? 'unread',
    outcome,
    beforeSendMs: span(preparedAt, createdAt),
    queueMs: span(createdAt, claimedAt),
    workMs: span(claimedAt, completedAt),
    modelMs: Number.isFinite(modelMs) && modelMs >= 0 ? modelMs : null,
    // A lane that finished before this wait began was not being watched.
    detectMs: completedAt != null && completedAt >= startedAt ? span(completedAt, detectedAt) : null,
    createdAt: task?.createdAt ?? null,
    claimedAt: task?.claimedAt ?? null,
    completedAt: task?.completedAt ?? null,
  };
}

/**
 * Would the finalizer gate accept this round once a draft cites its evidence?
 * The gate is asked with every lane id cited, so only the draft is left out of
 * the answer. This is not a verdict and must not be published as one.
 */
export function roundReadiness(tasks) {
  if (tasks.length === 0) return { ready: false, succeeded: 0, required: 0, missing: [] };
  const copies = structuredClone(tasks); // the gate annotates the records it reads
  const round = String(copies[0].payload?.parentRoundId ?? '');
  const gate = computeVerdict(copies, { round, quorum: null, perTarget: null, draft: copies.map((task) => task.id).join('\n') });
  return {
    ready: gate.verdict === 'FINAL',
    succeeded: gate.succeeded,
    required: gate.effectiveQuorum,
    missing: gate.missingLanes.map(({ taskId, status, evidenceClass, reason }) => ({ taskId, status, evidenceClass, reason })),
  };
}
