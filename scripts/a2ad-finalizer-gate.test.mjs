import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after } from 'node:test';

import { computeVerdict, classify, classifyLaneEvidence, citedEvidenceIds } from './a2ad-finalizer-gate.mjs';
import {
  computeWorkerOutputDiversity,
  lineJaccard,
  outputLineSet,
  renderDiversityLine,
} from './lib/worker-output-diversity.mjs';

// #2386: remove every temp directory this file created once its tests finish.
const tempDirs = [];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const scriptPath = join(repoRoot, 'scripts', 'a2ad-finalizer-gate.mjs');

const ROUND = 'pr-review-20260612-abc';

// Build a lane task record for the round under test.
function lane(id, status, extra = {}) {
  return {
    id,
    status,
    assignedWorkerId: extra.worker || `worker-${id}`,
    payload: {
      parentRoundId: ROUND,
      parentRoundTotal: extra.total ?? 3,
      parentRoundOrder: extra.order ?? 1,
      reviewTarget: extra.reviewTarget,
      ...(extra.payload || {}),
    },
    ...(extra.top || {}),
  };
}

function writeTmp(prefix, content) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'a2ad-gate-'));
  tempDirs.push(dir);
  const file = join(dir, prefix);
  fs.writeFileSync(file, content);
  return file;
}

function writeTasks(items) {
  return writeTmp('tasks.json', JSON.stringify({ items }));
}

function runGate(extraArgs, draftBody) {
  const args = [scriptPath, ...extraArgs];
  if (draftBody != null) {
    const draftFile = writeTmp('draft.md', draftBody);
    args.push('--draft', draftFile);
  }
  return spawnSync(process.execPath, args, { encoding: 'utf8' });
}

// ─── Unit-level verdict ──────────────────────────────────────────────────────

test('classify maps statuses into succeeded/failed/pending buckets', () => {
  assert.equal(classify('succeeded'), 'succeeded');
  assert.equal(classify('failed'), 'failed');
  assert.equal(classify('canceled'), 'failed');
  assert.equal(classify('blocked'), 'failed');
  assert.equal(classify('timeout'), 'failed');
  assert.equal(classify('queued'), 'pending');
  assert.equal(classify('running'), 'pending');
  assert.equal(classify('approval_pending'), 'pending');
  // Unknown statuses fail closed → pending (block finality).
  assert.equal(classify('weird'), 'pending');
});

test('all workers complete and draft cites evidence → FINAL', () => {
  const tasks = [
    lane('t1', 'succeeded'),
    lane('t2', 'succeeded'),
    lane('t3', 'succeeded'),
  ];
  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Consensus over lanes t1, t2, t3.',
  });
  assert.equal(result.verdict, 'FINAL');
  assert.equal(result.succeeded, 3);
  assert.equal(result.expectedTotal, 3);
  assert.deepEqual(result.evidenceIdsCitedInDraft.sort(), ['t1', 't2', 't3']);
  assert.deepEqual(result.missingLanes, []);
});

test('partial complete → BLOCKED with missing lanes listed', () => {
  const tasks = [
    lane('t1', 'succeeded'),
    lane('t2', 'running'),
    lane('t3', 'queued'),
  ];
  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Cites t1.',
  });
  assert.equal(result.verdict, 'BLOCKED');
  assert.equal(result.pending, 2);
  const ids = result.missingLanes.map((l) => l.taskId).sort();
  assert.deepEqual(ids, ['t2', 't3']);
  assert.ok(result.reasons.some((r) => /pending/i.test(r)));
});

test('dispatch failure (fewer lanes than parentRoundTotal) → BLOCKED naming the gap', () => {
  // Only 2 lanes exist but each declares parentRoundTotal=3.
  const tasks = [
    lane('t1', 'succeeded'),
    lane('t2', 'succeeded'),
  ];
  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Cites t1 and t2.',
  });
  assert.equal(result.verdict, 'BLOCKED');
  assert.ok(result.reasons.some((r) => /dispatch gap.*2 of 3/i.test(r)), result.reasons.join('; '));
});

test('worker timeout/failed lanes are enumerated and never counted toward quorum', () => {
  const tasks = [
    lane('t1', 'succeeded'),
    lane('t2', 'failed'),
    lane('t3', 'timeout'),
  ];
  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: 3,
    perTarget: null,
    draft: 'Cites t1.',
  });
  assert.equal(result.verdict, 'BLOCKED');
  assert.equal(result.succeeded, 1);
  assert.equal(result.failed, 2);
  const failedIds = result.missingLanes.map((l) => l.taskId).sort();
  assert.deepEqual(failedIds, ['t2', 't3']);
  // Quorum of 3 not met because failed lanes do not count.
  assert.ok(result.reasons.some((r) => /succeeded lanes 1 < required quorum 3/.test(r)));
});

test('generic a2ad-review wrapper success is non-substantive and blocks quorum (#958)', () => {
  const tasks = [
    lane('t1', 'succeeded', {
      payload: { mode: 'a2ad-review' },
      top: {
        intent: 'a2ad-review',
        output: {
          summary: 'generic a2ad-review task accepted by versioned A2A task handler',
          artifactIds: [],
        },
      },
    }),
    lane('t2', 'succeeded'),
    lane('t3', 'succeeded'),
  ];
  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Cites t1 t2 t3.',
  });

  assert.equal(result.verdict, 'BLOCKED');
  assert.equal(result.succeeded, 2);
  assert.equal(result.nonSubstantive, 1);
  const t1 = result.missingLanes.find((l) => l.taskId === 't1');
  assert.equal(t1?.evidenceClass, 'wrapper_only');
  assert.match(t1?.reason ?? '', /generic a2ad-review/i);
});

test('docker-runner evidence-contract failure is classified separately from A2AD opinion evidence (#958)', () => {
  const tasks = [
    lane('t1', 'succeeded'),
    lane('t2', 'failed', {
      payload: { mode: 'github-propose-patch' },
      top: {
        error: {
          code: 'handler_exit_nonzero',
          details: {
            error: {
              code: 'docker_runner_failed',
              message: 'GitHub patch task completed without PR/Done/Block evidence. Treating as failed closed until canonical evidence is available.',
            },
          },
        },
      },
    }),
    lane('t3', 'succeeded'),
  ];
  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Cites t1 and t3.',
  });

  assert.equal(result.verdict, 'BLOCKED');
  const t2 = result.missingLanes.find((l) => l.taskId === 't2');
  assert.equal(t2?.evidenceClass, 'evidence_contract_failure');
  assert.match(t2?.reason ?? '', /PR\/Done\/Block|docker_runner_failed/);
});

test('analysis bridge invalid JSON failure is classified separately from worker opinion evidence', () => {
  const tasks = [
    lane('t1', 'succeeded', { worker: 'workerAlpha' }),
    lane('t2', 'failed', {
      worker: 'workerGamma',
      payload: { mode: 'analysis-only' },
      top: {
        error: {
          code: 'handler_exit_nonzero',
          message: 'handler exited with code 1',
          details: {
            stdout: JSON.stringify({
              error: {
                code: 'openclaw_analysis_failed',
                message: 'Hermes analysis bridge response did not contain valid JSON: Unexpected token "[", "[Roadmap]" is not valid JSON',
              },
            }),
          },
        },
      },
    }),
    lane('t3', 'succeeded', { worker: 'workerBeta' }),
  ];

  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Cites t1 and t3.',
  });

  assert.equal(result.verdict, 'BLOCKED');
  const t2 = result.missingLanes.find((l) => l.taskId === 't2');
  assert.equal(t2?.worker, 'workerGamma');
  assert.equal(t2?.evidenceClass, 'analysis_bridge_invalid_json');
  assert.match(t2?.reason ?? '', /valid JSON|analysis bridge/i);
});

test('structured #1725 bridge failure record classifies as analysis_bridge_invalid_json without message parsing', () => {
  const tasks = [
    lane('t1', 'succeeded', { worker: 'workerAlpha' }),
    lane('t2', 'failed', {
      worker: 'workerZeta',
      payload: { mode: 'analysis-only' },
      top: {
        error: {
          code: 'handler_exit_nonzero',
          message: 'handler exited with code 1',
          details: {
            stdout: JSON.stringify({
              error: {
                code: 'openclaw_analysis_failed',
                bridgeFailure: {
                  code: 'analysis_bridge_invalid_json',
                  stage: 'extract',
                  failureShape: 'provider_error_text',
                  adapterClass: 'claude_code',
                },
              },
            }),
          },
        },
      },
    }),
    lane('t3', 'succeeded', { worker: 'workerBeta' }),
  ];

  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Cites t1 and t3.',
  });

  const t2 = result.missingLanes.find((l) => l.taskId === 't2');
  assert.equal(t2?.evidenceClass, 'analysis_bridge_invalid_json');
  assert.match(t2?.reason ?? '', /transport\/contract|worker opinion/i);
});

