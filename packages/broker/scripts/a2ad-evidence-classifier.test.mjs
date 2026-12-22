import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { classifyLaneEvidence } from '../../../scripts/a2ad-finalizer-gate.mjs';
import {
  classifyEvidenceBundle,
  classifyEvidenceRecord,
  classifyEvidenceText,
  renderMarkdownReport,
} from './a2ad-evidence-classifier.mjs';

const script = new URL('./a2ad-evidence-classifier.mjs', import.meta.url).pathname;

test('source-root bridge failures are blocked from substantive worker opinions', () => {
  const result = classifyEvidenceText('analysis bridge blocked: repo root missing for a2a-plane (internal tracker, private); check A2A_ANALYSIS_REPO_MAP_JSON');
  assert.equal(result.classification, 'source_blocked');
  assert.equal(result.substantive, false);
  assert.equal(result.countsAsWorkerOpinion, false);
  assert.match(result.blockers.join('\n'), /source mapping\/analysis bridge failure/i);
});

test('GitHub PR source failures are blocked from substantive worker opinions', () => {
  const result = classifyEvidenceText('analysis bridge blocked: GitHub PR source unavailable for jinwon-int/a2a-nexus#627: gh pr diff 627 failed');
  assert.equal(result.classification, 'source_blocked');
  assert.equal(result.substantive, false);
  assert.equal(result.countsAsWorkerOpinion, false);
});

test('wrapper-only dry-run outputs are reportable but not worker reasoning', () => {
  const result = classifyEvidenceText('Hermes reference worker completed local dry-run evidence');
  assert.equal(result.classification, 'wrapper_only');
  assert.equal(result.substantive, false);
  assert.equal(result.countsAsWorkerOpinion, false);
  assert.match(result.blockers.join('\n'), /wrapper\/plumbing output/i);
});

test('echo-handler fallback outputs are degraded evidence, not worker reasoning (#810)', () => {
  const result = classifyEvidenceText('echo handled task: built-in echo fallback responded without invoking external handler or analysis bridge');
  assert.equal(result.classification, 'wrapper_only');
  assert.equal(result.substantive, false);
  assert.equal(result.countsAsWorkerOpinion, false);
  assert.match(result.blockers.join('\n'), /wrapper\/plumbing output/i);
  assert.match(result.reasons.join('\n'), /echo/i);
});

test('echo-handler fallback remains degraded even when it echoes substantive prompt markers (#810)', () => {
  const result = classifyEvidenceText([
    'echo handled task: built-in echo fallback responded without invoking external handler.',
    'Please provide Recommendation, Risk, Evidence ref, Implementation, tests, CI, rollback, and acceptance for this PR.',
  ].join(' '));
  assert.equal(result.classification, 'wrapper_only');
  assert.equal(result.substantive, false);
  assert.equal(result.countsAsWorkerOpinion, false);
  assert.match(result.reasons.join('\n'), /echo/i);
});

test('record classifier keeps echo fallback degraded when status metadata precedes output (#810)', () => {
  const result = classifyEvidenceRecord({
    workerId: 'workeralpha',
    status: 'completed',
    output: [
      'echo handled task: built-in echo fallback responded without invoking external handler.',
      'Please provide Recommendation, Risk, Evidence ref, Implementation, tests, CI, rollback, and acceptance for this PR.',
    ].join(' '),
  });
  assert.equal(result.classification, 'wrapper_only');
  assert.equal(result.substantive, false);
  assert.equal(result.countsAsWorkerOpinion, false);
  assert.match(result.reasons.join('\n'), /echo/i);
});

test('substantive analysis about echo fallback is not suppressed by provenance guard (#810)', () => {
  const result = classifyEvidenceText([
    'Recommendation: add a guardrail for the built-in echo fallback behavior in worker evidence classification.',
    'Risk: when the external handler is not invoked, echoed prompts can masquerade as worker analysis.',
    'Evidence ref: a2ad-evidence-classifier.mjs and worker task snapshots.',
    'Implementation: anchor fallback provenance detection and add tests so genuine analysis about echo handlers still counts.',
    'CI: run broker tests and rollback by reverting the classifier pattern change if needed.',
  ].join(' '));
  assert.equal(result.classification, 'substantive');
  assert.equal(result.substantive, true);
  assert.equal(result.countsAsWorkerOpinion, true);
});

