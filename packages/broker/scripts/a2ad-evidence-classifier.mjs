#!/usr/bin/env node
/**
 * Classify A2A/A2AD worker evidence before broker finalization.
 *
 * This is intentionally conservative: wrapper/plumbing outputs and source-root
 * bridge failures are not substantive worker opinions. Finalizers can still
 * report them as evidence, but must not count them as design/code review votes.
 *
 * Safety: local/offline JSON/text classifier only. No broker writes, no provider
 * sends, no GitHub mutation, no live network calls.
 */
import { readFileSync } from 'node:fs';
import {
  BRIDGE_INVALID_JSON_PATTERN,
  EVIDENCE_CONTRACT_PATTERN,
  bridgeFailureTexts,
  isCompactAnswerWithoutEvidence,
} from '../../../scripts/a2ad-finalizer-gate.mjs';
import { encodeMarkdownCell } from './lib/markdown-cell.mjs';

const SOURCE_BLOCKED_PATTERNS = [
  /analysis bridge blocked/i,
  /source root (?:unavailable|missing|not found)/i,
  /repo(?:sitory)? root (?:unavailable|missing|not found)/i,
  /A2A_ANALYSIS_REPO_MAP_JSON/i,
  /no mapped repo(?:sitory)?/i,
  /missing mapped repo(?:sitory)?/i,
  /unable to read source/i,
  /source bundle .*failed/i,
  /Hermes exited with null/i,
  /handler_exit_nonzero/i,
  /source_blocked/i,
  /GitHub PR source unavailable/i,
  /PR diff .*unavailable/i,
  /gh pr (?:diff|view) failed/i,
  /pull request source .*unavailable/i,
];

const HARD_DEGRADED_PATTERNS = [
  /^\s*(?:echo handled task|echo fallback handled task)\b/i,
];

const WRAPPER_ONLY_PATTERNS = [
  /^\s*analysis-only completed\s*$/i,
  /^\s*analysis bridge done\s*$/i,
  /Hermes reference worker completed local dry-run evidence/i,
  /local dry-run evidence/i,
  /wrapper-only/i,
  /structured wrapper/i,
  /plumbing evidence/i,
  /echo handled task/i,
  /no substantive findings/i,
];

const READ_ONLY_VALIDATION_CHANGED_REPO_PATTERNS = [
  /read_only_validation_changed_repo/i,
  /read[- ]only .*repo(?:sitory)? .*changed/i,
  /read[- ]only .*github-verify .*write/i,
];

const ANALYSIS_BRIDGE_INVALID_JSON_PATTERNS = [
  /openclaw_analysis_failed/i,
  // Structured bridge failure contract (#1725): the emitted code itself
  // classifies without nested stdout parsing.
  /analysis_bridge_invalid_json/i,
  /Hermes analysis bridge response did not contain valid JSON/i,
  /invalid Hermes analysis JSON schema/i,
  /Hermes response JSON must be an object/i,
  /JSON must be an object/i,
  /candidate was not valid JSON/i,
  /not valid JSON/i,
];

const PROVIDER_OR_MODEL_FAILURE_PATTERNS = [
  /provider_or_model_failure/i,
  /provider\s+failure/i,
  /model\s+failure/i,
  /model\s+(?:does not exist|is not supported|does not have access)/i,
  /provider\s+does not have access/i,
];

const SOURCE_PROJECTION_DETAIL_PATTERNS = [
  ['source_projection_manifest_missing', /manifest\s+(?:missing|lacked)|sourceBundle\.files\[\]|files\s+array\s+missing/i],
  ['source_projection_payload_dropped', /payload\s+(?:dropped|lost)\s+files|bridge\s+dropped\s+files|worker\s+saw\s+0\s+files|0\s+files/i],
  ['source_projection_prompt_budget_truncated', /prompt\s+budget|token\s+budget|truncat(?:ed|ion)|too\s+large|exceed(?:ed|s)/i],
  ['source_projection_worker_insufficient', /worker\s+(?:reported|classified).*insufficient|source\s+(?:insufficient|unusable)|missing\s+source\s+evidence/i],
];