// ─── #2648 bridge failure phrases quoted by the model ───────────────────────

// A parsed analysis output whose model-written fields quote the invalid-JSON
// and evidence-contract phrases found in the reviewed tests.
function quotingOutput(extra = {}) {
  return {
    ...analysisOutput([
      'The parse test expects message: "could not parse task Payload JSON: invalid Payload JSON: Payload JSON must be an object".',
      'A second case asserts the bridge error "candidate was not valid JSON" for a truncated body.',
    ], {
      risks: ['The fixture text "not valid JSON" is matched by substring, so a rename would silently miss it.'],
      recommendations: ['Keep the docker_runner_failed and PR/Done/Block evidence wording out of test names.'],
    }),
    summary: 'Reviewed the Payload JSON must be an object path.',
    analysisSummary: 'not valid JSON handling reviewed',
    evidenceRefs: ['file.ts:1', 'fixture line: "not valid JSON"'],
    verdict: 'fail: JSON must be an object',
    lens: 'test-adequacy of the candidate was not valid JSON path',
    recoverySource: 'direct_stdout',
    ...extra,
  };
}

test('#2648: a completion-marked parsed lane that quotes invalid-JSON phrases in its findings counts toward quorum', () => {
  const tasks = [
    lane('t1', 'succeeded', { order: 1, worker: 'workerAlpha' }),
    lane('t2', 'succeeded', {
      order: 2,
      worker: 'workerGamma',
      top: { output: quotingOutput({ completion: { marked: true, reason: 'analysis_json_parsed' } }) },
    }),
    lane('t3', 'succeeded', { order: 3, worker: 'workerBeta' }),
  ];
  assert.equal(classifyLaneEvidence(tasks[1]).evidenceClass, 'substantive');
  const result = computeVerdict(tasks, { round: ROUND, quorum: null, perTarget: null, draft: 'Cites t1, t2 and t3.' });
  assert.equal(result.verdict, 'FINAL');
  assert.equal(result.succeeded, 3);
  assert.equal(result.nonSubstantive, 0);
  assert.deepEqual(result.reasons, []);
});

test('#2648: an unmarked lane quoting bridge failure phrases only in model-written fields stays substantive', () => {
  const quoting = lane('t2', 'succeeded', { top: { output: quotingOutput({
    verdictRaw: 'not valid JSON',
    headSha: 'quoted: not valid JSON',
    structured: { keyResults: ['JSON must be an object'], lens: 'not valid JSON' },
    reviewLineage: { note: 'openclaw_analysis_failed is quoted from the diff' },
    blockerFindings: ['analysis_bridge_invalid_json is asserted by the test'],
    nonBlockingFindings: ['fixture says without PR/Done/Block evidence'],
  }) } });
  assert.deepEqual(classifyLaneEvidence(quoting), { evidenceClass: 'substantive', countsTowardQuorum: true, reason: '' });
});

test('#2648: the analysis_json_parsed marker keeps a quoting task message from reclassifying the lane', () => {
  const message = 'Review the fix for the "not valid JSON" / "JSON must be an object" misclassification.';
  const output = { ...analysisOutput(['The gate regex fires on quoted text; the fix scopes it to bridge fields.']) };
  const withCompletion = (completion) => lane('t-m', 'succeeded', { top: { message, output: { ...output, ...(completion ? { completion } : {}) } } });
  assert.equal(classifyLaneEvidence(withCompletion({ marked: true, reason: 'analysis_json_parsed' })).evidenceClass, 'substantive');
  const quotingIntent = lane('t-i', 'succeeded', { top: {
    intent: 'analyze: not valid JSON',
    output: { ...output, completion: { marked: true, reason: 'analysis_json_parsed' } },
  } });
  assert.equal(classifyLaneEvidence(quotingIntent).evidenceClass, 'substantive');
  // The marker, not a message exclusion, clears it: the task message is still
  // scanned for legacy lanes, and prose recovery is not a strict-JSON parse.
  assert.equal(classifyLaneEvidence(withCompletion(null)).evidenceClass, 'analysis_bridge_invalid_json');
  assert.equal(classifyLaneEvidence(withCompletion({ marked: true, reason: 'prose_recovered' })).evidenceClass, 'analysis_bridge_invalid_json');
});

test('#2648: under the marker, failure signals in error or bridge-written output fields still classify as invalid JSON', () => {
  // A parsed, marked lane whose record still carries a bridge failure (for
  // example an earlier attempt's error left on a retried task).
  const marked = { ...analysisOutput(['A task-specific finding about the parser fix.']), completion: { marked: true, reason: 'analysis_json_parsed' } };
  const inError = lane('t-e', 'succeeded', { top: {
    output: marked,
    error: { code: 'openclaw_analysis_failed', message: 'Claude output candidate was not valid JSON' },
  } });
  assert.equal(classifyLaneEvidence(inError).evidenceClass, 'analysis_bridge_invalid_json');
  const inBridgeStatus = lane('t-b', 'succeeded', { top: { output: { ...marked, bridgeStatus: 'analysis_bridge_invalid_json' } } });
  assert.equal(classifyLaneEvidence(inBridgeStatus).evidenceClass, 'analysis_bridge_invalid_json');
});

test('#2648: contradictory completion markers (output marked, error marked=false) get no marker exemption', () => {
  const message = 'Review the "not valid JSON" handling.';
  const output = { ...analysisOutput(['A task-specific finding about the parser fix.']), completion: { marked: true, reason: 'analysis_json_parsed' } };
  const consistent = lane('t-c1', 'succeeded', { top: { message, output } });
  assert.equal(classifyLaneEvidence(consistent).evidenceClass, 'substantive');
  // laneCompletion reads output.completion first and reports 'marked', but the
  // handler stamp says the lane did not complete: the task message is scanned again.
  const contradictory = lane('t-c2', 'succeeded', { top: {
    message,
    output,
    error: { code: 'handler_exit_nonzero', details: { completion: { marked: false, reason: 'analysis_blocked' } } },
  } });
  assert.equal(classifyLaneEvidence(contradictory).evidenceClass, 'analysis_bridge_invalid_json');
});

test('#2648: the evidence-contract branch has no completion-marker exemption', () => {
  const output = { ...analysisOutput(['A task-specific finding about the patch lane.']), completion: { marked: true, reason: 'analysis_json_parsed' } };
  const quotingMessage = lane('t-x', 'succeeded', { top: { message: 'Re-check the docker_runner_failed handling.', output } });
  assert.equal(classifyLaneEvidence(quotingMessage).evidenceClass, 'evidence_contract_failure');
});

test('#2648: bridge-written failure text still classifies when the model-written fields are clean', () => {
  const clean = analysisOutput(['A task-specific finding about the parser fix.']);
  const failedLane = lane('t-f', 'failed', { top: { error: {
    code: 'handler_exit_nonzero',
    message: 'Claude output candidate was not valid JSON',
    details: { completion: { marked: false, reason: 'analysis_bridge_invalid_json' } },
  } } });
  assert.equal(classifyLaneEvidence(failedLane).evidenceClass, 'analysis_bridge_invalid_json');
  const succeededWithError = lane('t-s', 'succeeded', { top: {
    output: clean,
    error: { code: 'openclaw_analysis_failed', message: 'Hermes response JSON must be an object' },
  } });
  assert.equal(classifyLaneEvidence(succeededWithError).evidenceClass, 'analysis_bridge_invalid_json');
  const handlerField = lane('t-h', 'succeeded', { top: { output: { ...clean, bridgeStatus: 'analysis_bridge_invalid_json' } } });
  assert.equal(classifyLaneEvidence(handlerField).evidenceClass, 'analysis_bridge_invalid_json');
  const dockerRunner = lane('t-d', 'succeeded', { top: {
    output: clean,
    error: { code: 'handler_exit_nonzero', details: { error: { code: 'docker_runner_failed' } } },
  } });
  assert.equal(classifyLaneEvidence(dockerRunner).evidenceClass, 'evidence_contract_failure');
});

test('queued mobileBeta lane is labeled mobile_limited and cannot satisfy quorum (#958)', () => {
  const tasks = [
    lane('t1', 'succeeded', { worker: 'workerEpsilon' }),
    lane('t2', 'succeeded', { worker: 'workerZeta' }),
    lane('t3', 'queued', { worker: 'mobileBeta', payload: { mode: 'analysis-only' } }),
  ];
  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Cites t1 and t2.',
  });

  assert.equal(result.verdict, 'BLOCKED');
  const t3 = result.missingLanes.find((l) => l.taskId === 't3');
  assert.equal(t3?.worker, 'mobileBeta');
  assert.equal(t3?.evidenceClass, 'mobile_limited');
});