test('substantive analysis lines beginning with fallback concepts still count (#810)', () => {
  const result = classifyEvidenceText([
    'Built-in echo fallback handling can mask missing worker analysis in task snapshots.',
    'External handler was not invoked in the fallback path during reproduction, so the finalizer needs a degraded-evidence guard.',
    'Recommendation: keep fallback provenance narrow and tested.',
    'Risk: broad regexes can suppress real worker analysis.',
    'Evidence ref: classifier tests and task record output.',
    'Implementation: exact echo handled task provenance only.',
    'CI: run broker tests and keep rollback by reverting this classifier change.',
  ].join('\n'));
  assert.equal(result.classification, 'substantive');
  assert.equal(result.substantive, true);
  assert.equal(result.countsAsWorkerOpinion, true);
});

test('substantive analysis can quote exact echo fallback output without being suppressed (#810)', () => {
  const result = classifyEvidenceText([
    'Recommendation: add classifier coverage for built-in echo fallback evidence.',
    'Observed fallback output:',
    'echo handled task: built-in echo fallback responded without invoking external handler.',
    'Risk: if this quoted evidence is treated as provenance, real worker analysis is discarded.',
    'Evidence ref: task snapshot output and classifier regression test.',
    'Implementation: keep hard provenance detection anchored to the actual output start only.',
    'CI: run targeted classifier tests and rollback by reverting this classifier patch.',
  ].join('\n'));
  assert.equal(result.classification, 'substantive');
  assert.equal(result.substantive, true);
  assert.equal(result.countsAsWorkerOpinion, true);
});

test('substantive outputs can count as A2AD worker opinion', () => {
  const text = [
    'Recommendation: staged GO, immediate NO-GO until source bundle mapping and CI parity are validated.',
    'Risk: package naming drift can break release gates and rollback docs.',
    'Evidence ref: package.json workspace diff, CI parity checker, and rollback fixture.',
    'Implementation: add a regression test and require finalizer to keep release/tag hold until acceptance checks pass.',
  ].join(' ');
  const result = classifyEvidenceText(text);
  assert.equal(result.classification, 'substantive');
  assert.equal(result.substantive, true);
  assert.equal(result.countsAsWorkerOpinion, true);
});

test('bundle summary exposes finalizer blockers for mixed evidence', () => {
  const report = classifyEvidenceBundle({
    results: [
      { workerId: 'workerbeta', output: 'analysis bridge blocked: source root unavailable' },
      { workerId: 'mobilealpha', output: 'Hermes reference worker completed local dry-run evidence' },
      {
        workerId: 'workeralpha',
        output: 'Recommendation: staged GO; Risk: issue routing drift; Evidence ref: GitHub issue and CI logs; Implementation: add schema test and rollback acceptance gate.',
      },
    ],
  });
  assert.equal(report.counts.source_blocked, 1);
  assert.equal(report.counts.wrapper_only, 1);
  assert.equal(report.counts.substantive, 1);
  assert.equal(report.ok, true);
  assert.match(report.finalizerBlockers.join('\n'), /workerbeta: source mapping/i);
  assert.match(report.finalizerBlockers.join('\n'), /mobilealpha: wrapper\/plumbing/i);
});

test('record classifier extracts nested invalid-JSON bridge failures without leaking secret-like keys', () => {
  const item = classifyEvidenceRecord({
    workerId: 'workergamma',
    token: 'should-not-matter',
    error: {
      details: {
        stdout: 'openclaw_analysis_failed: Hermes analysis bridge response did not contain valid JSON',
        stderr: 'ignored',
      },
    },
  });
  assert.equal(item.workerId, 'workergamma');
  assert.equal(item.classification, 'analysis_bridge_invalid_json');
  assert.equal(item.substantive, false);
  assert.equal(item.countsAsWorkerOpinion, false);
});

test('structured #1725 bridge failure record classifies without nested stdout parsing', () => {
  const item = classifyEvidenceRecord({
    workerId: 'workerzeta',
    status: 'failed',
    error: {
      code: 'handler_exit_nonzero',
      details: {
        error: {
          code: 'openclaw_analysis_failed',
          bridgeFailure: {
            code: 'analysis_bridge_invalid_json',
            stage: 'extract',
            failureShape: 'schema_invalid',
            adapterClass: 'claude_code',
          },
        },
      },
    },
  });
  assert.equal(item.classification, 'analysis_bridge_invalid_json');
  assert.equal(item.substantive, false);
  assert.equal(item.countsAsWorkerOpinion, false);
});


