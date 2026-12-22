import assert from 'node:assert/strict';
import test from 'node:test';
import { roundReadiness, stageRow, waitForLanes } from './round-wait.mjs';

const MINUTE = 60_000;

/** Virtual clock: sleeping advances time, so no test waits for real. */
function clock() {
  let ms = Date.parse('2026-01-01T00:00:00Z');
  return { now: () => ms, sleep: async (n) => { ms += n; }, iso: () => new Date(ms).toISOString() };
}

/** A lane that answers with each scripted status once and then repeats the last. */
function lane(id, script) {
  let reads = 0;
  return { id, target: 'w', reads: () => reads, read: async () => { const s = script[Math.min(reads++, script.length - 1)]; return s === null ? null : { id, status: s }; } };
}

const outcomes = (result) => Object.fromEntries(result.states.map((s) => [s.lane.id, s.outcome]));

test('wait ends when every lane is settled and stops reading settled lanes', async () => {
  const time = clock();
  const fast = lane('fast', ['running', 'succeeded']);
  const slow = lane('slow', ['queued', 'claimed', 'running', 'running', 'failed']);
  const parked = lane('parked', ['blocked']);
  const seen = [];
  const result = await waitForLanes([fast, slow, parked], { ...time, timeoutMs: MINUTE, onStatus: (l, status, ms) => seen.push(`${l.id}:${status}@${ms / 1000}`) });

  assert.deepEqual(outcomes(result), { fast: 'settled', slow: 'settled', parked: 'settled' });
  assert.deepEqual([fast.reads(), slow.reads(), parked.reads()], [2, 5, 1]);
  assert.deepEqual(seen, ['fast:running@0', 'slow:queued@0', 'parked:blocked@0', 'fast:succeeded@5', 'slow:claimed@5', 'slow:running@10', 'slow:failed@20']);
  assert.equal(result.states[1].detectedAt - result.startedAt, 20_000);
});

test('wait gives up at the timeout, not one poll later', async () => {
  const time = clock();
  const result = await waitForLanes([lane('a', ['running'])], { ...time, timeoutMs: 12_000 });
  assert.deepEqual(outcomes(result), { a: 'timeout' });
  assert.equal(time.now() - result.startedAt, 12_000);
});

test('a broker restart is survived; five silent minutes are not', async () => {
  // Silence counts from the last answer, not from the start of the wait.
  const restart = await waitForLanes([lane('a', [...Array(50).fill('running'), ...Array(40).fill(null), 'succeeded'])], { ...clock(), timeoutMs: 60 * MINUTE });
  assert.deepEqual(outcomes(restart), { a: 'settled' });

  const time = clock();
  const gone = await waitForLanes([lane('a', ['running', null])], { ...time, timeoutMs: 60 * MINUTE });
  assert.deepEqual(outcomes(gone), { a: 'unreadable' });
  assert.equal(time.now() - gone.startedAt, 5 * MINUTE);
});

test('a status outside the vocabulary ends the wait after three reads in a row', async () => {
  const odd = lane('odd', ['completed']);
  const glitch = lane('glitch', ['wat', 'wat', 'running', 'wat', 'wat', 'succeeded']);
  const result = await waitForLanes([odd, glitch], { ...clock(), timeoutMs: 60 * MINUTE });
  assert.deepEqual(outcomes(result), { odd: 'unknown-status', glitch: 'settled' });
  assert.equal(odd.reads(), 3);
});

test('stage row splits the time and leaves unknown stages empty', () => {
  const t = (s) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
  const ms = (s) => Date.parse(t(s));
  const state = {
    lane: { id: 'r:1', target: 'w1' },
    outcome: 'settled',
    status: 'succeeded',
    detectedAt: ms(103),
    task: { createdAt: t(40), claimedAt: t(42), completedAt: t(100), result: { output: { analysisSummary: 'secret text', executionTelemetry: { elapsedMs: 56_000 } } } },
  };
  const row = stageRow(state, { preparedAt: ms(10), startedAt: ms(41) });
  assert.deepEqual([row.beforeSendMs, row.queueMs, row.workMs, row.modelMs, row.detectMs], [30_000, 2_000, 58_000, 56_000, 3_000]);
  assert.ok(!JSON.stringify(row).includes('secret text'));

  // Finished before the wait began, prepared after creation, never claimed.
  assert.equal(stageRow(state, { preparedAt: ms(10), startedAt: ms(101) }).detectMs, null);
  assert.equal(stageRow(state, { preparedAt: ms(50), startedAt: ms(41) }).beforeSendMs, null);
  const bare = stageRow({ lane: state.lane, task: null, outcome: 'unreadable', status: null, detectedAt: null }, { preparedAt: null, startedAt: 0 });
  assert.deepEqual([bare.status, bare.beforeSendMs, bare.queueMs, bare.workMs, bare.modelMs, bare.detectMs], ['unread', null, null, null, null, null]);
});

test('readiness follows the finalizer gate and leaves the records untouched', () => {
  const task = (n, extra = {}) => ({
    id: `r:${n}`,
    status: 'succeeded',
    assignedWorkerId: `w${n}`,
    payload: { parentRoundId: 'r', parentRoundTotal: 3 },
    result: { output: { analysisStatus: 'done', analysisSummary: `Lane ${n} conclusion.`, findings: [`src/a.ts:${n} is handled.`], evidenceRefs: [`src/a.ts:${n}`] } },
    ...extra,
  });
  const good = [task(1), task(2), task(3)];
  const before = JSON.stringify(good);
  assert.deepEqual(roundReadiness(good), { ready: true, succeeded: 3, required: 3, missing: [] });
  assert.equal(JSON.stringify(good), before);

  const failed = roundReadiness([task(1), task(2), task(3, { status: 'failed' })]);
  assert.deepEqual([failed.ready, failed.succeeded, failed.missing.map((l) => l.taskId)], [false, 2, ['r:3']]);
  const compact = task(3);
  compact.result.output = { ...compact.result.output, answerStyle: 'compact', evidenceRefs: [] };
  assert.deepEqual(roundReadiness([task(1), task(2), compact]).missing.map((l) => l.evidenceClass), ['empty_substantive_output']);
  assert.equal(roundReadiness([task(1), task(2)]).ready, false, 'a lane that was never read is a gap');
  assert.equal(roundReadiness([]).ready, false);
});
