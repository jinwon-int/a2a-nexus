#!/usr/bin/env node
/**
 * A2AD finalizer gate — fail-closed GitHub publication guard.
 *
 * A GitHub-visible finalizer review/comment must never look like an A2AD
 * consensus result unless the A2A worker quorum is actually satisfied. This
 * gate evaluates the round's lane task records (offline, from an operator JSON
 * dump) and decides whether a draft body may be published as FINAL.
 *
 * Verdict:
 *   FINAL    quorum satisfied: succeeded >= quorum AND (when parentRoundTotal
 *            is known) every expected lane is terminal, AND the draft cites at
 *            least one evidence id (task id of a succeeded lane).
 *   BLOCKED  anything else — pending lanes always block finality; failed/
 *            timeout lanes never count toward quorum but are always enumerated.
 *
 * Publication contract: this gate NEVER posts to GitHub. It only gates.
 *   - exit 0 + verdict FINAL    → caller may publish the draft as-is.
 *   - exit 1 + verdict BLOCKED  → caller must NOT publish a consensus result.
 *   - --allow-preliminary       → exit 0, but the draft is REWRITTEN with a loud
 *                                 PRELIMINARY banner so it cannot masquerade as
 *                                 an A2AD consensus result.
 *
 * Safety: read-only. No GitHub posting, no live broker access, no deploy, no
 * restart, no provider send, no DB mutation, no secret movement.
 */

import fs from 'node:fs';
import { parseArgs } from 'node:util';
import {
  evaluateReviewLineageFinalizerEvidence,
  readReviewLineageFinalizerEvidence,
} from './lib/review-lineage-finalizer-evidence.mjs';
import { computeWorkerOutputDiversity, renderDiversityLine } from './lib/worker-output-diversity.mjs';

// ─── Lane status taxonomy ───────────────────────────────────────────────────

// Statuses that count as a satisfied lane (evidence toward quorum).
const SUCCEEDED_STATUSES = new Set(['succeeded']);
// Statuses that are terminal but never count toward quorum.
const FAILED_STATUSES = new Set(['failed', 'canceled', 'blocked', 'timeout']);
// Non-terminal statuses — their presence always blocks finality.
const PENDING_STATUSES = new Set(['queued', 'approval_pending', 'claimed', 'running']);

// Closed evidence-class taxonomy used by the finalizer and by the report-only
// lane reliability ledger (#1299). Keep this list synchronized with
// classifyLaneEvidence returns; downstream ledgers fail closed on unknown keys.
export const EVIDENCE_CLASSES = [
  'substantive',
  'readiness_only',
  'generic_ack',
  'wrapper_only',
  'empty_substantive_output',
  'source_projection_manifest_missing',
  'source_projection_payload_dropped',
  'source_projection_prompt_budget_truncated',
  'source_projection_worker_insufficient',
  'source_projection_blocked',
  'provider_or_model_failure',
  'analysis_blocked',
  'analysis_bridge_invalid_json',
  'evidence_contract_failure',
  'nonterminal_claimed_missing_evidence',
  'mobile_limited',
  'superseded_by_supplement',
  'failed',
  'missing_evidence',
];

function classify(status) {
  const s = String(status || '').trim().toLowerCase();
  if (SUCCEEDED_STATUSES.has(s)) return 'succeeded';
  if (FAILED_STATUSES.has(s)) return 'failed';
  if (PENDING_STATUSES.has(s)) return 'pending';
  // Unknown statuses are treated as pending (fail-closed: they block finality).
  return 'pending';
}

// ─── Input parsing ──────────────────────────────────────────────────────────