test('record classifier marks empty successful analysis as non-substantive (#983)', () => {
  const item = classifyEvidenceRecord({
    workerId: 'workerbeta',
    status: 'succeeded',
    output: {
      analysisStatus: 'done',
      summary: 'analysis complete',
      findings: [],
      risks: [],
      recommendations: [],
      evidenceRefs: [],
    },
  });
  assert.equal(item.classification, 'empty_substantive_output');
  assert.equal(item.substantive, false);
  assert.equal(item.countsAsWorkerOpinion, false);
});

test('record classifier needs an evidenceRef only from a compact answer (#2669)', () => {
  const classify = (output) => classifyEvidenceRecord({
    workerId: 'workerbeta',
    status: 'succeeded',
    output: { analysisStatus: 'done', analysisSummary: 'pass. 3개 항목을 확인했고 결함이 없습니다.', findings: [], risks: [], recommendations: [], verdict: 'pass', ...output },
  });
  for (const evidenceRefs of [undefined, [], ['  ']]) {
    assert.equal(classify({ answerStyle: 'compact', evidenceRefs }).classification, 'empty_substantive_output');
  }
  assert.notEqual(classify({ answerStyle: 'compact', evidenceRefs: ['src/a.ts:12'] }).classification, 'empty_substantive_output');
  assert.notEqual(classify({ evidenceRefs: [] }).classification, 'empty_substantive_output');
});

test('record classifier exposes provider/model failures as infrastructure evidence (#983 #984)', () => {
  const item = classifyEvidenceRecord({
    workerId: 'mobilealpha',
    status: 'succeeded',
    output: {
      analysisStatus: 'provider_or_model_failure',
      summary: 'provider_or_model_failure: model failure before usable findings',
    },
  });
  assert.equal(item.classification, 'provider_or_model_failure');
  assert.equal(item.substantive, false);
  assert.equal(item.countsAsWorkerOpinion, false);
});


test('invalid Hermes analysis schema object/array errors classify as analysis_bridge_invalid_json (#982)', () => {
  for (const message of [
    'invalid Hermes analysis JSON schema: Hermes response JSON must be an object',
    'Hermes response JSON must be an object (got array)',
    'Hermes analysis bridge response did not contain valid JSON: candidate was not valid JSON: {"status":"done"',
  ]) {
    const item = classifyEvidenceRecord({
      workerId: 'workerbeta',
      status: 'failed',
      error: {
        code: 'handler_exit_nonzero',
        details: { stdout: JSON.stringify({ error: { code: 'openclaw_analysis_failed', message } }) },
      },
    });
    assert.equal(item.classification, 'analysis_bridge_invalid_json');
    assert.equal(item.substantive, false);
    assert.equal(item.countsAsWorkerOpinion, false);
  }
});

test('explicit recovered analysis object stays substantive despite diagnostic error stdout (#982)', () => {
  const item = classifyEvidenceRecord({
    workerId: 'workeralpha',
    status: 'succeeded',
    result: {
      output: {
        analysisStatus: 'done',
        analysisKind: 'analysis_bridge',
        recoverySource: 'state_db',
        summary: 'Recovered analysis object from state DB.',
        findings: ['Recovered finding'],
        risks: ['Recovered risk'],
        recommendations: ['Recovered recommendation'],
        evidenceRefs: ['state-db-record'],
      },
    },
    error: {
      details: {
        stdout: 'openclaw_analysis_failed: stale diagnostic not valid JSON',
      },
    },
  });
  assert.equal(item.classification, 'substantive');
  assert.equal(item.substantive, true);
  assert.equal(item.countsAsWorkerOpinion, true);
  assert.match(item.reasons.join('\n'), /recovered/i);
});

test('record classifier distinguishes source projection failure shapes (#984 #986)', () => {
  const cases = [
    ['source_projection_manifest_missing', 'manifest missing sourceBundle.files[] before projection'],
    ['source_projection_payload_dropped', 'payload dropped files: worker saw 0 files despite canonical files'],
    ['source_projection_prompt_budget_truncated', 'prompt budget truncated source bundle before model visibility'],
    ['source_projection_worker_insufficient', 'worker reported source insufficient for review'],
  ];
  for (const [expected, output] of cases) {
    const item = classifyEvidenceRecord({ workerId: 'workergamma', output });
    assert.equal(item.classification, expected);
    assert.equal(item.substantive, false);
    assert.equal(item.countsAsWorkerOpinion, false);
  }
});

