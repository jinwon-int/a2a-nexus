#!/usr/bin/env node
/**
 * A2A round-dispatch CLI — manifest-driven, fail-closed parent-round dispatch.
 *
 * Replaces fragile shell/Python string-interpolation wrappers. Every prompt and
 * message lives as a plain string inside the JSON manifest; there is zero shell
 * interpolation. The edge secret is read from the A2A_EDGE_SECRET environment
 * variable only — never a CLI flag, never logged, never printed.
 *
 * Lanes are dispatched sequentially (one POST /tasks at a time) to avoid the
 * queue-drain stampede. Each lane is classified deterministically:
 *   - created             : 201/202 returning a task
 *   - accepted-unconfirmed: durable-ack timed out but the task exists
 *                           (202 {durable:false} OR 503 queue_drain_timeout +
 *                           a follow-up GET /tasks/:id that finds the task)
 *   - already-exists      : POST conflict but GET /tasks/:id finds the task
 *   - failed              : anything else (HTTP status + error code recorded)
 *
 * EXIT CONTRACT (fail-closed):
 *   exit 0 ONLY when every lane is created / already-exists / accepted-unconfirmed
 *   AND (created + already-exists + accepted-unconfirmed) === lanes.length.
 *   ANY failed lane => exit 1. No all-clear banner is printed when anything failed.
 *
 * This command creates broker tasks (the dispatch itself). It never deploys,
 * restarts Gateway/brokers/workers, mutates DB/outbox state outside task
 * creation, ACKs/replays Terminal Brief records, releases/tags, or moves
 * secrets. The edge secret is never written to stdout/stderr.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { A2A_REQUESTER_ROLES } from '../packages/broker/src/core/transport/requester-role-contract.mjs';
import { validateRetrievalManifestBlock } from '../packages/broker/src/retrieval/web-retrieval-contract.mjs';
import { laneBinding } from './lib/review-lineage-client.mjs';
import { roundReadiness, stageRow, waitForLanes } from './lib/round-wait.mjs';

// ─── Classifications ────────────────────────────────────────────────────────

const CLASS_CREATED = 'created';
const CLASS_ACCEPTED_UNCONFIRMED = 'accepted-unconfirmed';
const CLASS_ALREADY_EXISTS = 'already-exists';
const CLASS_FAILED = 'failed';
const CLASS_PREFLIGHT_EXCLUDED = 'preflight-excluded';

// A lane that counts toward a clean round. `preflight-excluded` is cleanly
// accounted for because no broker task should be created for an ineligible
// worker; it is reported separately from created/failed lanes (#659).
const OK_CLASSES = new Set([CLASS_CREATED, CLASS_ALREADY_EXISTS, CLASS_ACCEPTED_UNCONFIRMED, CLASS_PREFLIGHT_EXCLUDED]);
const A2A_REQUESTER_ROLE_SET = new Set(A2A_REQUESTER_ROLES);
const A2A_REQUESTER_ROLE_LIST = A2A_REQUESTER_ROLES.join(', ');

// ─── Helpers ────────────────────────────────────────────────────────────────

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function sourceBundleFileContent(file) {
  if (!isPlainObject(file)) return undefined;
  if (hasText(file.content)) return file.content;
  if (hasText(file.contentText)) return file.contentText;
  return undefined;
}

function validateSourceOnlyBundle(errors, tag, payload) {
  if (!isPlainObject(payload)) return;
  const sourceBundle = payload.sourceBundle;
  if (sourceBundle === undefined) return;
  if (!isPlainObject(sourceBundle)) {
    errors.push(`${tag}.payload.sourceBundle must be an object when provided`);
    return;
  }
  const files = Array.isArray(sourceBundle.files) ? sourceBundle.files : [];
  if (files.length === 0) {
    errors.push(`${tag}.payload.sourceBundle.files must be a non-empty array for source-only analysis lanes`);
    return;
  }
  files.forEach((file, fileIndex) => {
    const fileTag = `${tag}.payload.sourceBundle.files[${fileIndex}]`;
    if (!isPlainObject(file)) {
      errors.push(`${fileTag} must be an object`);
      return;
    }
    if (!hasText(file.path)) {
      errors.push(`${fileTag}.path is required`);
    }
    if (!hasText(sourceBundleFileContent(file))) {
      errors.push(`${fileTag}.content or ${fileTag}.contentText is required`);
    }
  });
}

const GITHUB_VERIFY_MODES = new Set([
  'github-verify',
  'github-read-only-validation',
  'read-only-analysis',
]);

const GITHUB_PATCH_MODES = new Set([
  'github-propose-patch',
]);

function isGitHubVerifyPayload(payload) {
  if (!isPlainObject(payload)) return false;
  return hasText(payload.mode) && GITHUB_VERIFY_MODES.has(payload.mode.trim());
}

function isGitHubTaskPayload(payload) {
  if (!isPlainObject(payload) || !hasText(payload.mode)) return false;
  const mode = payload.mode.trim();
  return GITHUB_VERIFY_MODES.has(mode) || GITHUB_PATCH_MODES.has(mode);
}

function mergeObjectField(defaults, lane, field) {
  const fromLane = lane?.[field];
  const fromDefault = defaults?.[field];
  if (fromLane !== undefined) return fromLane;
  if (fromDefault !== undefined) return fromDefault;
  return undefined;
}

function deriveWorkspaceForLane(errors, tag, lane, defaults, payload, taskOrigin) {
  const workspace = mergeObjectField(defaults, lane, 'workspace');
  if (taskOrigin !== 'github' || !isGitHubTaskPayload(payload) || !isPlainObject(workspace)) {
    return workspace;
  }

  const targetId = lane?.target?.id;
  if (!hasText(targetId)) return workspace;

  if (lane.workspace !== undefined) {
    if (workspace.nodeId !== targetId) {
      errors.push(`${tag}.workspace.nodeId must match target.id '${targetId}' for GitHub lanes`);
    }
    return workspace;
  }

  return { ...workspace, nodeId: targetId };
}

function validateGitHubPatchWriteCapability(errors, tag, payload) {
  if (!isPlainObject(payload) || !hasText(payload.mode) || payload.mode.trim() !== 'github-propose-patch') return;

  const hasNoWriteSignal = payload.readOnlyValidation === true
    || payload.noGitHubWrites === true
    || payload.noMutation === true
    || payload.allowGitHubWrites === false
    || payload.patchIntent === false;

  if (hasNoWriteSignal) {
    errors.push(`${tag}.payload.mode=github-propose-patch is write-capable (#889); use read-only-analysis/github-read-only-validation for no-write evidence lanes or remove no-write flags for an explicit PR-first patch lane`);
    return;
  }

  if (payload.sourceOnly === true) {
    errors.push(`${tag}.payload.sourceOnly=true cannot be combined with write-capable github-propose-patch (#1355; #889)`);
  }
}

function githubPatchStatusOk(value) {
  if (value === true || value === 'ok') return true;
  if (isPlainObject(value) && (value.ok === true || value.status === 'ok')) return true;
  return false;
}

function readinessNodeId(row) {
  if (!isPlainObject(row)) return '';
  if (hasText(row.node)) return row.node;
  if (hasText(row.workerId)) return row.workerId;
  return '';
}

// #1597: canonical implementationCapability runtime values. Mirrors the broker
// normalizer in packages/broker/src/core/claim/broker-capability-normalizers.ts;
// 'unknown' is the broker's fallback for unrecognized declarations, so a
// canonical profile copied from broker capabilities never carries it here.
const IMPLEMENTATION_RUNTIMES = new Set(['claude-native', 'codex-native', 'provider-native']);

/**
 * Evaluate scheduler clauses 1–3 (docs/implementation-lane-readiness.md) over a
 * readiness row's canonical implementationCapability profile. Blocker reasons
 * name the failing field only — profile values are never echoed back so error
 * output stays secret-safe. Deliberately no freshness TTL, model-tier ordering,
 * or runtime/provider/tier pin matching: pins are scheduler policy (clause 4),
 * not dispatcher proof. A profile is never synthesized from ok=true,
 * githubPatch=ok, or task success counts.
 */