test('claimed/running mobileBeta lane is classified as nonterminal missing evidence (#985 #986)', () => {
  const tasks = [
    lane('t1', 'succeeded', { worker: 'workerEpsilon' }),
    lane('t2', 'succeeded', { worker: 'workerZeta' }),
    lane('t3', 'claimed', { worker: 'mobileBeta', payload: { mode: 'analysis-only' } }),
  ];
  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Cites t1 and t2.',
  });

  assert.equal(result.verdict, 'BLOCKED');
  const t3 = result.missingLanes.find((l) => l.taskId === 't3');
  assert.equal(t3?.worker, 'mobileBeta');
  assert.equal(t3?.evidenceClass, 'nonterminal_claimed_missing_evidence');
  assert.match(t3?.reason ?? '', /claimed|missing evidence/i);
});

test('a compact pass counts toward quorum only when it cites evidence (#2669)', () => {
  const verdictFor = (output) => computeVerdict([
    lane('t1', 'succeeded', { worker: 'workerBeta', top: { output: {
      analysisStatus: 'done',
      analysisSummary: 'pass. 3개 항목을 확인했고 차단 결함이 없습니다.',
      findings: [],
      risks: [],
      recommendations: [],
      verdict: 'pass',
      ...output,
    } } }),
    lane('t2', 'succeeded', { worker: 'workerEpsilon' }),
    lane('t3', 'succeeded', { worker: 'workerEta' }),
  ], { round: ROUND, quorum: null, perTarget: null, draft: 'Cites t1, t2 and t3.' });

  assert.equal(verdictFor({ answerStyle: 'compact', evidenceRefs: ['src/a.ts:12'] }).verdict, 'FINAL');
  for (const evidenceRefs of [undefined, [], ['  ']]) {
    const result = verdictFor({ answerStyle: 'compact', evidenceRefs });
    assert.equal(result.verdict, 'BLOCKED');
    const t1 = result.missingLanes.find((l) => l.taskId === 't1');
    assert.equal(t1?.evidenceClass, 'empty_substantive_output');
    assert.equal(t1?.reason, 'compact answer cites no evidenceRefs');
  }
  // The default answer style keeps its existing classification.
  assert.equal(verdictFor({ evidenceRefs: [] }).verdict, 'FINAL');
});

test('empty analysisStatus=done success is non-substantive (#983)', () => {
  const tasks = [
    lane('t1', 'succeeded', { worker: 'workerBeta', top: { output: {
      analysisStatus: 'done',
      summary: 'analysis complete',
      findings: [],
      risks: [],
      recommendations: [],
      evidenceRefs: [],
    } } }),
    lane('t2', 'succeeded', { worker: 'workerEpsilon' }),
    lane('t3', 'succeeded', { worker: 'workerEta' }),
  ];
  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Cites t2 and t3.',
  });

  assert.equal(result.verdict, 'BLOCKED');
  const t1 = result.missingLanes.find((l) => l.taskId === 't1');
  assert.equal(t1?.evidenceClass, 'empty_substantive_output');
});

test('readiness-only analysis bridge success is non-substantive while broker status stays succeeded (#1230)', () => {
  const tasks = [
    lane('gongmyoung-readiness', 'succeeded', { worker: 'gongmyoung', top: { output: {
      analysisStatus: 'done',
      analysisKind: 'analysis_bridge',
      analysisSummary: 'analysis bridge done: source-only local bridge verified no-live evidence path for email-system-issue21-a2a-20260703T0337Z',
      findings: [
        'runId email-system-issue21-a2a-20260703T0337Z',
        'source files readable',
        'no-live/source-only boundary confirmed',
        'sourceProjection quality complete / within budget',
      ],
      risks: [],
      recommendations: ['keep source-only health lanes on deterministic local bridge unless provider-backed lane is approved'],
      evidenceRefs: ['task:email-system-issue21-a2a-20260703T0337Z:gongmyoung'],
      sourceProjection: { quality: 'complete', projectedFileCount: 4 },
    } } }),
    lane('soonwook-substantive', 'succeeded', { worker: 'soonwook', top: { output: {
      analysisStatus: 'done',
      analysisKind: 'analysis_bridge',
      findings: ['Sender substring matching can misclassify finance mail and create false negatives.'],
      risks: ['False-negative classification may trigger auto-read behavior for messages that should stay visible.'],
      recommendations: ['Add regression tests for sender exact matching, auto-read suppression, and edge cases.'],
      evidenceRefs: ['runtime/app-src/email_classifier.py', 'issue:#21'],
    } } }),
    lane('third-substantive', 'succeeded', { worker: 'workerEta' }),
  ];

  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Cites soonwook-substantive and third-substantive.',
  });

  assert.equal(result.verdict, 'BLOCKED');
  assert.equal(result.succeeded, 2);
  assert.equal(result.nonSubstantive, 1);
  const readiness = result.missingLanes.find((l) => l.taskId === 'gongmyoung-readiness');
  assert.equal(readiness?.status, 'succeeded');
  assert.equal(readiness?.evidenceClass, 'readiness_only');
  assert.match(readiness?.reason ?? '', /readiness|source-only|no-live/i);
});

test('substantive analysis remains quorum evidence even with source-only/no-live caveats (#1230)', () => {
  const tasks = [
    lane('soonwook-substantive', 'succeeded', { worker: 'soonwook', top: { output: {
      analysisStatus: 'done',
      analysisKind: 'analysis_bridge',
      summary: 'source-only no-live review found email classifier risks',
      findings: ['Sender substring matching can misclassify messages when a short sender fragment matches an unrelated address.'],
      risks: ['False negatives can mark important classification events as safe and auto-read them.'],
      recommendations: ['Add regression tests for exact sender matching and classification edge cases.'],
      evidenceRefs: ['runtime/app-src/email_classifier.py', 'issue:#21'],
    } } }),
    lane('t2', 'succeeded'),
    lane('t3', 'succeeded'),
  ];

  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Cites soonwook-substantive t2 t3.',
  });

  assert.equal(result.verdict, 'FINAL');
  assert.equal(result.succeeded, 3);
  assert.equal(result.nonSubstantive, 0);
});

test('generic acknowledgement success is non-substantive (#1230)', () => {
  const tasks = [
    lane('generic-ack', 'succeeded', { top: { output: {
      analysisStatus: 'done',
      summary: 'analysis bridge done',
      findings: ['task accepted'],
      risks: [],
      recommendations: [],
      evidenceRefs: [],
    } } }),
    lane('t2', 'succeeded'),
    lane('t3', 'succeeded'),
  ];

  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Cites t2 t3.',
  });

  assert.equal(result.verdict, 'BLOCKED');
  const ack = result.missingLanes.find((l) => l.taskId === 'generic-ack');
  assert.equal(ack?.evidenceClass, 'generic_ack');
});

test('provider/model failure success is non-substantive (#983 #984)', () => {
  const tasks = [
    lane('t1', 'succeeded', { worker: 'mobileAlpha', top: { output: {
      analysisStatus: 'provider_or_model_failure',
      evidenceClass: 'provider_or_model_failure',
      summary: 'provider_or_model_failure: model failure before usable findings',
      findings: [],
      recommendations: [],
    } } }),
    lane('t2', 'succeeded', { worker: 'workerEpsilon' }),
    lane('t3', 'succeeded', { worker: 'workerEta' }),
  ];
  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Cites t2 and t3.',
  });

  assert.equal(result.verdict, 'BLOCKED');
  const t1 = result.missingLanes.find((l) => l.taskId === 't1');
  assert.equal(t1?.evidenceClass, 'provider_or_model_failure');
});

test('taxonomy-name discussion does not become provider/model failure evidence (#1359)', () => {
  const tasks = [
    lane('taxonomy-review', 'succeeded', { worker: 'workerAlpha', top: { output: {
      analysisStatus: 'done',
      analysisKind: 'analysis_bridge',
      summary: 'Ledger review found a classifier false-positive risk.',
      findings: [
        'The report should include evidenceClassBreakdown keys such as substantive, readiness_only, wrapper_only, and provider_or_model_failure without treating those class names as the lane outcome.',
      ],
      risks: [
        'A regex over normal analysis text can misclassify meta-level work that names wrapper_only or provider_or_model_failure as part of the taxonomy.',
      ],
      recommendations: [
        'Restrict provider/model failure classification to structured status or error-code signals and add a regression test for taxonomy mentions.',
      ],
      evidenceRefs: ['issue:#1359', 'scripts/a2ad-finalizer-gate.mjs'],
    } } }),
    lane('t2', 'succeeded', { worker: 'workerBeta' }),
    lane('t3', 'succeeded', { worker: 'workerGamma' }),
  ];
  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Cites taxonomy-review t2 t3.',
  });

  assert.equal(result.verdict, 'FINAL');
  assert.equal(result.succeeded, 3);
  assert.equal(result.nonSubstantive, 0);
});