const HANDLER_ARTIFACT_FAILURE_PATTERNS = [
  /handler_artifact_failure/i,
  /docker_runner_failed/i,
  /without PR\/Done\/Block evidence/i,
  /canonical evidence is available/i,
  /missing_evidence/i,
];

const SUBSTANTIVE_MARKERS = [
  /recommendation/i,
  /GO|NO-GO|NO_GO|GO_CANDIDATE/i,
  /risk/i,
  /blocker/i,
  /evidence ref/i,
  /source evidence/i,
  /diff/i,
  /CI/i,
  /rollback/i,
  /acceptance/i,
  /trade[- ]?off/i,
  /implementation/i,
  /schema/i,
  /test/i,
];

function asText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function collectText(value, acc = []) {
  if (value == null) return acc;
  if (typeof value === 'string') {
    acc.push(value);
    return acc;
  }
  if (typeof value !== 'object') {
    acc.push(String(value));
    return acc;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, acc);
    return acc;
  }
  for (const [key, item] of Object.entries(value)) {
    if (/secret|token|authorization|password/i.test(key)) continue;
    collectText(item, acc);
  }
  return acc;
}

function classifyHardDegradedText(text) {
  const normalized = asText(text).trim();
  return HARD_DEGRADED_PATTERNS.filter((pattern) => pattern.test(normalized)).map((pattern) => pattern.source);
}

function matchPatternSources(patterns, text) {
  return patterns.filter((pattern) => pattern.test(text)).map((pattern) => pattern.source);
}

function nonSubstantiveClassification(classification, blocker, reasons) {
  return {
    classification,
    substantive: false,
    countsAsWorkerOpinion: false,
    blockers: [blocker],
    reasons,
  };
}

// #2651: for a lane-shaped record `bridge` holds the finalizer gate's
// bridge-failure texts. This classifier's lists read only error and the
// bridge-written output fields; the task intent/message is matched only
// against the gate's own pattern, with the gate's completion-marker
// exemption, so a task message quoting a classifier-only pattern cannot flag
// a lane the gate counts. Without `bridge` (plain text, records with no lane
// fields) the lists read the whole text as before.
function bridgeFamilyReasons(patterns, normalized, bridge, gatePattern, taskTextKey) {
  if (!bridge) return matchPatternSources(patterns, normalized);
  const reasons = matchPatternSources(patterns, bridge.bridgeFieldText);
  if (!reasons.length && gatePattern.test(bridge[taskTextKey])) reasons.push(`task text: ${gatePattern.source}`);
  return reasons;
}

function classifyEvidenceContractFailure(text, bridge = null) {
  const normalized = asText(text).trim();
  const invalidJson = bridgeFamilyReasons(
    ANALYSIS_BRIDGE_INVALID_JSON_PATTERNS, normalized, bridge, BRIDGE_INVALID_JSON_PATTERN, 'invalidJsonTaskText');
  if (invalidJson.length) {
    return nonSubstantiveClassification(
      'analysis_bridge_invalid_json',
      'analysis bridge failed to project strict JSON evidence; report as transport/contract blocker, not worker opinion',
      invalidJson,
    );
  }

  const providerOrModelFailure = matchPatternSources(PROVIDER_OR_MODEL_FAILURE_PATTERNS, normalized);
  if (providerOrModelFailure.length) {
    return nonSubstantiveClassification(
      'provider_or_model_failure',
      'provider/model failure is reportable infrastructure evidence, not substantive worker opinion',
      providerOrModelFailure,
    );
  }

  for (const [classification, pattern] of SOURCE_PROJECTION_DETAIL_PATTERNS) {
    if (pattern.test(normalized)) {
      return nonSubstantiveClassification(
        classification,
        'source projection/source bundle evidence is reportable but not substantive worker opinion',
        [pattern.source],
      );
    }
  }

  const readOnlyRepoMutation = matchPatternSources(READ_ONLY_VALIDATION_CHANGED_REPO_PATTERNS, normalized);
  if (readOnlyRepoMutation.length) {
    return nonSubstantiveClassification(
      'read_only_validation_changed_repo',
      'read-only evidence contract was violated by repository mutation; report as blocker, not worker opinion',
      readOnlyRepoMutation,
    );
  }

  const handlerArtifactFailure = bridgeFamilyReasons(
    HANDLER_ARTIFACT_FAILURE_PATTERNS, normalized, bridge, EVIDENCE_CONTRACT_PATTERN, 'taskText');
  if (handlerArtifactFailure.length) {
    return nonSubstantiveClassification(
      'handler_artifact_failure',
      'handler/runner failed before canonical evidence was available; report as blocker, not worker opinion',
      handlerArtifactFailure,
    );
  }
  return null;
}