function implementationCapabilityBlockers(profile) {
  if (!isPlainObject(profile)) return ['implementationCapability profile is missing or malformed'];
  const blockers = [];
  if (profile.capable !== true) blockers.push('implementationCapability.capable is not true');
  if (!IMPLEMENTATION_RUNTIMES.has(profile.runtime)) blockers.push('implementationCapability.runtime is not a recognized implementation runtime');
  if (!hasText(profile.providerId)) blockers.push('implementationCapability.providerId is not recorded');
  if (!hasText(profile.modelTier)) blockers.push('implementationCapability.modelTier is not recorded');
  if (profile.availability !== 'canary_passed') blockers.push('implementationCapability.availability is not canary_passed');
  return blockers;
}

function readinessRowForLane(manifest, lane) {
  const workerId = hasText(lane.assignedWorkerId) ? lane.assignedWorkerId : lane.target?.id;
  if (!hasText(workerId)) return null;
  return workerReadinessRows(manifest).find((candidate) => readinessNodeId(candidate) === workerId) ?? null;
}

function validateGitHubPatchReadiness(errors, tag, manifest, lane, payload) {
  if (!isPlainObject(payload) || !hasText(payload.mode) || payload.mode.trim() !== 'github-propose-patch') return;
  if (manifest.allowUnverifiedPatchWorkers === true || manifest.allowUnverifiedGithubPatchWorkers === true) return;

  const row = readinessRowForLane(manifest, lane);
  if (!row) {
    errors.push(`${tag}.payload.mode=github-propose-patch requires workerReadiness proof for patch/PR capability (#1034); provide a readiness row or explicit allowUnverifiedPatchWorkers override`);
    return;
  }

  if (row.ok !== true) {
    errors.push(`${tag}.workerReadiness row for '${readinessNodeId(row)}' must have ok=true for github-propose-patch lanes (#1034)`);
    return;
  }

  const missing = [];
  if (!githubPatchStatusOk(row.githubPatch)) missing.push('githubPatch=ok');
  if (row.canPatchWorkspace !== true && row.canWritePatchPR !== true) missing.push('canPatchWorkspace');
  if (row.canOpenPullRequest !== true && row.canWritePatchPR !== true) missing.push('canOpenPullRequest');
  if (row.runnerTrustedOperator !== true && row.trustedOperator !== true) missing.push('runnerTrustedOperator');
  if (row.githubTokenFileReadable !== true && row.githubTokenFileMounted !== false) missing.push('githubTokenFileReadable');
  if (!(row.bridgeMode === 'patch' || row.patchBridge === true || row.canWritePatchPR === true)) missing.push('bridgeMode=patch');

  if (missing.length > 0) {
    errors.push(`${tag}.workerReadiness for '${readinessNodeId(row)}' is not patch/PR capable for github-propose-patch (#1034): missing ${missing.join(', ')}`);
  }

  // #1597: patch/PR capability flags alone are not implementation readiness.
  // The selected row must also carry a separately collected canonical
  // implementationCapability profile with verified canary evidence, checked
  // before any task is created. Missing/malformed/disabled/configured profiles
  // fail closed here, matching the broker's implementation claim gate clauses
  // 1–3 rather than admitting unprepared workers.
  const capabilityBlockers = implementationCapabilityBlockers(row.implementationCapability);
  if (capabilityBlockers.length > 0) {
    errors.push(`${tag}.workerReadiness for '${readinessNodeId(row)}' fails the implementation readiness gate for github-propose-patch (#1597): ${capabilityBlockers.join('; ')} (see docs/implementation-lane-readiness.md)`);
  }
}

function isA2adSourceOnlyNoLiveLane(payload) {
  if (!isPlainObject(payload)) return false;
  return payload.roundMode === 'a2ad' && payload.sourceOnly === true && payload.noLive === true
    && payload.patchIntent !== true
    && payload.allowGitHubWrites !== true;
}

function validateBrokerOwnershipMetadata(errors, tag, payload, terminalBrief, laneKind) {
  for (const field of ['originBrokerId', 'brokerOfRecordId', 'operatorFacingOwner']) {
    if (!hasText(payload[field])) errors.push(`${tag}.payload.${field} is required for ${laneKind}`);
  }

  if (!isPlainObject(terminalBrief) || !hasText(terminalBrief.notificationOwnership)) {
    errors.push(`${tag}.terminalBrief.notificationOwnership is required for ${laneKind}`);
  }
}

// #1518 (routed from #1725 finding 3): self-contained review lanes (the
// completing worker IS the reviewer) must declare the author under review,
// and the author must differ from the completing worker — validated at
// manifest/dry-run time, before any provider call burns turns.
function validateReviewLaneContract(errors, tag, lane, payload) {
  const review = isPlainObject(payload.review) ? payload.review : null;
  if (!review || review.required !== true) return;
  const completingWorker = (hasText(lane.assignedWorkerId) ? lane.assignedWorkerId.trim() : '')
    || (isPlainObject(lane.target) && hasText(lane.target.id) ? lane.target.id.trim() : '');
  const author = hasText(review.authorWorkerId) ? review.authorWorkerId.trim() : '';
  if (author && completingWorker && author === completingWorker) {
    errors.push(`${tag}.payload.review.authorWorkerId must differ from the completing worker '${completingWorker}' (#1518 review_author_conflict)`);
  }
  if (isA2adSourceOnlyNoLiveLane(payload) && !author) {
    errors.push(`${tag}.payload.review.authorWorkerId is required for self-contained A2AD review lanes (#1518): the completing worker is the reviewer, so the author under review must be declared explicitly`);
  }
}

// #2358 (#2351/#2274): a lineage-bound review lane. These mirror the worker
// producer's parseReviewLineageBinding (exact keys and formats) so a binding
// the worker would skip as binding_invalid fails at dry-run, before any
// provider call. The worker producer stays the authoritative validator.
const LINEAGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,199}$/;
const LINEAGE_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;
const LINEAGE_SHA_PATTERN = /^[0-9a-f]{40}$/;
const LINEAGE_BINDING_KEYS = ['lineageId', 'intentHash', 'headSha', 'diffHash'];

function validateReviewLineageBinding(errors, tag, payload) {
  const binding = payload.reviewLineage;
  if (binding === undefined || binding === null) return;
  const keys = isPlainObject(binding) ? Object.keys(binding) : [];
  if (!isPlainObject(binding) || keys.length !== LINEAGE_BINDING_KEYS.length
      || !LINEAGE_BINDING_KEYS.every((key) => keys.includes(key))) {
    errors.push(`${tag}.payload.reviewLineage must be exactly {lineageId, intentHash, headSha, diffHash} (#2358; use review-lineage-client.mjs lane or lane.reviewLineageRecord)`);
    return;
  }
  const checks = [
    ['lineageId', LINEAGE_ID_PATTERN],
    ['intentHash', LINEAGE_HASH_PATTERN],
    ['headSha', LINEAGE_SHA_PATTERN],
    ['diffHash', LINEAGE_HASH_PATTERN],
  ];
  for (const [key, pattern] of checks) {
    if (typeof binding[key] !== 'string' || !pattern.test(binding[key])) {
      errors.push(`${tag}.payload.reviewLineage.${key} has an invalid format (#2358)`);
    }
  }
  const review = isPlainObject(payload.review) ? payload.review : null;
  if (!review || review.required !== true) {
    errors.push(`${tag}.payload.reviewLineage requires payload.review.required=true: without a review verdict the worker reports nothing (#2358)`);
  }
}