function readTasks(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`cannot read --tasks file '${file}': ${error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`cannot parse --tasks JSON '${file}': ${error.message}`);
  }
  let items;
  if (Array.isArray(parsed)) items = parsed;
  else if (parsed && Array.isArray(parsed.items)) items = parsed.items;
  else throw new Error(`--tasks file '${file}' must be a JSON array or an object with an 'items' array`);
  for (const [i, item] of items.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`--tasks file '${file}': item ${i} is not a task-record object`);
    }
    if (!hasText(item.id)) {
      throw new Error(`--tasks file '${file}': item ${i} is missing a string 'id'`);
    }
  }
  return items;
}

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function nestedText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(nestedText).join(' ');
  if (typeof value === 'object') return Object.values(value).map(nestedText).join(' ');
  return '';
}

// Lane output fields whose text the model writes (the bridge only normalizes
// them). A parsed lane may quote a bridge failure phrase in a finding, so the
// transport/bridge failure regexes must not read these (#2648).
// lens/headSha are strict-JSON keys the bridge nests under `structured`;
// listed too for records that carry them at the top level.
const MODEL_AUTHORED_OUTPUT_FIELDS = new Set([
  'summary', 'analysisSummary', 'findings', 'risks', 'recommendations', 'evidenceRefs',
  'blockerFindings', 'nonBlockingFindings', 'reviewLineage', 'verdict', 'verdictRaw', 'structured',
  'lens', 'headSha',
]);

// Bridge failure class patterns (#2648), read against bridgeFailureTexts().
// Exported with it for the evidence classifier behind the round closeout
// report, which must flag a task's intent/message only on these (#2651).
const BRIDGE_INVALID_JSON_PATTERN = /openclaw_analysis_failed|analysis_bridge_invalid_json|Hermes analysis bridge response did not contain valid JSON|invalid Hermes analysis JSON schema|Hermes response JSON must be an object|JSON must be an object|candidate was not valid JSON|not valid JSON/i;
const EVIDENCE_CONTRACT_PATTERN = /docker_runner_failed|without\s+PR\/Done\/Block\s+evidence|PR\/Done\/Block evidence/i;

// Text for the transport/bridge failure classes: error and the
// bridge/handler-written output fields, without the model-authored ones, plus
// the task's intent and message unless taskText is false.
function bridgeEvidenceText(lane, output, error, { taskText = true } = {}) {
  const bridgeOutput = output && typeof output === 'object' && !Array.isArray(output)
    ? Object.fromEntries(Object.entries(output).filter(([key]) => !MODEL_AUTHORED_OUTPUT_FIELDS.has(key)))
    : output;
  const task = taskText ? { intent: lane.intent, message: lane.message } : {};
  return nestedText({ ...task, output: bridgeOutput, error });
}

function workerOf(lane) {
  return lane.assignedWorkerId || lane.targetNodeId || lane.target?.id || null;
}

function supplementOf(lane) {
  const payload = lane.payload || {};
  const value = payload.supplementOf || payload.supersedesTaskId || payload.compactSupplementOf;
  return hasText(value) ? String(value).trim() : '';
}

function laneOutput(lane) {
  return lane.output ?? lane.result?.output ?? {};
}

// #2393 completion marker. Bridges stamp output.completion on success; the
// worker handler stamps error.details.completion (marked=false) on every
// bridge failure, which the worker then nests under
// error.details.nestedError when it wraps the nonzero handler exit
// (handler_exit_nonzero). A worker-level handler_timeout killed the handler
// before it could write anything, so it is unmarked by definition. Anything
// else without a marker is a pre-#2393 'legacy' lane, treated as before.
// Needs full task records (`?detail=full` / GET /tasks/:id): list reads drop
// error.details.
function completionMarkers(lane) {
  const output = laneOutput(lane);
  const error = lane.error ?? lane.result?.error ?? {};
  return [output?.completion, error?.details?.completion, error?.details?.nestedError?.details?.completion]
    .filter((value) => value && typeof value === 'object' && typeof value.marked === 'boolean');
}

function laneCompletion(lane) {
  const error = lane.error ?? lane.result?.error ?? {};
  const marker = completionMarkers(lane)[0];
  if (!marker && error?.code === 'handler_timeout') return { state: 'unmarked', reason: 'handler_timeout' };
  if (!marker) return { state: 'legacy', reason: '' };
  return {
    state: marker.marked ? 'marked' : 'unmarked',
    reason: hasText(marker.reason) ? String(marker.reason).trim().slice(0, 64) : '',
  };
}

// #2648: the bridge parsed strict analysis JSON (marked, analysis_json_parsed).
// A record whose markers contradict each other (another stamp says
// marked=false) is not trusted and gets no exemption.
function bridgeParsedAnalysisJson(lane) {
  const completion = laneCompletion(lane);
  return completion.state === 'marked' && completion.reason === 'analysis_json_parsed'
    && completionMarkers(lane).every((marker) => marker.marked);
}

// Texts the bridge failure classes read (#2648): bridgeText for the
// evidence-contract class, invalidJsonText (no task intent/message once the
// bridge parsed strict JSON) for the invalid-JSON class. The parts are
// returned too for the evidence classifier behind the round closeout report
// (#2651): bridgeFieldText (error and bridge-written output fields), taskText
// (intent and message) and invalidJsonTaskText ('' under that exemption).
function bridgeFailureTexts(lane) {
  const output = laneOutput(lane);
  const error = lane.error ?? lane.result?.error ?? {};
  const parsed = bridgeParsedAnalysisJson(lane);
  const bridgeText = bridgeEvidenceText(lane, output, error);
  const bridgeFieldText = bridgeEvidenceText(lane, output, error, { taskText: false });
  const taskText = nestedText({ intent: lane.intent, message: lane.message });
  return {
    bridgeText,
    invalidJsonText: parsed ? bridgeFieldText : bridgeText,
    bridgeFieldText,
    taskText,
    invalidJsonTaskText: parsed ? '' : taskText,
  };
}

function laneRuntime(lane) {
  const output = laneOutput(lane);
  return output.bridgeAdapter || output.harness?.runtime || output.bridgeReportedAdapter || null;
}

function laneModel(lane) {
  const output = laneOutput(lane);
  return output.actualRuntimeModel || output.harness?.model || output.effectiveModel || null;
}

function classifySourceProjectionEvidence(text) {
  if (/manifest\s+(?:missing|lacked)|sourceBundle\.files\[\]|files\s+array\s+missing/i.test(text)) {
    return { evidenceClass: 'source_projection_manifest_missing', reason: 'source bundle manifest was missing files before projection' };
  }
  if (/payload\s+(?:dropped|lost)\s+files|bridge\s+dropped\s+files|worker\s+saw\s+0\s+files|0\s+files/i.test(text)) {
    return { evidenceClass: 'source_projection_payload_dropped', reason: 'source bundle files were present upstream but dropped before worker/model visibility' };
  }
  if (/prompt\s+budget|token\s+budget|truncat(?:ed|ion)|too\s+large|exceed(?:ed|s)/i.test(text)) {
    return { evidenceClass: 'source_projection_prompt_budget_truncated', reason: 'source bundle likely exceeded prompt/model-visible budget and was truncated' };
  }
  if (/worker\s+(?:reported|classified).*insufficient|source\s+(?:insufficient|unusable)|missing\s+source\s+evidence/i.test(text)) {
    return { evidenceClass: 'source_projection_worker_insufficient', reason: 'worker reported source as insufficient even though the lane reached analysis' };
  }
  if (/source\s+projection|sourceBundle\.files|source\s+bundle/i.test(text)) {
    return { evidenceClass: 'source_projection_blocked', reason: 'source projection / source bundle block' };
  }
  return null;
}

function hasEmptySubstantiveOutput(output) {
  const analysisStatus = String(output.analysisStatus ?? output.status ?? '').trim().toLowerCase();
  if (analysisStatus !== 'done') return false;
  const arrayFields = ['findings', 'risks', 'recommendations', 'evidenceRefs', 'blockerFindings', 'nonBlockingFindings'];
  const allArraysEmpty = arrayFields.every((key) => !Array.isArray(output[key]) || output[key].length === 0);
  const summary = String(output.analysisSummary ?? output.summary ?? '').trim().toLowerCase();
  return allArraysEmpty && (!summary || summary === 'analysis complete' || summary === 'analysis-only completed');
}

// #2669: a compact answer keeps no prose to judge, so a pass without a single
// cited reference is an unsupported claim. Default-style lanes are unchanged.
// Shared with packages/broker/scripts/a2ad-evidence-classifier.mjs.
function isCompactAnswerWithoutEvidence(output) {
  if (output?.answerStyle !== 'compact') return false;
  if (String(output.analysisStatus ?? output.status ?? '').trim().toLowerCase() !== 'done') return false;
  const refs = Array.isArray(output.evidenceRefs) ? output.evidenceRefs : [];
  return !refs.some((ref) => hasText(nestedText(ref)));
}

function lowerEvidenceStrings(output) {
  return [
    output.analysisSummary,
    output.summary,
    ...(Array.isArray(output.findings) ? output.findings : []),
    ...(Array.isArray(output.risks) ? output.risks : []),
    ...(Array.isArray(output.recommendations) ? output.recommendations : []),
  ].map((value) => nestedText(value).trim().toLowerCase()).filter(Boolean);
}

function classifyExplicitEvidenceClass(output) {
  const explicit = String(output.evidenceClass ?? '').trim().toLowerCase();
  if (explicit === 'readiness_only') {
    return {
      evidenceClass: 'readiness_only',
      countsTowardQuorum: false,
      reason: 'worker explicitly classified the lane as readiness-only evidence',
    };
  }
  if (explicit === 'generic_ack') {
    return {
      evidenceClass: 'generic_ack',
      countsTowardQuorum: false,
      reason: 'worker explicitly classified the lane as a generic acknowledgement',
    };
  }
  if (explicit === 'wrapper_only') {
    return {
      evidenceClass: 'wrapper_only',
      countsTowardQuorum: false,
      reason: 'worker explicitly classified the lane as wrapper-only evidence',
    };
  }
  return null;
}

// Signal regexes used to separate readiness boilerplate from task-specific
// opinion evidence (#1230, #2157). The substantive list is English-shaped by
// nature, so under #2157 it is only trusted as an anchor inside a substantive
// opinion item (see classifyReadinessOrGenericDoneOutput) — never as a
// summary-level escape hatch, and never as the only acceptance path.
const SUBSTANTIVE_SIGNALS = /\b(false[- ]?negative|false[- ]?positive|misclassif|substring|auto[- ]?read|edge\s+case|regression\s+test|bug|defect|vulnerab|race|deadlock|root\s+cause|fix|patch|security|permission|rollback|data\s+loss)\b/i;
const SUBSTANTIVE_SIGNALS_GLOBAL = /\b(false[- ]?negative|false[- ]?positive|misclassif|substring|auto[- ]?read|edge\s+case|regression\s+test|bug|defect|vulnerab|race|deadlock|root\s+cause|fix|patch|security|permission|rollback|data\s+loss)\b/gi;
const READINESS_SIGNALS = /\b(source[- ]?only|no[- ]?live|readiness|source\s+files?\s+readable|sourceprojection\s+quality|within\s+budget|local\s+bridge\s+verified|bridge\s+verified|boundary\s+confirmed|runid|health\s+lane|deterministic\s+local\s+bridge)\b/i;
const GENERIC_ACK_SIGNALS = /^\s*(analysis\s+bridge\s+done|analysis\s+done|analysis\s+complete|task\s+accepted|accepted|done)\s*$/i;
// A keyword mention only anchors substance when the item carries more than the
// keywords themselves; bare keyword stuffing never anchors (#2157).
const MIN_OPINION_SUBSTANCE_CHARS = 4;

function opinionSubstance(item) {
  // Strip every substantive-signal keyword, then every non-letter/non-digit
  // (Unicode-aware, so CJK text keeps its substance). What remains is the
  // item's substance beyond the keywords.
  return nestedText(item)
    .replace(SUBSTANTIVE_SIGNALS_GLOBAL, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .length;
}

function isSourceAnchoredEvidenceRef(value) {
  // Path-like anchors only: a directory segment plus a file suffix, optionally
  // with a line number (e.g. 'runtime/app-src/session_worker.py:112'). Bare
  // task ids, run ids, tickets, and prose never qualify (#2157).
  const ref = nestedText(value).trim();
  return ref.includes('/') && /\.[a-z0-9]{1,8}(?::\d+)?$/.test(ref.toLowerCase());
}

function classifyReadinessOrGenericDoneOutput(output) {
  const analysisStatus = String(output.analysisStatus ?? output.status ?? '').trim().toLowerCase();
  if (analysisStatus !== 'done') return null;

  const evidenceStrings = lowerEvidenceStrings(output);
  if (evidenceStrings.length === 0) return null;
  const risks = Array.isArray(output.risks) ? output.risks.filter((item) => hasText(nestedText(item))) : [];
  const recommendations = Array.isArray(output.recommendations) ? output.recommendations.filter((item) => hasText(nestedText(item))) : [];
  const findings = Array.isArray(output.findings) ? output.findings.filter((item) => hasText(nestedText(item))) : [];
  const opinionItems = [...findings, ...risks, ...recommendations].map((item) => nestedText(item).trim());

  // #2157 (evidence-sensitive, language-neutral classification):
  // A substantive keyword is only trusted when it anchors an opinion item
  // (finding/risk/recommendation) that is itself readiness boilerplate-free
  // and carries substance beyond the keywords. Summary-level keywords and
  // bare keyword items never anchor: appending one English keyword to
  // readiness filler used to flip its evidence class.
  const anchoredSubstantive = opinionItems.some((item) =>
    !READINESS_SIGNALS.test(item)
    && SUBSTANTIVE_SIGNALS.test(item)
    && opinionSubstance(item) >= MIN_OPINION_SUBSTANCE_CHARS);
  if (anchoredSubstantive) return null;

  const genericSummary = GENERIC_ACK_SIGNALS.test(String(output.analysisSummary ?? output.summary ?? '').trim());
  const onlyGenericFindings = findings.every((item) => /\b(task\s+accepted|accepted|done|runid)\b/i.test(nestedText(item)));
  if (genericSummary && risks.length === 0 && recommendations.length === 0 && onlyGenericFindings) {
    return {
      evidenceClass: 'generic_ack',
      countsTowardQuorum: false,
      reason: 'analysisStatus=done only acknowledged task/bridge completion without task-specific findings',
    };
  }

  const readinessCount = evidenceStrings.filter((item) => READINESS_SIGNALS.test(item)).length;
  const hasReadinessProjection = String(output.sourceProjection?.quality ?? '').trim().toLowerCase() === 'complete';
  if (readinessCount >= 2 || (hasReadinessProjection && readinessCount >= 1)) {
    // #2157: readiness-dominated output may still carry genuine task-specific
    // analysis written in another language, which English keyword heuristics
    // can never see. Escape readiness_only only when the lane BOTH cites
    // path-like reviewed-source evidence AND carries a substantive
    // non-readiness opinion item. Nonempty arrays, long/repeated filler,
    // self-declared classes, and evidenceRefs alone (task/run ids) never
    // upgrade readiness filler.
    const hasSourceAnchoredRefs = Array.isArray(output.evidenceRefs)
      && output.evidenceRefs.some((value) => isSourceAnchoredEvidenceRef(value));
    const hasTaskOpinionInAnyLanguage = opinionItems.some((item) =>
      !READINESS_SIGNALS.test(item) && opinionSubstance(item) >= MIN_OPINION_SUBSTANCE_CHARS);
    if (hasSourceAnchoredRefs && hasTaskOpinionInAnyLanguage) return null;
    return {
      evidenceClass: 'readiness_only',
      countsTowardQuorum: false,
      reason: 'analysisStatus=done reported only readiness/source-only/no-live evidence, not task-specific findings',
    };
  }

  return null;
}

function normalizedSignal(value) {
  return String(value ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function hasProviderOrModelFailureSignal(lane, output, error) {
  const details = error && typeof error === 'object' ? error.details ?? {} : {};
  const nestedError = details && typeof details === 'object' ? details.error ?? {} : {};
  const nestedDetails = nestedError && typeof nestedError === 'object' ? nestedError.details ?? {} : {};
  const signals = [
    output.analysisStatus,
    output.status,
    output.evidenceClass,
    output.bridgeStatus,
    output.providerStatus,
    output.modelStatus,
    lane.bridgeStatus,
    lane.providerStatus,
    lane.modelStatus,
    error.code,
    error.kind,
    error.status,
    details.code,
    details.kind,
    details.status,
    details.bridgeStatus,
    nestedError.code,
    nestedError.kind,
    nestedError.status,
    nestedDetails.code,
    nestedDetails.kind,
    nestedDetails.status,
    nestedDetails.bridgeStatus,
  ].map(normalizedSignal).filter(Boolean);
  return signals.some((signal) => signal === 'provider_or_model_failure' || signal === 'provider_failure' || signal === 'model_failure');
}

function wrapperOnlyReason(output, lane) {
  const summaryText = nestedText({
    summary: output.summary,
    analysisSummary: output.analysisSummary,
    message: lane.message,
  });
  if (/generic\s+a2ad-review\s+task\s+accepted/i.test(summaryText)) {
    return 'generic a2ad-review task accepted by versioned A2A task handler';
  }
  if (/analysis-only completed|echo handled task|prompt echo/i.test(summaryText)) {
    return 'wrapper/echo output is not substantive worker analysis';
  }
  return '';
}

function classifyLaneEvidence(lane) {
  const output = lane.output ?? lane.result?.output ?? {};
  const error = lane.error ?? lane.result?.error ?? {};
  // Evidence-class regexes must not scan payload.sourceBundle content: source
  // files often quote historical wrapper/error phrases and would otherwise
  // poison classification for real analysis lanes (#960). evidenceText keeps
  // the model-written fields for the content-based source-projection classes;
  // the bridge failure classes read bridgeText, which drops them (#2648).
  const evidenceText = nestedText({
    intent: lane.intent,
    output,
    error,
    message: lane.message,
  });
  // #2393 marker: once the bridge parsed strict analysis JSON, a task message
  // or intent that quotes an invalid-JSON phrase is not a failure signal, but
  // error and bridge-written output fields still are. The evidence-contract
  // branch gets no such exemption.
  const { bridgeText, invalidJsonText } = bridgeFailureTexts(lane);
  const worker = String(workerOf(lane) || '').trim().toLowerCase();
  const statusBucket = classify(lane.status);
  const analysisStatus = String(output.analysisStatus ?? output.status ?? '').trim().toLowerCase();
  const sourceProjectionQuality = String(output.sourceProjection?.quality ?? '').trim().toLowerCase();
  const sourceProjectionReason = String(output.sourceProjection?.budgetReason ?? '').trim();
  const sourceProjectionCanonicalFileCount = Number(output.sourceProjection?.canonicalFileCount ?? 0);
  const sourceProjectionRequiredCount = Array.isArray(output.sourceProjection?.requiredPaths) ? output.sourceProjection.requiredPaths.length : 0;
  const sourceProjectionMissingRequiredCount = Array.isArray(output.sourceProjection?.requiredFilesMissing) ? output.sourceProjection.requiredFilesMissing.length : 0;

  if ((sourceProjectionQuality === 'insufficient' || sourceProjectionQuality === 'zero_files')
    && (sourceProjectionCanonicalFileCount > 0 || sourceProjectionRequiredCount > 0 || sourceProjectionMissingRequiredCount > 0 || analysisStatus === 'blocked')) {
    return {
      evidenceClass: sourceProjectionQuality === 'zero_files' ? 'source_projection_payload_dropped' : 'source_projection_worker_insufficient',
      countsTowardQuorum: false,
      reason: sourceProjectionReason ? `source projection telemetry: ${sourceProjectionReason}` : 'source projection telemetry reports insufficient worker-visible source',
    };
  }

  const explicitEvidence = classifyExplicitEvidenceClass(output);
  if (explicitEvidence) return explicitEvidence;

  if (statusBucket === 'pending' && worker === 'mobilebeta') {
    const laneStatus = String(lane.status || '').trim().toLowerCase();
    if (laneStatus === 'claimed' || laneStatus === 'running') {
      return {
        evidenceClass: 'nonterminal_claimed_missing_evidence',
        countsTowardQuorum: false,
        reason: 'mobileBeta/mobile lane is claimed or running without terminal result; classify as missing evidence rather than waiting indefinitely.',
      };
    }
    return {
      evidenceClass: 'mobile_limited',
      countsTowardQuorum: false,
      reason: 'mobileBeta lane is mobile/policy-limited and pending; exclude from formal A2AD quorum unless the task mode is explicitly supported.',
    };
  }
  if (hasProviderOrModelFailureSignal(lane, output, error)) {
    return {
      evidenceClass: 'provider_or_model_failure',
      countsTowardQuorum: false,
      reason: 'provider/model failure is reportable infrastructure evidence, not substantive worker opinion',
    };
  }
  if (statusBucket === 'succeeded' && hasEmptySubstantiveOutput(output)) {
    return {
      evidenceClass: 'empty_substantive_output',
      countsTowardQuorum: false,
      reason: 'analysisStatus=done with empty findings/recommendations/evidenceRefs is not substantive worker evidence',
    };
  }
  if (statusBucket === 'succeeded' && isCompactAnswerWithoutEvidence(output)) {
    return {
      evidenceClass: 'empty_substantive_output',
      countsTowardQuorum: false,
      reason: 'compact answer cites no evidenceRefs',
    };
  }
  const readinessOrGeneric = classifyReadinessOrGenericDoneOutput(output);
  if (readinessOrGeneric) return readinessOrGeneric;
  if (analysisStatus === 'blocked' || analysisStatus === 'block' || analysisStatus === 'source_blocked') {
    const sourceProjection = classifySourceProjectionEvidence(evidenceText);
    if (sourceProjection) {
      return {
        evidenceClass: sourceProjection.evidenceClass,
        countsTowardQuorum: false,
        reason: sourceProjection.reason,
      };
    }
    return {
      evidenceClass: 'analysis_blocked',
      countsTowardQuorum: false,
      reason: 'analysis bridge returned blocked status',
    };
  }
  const wrapperReason = wrapperOnlyReason(output, lane);
  if (wrapperReason) {
    return {
      evidenceClass: 'wrapper_only',
      countsTowardQuorum: false,
      reason: wrapperReason,
    };
  }
  if (BRIDGE_INVALID_JSON_PATTERN.test(invalidJsonText)) {
    return {
      evidenceClass: 'analysis_bridge_invalid_json',
      countsTowardQuorum: false,
      reason: 'analysis bridge failed to project strict JSON evidence; treat as transport/contract failure, not worker opinion',
    };
  }
  if (EVIDENCE_CONTRACT_PATTERN.test(bridgeText)) {
    return {
      evidenceClass: 'evidence_contract_failure',
      countsTowardQuorum: false,
      reason: 'docker_runner_failed / missing PR/Done/Block evidence contract',
    };
  }
  if (statusBucket === 'succeeded' && laneCompletion(lane).state === 'unmarked') {
    // #2393: output exists but the lane says it did not complete — never
    // serve it as evidence. Only tightens: it could not count before either
    // way unless the record was otherwise substantive.
    return {
      evidenceClass: 'missing_evidence',
      countsTowardQuorum: false,
      reason: `completion marker is marked=false (${laneCompletion(lane).reason || 'no reason'}); output is not completed evidence`,
    };
  }
  if (statusBucket === 'succeeded') return { evidenceClass: 'substantive', countsTowardQuorum: true, reason: '' };
  if (statusBucket === 'failed') return { evidenceClass: 'failed', countsTowardQuorum: false, reason: 'lane failed or blocked' };
  return { evidenceClass: 'missing_evidence', countsTowardQuorum: false, reason: 'lane is non-terminal' };
}

// Derive the per-target key for --per-target accounting.
function targetKey(task) {
  const payload = task.payload || {};
  if (hasText(payload.reviewTarget)) return payload.reviewTarget.trim();
  if (hasText(task.intent)) return task.intent.trim();
  if (hasText(payload.intent)) return payload.intent.trim();
  return '(untargeted)';
}

// ─── Verdict computation ────────────────────────────────────────────────────

function computeVerdict(tasks, options) {
  const {
    round,
    quorum,
    perTarget,
    draft,
    lineageEvidence = null,
  } = options;

  if (!hasText(round)) {
    throw new Error('--round <parentRoundId> is required');
  }

  // Collect the lanes that belong to this round.
  const lanes = tasks.filter((t) => {
    const payload = t.payload || {};
    return String(payload.parentRoundId || '') === String(round);
  });

  // parentRoundTotal — take the max declared on any lane (lanes agree by contract).
  let expectedTotal = null;
  for (const lane of lanes) {
    const total = Number(lane.payload && lane.payload.parentRoundTotal);
    if (Number.isInteger(total) && total > 0) {
      expectedTotal = expectedTotal == null ? total : Math.max(expectedTotal, total);
    }
  }

  const succeededLanes = [];
  const failedLanes = [];
  const pendingLanes = [];
  const nonSubstantiveLanes = [];
  const supersededLanes = [];

  for (const lane of lanes) {
    lane.__bucket = classify(lane.status);
    lane.__evidence = classifyLaneEvidence(lane);
  }

  const substantiveSupplementsByOriginalId = new Map();
  for (const lane of lanes) {
    const originalId = supplementOf(lane);
    if (!originalId) continue;
    if (lane.__bucket === 'succeeded' && lane.__evidence?.countsTowardQuorum) {
      substantiveSupplementsByOriginalId.set(originalId, lane);
    }
  }

  for (const lane of lanes) {
    const bucket = lane.__bucket;
    const evidence = lane.__evidence;
    const supplement = substantiveSupplementsByOriginalId.get(lane.id);
    if (supplement && evidence?.countsTowardQuorum === false) {
      lane.__supersededBy = supplement.id;
      supersededLanes.push(lane);
      continue;
    }
    if (bucket === 'succeeded' && evidence.countsTowardQuorum) succeededLanes.push(lane);
    else if (bucket === 'succeeded') nonSubstantiveLanes.push(lane);
    else if (bucket === 'failed') failedLanes.push(lane);
    else pendingLanes.push(lane);
  }

  // Effective quorum: explicit --quorum, else parentRoundTotal, else lane count.
  const effectiveQuorum = quorum != null
    ? quorum
    : (expectedTotal != null ? expectedTotal : lanes.length);

  const reasons = [];

  // 1) Succeeded count must reach the quorum.
  const quorumMet = succeededLanes.length >= effectiveQuorum && effectiveQuorum > 0;
  if (effectiveQuorum <= 0) {
    reasons.push('quorum is zero or undefined; refusing to treat finalizer-only review as consensus');
  } else if (!quorumMet) {
    reasons.push(`succeeded lanes ${succeededLanes.length} < required quorum ${effectiveQuorum}`);
  }

  // 2) Dispatch-completeness: when parentRoundTotal is known, every expected
  //    lane must exist AND be terminal. Pending lanes always block.
  if (expectedTotal != null && lanes.length < expectedTotal) {
    reasons.push(`dispatch gap: only ${lanes.length} of ${expectedTotal} expected lanes exist for round ${round}`);
  }
  if (pendingLanes.length > 0) {
    reasons.push(`${pendingLanes.length} lane(s) still pending (non-terminal); finality blocked`);
  }
  if (nonSubstantiveLanes.length > 0) {
    reasons.push(`${nonSubstantiveLanes.length} succeeded lane(s) were wrapper-only/non-substantive and excluded from quorum`);
  }

  // 3) Per-target quorum (optional).
  const perTargetReport = {};
  if (perTarget != null) {
    const byTarget = new Map();
    for (const lane of lanes) {
      const key = targetKey(lane);
      if (!byTarget.has(key)) byTarget.set(key, { succeeded: 0, total: 0 });
      const entry = byTarget.get(key);
      entry.total += 1;
      if (classify(lane.status) === 'succeeded' && classifyLaneEvidence(lane).countsTowardQuorum) entry.succeeded += 1;
    }
    for (const [key, entry] of byTarget.entries()) {
      perTargetReport[key] = entry;
      if (entry.succeeded < perTarget) {
        reasons.push(`per-target '${key}' succeeded ${entry.succeeded} < required ${perTarget}`);
      }
    }
  }

  // 4) Evidence-first: a FINAL verdict must cite at least one succeeded-lane id.
  const succeededIds = succeededLanes.map((l) => l.id);
  const evidenceIdsCitedInDraft = citedEvidenceIds(draft, succeededIds);
  if (succeededLanes.length > 0 && evidenceIdsCitedInDraft.length === 0) {
    reasons.push('draft cites no succeeded-lane evidence id (fail-closed, evidence-first)');
  }

  // 5) Bounded review-lineage evidence is an optional, additive input (#1518
  //    Phase 6). It may add a blocking reason but can never erase quorum,
  //    dispatch-completeness, or evidence-first failures above. Off/record
  //    inputs are observable only; enforce requires a terminal passed lineage.
  const lineageEvaluation = lineageEvidence == null
    ? null
    : evaluateReviewLineageFinalizerEvidence(lineageEvidence, round);
  if (lineageEvaluation?.blocksFinality) {
    reasons.push(`lineage:${lineageEvaluation.reasonCode}`);
  }

  const missingLanes = [...failedLanes, ...pendingLanes, ...nonSubstantiveLanes].map((l) => ({
    taskId: l.id,
    status: String(l.status || '').trim().toLowerCase() || 'unknown',
    worker: workerOf(l),
    evidenceClass: l.__evidence?.evidenceClass ?? classifyLaneEvidence(l).evidenceClass,
    reason: l.__evidence?.reason ?? classifyLaneEvidence(l).reason,
  }));
  const supersededLaneRecords = supersededLanes.map((l) => ({
    taskId: l.id,
    status: String(l.status || '').trim().toLowerCase() || 'unknown',
    worker: workerOf(l),
    evidenceClass: 'superseded_by_supplement',
    reason: `${l.__evidence?.evidenceClass || 'non_substantive'} superseded by compact supplement ${l.__supersededBy}`,
    supersededBy: l.__supersededBy,
  }));

  // #2393 rule 2/4 (report-only): unmarked lanes are listed in their own
  // column, excluded from the scored denominator (never a zero score), and
  // flagged as redispatch candidates unless a substantive supplement already
  // superseded them. Quorum reasons above are untouched.
  const supersededIds = new Set(supersededLanes.map((l) => l.id));
  const completionCounts = { marked: 0, unmarked: 0, legacy: 0 };
  const unmarkedLanes = [];
  for (const lane of lanes) {
    const completion = laneCompletion(lane);
    completionCounts[completion.state] += 1;
    if (completion.state !== 'unmarked') continue;
    unmarkedLanes.push({
      taskId: lane.id,
      status: String(lane.status || '').trim().toLowerCase() || 'unknown',
      worker: workerOf(lane),
      reason: completion.reason,
      superseded: supersededIds.has(lane.id),
    });
  }
  const completion = {
    ...completionCounts,
    scoredDenominator: lanes.length - completionCounts.unmarked,
    unmarkedLanes,
    redispatchCandidates: unmarkedLanes.filter((l) => !l.superseded).map((l) => l.taskId),
  };

  // #2394 (report-only): pairwise line-Jaccard over the lanes that counted
  // toward quorum. Agreement is support, not independent proof.
  const diversity = computeWorkerOutputDiversity(succeededLanes.map((l) => ({
    id: l.id,
    runtime: laneRuntime(l),
    model: laneModel(l),
    output: laneOutput(l),
  })));

  const verdict = reasons.length === 0 ? 'FINAL' : 'BLOCKED';
  const blindShadow = blindShadowHint(succeededLanes, round);

  const result = {
    verdict,
    round,
    expectedTotal,
    effectiveQuorum,
    succeeded: succeededLanes.length,
    failed: failedLanes.length,
    pending: pendingLanes.length,
    nonSubstantive: nonSubstantiveLanes.length,
    laneCount: lanes.length,
    succeededIds,
    missingLanes,
    supersededLanes: supersededLaneRecords,
    perTarget: perTarget != null ? perTargetReport : undefined,
    evidenceIdsCitedInDraft,
    reasons,
    completion,
    diversity,
    blindShadow,
  };
  if (lineageEvaluation != null) result.lineageEvidence = lineageEvaluation;
  return result;
}

// #2396 (report-only): blind-pick shadow eligibility hint. The gate cannot
// tell a plan-round collection step from any other round (task records carry
// no such marker), so it only reports that the round *would* qualify — two or
// more substantive lanes that the blind view would also keep (completion not
// marked=false). `a2ad-blind-view.mjs build` re-checks and may still drop an
// empty lane. Never touches verdict, reasons, or the exit code.
const BLIND_SHADOW_PROCEDURE = 'docs/a2ad-round-dispatch.md#plan-round-mini-cycle-1297';

function blindShadowHint(succeededLanes, round) {
  const candidates = succeededLanes.filter((l) => laneCompletion(l).state !== 'unmarked').length;
  const eligible = candidates >= 2;
  const hint = {
    eligible,
    candidates,
    appliesTo: 'plan-round step 1 (collect) candidate selection only',
    procedure: BLIND_SHADOW_PROCEDURE,
  };
  if (eligible) {
    const roundArg = /^[\w.:@-]+$/.test(String(round)) ? String(round) : '<planRoundId>';
    hint.command = `node scripts/lib/a2ad-blind-view.mjs build --tasks <records.json> --round ${roundArg} --out <dir>`;
  }
  return hint;
}

function renderBlindShadowLine(hint) {
  return `blind-shadow: eligible (${hint.candidates} substantive candidates) — if this is a plan-round step-1 selection, also make the blind pick and post its blind-shadow block (${hint.procedure})`;
}

// Find which succeeded-lane ids are actually referenced in the draft body.
function citedEvidenceIds(draft, succeededIds) {
  if (!hasText(draft) || succeededIds.length === 0) return [];
  const cited = [];
  for (const id of succeededIds) {
    // Substring match: drafts cite raw task ids (e.g. "task-abc123").
    if (draft.includes(id)) cited.push(id);
  }
  return cited;
}

// ─── Output rendering ───────────────────────────────────────────────────────

function preliminaryBanner(result) {
  const pendingList = result.missingLanes
    .filter((l) => PENDING_STATUSES.has(l.status))
    .map((l) => l.taskId);
  const pendingDesc = pendingList.length ? pendingList.join(', ') : 'none';
  return `> ⚠️ PRELIMINARY — finalizer-only analysis; A2AD worker quorum NOT satisfied `
    + `(${result.succeeded}/${result.effectiveQuorum} succeeded, lanes pending: ${pendingDesc})`;
}

function renderMissing(result) {
  const lines = [];
  lines.push('Missing / non-succeeded evidence lanes:');
  if (result.missingLanes.length === 0) {
    lines.push('  (none)');
  } else {
    for (const lane of result.missingLanes) {
      lines.push(`  - ${lane.taskId} [${lane.status}]${lane.worker ? ` worker=${lane.worker}` : ''}${lane.evidenceClass ? ` class=${lane.evidenceClass}` : ''}${lane.reason ? ` reason=${lane.reason}` : ''}`);
    }
  }
  if (result.supersededLanes?.length) {
    lines.push('Superseded evidence lanes:');
    for (const lane of result.supersededLanes) {
      lines.push(`  - ${lane.taskId} [${lane.status}]${lane.worker ? ` worker=${lane.worker}` : ''} class=${lane.evidenceClass} supersededBy=${lane.supersededBy}${lane.reason ? ` reason=${lane.reason}` : ''}`);
    }
  }
  if (result.completion?.unmarked) {
    lines.push(`Unmarked lanes (completion.marked=false; excluded from scored denominator ${result.completion.scoredDenominator}, not scored 0):`);
    for (const lane of result.completion.unmarkedLanes) {
      lines.push(`  - ${lane.taskId} [${lane.status}]${lane.worker ? ` worker=${lane.worker}` : ''}${lane.reason ? ` reason=${lane.reason}` : ''}${lane.superseded ? ' superseded' : ' redispatch-candidate'}`);
    }
  }
  if (result.diversity) lines.push(renderDiversityLine(result.diversity));
  if (result.expectedTotal != null && result.laneCount < result.expectedTotal) {
    lines.push(`  ! dispatch gap: ${result.laneCount}/${result.expectedTotal} expected lanes present`);
  }
  if (result.lineageEvidence) {
    const lineage = result.lineageEvidence;
    lines.push(
      `Review lineage: ${lineage.lineageId} mode=${lineage.mode} state=${lineage.state} outcome=${lineage.outcome} reason=${lineage.reasonCode}`,
    );
  }
  return lines.join('\n');
}

function usage() {
  return `Usage: node scripts/a2ad-finalizer-gate.mjs --tasks <file> --round <parentRoundId> [options]

Fail-closed gate: a GitHub finalizer review may be published as an A2AD
consensus result only when the worker quorum is actually satisfied. Reads task
records offline from an operator dump; never posts to GitHub, never accesses a
live broker, never deploys/restarts/sends/mutates.

Required:
  --tasks <file>         JSON array of task records or { items: [...] }
  --round <id>           parentRoundId to evaluate

Bounded review lineage (#1518 Phase 6):
  --lineage <file>       optional a2a.finalizer-lineage-evidence.v1 JSON input;
                         malformed/mismatched/active/blocked enforce evidence
                         fails closed and never weakens existing gate reasons

Quorum policy:
  --quorum <N>           min succeeded lanes (default: parentRoundTotal, else lane count)
  --per-target <N>       min succeeded lanes per reviewTarget/intent key (optional)

Draft / publication:
  --draft <file>         would-post markdown body (required for FINAL evidence check)
  --allow-preliminary    exit 0 but rewrite draft with a loud PRELIMINARY banner
  --out <file>           write rewritten/draft body here (default: stdout)
  --dry-run              print would-post body + missing-evidence list, no verdict side effects
  --json                 emit machine-readable verdict JSON
  --help                 show this help

Blind-pick shadow (#2396, report-only):
  The verdict carries a blindShadow hint (--json field; a stderr line when
  eligible). eligible=true means two or more substantive candidates the blind
  view would keep. If the round is a plan-round step-1 selection, also make the
  blind pick and post its blind-shadow block:
  ${BLIND_SHADOW_PROCEDURE}
  The hint never changes the verdict, reasons, or exit code.

Exit codes:
  0  FINAL (quorum satisfied) — or --allow-preliminary / --dry-run
  1  BLOCKED (quorum not satisfied) — do NOT publish a consensus result`;
}

// ─── CLI ────────────────────────────────────────────────────────────────────

function main(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        tasks: { type: 'string' },
        round: { type: 'string' },
        lineage: { type: 'string' },
        quorum: { type: 'string' },
        'per-target': { type: 'string' },
        draft: { type: 'string' },
        out: { type: 'string' },
        'allow-preliminary': { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    }));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }

  if (values.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }

  if (!hasText(values.tasks)) {
    process.stderr.write('error: --tasks <file> is required\n');
    return 2;
  }
  if (!hasText(values.round)) {
    process.stderr.write('error: --round <parentRoundId> is required\n');
    return 2;
  }

  const quorum = values.quorum != null ? parseCount('--quorum', values.quorum) : null;
  const perTarget = values['per-target'] != null ? parseCount('--per-target', values['per-target']) : null;

  let tasks;
  let draft = '';
  let lineageEvidence = null;
  try {
    tasks = readTasks(values.tasks);
    if (hasText(values.lineage)) {
      lineageEvidence = readReviewLineageFinalizerEvidence(values.lineage);
    }
    if (hasText(values.draft)) {
      draft = fs.readFileSync(values.draft, 'utf8');
    }
  } catch (error) {
    process.stderr.write(`error: ${error.message}\n`);
    return 2;
  }

  let result;
  try {
    result = computeVerdict(tasks, {
      round: values.round,
      quorum,
      perTarget,
      draft,
      lineageEvidence,
    });
  } catch (error) {
    process.stderr.write(`error: ${error.message}\n`);
    return 2;
  }

  // Dry-run: print the would-post body + missing-evidence list, no side effects.
  if (values['dry-run']) {
    if (values.json) {
      process.stdout.write(`${JSON.stringify(toJson(result), null, 2)}\n`);
    } else {
      process.stdout.write('=== would-post body ===\n');
      process.stdout.write(`${draft}\n`);
      process.stdout.write('=== gate evaluation ===\n');
      process.stdout.write(`verdict (informational): ${result.verdict}\n`);
      process.stdout.write(`${renderMissing(result)}\n`);
      if (result.blindShadow?.eligible) process.stdout.write(`${renderBlindShadowLine(result.blindShadow)}\n`);
    }
    return 0;
  }

  if (values.json) {
    process.stdout.write(`${JSON.stringify(toJson(result), null, 2)}\n`);
  }

  if (result.verdict === 'FINAL') {
    if (!values.json) {
      writeBody(draft, values.out);
      process.stderr.write(`verdict: FINAL — quorum satisfied (${result.succeeded}/${result.effectiveQuorum} succeeded)\n`);
      if (result.diversity?.n > 1) process.stderr.write(`${renderDiversityLine(result.diversity)}\n`);
      if (result.blindShadow?.eligible) process.stderr.write(`${renderBlindShadowLine(result.blindShadow)}\n`);
    }
    return 0;
  }

  // BLOCKED.
  if (values['allow-preliminary']) {
    const banner = preliminaryBanner(result);
    const rewritten = `${banner}\n\n${draft}`;
    writeBody(rewritten, values.out);
    if (!values.json) {
      process.stderr.write('verdict: BLOCKED — emitted PRELIMINARY-banner draft (--allow-preliminary)\n');
      for (const reason of result.reasons) process.stderr.write(`  - ${reason}\n`);
    }
    return 0;
  }

  if (!values.json) {
    process.stderr.write('verdict: BLOCKED — must NOT publish A2AD consensus result\n');
    for (const reason of result.reasons) process.stderr.write(`  - ${reason}\n`);
    process.stderr.write(`${renderMissing(result)}\n`);
    if (result.blindShadow?.eligible) process.stderr.write(`${renderBlindShadowLine(result.blindShadow)}\n`);
  }
  return 1;
}

function parseCount(flag, value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    process.stderr.write(`error: ${flag} must be a non-negative integer\n`);
    process.exit(2);
  }
  return n;
}

function writeBody(body, outFile) {
  if (hasText(outFile)) {
    fs.writeFileSync(outFile, body.endsWith('\n') ? body : `${body}\n`);
  } else {
    process.stdout.write(body.endsWith('\n') ? body : `${body}\n`);
  }
}

function toJson(result) {
  const json = {
    verdict: result.verdict,
    round: result.round,
    expectedTotal: result.expectedTotal,
    succeeded: result.succeeded,
    failed: result.failed,
    pending: result.pending,
    nonSubstantive: result.nonSubstantive,
    missingLanes: result.missingLanes,
    supersededLanes: result.supersededLanes,
    evidenceIdsCitedInDraft: result.evidenceIdsCitedInDraft,
    completion: result.completion,
    diversity: result.diversity,
    blindShadow: result.blindShadow,
  };
  if (result.lineageEvidence != null) json.lineageEvidence = result.lineageEvidence;
  return json;
}

// Direct invocation guard (so the test can import without running main).
if (process.argv[1] && /a2ad-finalizer-gate(\.mjs)?$/.test(process.argv[1])) {
  process.exit(main(process.argv.slice(2)));
}

export {
  computeVerdict,
  classify,
  laneCompletion,
  laneOutput,
  classifyLaneEvidence,
  bridgeFailureTexts,
  isCompactAnswerWithoutEvidence,
  BRIDGE_INVALID_JSON_PATTERN,
  EVIDENCE_CONTRACT_PATTERN,
  readTasks,
  targetKey,
  citedEvidenceIds,
  preliminaryBanner,
  SUCCEEDED_STATUSES,
  FAILED_STATUSES,
  PENDING_STATUSES,
};