test('structured provider/model failure code still excludes non-opinion evidence (#1359)', () => {
  const tasks = [
    lane('provider-failed', 'succeeded', { worker: 'workerAlpha', top: {
      output: {
        analysisStatus: 'done',
        findings: ['wrapper returned no usable worker opinion'],
        recommendations: ['retry after model availability recovers'],
      },
      error: {
        code: 'provider_or_model_failure',
        details: { bridgeStatus: 'provider_or_model_failure' },
      },
    } }),
    lane('t2', 'succeeded', { worker: 'workerBeta' }),
    lane('t3', 'succeeded', { worker: 'workerGamma' }),
  ];
  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Cites t2 t3.',
  });

  assert.equal(result.verdict, 'BLOCKED');
  const failed = result.missingLanes.find((l) => l.taskId === 'provider-failed');
  assert.equal(failed?.evidenceClass, 'provider_or_model_failure');
});

test('source projection blocked lanes expose detailed source bundle classes (#984 #986)', () => {
  const cases = [
    ['manifest', 'manifest missing sourceBundle.files[] before projection', 'source_projection_manifest_missing'],
    ['dropped', 'payload dropped files: worker saw 0 files despite manifest', 'source_projection_payload_dropped'],
    ['budget', 'prompt budget truncated source bundle before model visibility', 'source_projection_prompt_budget_truncated'],
    ['worker', 'worker reported source insufficient for review', 'source_projection_worker_insufficient'],
  ];
  for (const [suffix, summary, expected] of cases) {
    const tasks = [
      lane(`t-${suffix}`, 'succeeded', { worker: 'workerGamma', top: { output: {
        analysisStatus: 'blocked',
        summary,
      } } }),
      lane(`ok-${suffix}-1`, 'succeeded', { worker: 'workerEpsilon' }),
      lane(`ok-${suffix}-2`, 'succeeded', { worker: 'workerEta' }),
    ];
    const result = computeVerdict(tasks, {
      round: ROUND,
      quorum: null,
      perTarget: null,
      draft: `Cites ok-${suffix}-1 ok-${suffix}-2.`,
    });
    const blocked = result.missingLanes.find((l) => l.taskId === `t-${suffix}`);
    assert.equal(blocked?.evidenceClass, expected);
  }
});


test('source projection telemetry with insufficient quality is non-substantive even if status is done (#1145)', () => {
  const tasks = [
    lane('t1', 'succeeded', {
      worker: 'workerAlpha',
      top: { output: {
        analysisStatus: 'done',
        analysisKind: 'analysis_bridge',
        summary: 'model tried to continue',
        findings: ['thin finding'],
        sourceProjection: {
          quality: 'insufficient',
          budgetReason: 'required_missing',
          requiredFilesMissing: ['src/security_ledger/report.py'],
        },
      } },
    }),
    lane('t2', 'succeeded', { worker: 'workerBeta' }),
    lane('t3', 'succeeded', { worker: 'workerGamma' }),
  ];
  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Cites t2 and t3.',
  });

  assert.equal(result.verdict, 'BLOCKED');
  const blocked = result.missingLanes.find((l) => l.taskId === 't1');
  assert.equal(blocked?.evidenceClass, 'source_projection_worker_insufficient');
  assert.match(blocked?.reason ?? '', /required_missing/);
});

test('FINAL refused when draft cites no succeeded-lane task ids', () => {
  const tasks = [
    lane('t1', 'succeeded'),
    lane('t2', 'succeeded'),
    lane('t3', 'succeeded'),
  ];
  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Looks good to me. Approving. (no task ids cited)',
  });
  assert.equal(result.verdict, 'BLOCKED');
  assert.equal(result.evidenceIdsCitedInDraft.length, 0);
  assert.ok(result.reasons.some((r) => /evidence id/i.test(r)));
});

test('per-target quorum blocks when one target is short', () => {
  const tasks = [
    lane('t1', 'succeeded', { reviewTarget: 'pr-100' }),
    lane('t2', 'succeeded', { reviewTarget: 'pr-100' }),
    lane('t3', 'failed', { reviewTarget: 'pr-200' }),
  ];
  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: 1,
    perTarget: 1,
    draft: 'Cites t1 t2.',
  });
  assert.equal(result.verdict, 'BLOCKED');
  assert.ok(result.reasons.some((r) => /per-target 'pr-200'/.test(r)), result.reasons.join('; '));
});

test('citedEvidenceIds returns only ids present in the draft', () => {
  assert.deepEqual(citedEvidenceIds('refs t1 only', ['t1', 't2']), ['t1']);
  assert.deepEqual(citedEvidenceIds('', ['t1']), []);
  assert.deepEqual(citedEvidenceIds('text', []), []);
});


test('analysis bridge blocked source-projection lane is non-substantive and listed with reason (#960)', () => {
  const tasks = [
    lane('t1', 'succeeded', {
      worker: 'workerAlpha',
      top: { output: { analysisStatus: 'done', analysisKind: 'analysis_bridge', summary: 'source reviewed' } },
    }),
    lane('t2', 'succeeded', {
      worker: 'workerGamma',
      top: {
        output: {
          analysisStatus: 'blocked',
          analysisKind: 'analysis_bridge',
          summary: 'analysis bridge blocked: source projection failed: explicit sourceBundle.files could not be projected into the model prompt budget',
          risks: ['source projection budget exhausted'],
        },
      },
    }),
    lane('t3', 'succeeded', {
      worker: 'workerBeta',
      top: { output: { analysisStatus: 'done', analysisKind: 'analysis_bridge', summary: 'source reviewed' } },
    }),
  ];

  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: 3,
    perTarget: null,
    draft: 'Cites t1 and t3.',
  });

  assert.equal(result.verdict, 'BLOCKED');
  assert.equal(result.succeeded, 2);
  assert.equal(result.nonSubstantive, 1);
  const blocked = result.missingLanes.find((l) => l.taskId === 't2');
  assert.equal(blocked?.worker, 'workerGamma');
  assert.equal(blocked?.status, 'succeeded');
  assert.equal(blocked?.evidenceClass, 'source_projection_prompt_budget_truncated');
  assert.match(blocked?.reason ?? '', /prompt.*budget|budget.*truncated/i);
});

test('classifier ignores wrapper phrases embedded inside sourceBundle payload content (#960)', () => {
  const tasks = [
    lane('t1', 'succeeded', {
      top: { output: { analysisStatus: 'done', analysisKind: 'analysis_bridge', summary: 'real source analysis' } },
      payload: {
        sourceBundle: {
          files: [{
            path: 'virtual/issues/960.md',
            contentText: 'Historical incident text: generic a2ad-review task accepted by versioned A2A task handler. This is source evidence, not this lane output.',
          }],
        },
      },
    }),
    lane('t2', 'succeeded', { top: { output: { analysisStatus: 'done', analysisKind: 'analysis_bridge', summary: 'real source analysis' } } }),
    lane('t3', 'succeeded', { top: { output: { analysisStatus: 'done', analysisKind: 'analysis_bridge', summary: 'real source analysis' } } }),
  ];

  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Consensus cites t1 t2 t3.',
  });

  assert.equal(result.verdict, 'FINAL');
  assert.equal(result.succeeded, 3);
  assert.equal(result.nonSubstantive, 0);
  assert.deepEqual(result.missingLanes, []);
});


test('compact supplement supersedes a source-projection blocked lane without hiding it (#960)', () => {
  const tasks = [
    lane('t1', 'succeeded', {
      worker: 'workerAlpha',
      top: { output: { analysisStatus: 'done', analysisKind: 'analysis_bridge', summary: 'primary source reviewed' } },
    }),
    lane('t2', 'succeeded', {
      worker: 'workerGamma',
      top: {
        output: {
          analysisStatus: 'blocked',
          analysisKind: 'analysis_bridge',
          summary: 'analysis bridge blocked: source projection failed: sourceBundle.files could not fit prompt budget',
          risks: ['source projection prompt budget exhausted'],
        },
      },
    }),
    lane('t3', 'succeeded', {
      worker: 'workerBeta',
      top: { output: { analysisStatus: 'done', analysisKind: 'analysis_bridge', summary: 'primary source reviewed' } },
    }),
    lane('t2-supplement', 'succeeded', {
      worker: 'workerGamma',
      payload: {
        parentRoundOrder: 4,
        supplementOf: 't2',
        sourceBundle: {
          kind: 'a2a-nexus.sourceBundleProjection.compactSupplement.v1',
          files: [
            { path: 'packages/broker/scripts/hermes-a2a-analysis-bridge.mjs', contentText: 'compact bridge source' },
            { path: 'scripts/a2ad-finalizer-gate.mjs', contentText: 'compact finalizer source' },
          ],
        },
      },
      top: { output: { analysisStatus: 'done', analysisKind: 'analysis_bridge', summary: 'compact supplement reviewed' } },
    }),
  ];

  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: 3,
    perTarget: null,
    draft: 'Consensus cites t1 t3 t2-supplement.',
  });

  assert.equal(result.verdict, 'FINAL');
  assert.equal(result.succeeded, 3);
  assert.equal(result.nonSubstantive, 0);
  assert.deepEqual(result.missingLanes, []);
  assert.deepEqual(result.supersededLanes, [{
    taskId: 't2',
    status: 'succeeded',
    worker: 'workerGamma',
    evidenceClass: 'superseded_by_supplement',
    reason: 'source_projection_prompt_budget_truncated superseded by compact supplement t2-supplement',
    supersededBy: 't2-supplement',
  }]);
});