function normalizedBrokerUrl(value) {
  return typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '';
}

// #2358: lane.reviewLineageRecord names the record file that
// `review-lineage-client.mjs create --out` wrote. The binding comes from the
// record exactly as the `lane` command prints it, so a hand-copied (or stale,
// pre-`correct`) binding cannot drift from the lineage's current head.
function resolveReviewLineageRecord(errors, tag, manifest, lane, defaultPayload, lanePayload, opts) {
  if (lane.reviewLineageRecord === undefined) return undefined;
  if (!hasText(lane.reviewLineageRecord)) {
    errors.push(`${tag}.reviewLineageRecord must be a non-empty path to a review-lineage-client record (#2358)`);
    return undefined;
  }
  if (lanePayload.reviewLineage !== undefined || defaultPayload.reviewLineage !== undefined) {
    errors.push(`${tag}: set either ${tag}.reviewLineageRecord or payload.reviewLineage, not both (#2358)`);
    return undefined;
  }
  const recordPath = path.resolve(opts.manifestDir ?? process.cwd(), lane.reviewLineageRecord);
  const readFile = opts.readFile ?? ((file) => fs.readFileSync(file, 'utf8'));
  let record;
  try {
    record = JSON.parse(readFile(recordPath));
  } catch (error) {
    errors.push(`${tag}.reviewLineageRecord: cannot read/parse ${lane.reviewLineageRecord}: ${error.message} (#2358)`);
    return undefined;
  }
  let binding;
  try {
    binding = laneBinding(record);
  } catch (error) {
    errors.push(`${tag}.reviewLineageRecord: ${error.message} (#2358)`);
    return undefined;
  }
  const recordBroker = normalizedBrokerUrl(record.brokerUrl);
  const manifestBroker = normalizedBrokerUrl(manifest.brokerUrl);
  if (recordBroker !== manifestBroker) {
    errors.push(`${tag}.reviewLineageRecord: record brokerUrl '${recordBroker}' does not match manifest brokerUrl '${manifestBroker}'; the lineage lives on the broker that created it (#2358)`);
    return undefined;
  }
  return binding;
}

function validateA2adOpinionLane(errors, tag, intent, payload, derived) {
  if (!isA2adSourceOnlyNoLiveLane(payload)) return;
  const mode = hasText(payload.mode) ? payload.mode.trim() : '';
  if (intent === 'a2ad-review' || mode === 'a2ad-review') {
    errors.push(`${tag}: pure A2AD opinion lanes must use intent=analyze with payload.mode=analysis-only; intent=a2ad-review can fall through to wrapper-only generic success (#958)`);
    return;
  }
  if (isGitHubTaskPayload(payload)) {
    errors.push(`${tag}: pure A2AD opinion lanes must use payload.mode=analysis-only, not GitHub evidence modes such as '${mode}' (#958); reserve GitHub evidence lanes for PR/Done/Block contracts`);
    return;
  }
  if (intent !== 'analyze' || mode !== 'analysis-only') {
    errors.push(`${tag}: pure A2AD opinion lanes must use intent=analyze with payload.mode=analysis-only (#958)`);
    return;
  }

  validateBrokerOwnershipMetadata(errors, tag, payload, derived.terminalBrief, 'A2AD analysis lanes');
}

function validateGitHubVerifyLane(errors, tag, lane, defaults, payload, derived) {
  if (!isGitHubVerifyPayload(payload)) return;

  if (derived.taskOrigin !== 'github') {
    errors.push(`${tag}.taskOrigin must be "github" for GitHub verify/read-only validation lanes`);
  }

  if (!isPlainObject(derived.workspace)) {
    errors.push(`${tag}.workspace.nodeId and ${tag}.workspace.workspaceId are required for GitHub verify lanes`);
  } else {
    if (!hasText(derived.workspace.nodeId)) errors.push(`${tag}.workspace.nodeId is required for GitHub verify lanes`);
    if (!hasText(derived.workspace.workspaceId)) errors.push(`${tag}.workspace.workspaceId is required for GitHub verify lanes`);
  }

  const wmd = payload.workModeDecision;
  if (!isPlainObject(wmd)) {
    errors.push(`${tag}.payload.workModeDecision is required for GitHub verify lanes`);
  } else {
    if (!['team1', 'hybrid'].includes(wmd.mode)) errors.push(`${tag}.payload.workModeDecision.mode must be team1 or hybrid`);
    for (const field of ['idempotencyKey', 'finalizerOwner', 'generatedAt', 'capacityState', 'capacitySnapshotSource', 'capacitySnapshotAt']) {
      if (!hasText(wmd[field])) errors.push(`${tag}.payload.workModeDecision.${field} is required`);
    }
    if (wmd.sourceOnlyDecision !== true) errors.push(`${tag}.payload.workModeDecision.sourceOnlyDecision must be true`);
    if (wmd.workerDispatchAllowedByThisPacket !== false) {
      errors.push(`${tag}.payload.workModeDecision.workerDispatchAllowedByThisPacket must be false`);
    }
  }

  validateBrokerOwnershipMetadata(errors, tag, payload, derived.terminalBrief, 'GitHub verify lanes');
}

/**
 * Derive a deterministic lane id so re-running the same manifest is idempotent.
 */
function deriveLaneId(roundId, lane, order) {
  if (hasText(lane.id)) return lane.id;
  return `${roundId}:${order}`;
}

// ─── Manifest validation ────────────────────────────────────────────────────

/**
 * Validate manifest shape. Returns { errors:[], lanes:[{order,id,...}] }.
 * Does no network. `lanes` is the normalized lane list (ids/orders stamped).
 */