test('CLI exits non-zero when required substantive evidence is absent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'a2ad-evidence-classifier-'));
  try {
    const input = join(dir, 'results.json');
    await writeFile(input, JSON.stringify([{ workerId: 'mobilebeta', output: 'analysis-only completed' }], null, 2));
    const result = spawnSync(process.execPath, [script, '--input', input, '--require-substantive'], { encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /blocked finalization/);
    assert.match(result.stdout, /wrapper_only/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI succeeds when minimum substantive evidence is present', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'a2ad-evidence-classifier-'));
  try {
    const input = join(dir, 'results.json');
    await writeFile(input, JSON.stringify([
      {
        workerId: 'workereta',
        output: 'Recommendation: staged GO; Risk: release drift; Evidence ref: CI and source evidence; Implementation: update tests and rollback acceptance gate before final GO.',
      },
    ], null, 2));
    const result = spawnSync(process.execPath, [script, '--input', input, '--require-substantive'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /substantive/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('read-only validation repo mutations are classified as evidence-contract blockers (#868)', () => {
  const item = classifyEvidenceRecord({
    workerId: 'workerdelta',
    status: 'failed',
    error: {
      code: 'handler_exit_nonzero',
      details: {
        stdout: [
          'read_only_validation_changed_repo',
          'exitCode=4',
          'A read-only github-verify lane attempted to write docs/validation/a2a.md',
        ].join('\n'),
      },
    },
  });
  assert.equal(item.classification, 'read_only_validation_changed_repo');
  assert.equal(item.substantive, false);
  assert.equal(item.countsAsWorkerOpinion, false);
  assert.match(item.blockers.join('\n'), /read-only evidence contract/i);
});

test('docker runner missing PR/Done/Block evidence is handler artifact failure, not substantive evidence (#868)', () => {
  const item = classifyEvidenceRecord({
    workerId: 'workergamma',
    status: 'failed',
    error: {
      code: 'handler_exit_nonzero',
      message: 'handler exited with code 1',
      details: {
        stdout: 'docker_runner_failed: GitHub patch task completed without PR/Done/Block evidence. Treating as failed closed until canonical evidence is available.',
      },
    },
  });
  assert.equal(item.classification, 'handler_artifact_failure');
  assert.equal(item.substantive, false);
  assert.equal(item.countsAsWorkerOpinion, false);
  assert.match(item.blockers.join('\n'), /canonical evidence/i);
});

test('GitHub comment ledger without substantive findings is classified as runner ledger only (#868)', () => {
  const item = classifyEvidenceRecord({
    workerId: 'workereta',
    status: 'succeeded',
    result: {
      output: {
        github: {
          outcome: 'done',
          commentLedger: {
            entries: [{ kind: 'start', url: 'https://github.com/owner/repo/issues/1#issuecomment-1' }],
            disclaimer: 'GitHub comments are evidence ledger entries, not ACK, read receipt, visibility proof, or operator approval.',
          },
        },
      },
    },
  });
  assert.equal(item.classification, 'runner_ledger_only');
  assert.equal(item.substantive, false);
  assert.equal(item.countsAsWorkerOpinion, false);
  assert.match(item.blockers.join('\n'), /ledger/i);
});

test('CLI can emit finalizer Markdown table for mixed evidence (#868)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'a2ad-evidence-classifier-'));
  try {
    const input = join(dir, 'results.json');
    await writeFile(input, JSON.stringify([
      { workerId: 'workergamma', error: { details: { stdout: 'docker_runner_failed: GitHub patch task completed without PR/Done/Block evidence.' } } },
      { workerId: 'workerdelta', error: { details: { stdout: 'read_only_validation_changed_repo: docs/validation/a2a.md' } } },
      { workerId: 'workeralpha', output: 'Recommendation: staged GO; Risk: routing drift; Evidence ref: source and tests; Implementation: add classifier test; CI: node --test.' },
    ], null, 2));
    const result = spawnSync(process.execPath, [script, '--input', input, '--markdown'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\| worker \| classification \| counts \| blocker \|/);
    assert.match(result.stdout, /workergamma \| handler_artifact_failure/);
    assert.match(result.stdout, /workerdelta \| read_only_validation_changed_repo/);
    assert.match(result.stdout, /workeralpha \| substantive/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('bundle classifier accepts broker polling result objects with items arrays (#868)', () => {
  const report = classifyEvidenceBundle({
    runId: 'a2a-skill-guards-open-issues-20260617T110315Z-866',
    items: [
      { worker: 'workergamma', error: { details: { stdout: 'docker_runner_failed: GitHub patch task completed without PR/Done/Block evidence.' } } },
      { worker: 'workerdelta', error: { details: { stdout: 'read_only_validation_changed_repo: docs/validation/a2a.md' } } },
    ],
  });
  assert.equal(report.counts.handler_artifact_failure, 1);
  assert.equal(report.counts.read_only_validation_changed_repo, 1);
  assert.equal(report.classifications[0].workerId, 'workergamma');
  assert.equal(report.classifications[1].workerId, 'workerdelta');
});

test('#2393 an unmarked blocked analysis is not a worker opinion and leaves the scored denominator', () => {
  const blocked = {
    id: 'task-blocked',
    taskId: 'task-blocked',
    workerId: 'workerbeta',
    status: 'succeeded',
    output: {
      analysisStatus: 'blocked',
      analysisSummary: 'source bundle lacked the migration file',
      findings: ['migration file missing from bundle'],
      risks: ['cannot judge rollback'],
      recommendations: ['resend with the migration file'],
      evidenceRefs: [],
      recoverySource: 'direct_stdout',
      completion: { marked: false, reason: 'analysis_blocked' },
    },
  };
  // Pre-#2393 the same record (no marker) counted as an explicit analysis.
  const legacy = structuredClone(blocked);
  delete legacy.output.completion;
  assert.equal(classifyEvidenceRecord(legacy).classification, 'substantive');
  assert.equal(classifyEvidenceRecord(legacy).completion, 'legacy');

  const unmarked = classifyEvidenceRecord(blocked);
  assert.equal(unmarked.classification, 'unmarked_completion');
  assert.equal(unmarked.countsAsWorkerOpinion, false);
  assert.equal(unmarked.underlyingClassification, 'substantive');
  assert.deepEqual(unmarked.reasons, ['completion.reason=analysis_blocked']);

  const report = classifyEvidenceBundle([blocked]);
  assert.equal(report.ok, false);
  assert.deepEqual(report.completion, { marked: 0, unmarked: 1, legacy: 0, scoredDenominator: 0, redispatchCandidates: ['task-blocked'] });
  assert.match(renderMarkdownReport(report), /unmarked=1 \(excluded from scoredDenominator=0\); redispatchCandidates=task-blocked/);
});

// ─── #2651 parity with the finalizer gate's bridge failure rule (#2648) ─────

// Gate evidence class -> classifier classification for the bridge failure
// families; the other classes are out of scope for this check.
const GATE_TO_CLASSIFIER = {
  substantive: 'substantive',
  analysis_bridge_invalid_json: 'analysis_bridge_invalid_json',
  evidence_contract_failure: 'handler_artifact_failure',
};
const PARSED = { marked: true, reason: 'analysis_json_parsed' };

// Broker task record shape, as both tools read it from a task snapshot.
function laneRecord(id, status, top = {}) {
  return {
    id,
    taskId: id,
    status,
    intent: 'analyze',
    message: 'Review the bridge failure classification change.',
    assignedWorkerId: 'workerbeta',
    payload: { parentRoundId: 'round-2651', parentRoundTotal: 1, parentRoundOrder: 1 },
    ...top,
  };
}

// Analysis output with no summary, so the classifier reaches its record-text
// scan instead of the explicit-recovery shortcut (#982).
function cleanOutput(extra = {}) {
  return {
    analysisStatus: 'done',
    findings: [
      'Bug: the regex reads the whole lane record, so a finding that quotes a bridge error drops the lane from quorum; fix by scoping it to bridge-written fields.',
      'Risk: the round closeout report and the finalizer gate then count different quorum numbers for the same round.',
    ],
    risks: ['Risk: operators see two quorum numbers and cannot tell which one the finalizer used.'],
    recommendations: ['Add a regression test that feeds one record to both tools; rollback is a single revert.'],
    evidenceRefs: ['scripts/a2ad-finalizer-gate.mjs:1'],
    ...extra,
  };
}

// The model-written fields quote the bridge failure phrases, as a worker does
// when the diff under review contains them.
function quotingOutput(extra = {}) {
  return cleanOutput({
    findings: [
      'Bug: the parse test expects "Payload JSON must be an object" and the bridge error "candidate was not valid JSON"; a fix must scope the regex to bridge fields.',
      'The closeout path matches openclaw_analysis_failed and analysis_bridge_invalid_json by substring, a regression risk.',
    ],
    risks: ['Risk: the fixture text "not valid JSON" is matched by substring, so a rename would silently miss it.'],
    recommendations: ['Keep docker_runner_failed and "without PR/Done/Block evidence" out of test names; add a regression test.'],
    evidenceRefs: ['scripts/a2ad-finalizer-gate.mjs:1', 'fixture line: "not valid JSON"'],
    verdict: 'fail: JSON must be an object',
    lens: 'test-adequacy of the candidate was not valid JSON path',
    ...extra,
  });
}

// The record from the gate's #2648 test (summary, recoverySource and quotes in
// every model-written field). With a summary the classifier counts it through
// its #982 explicit-recovery shortcut, before any text scan; summaryless()
// sends it through the bridge-failure rule instead.
function gate2648Output({ truncatedWording = 'for a truncated body' } = {}) {
  return {
    analysisStatus: 'done',
    findings: [
      'The parse test expects message: "could not parse task Payload JSON: invalid Payload JSON: Payload JSON must be an object".',
      `A second case asserts the bridge error "candidate was not valid JSON" ${truncatedWording}.`,
    ],
    risks: ['The fixture text "not valid JSON" is matched by substring, so a rename would silently miss it.'],
    recommendations: ['Keep the docker_runner_failed and PR/Done/Block evidence wording out of test names.'],
    summary: 'Reviewed the Payload JSON must be an object path.',
    analysisSummary: 'not valid JSON handling reviewed',
    evidenceRefs: ['file.ts:1', 'fixture line: "not valid JSON"'],
    verdict: 'fail: JSON must be an object',
    lens: 'test-adequacy of the candidate was not valid JSON path',
    recoverySource: 'direct_stdout',
    completion: PARSED,
  };
}

function summaryless(output) {
  const { summary, analysisSummary, ...rest } = output;
  return rest;
}

// The summaryless #2648 record with "truncated" reworded and one more
// recommendation, so the classifier's source-projection words and thin
// marker count (both pinned in KNOWN_DIFFERENCES) do not decide it.
function summaryless2648ForParity() {
  const output = summaryless(gate2648Output({ truncatedWording: 'for a cut-off body' }));
  return {
    ...output,
    recommendations: [...output.recommendations, 'Risk: a rename slips through CI; add a regression test, rollback is a revert.'],
  };
}

// One sample phrase per pattern in the classifier's invalid-JSON and
// handler-artifact lists, with the gate's class for a parsed lane whose task
// message quotes it: the task text is matched only against the gate's own
// patterns, and the marker exempts it from the invalid-JSON one.
const TASK_MESSAGE_PHRASES = [
  ['openclaw_analysis_failed', 'analysis_bridge_invalid_json', 'substantive'],
  ['analysis_bridge_invalid_json', 'analysis_bridge_invalid_json', 'substantive'],
  ['Hermes analysis bridge response did not contain valid JSON', 'analysis_bridge_invalid_json', 'substantive'],
  ['invalid Hermes analysis JSON schema', 'analysis_bridge_invalid_json', 'substantive'],
  ['Hermes response JSON must be an object', 'analysis_bridge_invalid_json', 'substantive'],
  ['JSON must be an object', 'analysis_bridge_invalid_json', 'substantive'],
  ['candidate was not valid JSON', 'analysis_bridge_invalid_json', 'substantive'],
  ['not valid JSON', 'analysis_bridge_invalid_json', 'substantive'],
  ['handler_artifact_failure', 'handler_artifact_failure', 'substantive'],
  ['docker_runner_failed', 'handler_artifact_failure', 'evidence_contract_failure'],
  ['without PR/Done/Block evidence', 'handler_artifact_failure', 'evidence_contract_failure'],
  ['canonical evidence is available', 'handler_artifact_failure', 'substantive'],
  ['missing_evidence', 'handler_artifact_failure', 'substantive'],
];

const PARITY_CASES = [
  ['#2648 real shape: parsed lane quoting the phrases in its model-written fields', 'substantive',
    laneRecord('p-real', 'succeeded', { output: gate2648Output() })],
  ['#2648 real shape without summary, so it reaches the bridge-failure rule', 'substantive',
    laneRecord('p-real-nosummary', 'succeeded', { output: summaryless2648ForParity() })],
  ['parsed lane quoting the phrases in findings, risks and evidenceRefs', 'substantive',
    laneRecord('p-marked', 'succeeded', { output: quotingOutput({ completion: PARSED }) })],
  ['legacy (no marker) lane quoting the phrases only in model-written fields', 'substantive',
    laneRecord('p-legacy', 'succeeded', { output: quotingOutput({
      verdictRaw: 'not valid JSON',
      headSha: 'quoted: not valid JSON',
      structured: { keyResults: ['JSON must be an object'], lens: 'not valid JSON' },
      reviewLineage: { note: 'openclaw_analysis_failed is quoted from the diff' },
      blockerFindings: ['analysis_bridge_invalid_json is asserted by the test'],
      nonBlockingFindings: ['fixture says without PR/Done/Block evidence; handler_artifact_failure and missing_evidence too'],
    }) })],
  ['GET /tasks/:id shape: quotes in result.output and in result.summary', 'substantive',
    laneRecord('p-result', 'succeeded', { result: {
      summary: 'analysis bridge done: the "not valid JSON" path is reviewed',
      output: quotingOutput({ completion: PARSED }),
    } })],
  ['parsed lane, invalid-JSON phrase in error', 'analysis_bridge_invalid_json',
    laneRecord('p-error', 'succeeded', {
      output: cleanOutput({ completion: PARSED }),
      error: { code: 'openclaw_analysis_failed', message: 'Claude output candidate was not valid JSON' },
    })],
  ['parsed lane, invalid-JSON code in output.bridgeStatus', 'analysis_bridge_invalid_json',
    laneRecord('p-bridge-status', 'succeeded', { output: cleanOutput({ completion: PARSED, bridgeStatus: 'analysis_bridge_invalid_json' }) })],
  ['parsed lane, task message quotes an invalid-JSON phrase', 'substantive',
    laneRecord('p-msg-parsed', 'succeeded', { message: 'Review the "not valid JSON" handling.', output: cleanOutput({ completion: PARSED }) })],
  ['legacy lane, task message quotes an invalid-JSON phrase', 'analysis_bridge_invalid_json',
    laneRecord('p-msg-legacy', 'succeeded', { message: 'Review the "not valid JSON" handling.', output: cleanOutput() })],
  ['prose_recovered lane, task intent quotes an invalid-JSON phrase', 'analysis_bridge_invalid_json',
    laneRecord('p-intent-prose', 'succeeded', { intent: 'analyze: not valid JSON', output: cleanOutput({ completion: { marked: true, reason: 'prose_recovered' } }) })],
  ['contradictory markers, task message quotes an invalid-JSON phrase', 'analysis_bridge_invalid_json',
    laneRecord('p-contradictory', 'succeeded', {
      message: 'Review the "not valid JSON" handling.',
      output: cleanOutput({ completion: PARSED }),
      error: { code: 'handler_exit_nonzero', details: { completion: { marked: false, reason: 'analysis_blocked' } } },
    })],
  ['parsed lane, task message quotes the docker failure code', 'evidence_contract_failure',
    laneRecord('p-msg-docker', 'succeeded', { message: 'Re-check the docker_runner_failed handling.', output: cleanOutput({ completion: PARSED }) })],
  ['genuine bridge failure: handler error says the candidate was not valid JSON', 'analysis_bridge_invalid_json',
    laneRecord('p-bridge-failed', 'failed', { error: {
      code: 'handler_exit_nonzero',
      message: 'Claude output candidate was not valid JSON',
      details: { completion: { marked: false, reason: 'analysis_bridge_invalid_json' } },
    } })],
  ['genuine docker runner failure in error.details', 'evidence_contract_failure',
    laneRecord('p-docker-failed', 'succeeded', {
      output: cleanOutput(),
      error: { code: 'handler_exit_nonzero', details: { error: { code: 'docker_runner_failed' } } },
    })],
  ...TASK_MESSAGE_PHRASES.map(([phrase, , gateClass]) => [
    `parsed lane, task message quotes "${phrase}"`, gateClass,
    laneRecord('p-msg-phrase', 'succeeded', { message: `Re-check the ${phrase} handling.`, output: cleanOutput({ completion: PARSED }) }),
  ]),
];

// Known gate/classifier differences that #2651 leaves in place. Each row pins
// both classes, so a change on either side has to update this table.
const KNOWN_DIFFERENCES = [
  {
    name: '#982 pre-judgment: summary + string findings + a genuine invalid-JSON failure in error',
    why: 'the classifier counts an explicit analysis object before any text scan; the gate reads error',
    gate: 'analysis_bridge_invalid_json',
    classifier: 'substantive',
    record: laneRecord('k-982', 'succeeded', {
      output: { ...cleanOutput({ completion: PARSED }), summary: 'Reviewed the parser fix.' },
      error: { code: 'openclaw_analysis_failed', message: 'Claude output candidate was not valid JSON' },
    }),
  },
  {
    name: 'source-projection words: the #2648 record without summary ("truncated body" in a finding)',
    why: 'the classifier matches source-projection words in the whole text; the gate only for blocked lanes',
    gate: 'substantive',
    classifier: 'source_projection_prompt_budget_truncated',
    record: laneRecord('k-truncated', 'succeeded', { output: summaryless(gate2648Output()) }),
  },
  {
    name: 'thin marker count: the #2648 record without summary and without "truncated"',
    why: 'the classifier needs enough substantive marker words; the gate has no such count',
    gate: 'substantive',
    classifier: 'thin',
    record: laneRecord('k-thin', 'succeeded', { output: summaryless(gate2648Output({ truncatedWording: 'for a cut-off body' })) }),
  },
  {
    name: 'classifier-only handler-artifact pattern in a bridge-written field',
    why: 'the classifier list also has missing_evidence, which the gate pattern does not',
    gate: 'substantive',
    classifier: 'handler_artifact_failure',
    record: laneRecord('k-missing-evidence', 'succeeded', { output: cleanOutput({ completion: PARSED }), error: { code: 'missing_evidence' } }),
  },
  {
    name: 'gate-only evidence-contract wording in a bridge-written field',
    why: 'the gate pattern also matches "PR/Done/Block evidence" without "without"',
    gate: 'evidence_contract_failure',
    classifier: 'substantive',
    record: laneRecord('k-pr-done-block', 'succeeded', {
      output: cleanOutput({ completion: PARSED }),
      error: { message: 'runner reported missing PR/Done/Block evidence' },
    }),
  },
];

test('#2651 parity: the classifier and the finalizer gate classify bridge failures the same way', () => {
  for (const [name, gateClass, record] of PARITY_CASES) {
    const gate = classifyLaneEvidence(structuredClone(record));
    const item = classifyEvidenceRecord(structuredClone(record));
    assert.equal(gate.evidenceClass, gateClass, `gate: ${name}`);
    assert.equal(item.classification, GATE_TO_CLASSIFIER[gateClass], `classifier: ${name}`);
    assert.equal(item.countsAsWorkerOpinion, gate.countsTowardQuorum, `counts: ${name}`);
  }
});

test('#2651: every task-message sample phrase is one of the classifier patterns', () => {
  for (const [phrase, family] of TASK_MESSAGE_PHRASES) {
    assert.equal(classifyEvidenceText(phrase).classification, family, phrase);
  }
});

test('#2651 known differences: pinned, not silently excluded', () => {
  for (const { name, gate: gateClass, classifier, record } of KNOWN_DIFFERENCES) {
    assert.equal(classifyLaneEvidence(structuredClone(record)).evidenceClass, gateClass, `gate: ${name}`);
    assert.equal(classifyEvidenceRecord(structuredClone(record)).classification, classifier, `classifier: ${name}`);
  }
});

test('#2651: records without lane fields keep the full-text bridge failure scan', () => {
  const cases = [
    ['analysis_bridge_invalid_json', { workerId: 'workergamma', body: 'openclaw_analysis_failed: Hermes analysis bridge response did not contain valid JSON' }],
    ['analysis_bridge_invalid_json', { workerId: 'workergamma', analysis: 'Claude output candidate was not valid JSON' }],
    ['analysis_bridge_invalid_json', { workerId: 'workergamma', status: 'failed', result: 'Hermes response JSON must be an object' }],
    ['handler_artifact_failure', { workerId: 'workergamma', summary: 'docker_runner_failed: GitHub patch task completed without PR/Done/Block evidence.' }],
    ['handler_artifact_failure', { workerId: 'workergamma', status: 'failed', result: { summary: 'handler stopped: missing_evidence' } }],
    ['analysis_bridge_invalid_json', { workerId: 'workergamma', intent: '', message: '', body: 'Hermes response JSON must be an object' }],
  ];
  for (const [expected, record] of cases) {
    const item = classifyEvidenceRecord(record);
    assert.equal(item.classification, expected, JSON.stringify(record));
    assert.equal(item.countsAsWorkerOpinion, false);
  }
});

test('#2651: --text input has no record fields to drop and is still scanned whole', () => {
  const text = 'Recommendation: keep the regex. Risk: the bridge said the candidate was not valid JSON. Evidence ref: test and CI logs.';
  assert.equal(classifyEvidenceText(text).classification, 'analysis_bridge_invalid_json');
  const result = spawnSync(process.execPath, [script, '--text', text], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).classifications[0].classification, 'analysis_bridge_invalid_json');
});