// ─── Multilingual substantive-evidence classification (#2157) ────────────────
// Keyword-only heuristics are English-shaped, so they systematically misfiled
// genuine task-specific analysis written in other languages as readiness_only
// while a single appended English keyword upgraded readiness filler to
// substantive. These regressions pin the evidence-sensitive contract:
//   - substantive keywords anchor only real (non-readiness) opinion items;
//   - readiness-dominated output escapes readiness_only only via reviewed-
//     source anchors (path-like evidenceRefs + a non-readiness opinion item);
//   - arrays alone, long/repeated filler, summary keywords, bare keyword
//     stuffing, irrelevant refs, and self-declared classes never upgrade.
// Fixtures use workerAlpha/brokerAlpha aliases only (no internal fleet names).

// Concrete task-specific analysis written in Korean: cancel/consume race,
// lost reply, worker crash. It embeds no English keyword from the classifier's
// substantive list — exactly the shape keyword-only heuristics misfiled.
function koreanCancelAnalysisOutput() {
  return {
    analysisStatus: 'done',
    analysisKind: 'analysis_bridge',
    analysisSummary: 'source-only no-live 로컬 브리지 경계 확인: 세션 워커 취소/소비 경로 검토',
    findings: [
      '취소 요청이 메시지 소비와 경쟁 상태에 진입하면 응답이 유실되고 워커가 비정상 종료합니다. runtime/app-src/session_worker.py:112 경로에서 재현됩니다.',
      '유실된 응답 뒤 재시도가 같은 작업을 두 번 소비해 예약 상태가 어긋납니다.',
    ],
    risks: [
      '이중 소비가 누적되면 이후 취소 요청이 영구 실패할 수 있습니다.',
    ],
    recommendations: [
      '취소-소비 경쟁 구간에 순서 보장 검증을 추가하고 유실 응답 재시도를 단일 소비로 제한하세요.',
      'sourceProjection 품질 complete / within budget — 추가 프로젝션 조치 불필요',
    ],
    evidenceRefs: ['runtime/app-src/session_worker.py', 'issue:#2157'],
    sourceProjection: { quality: 'complete', projectedFileCount: 4 },
  };
}

// The equivalent English analysis, keyword-free, with the same incidental
// readiness disclosures — proves the escape path is language-neutral.
function englishCancelAnalysisOutput() {
  return {
    analysisStatus: 'done',
    analysisKind: 'analysis_bridge',
    analysisSummary: 'source-only no-live local bridge boundary confirmed: session worker cancel/consume path review',
    findings: [
      'When a cancel request lands while a message is being consumed, the reply is lost and the worker exits abnormally at runtime/app-src/session_worker.py:112.',
      'The retry after a lost reply consumes the same task twice and leaves the reservation state inconsistent.',
    ],
    risks: [
      'Repeated duplicate consumes can make later cancel requests fail permanently.',
    ],
    recommendations: [
      'Add ordering verification to the cancel-consume window and limit lost-reply retries to a single consume.',
      'sourceProjection quality complete / within budget — no further projection action needed',
    ],
    evidenceRefs: ['runtime/app-src/session_worker.py', 'issue:#2157'],
    sourceProjection: { quality: 'complete', projectedFileCount: 4 },
  };
}

// Genuine readiness-only record in the shape observed on real health lanes.
function readinessFillerOutput(summarySuffix = '') {
  return {
    analysisStatus: 'done',
    analysisKind: 'analysis_bridge',
    analysisSummary: `analysis bridge done: source-only local bridge verified no-live evidence path for health lane${summarySuffix}`,
    findings: [
      'runid round-a health lane',
      'source files readable',
      'no-live/source-only boundary confirmed',
      'sourceProjection quality complete / within budget',
    ],
    risks: [],
    recommendations: ['keep source-only health lanes on deterministic local bridge unless provider-backed lane is approved'],
    evidenceRefs: ['task:round-a:health-lane'],
    sourceProjection: { quality: 'complete', projectedFileCount: 4 },
  };
}

const IRRELEVANT_REFS = ['task:round-a:lane-1', 'runid:20260914T0000Z', 'ticket:aux-9', 'note:readiness-log'];

function expectReadinessOnly(taskId, output) {
  const evidence = classifyLaneEvidence(lane(taskId, 'succeeded', { worker: 'workerAlpha', top: { output } }));
  assert.equal(evidence.evidenceClass, 'readiness_only');
  assert.equal(evidence.countsTowardQuorum, false);
  return evidence;
}

function roundWithUnderTest(taskId, output) {
  return [
    lane(taskId, 'succeeded', { worker: 'workerAlpha', top: { output } }),
    lane(`${taskId}-peer-2`, 'succeeded', { worker: 'workerAlpha' }),
    lane(`${taskId}-peer-3`, 'succeeded', { worker: 'workerAlpha' }),
  ];
}

test('Korean cancel/consume/lost-reply/crash analysis with incidental readiness disclosures is substantive (#2157)', () => {
  const evidence = classifyLaneEvidence(lane('ko-cancel-1', 'succeeded', {
    worker: 'workerAlpha',
    top: { output: koreanCancelAnalysisOutput() },
  }));
  assert.equal(evidence.evidenceClass, 'substantive');
  assert.equal(evidence.countsTowardQuorum, true);

  const tasks = roundWithUnderTest('ko-cancel-1', koreanCancelAnalysisOutput());
  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Consensus cites ko-cancel-1, ko-cancel-1-peer-2, ko-cancel-1-peer-3.',
  });
  assert.equal(result.verdict, 'FINAL');
  assert.equal(result.succeeded, 3);
  assert.equal(result.nonSubstantive, 0);
  assert.deepEqual(result.missingLanes, []);
});

test('equivalent English analysis with incidental readiness disclosures is substantive via the same evidence path (#2157)', () => {
  const evidence = classifyLaneEvidence(lane('en-cancel-1', 'succeeded', {
    worker: 'workerAlpha',
    top: { output: englishCancelAnalysisOutput() },
  }));
  assert.equal(evidence.evidenceClass, 'substantive');
  assert.equal(evidence.countsTowardQuorum, true);

  const tasks = roundWithUnderTest('en-cancel-1', englishCancelAnalysisOutput());
  const result = computeVerdict(tasks, {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Consensus cites en-cancel-1, en-cancel-1-peer-2, en-cancel-1-peer-3.',
  });
  assert.equal(result.verdict, 'FINAL');
  assert.equal(result.succeeded, 3);
  assert.equal(result.nonSubstantive, 0);
  assert.deepEqual(result.missingLanes, []);
});

test('appending race/fix/security keywords to a readiness filler summary cannot flip it to substantive (#2157)', () => {
  const output = readinessFillerOutput(' — race fix security posture verified');
  expectReadinessOnly('kw-summary-1', output);

  const result = computeVerdict(roundWithUnderTest('kw-summary-1', output), {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Consensus cites kw-summary-1, kw-summary-1-peer-2, kw-summary-1-peer-3.',
  });
  assert.equal(result.verdict, 'BLOCKED');
  assert.equal(result.succeeded, 2);
  const rejected = result.missingLanes.find((l) => l.taskId === 'kw-summary-1');
  assert.equal(rejected?.evidenceClass, 'readiness_only');
});

test('bare race/fix/security keyword items are stuffing and cannot anchor substance (#2157)', () => {
  const output = readinessFillerOutput();
  output.findings = [...output.findings, 'race'];
  output.risks = ['fix'];
  output.recommendations = [...output.recommendations, 'security'];
  expectReadinessOnly('kw-stuff-1', output);

  const result = computeVerdict(roundWithUnderTest('kw-stuff-1', output), {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Consensus cites kw-stuff-1, kw-stuff-1-peer-2, kw-stuff-1-peer-3.',
  });
  assert.equal(result.verdict, 'BLOCKED');
  assert.equal(result.succeeded, 2);
});