function validateManifest(manifest, opts = {}) {
  const errors = [];

  if (!isPlainObject(manifest)) {
    return { errors: ['manifest must be a JSON object'], lanes: [] };
  }

  if (!hasText(manifest.roundId)) {
    errors.push('roundId is required and must be a non-empty string');
  }
  if (!hasText(manifest.brokerUrl)) {
    errors.push('brokerUrl is required and must be a non-empty string');
  }
  if (!isPlainObject(manifest.requester) || !hasText(manifest.requester.id) || !hasText(manifest.requester.role)) {
    errors.push('requester.id and requester.role are required non-empty strings');
  } else if (!A2A_REQUESTER_ROLE_SET.has(manifest.requester.role)) {
    errors.push(`requester.role must be one of: ${A2A_REQUESTER_ROLE_LIST}`);
  }
  if (manifest.defaults != null && !isPlainObject(manifest.defaults)) {
    errors.push('defaults, when present, must be an object');
  }
  if (manifest.defaults != null) {
    errors.push(...validateRetrievalManifestBlock(manifest.defaults.retrieval, 'defaults'));
  }

  const lanesInput = Array.isArray(manifest.lanes) ? manifest.lanes : null;
  if (!lanesInput || lanesInput.length === 0) {
    errors.push('lanes must be a non-empty array');
    return { errors, lanes: [] };
  }

  const roundId = hasText(manifest.roundId) ? manifest.roundId : '(invalid-roundId)';
  const defaults = isPlainObject(manifest.defaults) ? manifest.defaults : {};
  const total = lanesInput.length;

  // S1 ceremony-latency instrumentation (#2207): the planning decision instant.
  // Computed once per validation so every lane in the round shares the same
  // timestamp; explicit manifest values below always win over the stamp.
  // A joint run (#2669) passes one instant for all of its rounds.
  const planDecidedAt = opts.planDecidedAt ?? new Date().toISOString();

  const seenIds = new Set();
  const lanes = [];

  lanesInput.forEach((lane, index) => {
    const order = index + 1;
    const tag = `lanes[${index}]`;

    if (!isPlainObject(lane)) {
      errors.push(`${tag} must be an object`);
      return;
    }

    if (!isPlainObject(lane.target) || !hasText(lane.target.id) || !hasText(lane.target.role)) {
      errors.push(`${tag}.target.id and ${tag}.target.role are required non-empty strings`);
    } else if (!A2A_REQUESTER_ROLE_SET.has(lane.target.role)) {
      errors.push(`${tag}.target.role must be one of: ${A2A_REQUESTER_ROLE_LIST}`);
    }
    if (!hasText(lane.message)) {
      errors.push(`${tag}.message is required and must be a non-empty string`);
    }
    const intent = hasText(lane.intent) ? lane.intent : defaults.intent;
    if (!hasText(intent)) {
      errors.push(`${tag}.intent is required (set lane.intent or defaults.intent)`);
    }
    if (lane.payload != null && !isPlainObject(lane.payload)) {
      errors.push(`${tag}.payload, when present, must be an object`);
    }

    const lanePayload = isPlainObject(lane.payload) ? lane.payload : {};
    const defaultPayload = isPlainObject(defaults.payload) ? defaults.payload : {};
    const merged = {
      ...defaultPayload,
      ...lanePayload,
    };
    const laneId = deriveLaneId(roundId, lane, order);

    // Merge defaults.payload then lane.payload (explicit values win), then
    // auto-stamp parent-round metadata for any field the manifest left unset.
    const payload = { ...merged };
    const recordBinding = resolveReviewLineageRecord(errors, tag, manifest, lane, defaultPayload, lanePayload, opts);
    if (recordBinding !== undefined) payload.reviewLineage = recordBinding;
    if (merged.parentRoundId === undefined) payload.parentRoundId = roundId;
    if (merged.parentRoundTotal === undefined) payload.parentRoundTotal = total;
    if (merged.parentRoundOrder === undefined) payload.parentRoundOrder = order;
    // S1 (#2207): stamp planDecidedAt only when the manifest left it unset
    // (defaults.payload or lane.payload explicit values are never overwritten).
    if (merged.planDecidedAt === undefined) payload.planDecidedAt = planDecidedAt;

    const taskOrigin = lane.taskOrigin ?? defaults.taskOrigin;
    const workspace = deriveWorkspaceForLane(errors, tag, lane, defaults, payload, taskOrigin);
    const terminalBrief = mergeObjectField(defaults, lane, 'terminalBrief');
    const parentRoundId = lane.parentRoundId ?? defaults.parentRoundId ?? roundId;
    const parentRoundTotal = lane.parentRoundTotal ?? defaults.parentRoundTotal ?? total;
    const parentRoundOrder = lane.parentRoundOrder ?? defaults.parentRoundOrder ?? order;

    validateSourceOnlyBundle(errors, tag, payload);
    errors.push(...validateRetrievalManifestBlock(lane.retrieval, tag));
    const retrieval = lane.retrieval ?? defaults.retrieval;
    validateA2adOpinionLane(errors, tag, intent, payload, { terminalBrief });
    validateReviewLaneContract(errors, tag, lane, payload);
    validateReviewLineageBinding(errors, tag, payload);
    validateGitHubPatchWriteCapability(errors, tag, payload);
    validateGitHubPatchReadiness(errors, tag, manifest, lane, payload);
    validateGitHubVerifyLane(errors, tag, lane, defaults, payload, { taskOrigin, workspace, terminalBrief });

    if (seenIds.has(laneId)) {
      errors.push(`${tag} duplicate lane id '${laneId}' (lane ids and derived ids must be unique)`);
    }
    seenIds.add(laneId);

    const normalized = {
      order,
      id: laneId,
      target: lane.target,
      assignedWorkerId: lane.assignedWorkerId,
      intent,
      message: lane.message,
      payload,
      parentRoundId,
      parentRoundTotal,
      parentRoundOrder,
    };
    if (taskOrigin !== undefined) normalized.taskOrigin = taskOrigin;
    if (workspace !== undefined) normalized.workspace = workspace;
    if (terminalBrief !== undefined) normalized.terminalBrief = terminalBrief;
    if (retrieval !== undefined) normalized.retrieval = retrieval;
    lanes.push(normalized);
  });

  return { errors, lanes };
}

// ─── Request building ───────────────────────────────────────────────────────

function buildCreateTaskBody(manifest, lane) {
  const body = {
    id: lane.id,
    intent: lane.intent,
    requester: { id: manifest.requester.id, kind: 'agent', role: manifest.requester.role },
    target: { id: lane.target.id, kind: lane.target.kind ?? 'agent', role: lane.target.role },
    message: lane.message,
    payload: lane.payload,
    parentRoundId: lane.parentRoundId,
    parentRoundTotal: lane.parentRoundTotal,
    parentRoundOrder: lane.parentRoundOrder,
  };
  if (hasText(lane.assignedWorkerId)) body.assignedWorkerId = lane.assignedWorkerId;
  if (lane.taskOrigin !== undefined) body.taskOrigin = lane.taskOrigin;
  if (lane.workspace !== undefined) body.workspace = lane.workspace;
  if (lane.terminalBrief !== undefined) body.terminalBrief = lane.terminalBrief;
  if (lane.retrieval !== undefined) body.retrieval = lane.retrieval;
  return body;
}

function authHeaders(manifest, secret) {
  return {
    'content-type': 'application/json',
    'x-a2a-edge-secret': secret,
    'x-a2a-requester-id': manifest.requester.id,
    'x-a2a-requester-role': manifest.requester.role,
  };
}

function joinUrl(base, suffix) {
  return `${base.replace(/\/+$/, '')}${suffix}`;
}

