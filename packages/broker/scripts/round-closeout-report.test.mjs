import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import test, { after } from 'node:test';
import { computeVerdict } from '../../../scripts/a2ad-finalizer-gate.mjs';

// #2386: remove every temp dir this file creates.
const trackedTempDirs = [];
function trackTempDir(dir) {
  trackedTempDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of trackedTempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const script = new URL('./round-closeout-report.mjs', import.meta.url).pathname;

test('round closeout report emits per-lane JSON and markdown safely', () => {
  const dir = trackTempDir(mkdtempSync(join(tmpdir(), 'round-closeout-')));
  const tasks = [
    { id: 'r-01-a', status: 'succeeded', assignedWorkerId: 'a', payload: { parentRoundOrder: 1 }, output: { analysisStatus: 'done', analysisSummary: 'recommendation risk evidence CI test acceptance implementation schema diff rollback source evidence', findings: ['ok'], evidenceRefs: ['e1'] } },
    { id: 'r-02-b', status: 'succeeded', assignedWorkerId: 'b', payload: { parentRoundOrder: 2, supplementOf: 'r-02' }, output: { analysisStatus: 'blocked', analysisSummary: 'source bundle 0 files blocked', sourceProjection: { quality: 'zero_files' } } },
    { id: 'r-03-c', status: 'queued', assignedWorkerId: 'c', payload: { parentRoundOrder: 3 } },
  ];
  const input = join(dir, 'tasks.json');
  writeFileSync(input, JSON.stringify({ items: tasks }));
  const json = JSON.parse(execFileSync(process.execPath, [script, '--round-id', 'r', '--tasks', input], { encoding: 'utf8' }));
  assert.equal(json.schemaVersion, 'a2a-round-closeout.v1');
  assert.equal(json.summary.total, 3);
  assert.equal(json.summary.pending, 1);
  assert.equal(json.summary.nonSubstantive, 2);
  assert.equal(json.lanes[0].workerId, 'a');
  assert.equal(json.lanes[1].evidenceQuality, 'source_projection_zero_files');
  assert.match(json.lanes[1].failureReason, /supplement or rerun/);
  assert.equal(json.lanes[1].supplementOf, 'r-02');
  const md = execFileSync(process.execPath, [script, '--round-id', 'r', '--tasks', input, '--markdown', '--out-dir', join(dir, 'out')], { encoding: 'utf8' });
  assert.match(md, /A2A round closeout: r/);
  assert.match(readFileSync(join(dir, 'out', 'closeout.md'), 'utf8'), /\| order \| worker \|/);
});

// #2651: one snapshot, two tools, one substantive count. Lanes quote bridge
// failure phrases only in model-written fields (#2648).
test('#2651 closeout substantive count equals the finalizer gate succeeded count', () => {
  const dir = trackTempDir(mkdtempSync(join(tmpdir(), 'round-closeout-')));
  const round = 'r-2651';
  const lane = (id, order, top) => ({
    id, status: 'succeeded', intent: 'analyze', message: 'Review the patch.', assignedWorkerId: `w-${order}`,
    payload: { parentRoundId: round, parentRoundTotal: 3, parentRoundOrder: order }, ...top,
  });
  const quoting = (extra = {}) => ({
    analysisStatus: 'done',
    findings: [
      'Bug: the parse test expects "Payload JSON must be an object" and "candidate was not valid JSON"; a fix must scope the regex.',
      'Risk: the closeout path matches openclaw_analysis_failed by substring, so CI misses a rename.',
    ],
    risks: ['Risk: the fixture text "not valid JSON" is matched by substring.'],
    recommendations: ['Add a regression test; rollback is a single revert.'],
    evidenceRefs: ['scripts/a2ad-finalizer-gate.mjs:1', 'fixture line: "not valid JSON"'],
    ...extra,
  });
  const tasks = [
    lane('r-2651-a', 1, { output: quoting({ completion: { marked: true, reason: 'analysis_json_parsed' } }) }),
    lane('r-2651-b', 2, { output: quoting({ verdictRaw: 'not valid JSON', blockerFindings: ['analysis_bridge_invalid_json is asserted'] }) }),
    lane('r-2651-c', 3, { status: 'failed', error: {
      code: 'handler_exit_nonzero',
      message: 'Claude output candidate was not valid JSON',
      details: { completion: { marked: false, reason: 'analysis_bridge_invalid_json' } },
    } }),
  ];
  const input = join(dir, 'tasks.json');
  writeFileSync(input, JSON.stringify({ items: tasks }));
  const json = JSON.parse(execFileSync(process.execPath, [script, '--round-id', round, '--tasks', input], { encoding: 'utf8' }));
  const gate = computeVerdict(structuredClone(tasks), { round, quorum: null, perTarget: null, draft: 'r-2651-a r-2651-b' });
  assert.deepEqual(json.lanes.map((row) => row.evidenceQuality), ['substantive', 'substantive', 'analysis_bridge_invalid_json']);
  assert.equal(gate.succeeded, 2);
  assert.equal(json.summary.substantive, gate.succeeded);
});