test('irrelevant evidenceRefs alone cannot upgrade readiness filler, keyword or not (#2157)', () => {
  // (a) many irrelevant refs and no keywords: still readiness_only.
  const plain = readinessFillerOutput();
  plain.evidenceRefs = [...IRRELEVANT_REFS];
  expectReadinessOnly('refs-irrelevant-1', plain);

  // (b) even a summary-level keyword plus irrelevant refs cannot upgrade.
  const stuffed = readinessFillerOutput(' — race fix security');
  stuffed.evidenceRefs = [...IRRELEVANT_REFS];
  expectReadinessOnly('refs-irrelevant-2', stuffed);

  const result = computeVerdict(roundWithUnderTest('refs-irrelevant-2', stuffed), {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Consensus cites refs-irrelevant-2, refs-irrelevant-2-peer-2, refs-irrelevant-2-peer-3.',
  });
  assert.equal(result.verdict, 'BLOCKED');
  assert.equal(result.succeeded, 2);
});

test('long repeated readiness filler stays rejected even with appended keywords (#2157)', () => {
  const pad = 'source-only no-live boundary confirmed on deterministic local bridge; no further action required for this health lane. ';
  const output = readinessFillerOutput(' — race fix security');
  output.findings = [pad.repeat(8) + 'race', pad.repeat(8) + 'fix'];
  output.risks = [pad.repeat(8)];
  output.recommendations = [...output.recommendations, pad.repeat(8)];
  expectReadinessOnly('long-filler-1', output);

  const result = computeVerdict(roundWithUnderTest('long-filler-1', output), {
    round: ROUND,
    quorum: null,
    perTarget: null,
    draft: 'Consensus cites long-filler-1, long-filler-1-peer-2, long-filler-1-peer-3.',
  });
  assert.equal(result.verdict, 'BLOCKED');
  assert.equal(result.succeeded, 2);
});

test('a self-declared substantive evidenceClass cannot override filler content (#2157)', () => {
  const output = readinessFillerOutput();
  output.evidenceClass = 'substantive';
  const evidence = expectReadinessOnly('self-declared-1', output);
  assert.match(evidence.reason ?? '', /readiness|source-only|no-live/i);
});

test('explicit readiness_only still rejects substantive-looking content (preserved contract)', () => {
  const output = englishCancelAnalysisOutput();
  output.evidenceClass = 'readiness_only';
  const evidence = classifyLaneEvidence(lane('explicit-ro-1', 'succeeded', {
    worker: 'workerAlpha',
    top: { output },
  }));
  assert.equal(evidence.evidenceClass, 'readiness_only');
  assert.equal(evidence.countsTowardQuorum, false);
});

// ─── CLI-level behavior ──────────────────────────────────────────────────────

test('CLI exits 0 with FINAL when quorum satisfied', () => {
  const tasksFile = writeTasks([
    lane('t1', 'succeeded'),
    lane('t2', 'succeeded'),
    lane('t3', 'succeeded'),
  ]);
  const result = runGate(['--tasks', tasksFile, '--round', ROUND], 'Consensus from t1 t2 t3.');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /FINAL/);
});

test('CLI exits 1 with BLOCKED when lanes pending', () => {
  const tasksFile = writeTasks([
    lane('t1', 'succeeded'),
    lane('t2', 'running'),
    lane('t3', 'queued'),
  ]);
  const result = runGate(['--tasks', tasksFile, '--round', ROUND], 'Cites t1.');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /BLOCKED/);
  assert.match(result.stderr, /t2/);
  assert.match(result.stderr, /t3/);
});

test('--allow-preliminary exits 0 and prepends the loud PRELIMINARY banner', () => {
  const tasksFile = writeTasks([
    lane('t1', 'succeeded'),
    lane('t2', 'running'),
    lane('t3', 'queued'),
  ]);
  const result = runGate(
    ['--tasks', tasksFile, '--round', ROUND, '--allow-preliminary'],
    'Finalizer-only summary.',
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /⚠️ PRELIMINARY/);
  assert.match(result.stdout, /A2AD worker quorum NOT satisfied/);
  assert.match(result.stdout, /1\/3 succeeded/);
  assert.match(result.stdout, /lanes pending: t2, t3/);
  // The original body is preserved after the banner.
  assert.match(result.stdout, /Finalizer-only summary\./);
});

test('--dry-run prints would-post body + missing-evidence list, exits 0, no banner', () => {
  const tasksFile = writeTasks([
    lane('t1', 'succeeded'),
    lane('t2', 'failed'),
    lane('t3', 'queued'),
  ]);
  const result = runGate(
    ['--tasks', tasksFile, '--round', ROUND, '--dry-run'],
    'Would post this body.',
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /would-post body/);
  assert.match(result.stdout, /Would post this body\./);
  assert.match(result.stdout, /t2 \[failed\]/);
  assert.match(result.stdout, /t3 \[queued\]/);
  assert.doesNotMatch(result.stdout, /PRELIMINARY/);
});

test('--json emits the structured verdict contract', () => {
  const tasksFile = writeTasks([
    lane('t1', 'succeeded'),
    lane('t2', 'failed'),
    lane('t3', 'queued'),
  ]);
  const result = runGate(['--tasks', tasksFile, '--round', ROUND, '--json'], 'Cites t1.');
  assert.equal(result.status, 1);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.verdict, 'BLOCKED');
  assert.equal(parsed.round, ROUND);
  assert.equal(parsed.expectedTotal, 3);
  assert.equal(parsed.succeeded, 1);
  assert.equal(parsed.failed, 1);
  assert.equal(parsed.pending, 1);
  assert.deepEqual(parsed.evidenceIdsCitedInDraft, ['t1']);
  const ids = parsed.missingLanes.map((l) => l.taskId).sort();
  assert.deepEqual(ids, ['t2', 't3']);
});

test('malformed dump fails loudly (exit 2)', () => {
  const badFile = writeTmp('bad.json', '{ not valid json ');
  const result = runGate(['--tasks', badFile, '--round', ROUND], 'x');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /parse|read/i);
});

test('dump that is neither array nor {items} fails loudly', () => {
  const badFile = writeTmp('shape.json', JSON.stringify({ tasks: [] }));
  const result = runGate(['--tasks', badFile, '--round', ROUND], 'x');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /array|items/i);
});

test('task record missing id fails loudly', () => {
  const badFile = writeTmp('noid.json', JSON.stringify({ items: [{ status: 'succeeded' }] }));
  const result = runGate(['--tasks', badFile, '--round', ROUND], 'x');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /id/);
});

test('accepts a bare JSON array dump', () => {
  const file = writeTmp('arr.json', JSON.stringify([
    lane('t1', 'succeeded'),
    lane('t2', 'succeeded'),
    lane('t3', 'succeeded'),
  ]));
  const result = runGate(['--tasks', file, '--round', ROUND], 'Consensus t1 t2 t3.');
  assert.equal(result.status, 0, result.stderr);
});