async function readJsonBody(res) {
  try {
    const text = await res.text();
    if (!text) return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Confirm a lane task exists via GET /tasks/:id. Returns the task object or null.
 */
async function fetchTask(fetchImpl, manifest, secret, laneId) {
  const url = joinUrl(manifest.brokerUrl, `/tasks/${encodeURIComponent(laneId)}`);
  let res;
  try {
    res = await fetchImpl(url, { method: 'GET', headers: authHeaders(manifest, secret) });
  } catch {
    return null;
  }
  if (res.status !== 200) return null;
  const body = await readJsonBody(res);
  if (!body) return null;
  // Broker may return the task directly or wrapped as { task }.
  if (isPlainObject(body.task)) return body.task;
  if (hasText(body.id)) return body;
  return null;
}

/**
 * Dispatch a single lane. Returns a classification record.
 */
async function dispatchLane(fetchImpl, manifest, secret, lane) {
  const url = joinUrl(manifest.brokerUrl, '/tasks');
  const base = { order: lane.order, id: lane.id, target: lane.target.id };

  let res;
  let body;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: authHeaders(manifest, secret),
      body: JSON.stringify(buildCreateTaskBody(manifest, lane)),
    });
  } catch (error) {
    return { ...base, classification: CLASS_FAILED, taskId: null, status: null, errorCode: 'network_error', detail: error.message };
  }

  body = await readJsonBody(res);
  const task = body && (isPlainObject(body.task) ? body.task : (hasText(body.id) ? body : null));

  // 201 / 200 — created.
  if (res.status === 201 || res.status === 200) {
    if (task) {
      return { ...base, classification: CLASS_CREATED, taskId: task.id ?? lane.id, status: res.status };
    }
    return { ...base, classification: CLASS_FAILED, taskId: null, status: res.status, errorCode: 'missing_task_in_response' };
  }

  // 202 — new shape: { task, durable:false, ackTimeout:true } OR plain created.
  if (res.status === 202) {
    const durableFalse = body && (body.durable === false || body.ackTimeout === true);
    if (task && durableFalse) {
      return {
        ...base,
        classification: CLASS_ACCEPTED_UNCONFIRMED,
        taskId: task.id ?? lane.id,
        status: res.status,
        verifyHint: `GET ${joinUrl(manifest.brokerUrl, `/tasks/${lane.id}`)} to confirm durability`,
      };
    }
    if (task) {
      return { ...base, classification: CLASS_CREATED, taskId: task.id ?? lane.id, status: res.status };
    }
    // 202 with no task body — fall through to GET confirmation below.
  }

  // 409 conflict — duplicate. Confirm via GET => already-exists.
  if (res.status === 409) {
    const existing = await fetchTask(fetchImpl, manifest, secret, lane.id);
    if (existing) {
      return { ...base, classification: CLASS_ALREADY_EXISTS, taskId: existing.id ?? lane.id, status: res.status };
    }
    return {
      ...base,
      classification: CLASS_FAILED,
      taskId: null,
      status: res.status,
      errorCode: errorCodeOf(body) ?? 'conflict',
      detail: errorDetailOf(body, secret),
    };
  }

  // 503 queue_drain_timeout / queue_saturated — the task may still exist.
  // 202 with no task body also lands here for a GET confirmation.
  if (res.status === 503 || res.status === 202) {
    const code = errorCodeOf(body);
    const existing = await fetchTask(fetchImpl, manifest, secret, lane.id);
    if (existing) {
      return {
        ...base,
        classification: CLASS_ACCEPTED_UNCONFIRMED,
        taskId: existing.id ?? lane.id,
        status: res.status,
        errorCode: code,
        verifyHint: `GET ${joinUrl(manifest.brokerUrl, `/tasks/${lane.id}`)} confirmed task exists; durable ack was not received`,
      };
    }
    return {
      ...base,
      classification: CLASS_FAILED,
      taskId: null,
      status: res.status,
      errorCode: code ?? 'queue_drain_unconfirmed',
      detail: errorDetailOf(body, secret),
      ...(retryAfterMsOf(res) !== undefined ? { retryAfterMs: retryAfterMsOf(res) } : {}),
    };
  }

  // Anything else — failed.
  return {
    ...base,
    classification: CLASS_FAILED,
    taskId: null,
    status: res.status,
    errorCode: errorCodeOf(body) ?? `http_${res.status}`,
    detail: errorDetailOf(body, secret),
    ...(retryAfterMsOf(res) !== undefined ? { retryAfterMs: retryAfterMsOf(res) } : {}),
  };
}

function errorCodeOf(body) {
  if (isPlainObject(body) && isPlainObject(body.error) && hasText(body.error.code)) return body.error.code;
  return null;
}

/**
 * Surface a Retry-After header (seconds or HTTP-date) as milliseconds, capped
 * at 30s. Informational only: the dispatcher itself does not retry. Callers
 * (e.g. the #2187 task-assignment entrypoint) use it to honor the server's
 * pacing hint inside their own bounded retry budget.
 */
function retryAfterMsOf(res) {
  const raw = res?.headers?.get?.('retry-after');
  if (!hasText(raw)) return undefined;
  const seconds = Number(raw.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 30_000);
  const atMs = Date.parse(raw);
  if (Number.isFinite(atMs)) return Math.max(0, Math.min(atMs - Date.now(), 30_000));
  return undefined;
}

function errorDetailOf(body, secret) {
  if (!isPlainObject(body) || !isPlainObject(body.error) || !hasText(body.error.message)) return undefined;
  let detail = body.error.message
    .trim()
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/ {2,}/g, ' ');
  if (hasText(secret)) detail = detail.replaceAll(secret, '[REDACTED]');
  const limit = 500;
  return detail.length > limit ? `${detail.slice(0, limit - 3)}...` : detail;
}

function workerReadinessRows(manifest) {
  if (Array.isArray(manifest.workerReadiness?.rows)) return manifest.workerReadiness.rows;
  if (Array.isArray(manifest.workerReadiness)) return manifest.workerReadiness;
  return [];
}

function preflightExclusionForLane(manifest, lane) {
  const workerId = hasText(lane.assignedWorkerId) ? lane.assignedWorkerId : lane.target.id;
  const row = workerReadinessRows(manifest).find((candidate) => {
    const node = hasText(candidate?.node) ? candidate.node : candidate?.workerId;
    return node === workerId;
  });
  if (!row || row.ok !== false) return null;

  const violations = Array.isArray(row.violations) ? row.violations : [];
  const first = violations.find((violation) => isPlainObject(violation)) ?? {};
  return {
    order: lane.order,
    id: lane.id,
    target: lane.target.id,
    classification: CLASS_PREFLIGHT_EXCLUDED,
    taskId: null,
    status: null,
    errorCode: hasText(first.code) ? first.code : 'worker_readiness_failed',
    detail: hasText(first.reason) ? first.reason : `worker '${workerId}' failed readiness preflight`,
  };
}

// ─── Verify (re-fetch round) ────────────────────────────────────────────────

async function verifyRound(fetchImpl, manifest, secret, lanes) {
  const rows = [];
  const counts = {};
  for (const lane of lanes) {
    const task = await fetchTask(fetchImpl, manifest, secret, lane.id);
    const state = task ? (task.status ?? task.state ?? 'present') : 'not-found';
    counts[state] = (counts[state] ?? 0) + 1;
    rows.push({ order: lane.order, id: lane.id, target: lane.target.id, state, taskId: task ? (task.id ?? lane.id) : null });
  }
  return { rows, counts };
}

// ─── Summary / formatting ───────────────────────────────────────────────────

function summarize(results, lanesLength) {
  const counts = {
    [CLASS_CREATED]: 0,
    [CLASS_ACCEPTED_UNCONFIRMED]: 0,
    [CLASS_ALREADY_EXISTS]: 0,
    [CLASS_PREFLIGHT_EXCLUDED]: 0,
    [CLASS_FAILED]: 0,
  };
  for (const r of results) counts[r.classification] = (counts[r.classification] ?? 0) + 1;
  const okCount = results.filter((r) => OK_CLASSES.has(r.classification)).length;
  const allOk = counts[CLASS_FAILED] === 0 && okCount === lanesLength;
  return { counts, okCount, allOk };
}

function pad(value, width) {
  const s = String(value ?? '');
  return s.length >= width ? s : s + ' '.repeat(width - s.length);
}

function renderTable(rows, columns) {
  const widths = columns.map((c) => Math.max(c.header.length, ...rows.map((r) => String(c.get(r) ?? '').length)));
  const line = (cells) => cells.map((cell, i) => pad(cell, widths[i])).join('  ');
  const out = [];
  out.push(line(columns.map((c) => c.header)));
  out.push(line(columns.map((_, i) => '-'.repeat(widths[i]))));
  for (const r of rows) out.push(line(columns.map((c) => c.get(r))));
  return out.join('\n');
}

function renderDispatchTable(results) {
  return renderTable(results, [
    { header: 'order', get: (r) => r.order },
    { header: 'lane id', get: (r) => r.id },
    { header: 'target', get: (r) => r.target },
    { header: 'classification', get: (r) => r.classification },
    { header: 'taskId', get: (r) => r.taskId ?? '-' },
  ]);
}

function renderVerifyTable(verify) {
  const table = renderTable(verify.rows, [
    { header: 'order', get: (r) => r.order },
    { header: 'lane id', get: (r) => r.id },
    { header: 'target', get: (r) => r.target },
    { header: 'state', get: (r) => r.state },
    { header: 'taskId', get: (r) => r.taskId ?? '-' },
  ]);
  const countLine = Object.entries(verify.counts).map(([k, v]) => `${k}=${v}`).join(' ');
  return `${table}\n\nround status counts: ${countLine}`;
}