function hasGithubCommentLedger(value) {
  if (value == null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((item) => hasGithubCommentLedger(item));
  const ledger = value.commentLedger;
  if (ledger && typeof ledger === 'object') {
    const entries = Array.isArray(ledger.entries) ? ledger.entries : [];
    if (entries.length || /evidence ledger entries/i.test(asText(ledger.disclaimer))) return true;
  }
  return Object.values(value).some((item) => hasGithubCommentLedger(item));
}

export function classifyEvidenceText(text, bridge = null) {
  const normalized = asText(text).trim();
  if (!normalized) {
    return {
      classification: 'empty',
      substantive: false,
      countsAsWorkerOpinion: false,
      blockers: ['empty worker output'],
      reasons: ['no output text'],
    };
  }

  const contractFailure = classifyEvidenceContractFailure(normalized, bridge);
  if (contractFailure) {
    return contractFailure;
  }

  const sourceBlocked = SOURCE_BLOCKED_PATTERNS.filter((pattern) => pattern.test(normalized)).map((pattern) => pattern.source);
  if (sourceBlocked.length) {
    return {
      classification: 'source_blocked',
      substantive: false,
      countsAsWorkerOpinion: false,
      blockers: ['source mapping/analysis bridge failure must be resolved or supplemented before finalizer counts worker opinion'],
      reasons: sourceBlocked,
    };
  }

  const hardDegraded = classifyHardDegradedText(normalized);
  if (hardDegraded.length) {
    return {
      classification: 'wrapper_only',
      substantive: false,
      countsAsWorkerOpinion: false,
      blockers: ['wrapper/plumbing output must not be counted as substantive worker reasoning'],
      reasons: hardDegraded,
    };
  }

  const wrapperOnly = WRAPPER_ONLY_PATTERNS.filter((pattern) => pattern.test(normalized)).map((pattern) => pattern.source);
  const markers = SUBSTANTIVE_MARKERS.filter((pattern) => pattern.test(normalized)).map((pattern) => pattern.source);
  const wordCount = normalized.split(/\s+/).filter(Boolean).length;

  if (wrapperOnly.length && markers.length < 2) {
    return {
      classification: 'wrapper_only',
      substantive: false,
      countsAsWorkerOpinion: false,
      blockers: ['wrapper/plumbing output must not be counted as substantive worker reasoning'],
      reasons: wrapperOnly,
    };
  }

  if (wordCount < 30 && markers.length < 4) {
    return {
      classification: 'thin',
      substantive: false,
      countsAsWorkerOpinion: false,
      blockers: ['worker output is too thin to count as substantive A2AD evidence'],
      reasons: [`wordCount=${wordCount}`, `markerCount=${markers.length}`],
    };
  }

  if (markers.length < 2) {
    return {
      classification: 'thin',
      substantive: false,
      countsAsWorkerOpinion: false,
      blockers: ['worker output is too thin to count as substantive A2AD evidence'],
      reasons: [`wordCount=${wordCount}`, `markerCount=${markers.length}`],
    };
  }

  return {
    classification: 'substantive',
    substantive: true,
    countsAsWorkerOpinion: true,
    blockers: [],
    reasons: markers,
  };
}

function hasEmptySubstantiveOutput(output) {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return false;
  const analysisStatus = String(output.analysisStatus ?? output.status ?? '').trim().toLowerCase();
  if (analysisStatus !== 'done') return false;
  const arrayFields = ['findings', 'risks', 'recommendations', 'evidenceRefs', 'blockerFindings', 'nonBlockingFindings'];
  const allArraysEmpty = arrayFields.every((key) => !Array.isArray(output[key]) || output[key].length === 0);
  const summary = String(output.analysisSummary ?? output.summary ?? '').trim().toLowerCase();
  return allArraysEmpty && (!summary || summary === 'analysis complete' || summary === 'analysis-only completed');
}

function hasExplicitAnalysisRecovery(record) {
  const output = record?.result?.output ?? record?.output;
  if (!output || typeof output !== 'object' || Array.isArray(output)) return false;

  const status = asText(output.analysisStatus ?? output.status).toLowerCase().trim();
  const summary = asText(output.analysisSummary ?? output.summary).trim();
  if (!summary) return false;

  if (output.recoverySource) return true;
  if (output.analysisKind) return true;
  if (!['done', 'blocked', 'source_blocked', 'block'].includes(status)) return false;

  const arrays = [output.findings, output.risks, output.recommendations, output.evidenceRefs];
  return arrays.some((arr) => Array.isArray(arr) && arr.some((item) => typeof item === 'string' && item.trim()));
}

// #2393 completion marker: output.completion on bridge success,
// error.details.completion (marked=false) on handler-recorded bridge failure —
// nested under error.details.nestedError once the worker wraps the nonzero
// handler exit. A worker-level handler_timeout is unmarked by definition.
// No marker = pre-#2393 'legacy' record, classified exactly as before.
export function recordCompletion(record) {
  const output = record?.output ?? record?.result?.output;
  const error = record?.error ?? record?.result?.error;
  const marker = [output?.completion, error?.details?.completion, error?.details?.nestedError?.details?.completion]
    .find((value) => value && typeof value === 'object' && !Array.isArray(value) && typeof value.marked === 'boolean');
  if (!marker && error?.code === 'handler_timeout') return { state: 'unmarked', reason: 'handler_timeout' };
  if (!marker) return { state: 'legacy', reason: '' };
  return { state: marker.marked ? 'marked' : 'unmarked', reason: asText(marker.reason).trim().slice(0, 64) };
}

// A record carrying none of the fields the finalizer gate reads (only
// top-level body/summary/analysis, or a result without output/error; empty
// strings do not count) is not a lane record; it keeps the full-text bridge
// failure scan (#2651).
function isLaneShaped(record) {
  if (!record || typeof record !== 'object') return false;
  return [record.output, record.result?.output, record.error, record.result?.error, record.intent, record.message]
    .some((value) => value != null && value !== '');
}

export function classifyEvidenceRecord(record, index = 0) {
  const base = classifyEvidenceRecordBase(record, index);
  const completion = recordCompletion(record);
  if (completion.state === 'unmarked' && base.countsAsWorkerOpinion) {
    // Output exists but the lane did not complete (e.g. analysis blocked):
    // reported, rerun candidate, never a worker opinion and never a 0 score.
    return {
      workerId: base.workerId,
      taskId: base.taskId,
      ...nonSubstantiveClassification(
        'unmarked_completion',
        'completion.marked=false: output exists but the lane did not complete; report separately and rerun, do not count as worker opinion',
        [`completion.reason=${completion.reason || 'unspecified'}`],
      ),
      underlyingClassification: base.classification,
      completion: completion.state,
    };
  }
  return { ...base, completion: completion.state };
}

function classifyEvidenceRecordBase(record, index = 0) {
  const workerId = record?.workerId ?? record?.assignedWorkerId ?? record?.worker?.id ?? record?.worker ?? record?.task?.assignedWorkerId ?? `record-${index + 1}`;
  const taskId = record?.taskId ?? record?.id ?? record?.task?.id ?? null;
  const structuredOutput = record?.output ?? record?.result?.output ?? record?.result;
  const status = String(record?.status ?? '').trim().toLowerCase();
  if ((status === 'succeeded' || status === 'completed') && hasEmptySubstantiveOutput(structuredOutput)) {
    return {
      workerId,
      taskId,
      ...nonSubstantiveClassification(
        'empty_substantive_output',
        'analysisStatus=done with empty findings/recommendations/evidenceRefs is not substantive worker evidence',
        ['empty analysis evidence arrays'],
      ),
    };
  }
  if ((status === 'succeeded' || status === 'completed') && isCompactAnswerWithoutEvidence(structuredOutput)) {
    return {
      workerId,
      taskId,
      ...nonSubstantiveClassification(
        'empty_substantive_output',
        'compact answer cites no evidenceRefs',
        ['compact answer without evidenceRefs'],
      ),
    };
  }
  const directOutputReasons = classifyHardDegradedText(record?.output ?? record?.result?.output ?? record?.result?.summary);
  if (directOutputReasons.length) {
    return {
      workerId,
      taskId,
      classification: 'wrapper_only',
      substantive: false,
      countsAsWorkerOpinion: false,
      blockers: ['wrapper/plumbing output must not be counted as substantive worker reasoning'],
      reasons: directOutputReasons,
    };
  }
  if (hasExplicitAnalysisRecovery(record)) {
    const output = record?.result?.output ?? record?.output ?? {};
    const recoveryHints = [];
    if (output.recoverySource) recoveryHints.push(`recoverySource=${asText(output.recoverySource)}`);
    if (output.analysisKind) recoveryHints.push(`analysisKind=${asText(output.analysisKind)}`);
    return {
      workerId,
      taskId,
      classification: 'substantive',
      substantive: true,
      countsAsWorkerOpinion: true,
      blockers: [],
      reasons: recoveryHints.length
        ? ['explicit analysis object recovered', ...recoveryHints]
        : ['explicit analysis object recovered'],
    };
  }

  const text = collectText({
    status: record?.status,
    result: record?.result,
    output: record?.output,
    body: record?.body,
    summary: record?.summary,
    analysis: record?.analysis,
    error: record?.error,
  }).join('\n');
  // #2651: for a lane-shaped record the invalid-JSON and handler-artifact
  // families read the finalizer gate's bridge-failure texts (#2648) so the
  // round closeout report and the gate agree on a lane: model-written output
  // fields and result.summary (it embeds the model summary) are not read.
  const bridge = isLaneShaped(record) ? bridgeFailureTexts(record) : null;

  const contractFailure = classifyEvidenceContractFailure(text, bridge);
  if (contractFailure) {
    return {
      workerId,
      taskId,
      ...contractFailure,
    };
  }

  const ledgerMarkers = SUBSTANTIVE_MARKERS.filter((pattern) => pattern.test(text));
  if (hasGithubCommentLedger(record) && ledgerMarkers.length < 2) {
    return {
      workerId,
      taskId,
      ...nonSubstantiveClassification(
        'runner_ledger_only',
        'runner/GitHub comment ledger is reportable evidence but does not contain substantive worker findings',
        ['github comment ledger without substantive findings'],
      ),
    };
  }

  const classification = classifyEvidenceText(text, bridge);
  return {
    workerId,
    taskId,
    ...classification,
  };
}

export function classifyEvidenceBundle(input) {
  const records = Array.isArray(input)
    ? input
    : Array.isArray(input?.results)
      ? input.results
      : Array.isArray(input?.tasks)
        ? input.tasks
        : Array.isArray(input?.items)
          ? input.items
          : [input];
  const classifications = records.map((record, index) => classifyEvidenceRecord(record, index));
  const counts = classifications.reduce((acc, item) => {
    acc[item.classification] = (acc[item.classification] ?? 0) + 1;
    return acc;
  }, { substantive: 0 });
  const finalizerBlockers = classifications
    .filter((item) => !item.countsAsWorkerOpinion)
    .flatMap((item) => item.blockers.map((blocker) => `${item.workerId}: ${blocker}`));
  // #2393: unmarked records sit in their own column and leave the scored
  // denominator; tasks whose every record is unmarked are redispatch
  // candidates (execution stays behind the normal approval gate).
  const completion = { marked: 0, unmarked: 0, legacy: 0 };
  const taskStates = new Map();
  for (const item of classifications) {
    completion[item.completion] += 1;
    if (!item.taskId) continue;
    const states = taskStates.get(item.taskId) ?? new Set();
    states.add(item.completion);
    taskStates.set(item.taskId, states);
  }
  const redispatchCandidates = [...taskStates.entries()]
    .filter(([, states]) => states.size === 1 && states.has('unmarked'))
    .map(([taskId]) => taskId);
  return {
    ok: counts.substantive > 0,
    counts,
    classifications,
    finalizerBlockers,
    completion: {
      ...completion,
      scoredDenominator: classifications.length - completion.unmarked,
      redispatchCandidates,
    },
  };
}

function parseArgs(argv) {
  const options = { requireSubstantive: false, minSubstantive: 1, input: null, text: null, markdown: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--input') options.input = argv[++i];
    else if (arg === '--text') options.text = argv[++i];
    else if (arg === '--markdown') options.markdown = true;
    else if (arg === '--require-substantive') options.requireSubstantive = true;
    else if (arg === '--min-substantive') options.minSubstantive = Number(argv[++i]);
    else if (arg === '--help' || arg === '-h') options.help = true;
  }
  return options;
}

function markdownCell(value) {
  return encodeMarkdownCell(value).trim() || '—';
}

export function renderMarkdownReport(report) {
  const lines = [
    '| worker | classification | counts | blocker |',
    '| --- | --- | --- | --- |',
  ];
  for (const item of report.classifications) {
    lines.push(`| ${markdownCell(item.workerId)} | ${markdownCell(item.classification)} | ${item.countsAsWorkerOpinion ? 'yes' : 'no'} | ${markdownCell(item.blockers?.[0] ?? '')} |`);
  }
  lines.push('');
  lines.push(`substantive=${report.counts.substantive ?? 0}; finalizerBlockers=${report.finalizerBlockers.length}`);
  if (report.completion?.unmarked) {
    lines.push(`unmarked=${report.completion.unmarked} (excluded from scoredDenominator=${report.completion.scoredDenominator}); redispatchCandidates=${report.completion.redispatchCandidates.join(',') || 'none'}`);
  }
  return `${lines.join('\n')}\n`;
}

function usage() {
  return `Usage: node scripts/a2ad-evidence-classifier.mjs --input results.json [--require-substantive] [--min-substantive N] [--markdown]\n       node scripts/a2ad-evidence-classifier.mjs --text "worker output" --require-substantive\n\nClassifies A2A/A2AD worker evidence as substantive, source_blocked, wrapper_only, read_only_validation_changed_repo, handler_artifact_failure, runner_ledger_only, thin, or empty.\nsource_blocked/wrapper_only/read_only_validation_changed_repo/handler_artifact_failure/runner_ledger_only/thin/empty evidence is reportable but must not be counted as a worker opinion.\n`;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || (!options.input && !options.text)) {
    console.log(usage());
    process.exit(options.help ? 0 : 1);
  }
  const raw = options.text ?? readFileSync(options.input, 'utf8');
  const parsed = options.text ? { output: raw } : JSON.parse(raw);
  const report = classifyEvidenceBundle(parsed);
  console.log(options.markdown ? renderMarkdownReport(report) : JSON.stringify(report, null, 2));
  if (options.requireSubstantive && (report.counts.substantive ?? 0) < options.minSubstantive) {
    console.error(`a2ad evidence classifier blocked finalization: substantive=${report.counts.substantive ?? 0}, required=${options.minSubstantive}`);
    process.exit(2);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(`a2ad evidence classifier failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