test('--help documents the fail-closed publication contract', () => {
  const result = spawnSync(process.execPath, [scriptPath, '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /fail-closed/i);
  assert.match(result.stdout, /never posts to GitHub/i);
  assert.match(result.stdout, /allow-preliminary/);
});

test('missing required flags fail loudly', () => {
  const noTasks = spawnSync(process.execPath, [scriptPath, '--round', ROUND], { encoding: 'utf8' });
  assert.equal(noTasks.status, 2);
  assert.match(noTasks.stderr, /--tasks/);
  const tasksFile = writeTasks([lane('t1', 'succeeded')]);
  const noRound = spawnSync(process.execPath, [scriptPath, '--tasks', tasksFile], { encoding: 'utf8' });
  assert.equal(noRound.status, 2);
  assert.match(noRound.stderr, /--round/);
});

// ─── Broker conformance pin (#1357 G3-c classifier single-source) ────────────
// The broker's wave quorum derives substantiveCount via
// packages/broker/src/core/evidence-retrieval/wave-evidence.ts. The gate stays deliberately
// broker-independent (offline publication guard), so the single-source
// contract is enforced here instead: the broker taxonomy must equal the
// gate's EVIDENCE_CLASSES exactly, and both sides must count exactly the
// 'substantive' class toward quorum. Runs when the broker dist is built (the
// normal CI case after the release-gate build barrier); skips loudly otherwise.
test('conformance: broker wave-evidence taxonomy and quorum predicate match the gate', async (t) => {
  let mod;
  try {
    mod = await import('../packages/broker/dist/core/evidence-retrieval/wave-evidence.js');
  } catch {
    return t.skip('broker dist not built — run `npm --workspace packages/broker run build` for the conformance pin');
  }
  const { EVIDENCE_CLASSES } = await import('./a2ad-finalizer-gate.mjs');

  // Taxonomy: exact equality, order included (both lists are closed and curated).
  assert.deepEqual([...mod.WAVE_LANE_EVIDENCE_CLASSES], EVIDENCE_CLASSES,
    'broker WAVE_LANE_EVIDENCE_CLASSES must equal the gate EVIDENCE_CLASSES exactly');

  // Predicate: for every known class, the broker counts it toward quorum iff
  // the gate does (gate contract: only classifyLaneEvidence's 'substantive'
  // return carries countsTowardQuorum true).
  for (const evidenceClass of EVIDENCE_CLASSES) {
    assert.equal(mod.isSubstantiveEvidenceClass(evidenceClass), evidenceClass === 'substantive',
      `broker predicate disagrees with the gate on '${evidenceClass}'`);
  }

  // End-to-end: a clean succeeded lane classifies substantive in the gate and
  // the broker counts it; a wrapper-only lane classifies non-substantive and
  // the broker does not count it.
  const substantiveLane = classifyLaneEvidence(lane('t-conf-1', 'succeeded', {
    top: { output: { analysisStatus: 'done', findings: ['regression test gap in resume path'], recommendations: ['add a restart determinism test'], evidenceRefs: ['file.ts:1'] } },
  }));
  assert.equal(substantiveLane.evidenceClass, 'substantive');
  assert.equal(substantiveLane.countsTowardQuorum, true);

  const wrapperLane = classifyLaneEvidence(lane('t-conf-2', 'succeeded', {
    top: { output: { evidenceClass: 'wrapper_only' } },
  }));
  assert.equal(wrapperLane.countsTowardQuorum, false);

  assert.deepEqual(
    mod.summarizeWaveStageEvidence([
      { evidenceClass: substantiveLane.evidenceClass },
      { evidenceClass: wrapperLane.evidenceClass },
    ]),
    { substantiveCount: 1 },
    'broker-derived count must reflect exactly the gate-substantive lanes',
  );
});

// ─── #2394 worker-output diversity (report-only) ────────────────────────────


function analysisOutput(findings, extra = {}) {
  return {
    analysisStatus: 'done',
    findings,
    risks: extra.risks ?? [],
    recommendations: extra.recommendations ?? [],
    evidenceRefs: ['file.ts:1'],
    ...(extra.bridgeAdapter ? { bridgeAdapter: extra.bridgeAdapter } : {}),
  };
}

function diversityRound(outputs) {
  return outputs.map((output, index) => lane(`t-div-${index + 1}`, 'succeeded', {
    order: index + 1,
    top: { output },
  }));
}

test('#2394 diversity: three identical outputs collapse to n_distinct=1, mean_line_jaccard=1.0, independence low', () => {
  const same = () => analysisOutput(['resume path lacks a restart test', 'retry budget is unbounded'], {
    recommendations: ['add a restart determinism test'],
    bridgeAdapter: 'claude_code',
  });
  const tasks = diversityRound([same(), same(), same()]);
  const result = computeVerdict(tasks, { round: ROUND, draft: 't-div-1 t-div-2 t-div-3' });
  // Measurement never changes the verdict: identical votes still meet quorum.
  assert.equal(result.verdict, 'FINAL');
  assert.equal(result.diversity.n, 3);
  assert.equal(result.diversity.n_distinct, 1);
  assert.equal(result.diversity.mean_line_jaccard, 1);
  assert.equal(result.diversity.independence, 'low');
  assert.equal(result.diversity.similarPairCount, 3);
  assert.deepEqual(result.diversity.byRelation.same_runtime, { pairs: 3, mean_line_jaccard: 1 });
  assert.equal(result.diversity.byRelation.cross_runtime.pairs, 0);
});

test('#2394 diversity: distinct outputs report a low mean and independence ok, split by runtime', () => {
  const tasks = diversityRound([
    analysisOutput(['resume path lacks a restart test'], { bridgeAdapter: 'claude_code' }),
    analysisOutput(['sqlite migration is not idempotent'], { bridgeAdapter: 'codex' }),
    analysisOutput(['resume path lacks a restart test', 'token bucket ignores clock skew'], { bridgeAdapter: 'claude_code' }),
  ]);
  const result = computeVerdict(tasks, { round: ROUND, draft: 't-div-1' });
  assert.equal(result.verdict, 'FINAL');
  assert.equal(result.diversity.n_distinct, 3);
  assert.ok(result.diversity.mean_line_jaccard < 0.5, `mean ${result.diversity.mean_line_jaccard}`);
  assert.equal(result.diversity.independence, 'ok');
  // claude_code pair shares 1 of 2 lines; both claude↔codex pairs share none.
  assert.deepEqual(result.diversity.byRelation.same_runtime, { pairs: 1, mean_line_jaccard: 0.5 });
  assert.deepEqual(result.diversity.byRelation.cross_runtime, { pairs: 2, mean_line_jaccard: 0 });
  assert.match(renderDiversityLine(result.diversity), /n=3 n_distinct=3 .*independence=ok/);
});

test('#2394 diversity: only quorum-counting lanes are compared; whitespace is normalized', () => {
  assert.deepEqual([...outputLineSet({ findings: ['  a\n  b  '], risks: ['a b'], recommendations: [{ text: 'c' }] })], ['a b', 'c']);
  assert.equal(lineJaccard(new Set(), new Set()), 1);
  const tasks = [
    ...diversityRound([analysisOutput(['x']), analysisOutput(['y'])]),
    lane('t-div-wrapper', 'succeeded', { top: { output: { analysisStatus: 'done', summary: 'analysis-only completed', findings: [], risks: [], recommendations: [], evidenceRefs: [] } } }),
  ];
  const result = computeVerdict(tasks, { round: ROUND, quorum: 2, draft: 't-div-1' });
  assert.equal(result.diversity.n, 2);
  assert.equal(result.diversity.byRelation.unknown_runtime.pairs, 1);
  assert.equal(computeWorkerOutputDiversity([]).independence, 'not_applicable');
});

test('#2394 diversity block is emitted in --json output', () => {
  const tasks = diversityRound([analysisOutput(['x']), analysisOutput(['x'])]);
  const file = writeTasks(tasks.slice(0, 2).map((t) => ({ ...t, payload: { ...t.payload, parentRoundTotal: 2 } })));
  const res = runGate(['--tasks', file, '--round', ROUND, '--json']);
  const json = JSON.parse(res.stdout);
  assert.equal(json.diversity.n_distinct, 1);
  assert.equal(json.diversity.independence, 'low');
  assert.equal(json.completion.legacy, 2);
});

// ─── #2393 completion marker (report-only column) ───────────────────────────

test('#2393 completion: an unmarked timeout lane is listed separately, leaves the scored denominator and is a redispatch candidate', () => {
  const marked = (id, order) => lane(id, 'succeeded', {
    order,
    top: { output: { ...analysisOutput([`finding ${id}`]), completion: { marked: true, reason: 'analysis_json_parsed' } } },
  });
  const tasks = [
    marked('t-cm-1', 1),
    marked('t-cm-2', 2),
    // Shape the worker handler records for a bridge timeout (#2393).
    lane('t-cm-3', 'failed', {
      order: 3,
      top: { error: { code: 'openclaw_analysis_timeout', message: 'spawnSync node ETIMEDOUT', details: { completion: { marked: false, reason: 'openclaw_analysis_timeout' } } } },
    }),
  ];
  const result = computeVerdict(tasks, { round: ROUND, draft: 't-cm-1 t-cm-2' });
  // Quorum verdict and reasons are unchanged by the marker (non-scope: gate change).
  const legacy = computeVerdict(tasks.map((t) => {
    const copy = structuredClone(t);
    delete copy.output?.completion;
    delete copy.error?.details?.completion;
    return copy;
  }), { round: ROUND, draft: 't-cm-1 t-cm-2' });
  assert.equal(result.verdict, legacy.verdict);
  assert.deepEqual(result.reasons, legacy.reasons);
  assert.equal(result.failed, 1);
  assert.deepEqual(
    { marked: result.completion.marked, unmarked: result.completion.unmarked, legacy: result.completion.legacy, scoredDenominator: result.completion.scoredDenominator },
    { marked: 2, unmarked: 1, legacy: 0, scoredDenominator: 2 },
  );
  assert.deepEqual(result.completion.unmarkedLanes, [{
    taskId: 't-cm-3', status: 'failed', worker: 'worker-t-cm-3', reason: 'openclaw_analysis_timeout', superseded: false,
  }]);
  assert.deepEqual(result.completion.redispatchCandidates, ['t-cm-3']);
  assert.equal(legacy.completion.legacy, 3);
});

test('#2393 completion: a succeeded lane whose marker says marked=false never counts toward quorum', () => {
  const evidence = classifyLaneEvidence(lane('t-cm-x', 'succeeded', {
    top: { output: { ...analysisOutput(['real looking finding']), completion: { marked: false, reason: 'analysis_blocked' } } },
  }));
  assert.equal(evidence.countsTowardQuorum, false);
  assert.equal(evidence.evidenceClass, 'missing_evidence');
  assert.match(evidence.reason, /marked=false \(analysis_blocked\)/);
});

test('#2393 completion: an unmarked lane superseded by a substantive supplement is not a redispatch candidate', () => {
  const tasks = [
    lane('t-cs-1', 'failed', { top: { error: { code: 'openclaw_analysis_failed', details: { completion: { marked: false, reason: 'openclaw_analysis_failed' } } } } }),
    lane('t-cs-2', 'succeeded', { order: 2, payload: { supplementOf: 't-cs-1' }, top: { output: analysisOutput(['supplement finding']) } }),
  ];
  const result = computeVerdict(tasks, { round: ROUND, quorum: 1, draft: 't-cs-2' });
  assert.equal(result.completion.unmarked, 1);
  assert.equal(result.completion.unmarkedLanes[0].superseded, true);
  assert.deepEqual(result.completion.redispatchCandidates, []);
});

test('#2394 diversity: the similarity threshold is applied before rounding', () => {
  // 8999/10000 lines shared rounds to 0.9 but is below the 0.9 threshold.
  const shared = Array.from({ length: 8999 }, (_, i) => `line ${i}`);
  const a = { findings: [...shared, ...Array.from({ length: 1001 }, (_, i) => `a ${i}`)] };
  const b = { findings: shared };
  const diversity = computeWorkerOutputDiversity([{ id: 'a', output: a }, { id: 'b', output: b }]);
  assert.equal(diversity.pairs[0].jaccard, 0.8999);
  const near = computeWorkerOutputDiversity([
    { id: 'a', output: { findings: [...Array.from({ length: 89999 }, (_, i) => `l${i}`), ...Array.from({ length: 10001 }, (_, i) => `x${i}`)] } },
    { id: 'b', output: { findings: Array.from({ length: 89999 }, (_, i) => `l${i}`) } },
  ]);
  assert.equal(near.pairs[0].jaccard, 0.9);
  assert.equal(near.similarPairCount, 0);
  assert.equal(near.independence, 'ok');
});

test('#2393 completion: real worker-wrapped failures (handler_exit_nonzero nestedError) and handler_timeout are unmarked', () => {
  const tasks = [
    lane('t-nw-1', 'succeeded', { top: { output: { ...analysisOutput(['finding']), completion: { marked: true, reason: 'analysis_json_parsed' } } } }),
    // Shape src/workers/external-handler.ts handlerExitNonzeroError produces
    // around the handler's own error record.
    lane('t-nw-2', 'failed', { order: 2, top: { error: {
      code: 'handler_exit_nonzero',
      message: 'handler exited with code 1',
      details: { stage: 'handler', nestedError: { code: 'openclaw_analysis_timeout', details: { completion: { marked: false, reason: 'openclaw_analysis_timeout' } } } },
    } } }),
    lane('t-nw-3', 'failed', { order: 3, top: { error: { code: 'handler_timeout', message: 'handler timed out' } } }),
  ];
  const result = computeVerdict(tasks, { round: ROUND, quorum: 1, draft: 't-nw-1' });
  assert.equal(result.completion.unmarked, 2);
  assert.equal(result.completion.scoredDenominator, 1);
  assert.deepEqual(result.completion.redispatchCandidates, ['t-nw-2', 't-nw-3']);
  assert.deepEqual(result.completion.unmarkedLanes.map((l) => l.reason), ['openclaw_analysis_timeout', 'handler_timeout']);
});

// #2400: the collector's gateVerdict is documented as a mirror of this gate.
// Feed the same succeeded+marked=false lane to both and require the same answer.
test('#2400 parity: collector and gate agree that a succeeded lane with marked=false is not quorum evidence', async () => {
  const { collectRoundResults } = await import('../packages/broker/dist/core/completion/round-result-collector.js');
  const output = { ...analysisOutput(['real looking finding']), doneCommentUrl: 'https://github.com/o/r/issues/1#issuecomment-1' };
  const cases = [
    { name: 'marked=false', completion: { marked: false, reason: 'analysis_blocked' }, counts: false },
    { name: 'marked=true', completion: { marked: true }, counts: true },
    { name: 'legacy (no marker)', completion: undefined, counts: true },
  ];
  for (const c of cases) {
    const laneOutput = c.completion ? { ...output, completion: c.completion } : output;
    const gateLane = lane('t-par-1', 'succeeded', { worker: 'workerbeta', top: { output: laneOutput } });
    const gate = classifyLaneEvidence(gateLane);
    assert.equal(gate.countsTowardQuorum, c.counts, `gate: ${c.name}`);
    const task = {
      id: 't-par-1', intent: 'analyze', status: 'succeeded', targetNodeId: 'default', assignedWorkerId: 'workerbeta',
      requester: { id: 'broker', kind: 'service' }, target: { id: 'default', kind: 'node' }, payload: {},
      createdAt: '2026-05-26T10:00:00.000Z', updatedAt: '2026-05-26T11:30:00.000Z', completedAt: '2026-05-26T11:30:00.000Z',
      result: { summary: 'done', output: laneOutput },
    };
    const collected = collectRoundResults(
      { roundLabel: 'parity', lanes: [{ workerId: 'workerbeta', expectedOutcome: 'analysis' }] },
      [task],
      { nowMs: Date.parse('2026-05-26T12:00:00.000Z') },
    );
    assert.equal(collected.gateVerdict.succeeded, c.counts ? 1 : 0, `collector succeeded: ${c.name}`);
    assert.equal(collected.lanes[0].evidenceClass === 'substantive', c.counts, `collector class: ${c.name} -> ${collected.lanes[0].evidenceClass}`);
  }
});

// #2396: blind-pick shadow eligibility hint. Report-only — it never changes the
// verdict, reasons, or exit code; it only tells the finalizer that a plan-round
// step-1 selection would qualify for the blind-pick shadow.
test('#2396 blind-shadow hint: eligible with two or more marked substantive candidates', () => {
  const tasks = [
    lane('bs-1', 'succeeded', { top: { output: { ...analysisOutput(['thesis A']), completion: { marked: true } } } }),
    lane('bs-2', 'succeeded', { top: { output: analysisOutput(['thesis B']) } }),
    lane('bs-3', 'succeeded', { top: { output: { ...analysisOutput(['thesis C']), completion: { marked: false, reason: 'analysis_blocked' } } } }),
  ];
  const result = computeVerdict(tasks, { round: ROUND, quorum: 2, draft: 'Cites bs-1 bs-2.' });
  assert.equal(result.blindShadow.eligible, true);
  assert.equal(result.blindShadow.candidates, 2, 'unmarked lane is not a blind-view candidate');
  assert.match(result.blindShadow.appliesTo, /plan-round/);
  assert.match(result.blindShadow.procedure, /a2ad-round-dispatch\.md#plan-round-mini-cycle-1297$/);
  assert.match(result.blindShadow.command, new RegExp(`a2ad-blind-view\\.mjs build --tasks <records\\.json> --round ${ROUND} --out <dir>`));
});

test('#2396 blind-shadow hint: not eligible with fewer than two candidates and carries no command', () => {
  const tasks = [
    lane('bs-1', 'succeeded', { top: { output: analysisOutput(['thesis A']) } }),
    lane('bs-2', 'failed'),
  ];
  const result = computeVerdict(tasks, { round: ROUND, quorum: 1, draft: 'Cites bs-1.' });
  assert.equal(result.blindShadow.eligible, false);
  assert.equal(result.blindShadow.candidates, 1);
  assert.equal(result.blindShadow.command, undefined);
});

test('#2396 blind-shadow hint is additive: --json carries it, verdict and exit code unchanged', () => {
  const items = [
    lane('bs-1', 'succeeded', { top: { output: analysisOutput(['thesis A']) } }),
    lane('bs-2', 'succeeded', { top: { output: analysisOutput(['thesis B']) } }),
    lane('bs-3', 'queued'),
  ];
  const blocked = runGate(['--tasks', writeTasks(items), '--round', ROUND, '--json'], 'Cites bs-1.');
  assert.equal(blocked.status, 1, 'pending lane still blocks finality');
  const parsed = JSON.parse(blocked.stdout);
  assert.equal(parsed.verdict, 'BLOCKED');
  assert.equal(parsed.blindShadow.eligible, true);
  assert.equal(parsed.blindShadow.candidates, 2);

  const finalItems = [
    lane('bs-1', 'succeeded', { total: 2, top: { output: analysisOutput(['thesis A']) } }),
    lane('bs-2', 'succeeded', { total: 2, top: { output: analysisOutput(['thesis B']) } }),
  ];
  const final = runGate(['--tasks', writeTasks(finalItems), '--round', ROUND], 'Cites bs-1 bs-2.');
  assert.equal(final.status, 0, final.stderr);
  assert.equal(final.stdout.trim(), 'Cites bs-1 bs-2.', 'published draft body is untouched');
  assert.match(final.stderr, /blind-shadow: eligible \(2 substantive candidates\)/);
});

test('#2396 --help points finalizers at the blind-pick shadow procedure', () => {
  const result = spawnSync(process.execPath, [scriptPath, '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /blindShadow/);
  assert.match(result.stdout, /docs\/a2ad-round-dispatch\.md#plan-round-mini-cycle-1297/);
});