// ─── Core run (testable) ────────────────────────────────────────────────────

function liveDispatchBlocker(fetchImpl, secret) {
  if (!hasText(secret)) return 'A2A_EDGE_SECRET is not set; refusing to dispatch';
  if (typeof fetchImpl !== 'function') return 'no fetch implementation available';
  return null;
}

/**
 * Run a dispatch round.
 * @param {object} manifest parsed manifest object
 * @param {object} opts
 * @param {function} opts.fetchImpl fetch implementation (url, init) => Response
 * @param {string}   opts.secret edge secret (required for live dispatch)
 * @param {boolean}  opts.dryRun validate + plan only, no network
 * @param {boolean}  opts.verify after dispatch, re-fetch each lane
 * @returns {Promise<{ ok, exitCode, mode, errors, lanes, results, summary, verify }>}
 */
async function runDispatch(manifest, opts = {}) {
  const { fetchImpl, secret, dryRun = false, verify = false, manifestDir, readFile, planDecidedAt } = opts;
  const { errors, lanes } = validateManifest(manifest, { manifestDir, readFile, planDecidedAt });

  if (errors.length > 0) {
    return { ok: false, exitCode: 1, mode: dryRun ? 'dry-run' : 'dispatch', errors, lanes: [], results: [], summary: null, verify: null };
  }

  if (dryRun) {
    return {
      ok: true,
      exitCode: 0,
      mode: 'dry-run',
      errors: [],
      lanes: lanes.map((l) => {
        const planned = {
          order: l.order,
          id: l.id,
          target: l.target.id,
          intent: l.intent,
          payload: l.payload,
          parentRoundId: l.parentRoundId,
          parentRoundTotal: l.parentRoundTotal,
          parentRoundOrder: l.parentRoundOrder,
        };
        if (l.taskOrigin !== undefined) planned.taskOrigin = l.taskOrigin;
        if (l.workspace !== undefined) planned.workspace = l.workspace;
        if (l.terminalBrief !== undefined) planned.terminalBrief = l.terminalBrief;
        return planned;
      }),
      results: [],
      summary: null,
      verify: null,
    };
  }

  const blocked = liveDispatchBlocker(fetchImpl, secret);
  if (blocked) {
    return { ok: false, exitCode: 1, mode: 'dispatch', errors: [blocked], lanes: [], results: [], summary: null, verify: null };
  }

  // Sequential dispatch — avoid the queue-drain stampede. Worker-readiness
  // failures are accounted for without creating broker tasks (#659).
  const results = [];
  const dispatchedLanes = [];
  for (const lane of lanes) {
    const excluded = preflightExclusionForLane(manifest, lane);
    if (excluded) {
      results.push(excluded);
      continue;
    }
    dispatchedLanes.push(lane);
    results.push(await dispatchLane(fetchImpl, manifest, secret, lane));
  }

  const summary = summarize(results, lanes.length);
  let verifyResult = null;
  if (verify) {
    verifyResult = await verifyRound(fetchImpl, manifest, secret, dispatchedLanes);
  }

  return {
    ok: summary.allOk,
    exitCode: summary.allOk ? 0 : 1,
    mode: 'dispatch',
    errors: [],
    lanes,
    results,
    summary,
    verify: verifyResult,
  };
}

// ─── Joint run: several independent rounds (#2669 S2) ───────────────────────

// Bounds how much one command can queue on a broker.
const MAX_JOINT_ROUNDS = 10;

function normalizedSubject(value) {
  return hasText(value) ? value.trim().replace(/\s+/g, ' ').toLowerCase() : '';
}

/**
 * Checks that only make sense across rounds. Each round already passed
 * validateManifest. Independence is declared (`subject`), never guessed from
 * ids, and anything that proves two rounds related is refused.
 */
function jointRunErrors(rounds) {
  const errors = [];
  if (rounds.length > MAX_JOINT_ROUNDS) {
    errors.push(`at most ${MAX_JOINT_ROUNDS} manifests per run (got ${rounds.length})`);
  }
  const brokerUrl = normalizedBrokerUrl(rounds[0].manifest.brokerUrl);
  const owners = new Map();
  const claim = (label, what, value) => {
    const key = `${what}\n${value}`;
    if (owners.has(key)) errors.push(`${label}: ${what} '${value}' is already used by ${owners.get(key)}`);
    else owners.set(key, label);
  };
  for (const { label, manifest, lanes } of rounds) {
    // One run holds one edge secret. It must never reach a second broker.
    if (normalizedBrokerUrl(manifest.brokerUrl) !== brokerUrl) {
      errors.push(`${label}: brokerUrl differs from ${rounds[0].label}; dispatch each broker in its own run`);
    }
    const subject = normalizedSubject(manifest.subject);
    if (subject) claim(label, 'subject', subject);
    else errors.push(`${label}: subject is required when several manifests are dispatched together (for example "owner/repo#123")`);
    claim(label, 'roundId', manifest.roundId);
    for (const lane of lanes) {
      claim(label, 'lane id', lane.id);
      const mode = hasText(lane.payload.mode) ? lane.payload.mode.trim() : '';
      if (lane.intent !== 'analyze' || GITHUB_PATCH_MODES.has(mode)) {
        errors.push(`${label}: lane '${lane.id}' is not read-only analysis; dispatch its round on its own`);
      }
    }
    const lineageIds = new Set(lanes.map((lane) => lane.payload.reviewLineage?.lineageId).filter(hasText));
    for (const lineageId of lineageIds) claim(label, 'review lineage', lineageId);
  }
  return errors;
}

/** True when a failure says the broker, not the lane, is the problem. */
function isBrokerLevelFailure(result) {
  if (result.classification !== CLASS_FAILED) return false;
  const { status } = result;
  return status == null || status === 401 || status === 403 || status === 429 || status >= 500;
}

/**
 * Dispatch several independent rounds without waiting for one to finish before
 * sending the next. Nothing is sent unless every manifest is valid. Tasks are
 * still created one POST at a time. A lane rejection does not hold back the
 * other rounds, but a broker-level failure stops the run before the next round.
 * @param {Array<{label: string, manifest: object, manifestDir?: string}>} inputs
 */
async function runJointDispatch(inputs, opts = {}) {
  const { fetchImpl, secret, dryRun = false, verify = false, readFile } = opts;
  const mode = dryRun ? 'dry-run' : 'dispatch';
  const planDecidedAt = new Date().toISOString();
  const rounds = inputs.map((input) => ({
    ...input,
    ...validateManifest(input.manifest, { manifestDir: input.manifestDir, readFile, planDecidedAt }),
  }));
  const errors = rounds.flatMap((round) => round.errors.map((error) => `${round.label}: ${error}`));
  if (errors.length === 0) errors.push(...jointRunErrors(rounds));
  const blocked = dryRun ? null : liveDispatchBlocker(fetchImpl, secret);
  if (blocked) errors.push(blocked);
  if (errors.length > 0) return { ok: false, exitCode: 1, mode, errors, rounds: [] };

  const outcomes = [];
  let stoppedAfter = null;
  for (const { manifest, manifestDir } of rounds) {
    const base = { roundId: manifest.roundId, subject: manifest.subject.trim() };
    if (stoppedAfter) {
      outcomes.push({ ...base, started: false, stoppedAfter, outcome: null });
      continue;
    }
    const outcome = await runDispatch(manifest, { fetchImpl, secret, dryRun, manifestDir, readFile, planDecidedAt });
    outcomes.push({ ...base, started: true, outcome });
    if (outcome.results.some(isBrokerLevelFailure)) stoppedAfter = manifest.roundId;
  }

  // Read back only after every round is out, so --verify never delays a send.
  if (verify && !dryRun) {
    for (const [index, entry] of outcomes.entries()) {
      if (!entry.started) continue;
      const sent = new Set(entry.outcome.results.filter((r) => r.classification !== CLASS_PREFLIGHT_EXCLUDED).map((r) => r.id));
      const lanes = entry.outcome.lanes.filter((lane) => sent.has(lane.id));
      entry.outcome.verify = await verifyRound(fetchImpl, rounds[index].manifest, secret, lanes);
    }
  }

  const ok = outcomes.every((entry) => entry.started && entry.outcome.ok);
  return { ok, exitCode: ok ? 0 : 1, mode, errors: [], rounds: outcomes };
}

// ─── Wait for completion (#2669 S4) ─────────────────────────────────────────

const DEFAULT_WAIT_MINUTES = 60;
const MAX_WAIT_MINUTES = 360;

/** When the round was ready to send: a stated planning instant, else the manifest's last write. */
function preparedAtOf({ manifest, writtenAtMs }) {
  const stated = Date.parse(manifest.defaults?.payload?.planDecidedAt ?? '');
  return Number.isFinite(stated) ? stated : writtenAtMs ?? null;
}

function writePrivateJson(dir, name, value) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, name);
  // Task records hold prompts and results: owner-only, also when overwriting.
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

/**
 * Wait for every dispatched lane of the given rounds, then report stage times
 * and whether each round is ready for a finalizer draft. Read-only.
 * @param {Array<{manifest: object, outcome: object, writtenAtMs?: number}>} rounds
 */
async function waitForRounds(rounds, opts) {
  const { fetchImpl, secret, timeoutMs, tasksDir, ...waitOpts } = opts;
  const lanes = rounds.flatMap((round) => {
    const excluded = new Set(round.outcome.results.filter((r) => r.classification === CLASS_PREFLIGHT_EXCLUDED).map((r) => r.id));
    return round.outcome.lanes.filter((lane) => !excluded.has(lane.id)).map((lane) => ({
      id: lane.id,
      target: lane.target.id,
      round,
      read: () => fetchTask(fetchImpl, round.manifest, secret, lane.id),
    }));
  });
  const { startedAt, states } = await waitForLanes(lanes, { ...waitOpts, timeoutMs });
  const reports = rounds.map((round) => {
    const own = states.filter((state) => state.lane.round === round);
    const tasks = own.map((state) => state.task).filter(Boolean);
    const report = {
      roundId: round.manifest.roundId,
      settled: own.every((state) => state.outcome === 'settled'),
      ...roundReadiness(tasks),
      lanes: own.map((state) => stageRow(state, { preparedAt: preparedAtOf(round), startedAt })),
    };
    if (tasksDir) report.tasksFile = writePrivateJson(tasksDir, `${encodeURIComponent(report.roundId)}.tasks.json`, tasks);
    return report;
  });
  return { ready: reports.every((report) => report.settled && report.ready), rounds: reports };
}

function printWait(wait) {
  const seconds = (ms) => (ms == null ? '-' : (ms / 1000).toFixed(1));
  for (const round of wait.rounds) {
    process.stdout.write(`\n== finished: ${round.roundId}. Seconds per stage\n\n${renderTable(round.lanes, [
      { header: 'lane id', get: (r) => r.id },
      { header: 'target', get: (r) => r.target },
      { header: 'status', get: (r) => (r.outcome === 'settled' ? r.status : `${r.status} (${r.outcome})`) },
      { header: 'before send', get: (r) => seconds(r.beforeSendMs) },
      { header: 'queue', get: (r) => seconds(r.queueMs) },
      { header: 'work', get: (r) => seconds(r.workMs) },
      { header: 'model', get: (r) => seconds(r.modelMs) },
      { header: 'detect', get: (r) => seconds(r.detectMs) },
    ])}\n\n`);
    if (round.settled && round.ready) {
      process.stdout.write(`ready for a finalizer draft: ${round.succeeded}/${round.required} lanes count. This is not a verdict.\n`);
      if (round.tasksFile) process.stdout.write(`next: node scripts/a2ad-finalizer-gate.mjs --tasks ${round.tasksFile} --round ${round.roundId} --draft <draft.md>\n`);
      continue;
    }
    process.stderr.write(`NOT READY: ${round.succeeded}/${round.required} lanes count.\n`);
    for (const lane of round.missing) process.stderr.write(`  ${lane.taskId}: ${lane.status} ${lane.evidenceClass}${lane.reason ? ` - ${lane.reason}` : ''}\n`);
  }
}

// ─── CLI ────────────────────────────────────────────────────────────────────

function serializeJoint(joint) {
  const rounds = joint.rounds.map(({ outcome, ...entry }) => ({ ...entry, ...(outcome ? serializeOutcome(outcome) : { ok: false }) }));
  return { ...joint, rounds };
}

function printJoint(joint) {
  if (joint.errors.length > 0) {
    process.stderr.write('joint dispatch validation failed; nothing was sent:\n');
    for (const error of joint.errors) process.stderr.write(`  - ${error}\n`);
    return;
  }
  joint.rounds.forEach((entry, index) => {
    process.stdout.write(`\n== round ${index + 1}/${joint.rounds.length}: ${entry.roundId} (${entry.subject})\n\n`);
    if (entry.started) printHuman(entry.outcome);
    else process.stderr.write(`NOT STARTED: broker-level failure in round ${entry.stoppedAfter}\n`);
  });
  if (joint.ok) {
    process.stdout.write(`\njoint ${joint.mode} complete: ${joint.rounds.length} round(s).\n`);
    return;
  }
  const incomplete = joint.rounds.filter((entry) => !entry.started || !entry.outcome.ok).map((entry) => entry.roundId);
  process.stderr.write(`\njoint ${joint.mode} INCOMPLETE: ${incomplete.join(', ')}. Exit 1. The same command can be repeated; existing lanes are reported as already-exists.\n`);
}

function printHuman(outcome) {
  if (outcome.errors.length > 0) {
    process.stderr.write('manifest validation failed:\n');
    for (const e of outcome.errors) process.stderr.write(`  - ${e}\n`);
    return;
  }

  if (outcome.mode === 'dry-run') {
    process.stdout.write('dry-run: manifest valid. Would create the following lanes:\n\n');
    const table = renderTable(outcome.lanes, [
      { header: 'order', get: (r) => r.order },
      { header: 'lane id', get: (r) => r.id },
      { header: 'target', get: (r) => r.target },
      { header: 'intent', get: (r) => r.intent },
    ]);
    process.stdout.write(`${table}\n\n`);
    process.stdout.write(`dry-run ok: ${outcome.lanes.length} lane(s) validated, no network performed.\n`);
    return;
  }

  process.stdout.write(`${renderDispatchTable(outcome.results)}\n\n`);
  const c = outcome.summary.counts;
  process.stdout.write(
    `counts: created=${c[CLASS_CREATED]} accepted-unconfirmed=${c[CLASS_ACCEPTED_UNCONFIRMED]} `
    + `already-exists=${c[CLASS_ALREADY_EXISTS]} preflight-excluded=${c[CLASS_PREFLIGHT_EXCLUDED]} `
    + `failed=${c[CLASS_FAILED]} / total=${outcome.results.length}\n`,
  );

  // Surface verify hints for accepted-unconfirmed lanes.
  for (const r of outcome.results) {
    if (r.classification === CLASS_ACCEPTED_UNCONFIRMED && r.verifyHint) {
      process.stdout.write(`  verify lane ${r.id}: ${r.verifyHint}\n`);
    }
    if (r.classification === CLASS_FAILED) {
      process.stderr.write(`  FAILED lane ${r.id}: status=${r.status ?? 'n/a'} code=${r.errorCode ?? 'n/a'}${r.detail ? ` detail=${r.detail}` : ''}\n`);
    }
    if (r.classification === CLASS_PREFLIGHT_EXCLUDED) {
      process.stdout.write(`  preflight-excluded lane ${r.id}: code=${r.errorCode ?? 'worker_readiness_failed'}${r.detail ? ` detail=${r.detail}` : ''}\n`);
    }
  }

  if (outcome.verify) {
    process.stdout.write(`\nround verify:\n${renderVerifyTable(outcome.verify)}\n`);
  }

  if (outcome.summary.allOk) {
    // Fail-closed: only an all-clear when nothing failed. The forbidden banner
    // string is intentionally never emitted anywhere in this tool.
    process.stdout.write(`\nround dispatch complete: all ${outcome.results.length} lane(s) accounted for.\n`);
  } else {
    process.stderr.write(`\nround dispatch INCOMPLETE: ${outcome.summary.counts[CLASS_FAILED]} lane(s) failed. Exit 1.\n`);
  }
}

// Strip nothing secret here — results/verify never contain the secret.
function serializeOutcome(outcome) {
  return {
    ok: outcome.ok,
    exitCode: outcome.exitCode,
    mode: outcome.mode,
    errors: outcome.errors,
    summary: outcome.summary,
    results: outcome.results,
    plannedLanes: outcome.mode === 'dry-run' ? outcome.lanes : undefined,
    verify: outcome.verify,
  };
}

function usage(exitCode) {
  const out = exitCode === 0 ? process.stdout : process.stderr;
  out.write(`Usage: npm run dispatch:round -- --manifest <file> [--manifest <file> ...] [--dry-run] [--verify] [--json]

Read docs/agent-manual.md in this checkout before using A2A Nexus.

Manifest-driven, fail-closed parent-round dispatch. Prompts/messages live in the
manifest as plain strings (zero shell interpolation). The edge secret is read
from A2A_EDGE_SECRET only (never a CLI flag, never logged).

Options:
  --manifest <file>          JSON manifest: { roundId, brokerUrl, requester, defaults?, lanes[] }
                             Repeat it (up to ${MAX_JOINT_ROUNDS}) to send independent read-only analysis rounds together. Each manifest then needs a unique "subject" and the same brokerUrl; nothing is sent unless all are valid (#2669).
  --worker-readiness <file>  Optional a2a-worker-readiness-preflight JSON result; ok:false rows are preflight-excluded before POST /tasks. github-propose-patch lanes additionally require a canonical implementationCapability profile on the selected row (#1597).
  --dry-run                  Validate the manifest and print the would-create table; no network.
  --verify                   After dispatch, re-fetch each dispatched lane and print a round status table.
  --wait                     After a complete dispatch, poll until every lane is settled, then print the seconds spent per stage and whether the round is ready for a finalizer draft. Read-only (#2669).
  --wait-timeout-min <n>     Give up waiting after n minutes (1-${MAX_WAIT_MINUTES}, default ${DEFAULT_WAIT_MINUTES}).
  --tasks-dir <dir>          With --wait: save each round's task records there (owner-only) for a2ad-finalizer-gate.mjs. They contain prompts and results.
  --json                     Emit machine-readable JSON instead of tables.

Exit: 0 only when every lane is created / already-exists / accepted-unconfirmed
or preflight-excluded and the total is fully accounted for; any failed lane exits 1.
With several manifests, a round that was not started also exits 1. With --wait,
exit 0 also needs every round to be ready for a finalizer draft.
`);
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      options: {
        manifest: { type: 'string', short: 'm', multiple: true, default: [] },
        'worker-readiness': { type: 'string', default: '' },
        'dry-run': { type: 'boolean', default: false },
        verify: { type: 'boolean', default: false },
        wait: { type: 'boolean', default: false },
        'wait-timeout-min': { type: 'string', default: String(DEFAULT_WAIT_MINUTES) },
        'tasks-dir': { type: 'string', default: '' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    usage(1);
    process.exit(1);
  }

  const { values } = parsed;
  if (values.help) {
    usage(0);
    process.exit(0);
  }
  const files = values.manifest.filter(hasText);
  if (files.length === 0) {
    process.stderr.write('error: --manifest <file> is required\n');
    usage(1);
    process.exit(1);
  }

  const waitMinutes = Number(values['wait-timeout-min']);
  if (!Number.isInteger(waitMinutes) || waitMinutes < 1 || waitMinutes > MAX_WAIT_MINUTES) {
    process.stderr.write(`error: --wait-timeout-min must be a whole number from 1 to ${MAX_WAIT_MINUTES}\n`);
    process.exit(1);
  }
  if (hasText(values['tasks-dir']) && !values.wait) {
    process.stderr.write('error: --tasks-dir needs --wait\n');
    process.exit(1);
  }

  const readJson = (file, what) => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      process.stderr.write(`error: cannot read/parse ${what}: ${error.message}\n`);
      process.exit(1);
    }
  };
  const inputs = files.map((file, index) => {
    const label = `manifest ${index + 1} (${file})`;
    return {
      label,
      manifest: readJson(file, files.length > 1 ? label : 'manifest'),
      manifestDir: path.dirname(path.resolve(file)),
      writtenAtMs: fs.statSync(file).mtimeMs,
    };
  });
  if (hasText(values['worker-readiness'])) {
    const workerReadiness = readJson(values['worker-readiness'], '--worker-readiness');
    for (const { manifest } of inputs) manifest.workerReadiness = workerReadiness;
  }

  const opts = {
    fetchImpl: typeof fetch === 'function' ? fetch : undefined,
    secret: process.env.A2A_EDGE_SECRET,
    dryRun: values['dry-run'],
    verify: values.verify,
  };
  const joint = inputs.length > 1;
  const outcome = joint
    ? await runJointDispatch(inputs, opts)
    : await runDispatch(inputs[0].manifest, { ...opts, manifestDir: inputs[0].manifestDir });
  if (!values.json) (joint ? printJoint : printHuman)(outcome);

  let wait = null;
  if (values.wait && !opts.dryRun) {
    if (outcome.ok) {
      const rounds = inputs.map((input, index) => ({ ...input, outcome: joint ? outcome.rounds[index].outcome : outcome }));
      wait = await waitForRounds(rounds, {
        ...opts,
        timeoutMs: waitMinutes * 60_000,
        tasksDir: values['tasks-dir'],
        onStatus: (lane, status, elapsedMs) => process.stderr.write(`[wait ${Math.round(elapsedMs / 1000)}s] ${lane.id} ${status}\n`),
      });
      if (!values.json) printWait(wait);
    } else {
      process.stderr.write('not waiting: the dispatch is incomplete\n');
    }
  }

  if (values.json) {
    const result = joint ? serializeJoint(outcome) : serializeOutcome(outcome);
    process.stdout.write(`${JSON.stringify(wait ? { ...result, wait } : result, null, 2)}\n`);
  }
  process.exit(wait && !wait.ready ? 1 : outcome.exitCode);
}

const invokedDirectly = process.argv[1]
  && (process.argv[1].endsWith('a2a-dispatch-round.mjs') || process.argv[1].endsWith('a2a-dispatch-round'));
if (invokedDirectly) {
  main();
}

export {
  runDispatch,
  runJointDispatch,
  MAX_JOINT_ROUNDS,
  waitForRounds,
  validateManifest,
  buildCreateTaskBody,
  dispatchLane,
  fetchTask,
  verifyRound,
  deriveLaneId,
  summarize,
  CLASS_CREATED,
  CLASS_ACCEPTED_UNCONFIRMED,
  CLASS_ALREADY_EXISTS,
  CLASS_FAILED,
  CLASS_PREFLIGHT_EXCLUDED,
  A2A_REQUESTER_ROLES,
};
