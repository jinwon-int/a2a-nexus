import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, chown, lstat, mkdir, open, writeFile, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { runContainerWithRetry } from "./container-retry.js";
import { pruneFailureOutputLogs, writeFailureOutputLog } from "./failure-output-log.js";
import { buildContainerScript, jsonArgvToScript } from "./script-generators.js";
// Re-exported to preserve the public surface (runner.test.ts / engine-contract.test.ts
// import these from ./runner.js); the implementations now live in script-generators.ts.
export { buildContainerScript, jsonArgvToScript };
import { CLAUDE_CREDENTIALS_FILE_MOUNT_TARGET, CLAUDE_OAUTH_TOKEN_MOUNT_TARGET } from "./config.js";
import { normalizeTask } from "./task-normalizer.js";
import { CLAUDE_CREDENTIAL_REFRESH_MARGIN_MS, evaluateClaudeCredentialWindow } from "./ops.js";
import { formatClaudeHostRefreshSummary, maybeRefreshClaudeCredentialOnHost, type ClaudeHostRefreshResult } from "./claude-host-refresh.js";
import { collectGitHubEvidence } from "./github-evidence.js";
import { sanitizeSourcePublicExecutionPreflight } from "./source-public-preflight.js";
import { expandTask, resolveTemplate, buildTemplateExpansionEvidence } from "./task-templates.js";
import { buildExecutionProof } from "./execution-proof.js";
import { detectEmbeddedModelTimeoutNoFallback } from "./failure-classification.js";
import { boundRedacted, redactAndBound, redactSecrets, writeSetViolations } from "./redaction.js";
import {
  cleanupCodexCredentialRuntime,
  commitCodexCredentialRefresh,
  prepareCodexCredentialRuntime,
  withCodexCredentialRuntime,
} from "./codex-credential-refresh.js";
import { checkEgressProxyReady, egressEnabled, egressNotReadyMessage, prepareEgressRunCredentials } from "./egress-runtime.js";
import {
  EXECUTION_TELEMETRY_ARTIFACT,
  extractExecutionTelemetryLine,
  isRunnerExecutionTelemetry,
  normalizeRunnerExecutionTelemetry,
} from "./execution-telemetry.js";
export { RESULT_STREAM_LIMIT, redactAndBound, redactSecrets } from "./redaction.js";
import type { ArtifactEvidencePart, ArtifactManifest, ArtifactManifestEntry, ArtifactManifestStatus, CleanupRehearsalEvidence, GitHubCommentProjection, GitHubCommentProjectionKind, NormalizedRunnerTask, ResultSummary, RunnerBudgetEvidence, RunnerClaudeTurnBudgetDiagnostic, RunnerConfig, RunnerContainedSubagentRole, RunnerContinuationEvidence, RunnerDiffHygieneEvidence, RunnerEvidenceHints, RunnerExecutionTelemetry, RunnerPostPatchVerificationEvidence, RunnerReceiptTrace, RunnerReproducibilityMetadata, RunnerResult, RunnerSubagentReport, RunnerTask, SourcePublicApprovalDecision, SourcePublicApprovalPacket, SourcePublicApprovalRehearsal, SourcePublicExecutionPreflight } from "./types.js";

export interface StructuredSubagentReportOptions {
  maxCount: number;
  maxOutputBytes: number;
  allowedRoles: RunnerContainedSubagentRole[];
}

function boundUtf8(value: string, maxBytes: number): string {
  const limit = Math.max(0, Math.floor(maxBytes));
  let output = "";
  let used = 0;
  for (const codePoint of value) {
    const bytes = Buffer.byteLength(codePoint, "utf8");
    if (used + bytes > limit) break;
    output += codePoint;
    used += bytes;
  }
  return output;
}

/**
 * Extract the bridge's structured helper report from the raw container stream
 * before the generic 8KB stdout view is truncated. The additive RunnerResult
 * field is already redacted and byte-bounded; the broker still performs the
 * authoritative task/worker/plan binding and final redaction/assembly gate.
 *
 * Accepts either output shape (piri fanout WS5, #1836):
 * - claude envelope: {"payloads":[{"text":"<final answer JSON>"}]} where the
 *   final answer carries subagentReport (the claude-code lane, unchanged);
 * - bare final-answer JSON (the piri `-p` stdout shape): the schema-validated
 *   final answer object itself carries an optional top-level subagentReport
 *   block. A stdout wrapper script was rejected by design — this is the
 *   additive parsing path instead.
 */
/**
 * Every balanced top-level JSON object in free text, in order (string/
 * escape aware). The container stdout mixes pipeline narration AND other
 * JSON emits (the bridge's turn-budget diagnostic can land on stdout before
 * the envelope) around the payload — a strict whole-stream JSON.parse finds
 * nothing, and stopping at the FIRST balanced object grabs the wrong one.
 * Mirrors piri's extractJsonCandidate scanning approach (#1855 field canary:
 * the report otherwise never reaches the broker's WS5 gate and an authorized
 * fanout fails as subagent_report_missing despite a clean bridge envelope).
 */
function* balancedJsonObjects(text: string): Generator<Record<string, unknown>> {
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf("{", cursor);
    if (start === -1) return;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          try {
            const parsed = JSON.parse(text.slice(start, i + 1)) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              yield parsed as Record<string, unknown>;
            }
          } catch {
            // unparseable candidate — keep scanning
          }
          cursor = i + 1;
          break;
        }
      }
    }
    if (depth !== 0) return; // unbalanced tail — nothing more to yield
  }
}

export function extractStructuredSubagentReport(
  stdout: string,
  options: StructuredSubagentReportOptions,
): RunnerSubagentReport | undefined {
  try {
    const strict = JSON.parse(stdout.trim()) as unknown;
    if (strict && typeof strict === "object" && !Array.isArray(strict)) {
      const extracted = subagentReportFromPayloadObject(strict as Record<string, unknown>, options);
      if (extracted !== undefined) return extracted;
    }
  } catch {
    // Noisy container stream (pipeline narration and other JSON emits around
    // the payload): fall back to scanning every balanced JSON object.
  }
  for (const parsed of balancedJsonObjects(stdout)) {
    const extracted = subagentReportFromPayloadObject(parsed, options);
    if (extracted !== undefined) return extracted;
  }
  return undefined;
}

const SUBAGENT_ENTRY_STATUSES = new Set(["complete", "blocked", "failed", "skipped"]);

function subagentReportFromPayloadObject(
  parsed: Record<string, unknown>,
  options: StructuredSubagentReportOptions,
): RunnerSubagentReport | undefined {
    let payload: Record<string, unknown> | undefined;
    if (Array.isArray(parsed.payloads)) {
      const payloads = parsed.payloads;
      const first = payloads[0];
      if (!first || typeof first !== "object" || Array.isArray(first)) return undefined;
      const text = (first as Record<string, unknown>).text;
      if (typeof text !== "string") return undefined;
      let inner: unknown;
      try {
        inner = JSON.parse(text);
      } catch {
        return undefined;
      }
      if (!inner || typeof inner !== "object" || Array.isArray(inner)) return undefined;
      payload = inner as Record<string, unknown>;
    } else if (parsed.subagentReport !== undefined) {
      payload = parsed;
    } else {
      return undefined;
    }
    const report = payload.subagentReport;
    if (!report || typeof report !== "object" || Array.isArray(report)) return undefined;
    const record = report as Record<string, unknown>;
    const count = Number(record.count);
    const entriesRaw = record.entries;
    if (!Number.isInteger(count) || count < 0 || count > options.maxCount) return undefined;
    if (!Array.isArray(entriesRaw) || entriesRaw.length !== count) return undefined;
    const allowedRoles = new Set(options.allowedRoles);
    const seenIds = new Set<string>();
    const entries: RunnerSubagentReport["entries"] = [];
    for (const candidate of entriesRaw) {
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return undefined;
      const item = candidate as Record<string, unknown>;
      const role = typeof item.role === "string" ? item.role.trim() as RunnerContainedSubagentRole : undefined;
      const id = typeof item.id === "string" ? item.id.trim() : "";
      const status = typeof item.status === "string" ? item.status.trim().toLowerCase() : "complete";
      const output = typeof item.output === "string" ? item.output : undefined;
      const rawWriteSet = Array.isArray(item.writeSet)
        && item.writeSet.every((path) => typeof path === "string" && path.trim().length > 0)
        ? item.writeSet.map((path) => String(path).trim())
        : item.writeSet === undefined
          ? []
          : undefined;
      if (!role || !allowedRoles.has(role)) return undefined;
      if (!/^[A-Za-z0-9._:-]{1,128}$/.test(id) || seenIds.has(id)) return undefined;
      if (!rawWriteSet || !SUBAGENT_ENTRY_STATUSES.has(status) || output === undefined) return undefined;
      const writeSet = rawWriteSet.map((path) => redactSecrets(path));
      const redactedOutput = redactSecrets(output);
      const redacted = redactedOutput !== output || writeSet.some((path, index) => path !== rawWriteSet[index]);
      const boundedOutput = boundUtf8(redactedOutput, options.maxOutputBytes);
      const truncated = Buffer.byteLength(redactedOutput, "utf8") > Buffer.byteLength(boundedOutput, "utf8");
      seenIds.add(id);
      entries.push({
        role,
        id,
        writeSet,
        status: status as RunnerSubagentReport["entries"][number]["status"],
        output: boundedOutput,
        redacted,
        truncated,
      });
    }
    return { count, entries, ...writeSetViolations(payload.contractViolations) };
}

export async function runTask(config: RunnerConfig, task: RunnerTask): Promise<RunnerResult> {
  validateTask(task);

  // ── Non-Docker worker profile guard ───────────────────────────────
  // Reject Hermes/native A2A worker tasks early with a proper Block
  // outcome before any container is started.
  // Parent: a2a-docker-runner#340
  // Parent: a2a-plane#464
  if (task.workerProfile !== undefined && task.workerProfile !== "docker") {
    const blockError = `Docker runner cannot execute tasks with workerProfile "${task.workerProfile}". ` +
      `This task requires a Hermes/native A2A worker runtime. ` +
      `Supported runner profile: docker.`;
    return buildWorkerProfileBlockResult(task, task.workerProfile, blockError);
  }

  // ── Template Expansion (Team1 workerAlpha lane, A2A R23) ────────────────
  // Parent: a2a-docker-runner#261
  // Parent: a2a-plane#335
  let expandedTask: RunnerTask | undefined;
  let templateExpansionEv: ReturnType<typeof buildTemplateExpansionEvidence> | undefined;
  if (task.template || task.inlineTemplate) {
    expandedTask = expandTask(task);
    const template = resolveTemplate(task);
    if (template) {
      templateExpansionEv = buildTemplateExpansionEvidence(task, expandedTask, template);
    }
  }

  const normalizedTask = sanitizeSubagentContextBrief(normalizeTask(expandedTask ?? task));

  // #2395: with egress mode on, refuse to start (before any workDir, container,
  // or model call) unless the internal network and the proxy are in place and
  // the proxy runs in the same mode. A missing proxy would otherwise surface as
  // an opaque in-container network failure after the run already started.
  if (egressEnabled(config)) {
    const readiness = await checkEgressProxyReady(config);
    if (!readiness.ready) throw new Error(egressNotReadyMessage(readiness));
  }

  // #2234 slice 3: the container cannot refresh the Claude OAuth credential
  // (the profile strips the refresh token), so refuse to START a claude-code
  // task whose access token would expire inside the task timeout + margin.
  // Deferred before any workDir/container work; retry after a host session
  // refreshes the credential. #2373: an opt-in host-side trigger may first
  // nudge the host CLI to refresh; the task proceeds only when it did.
  // #2373 option 2: with a long-lived OAuth token file the /login credential is
  // irrelevant, so both are skipped; only a KNOWN token expiry inside the task
  // window (from `<token file>.meta.json`) defers the task.
  if (config.commandProfile === "claude-code" && config.claudeOauthTokenFile) {
    const taskTimeoutMs = normalizedTask.timeoutMs ?? config.defaultTimeoutMs;
    const expiresAtMs = config.claudeOauthTokenMeta?.expiresAt ? Date.parse(config.claudeOauthTokenMeta.expiresAt) : Number.NaN;
    const requiredUntilMs = Date.now() + taskTimeoutMs + CLAUDE_CREDENTIAL_REFRESH_MARGIN_MS;
    if (Number.isFinite(expiresAtMs) && expiresAtMs <= requiredUntilMs) {
      return buildClaudeOauthTokenWindowBlockResult(task, {
        expiresAt: new Date(expiresAtMs).toISOString(),
        requiredUntil: new Date(requiredUntilMs).toISOString(),
      });
    }
  } else if (config.commandProfile === "claude-code") {
    const taskTimeoutMs = normalizedTask.timeoutMs ?? config.defaultTimeoutMs;
    const window = await evaluateClaudeCredentialWindow(config, taskTimeoutMs);
    if (window.blocked) {
      const hostRefresh = await maybeRefreshClaudeCredentialOnHost(config, { ...window, taskTimeoutMs });
      if (!hostRefresh.refreshed) return buildClaudeCredentialWindowBlockResult(task, window, hostRefresh);
    }
  }

  const root = resolve(config.rootDir);
  const runToken = createRunToken();
  const safeTaskId = safeId(task.id);
  const taskRoot = join(root, safeTaskId);
  const workDir = join(taskRoot, runToken);
  await mkdir(taskRoot, { recursive: true, mode: 0o700 });
  await mkdir(workDir, { recursive: false, mode: 0o700 });
  // 0600: the raw task payload is the *unredacted* one (the sanitized copy is
  // artifacts/task.json). It can carry prompts, repo/branch targets and
  // task.env values, so it must not be world-readable on a shared runner host
  // via the default 0644 umask (BUG-B7).
  await writeFile(join(workDir, "task.json"), JSON.stringify(normalizedTask, null, 2), { mode: 0o600 });
  await materializeSubagentContextBrief(workDir, normalizedTask);
  await writeFile(join(workDir, "run.json"), JSON.stringify({
    taskId: task.id,
    safeTaskId,
    runToken,
    createdAt: new Date().toISOString(),
    ...(config.buildMetadata ? { runnerBuild: config.buildMetadata } : {}),
  }, null, 2));

  // Write safe patch command script if configured.
  // Priority: commandScript > commandJson > commandTemplate (legacy eval).
  if (config.commandScript) {
    await writeFile(join(workDir, "patch-command.sh"), config.commandScript, { mode: 0o700 });
  } else if (config.commandJson) {
    const jsonScript = jsonArgvToScript(config.commandJson);
    await writeFile(join(workDir, "patch-command.sh"), jsonScript, { mode: 0o700 });
  }

  const script = buildContainerScript(normalizedTask);
  await writeFile(join(workDir, "run.sh"), script, { mode: 0o700 });
  await prepareWorkDirForContainerUser(workDir, config.user);

  const codexCredentialRuntime = config.commandProfile === "codex" && config.codexProfile?.configDir
    ? await prepareCodexCredentialRuntime(config.codexProfile.configDir, config.user)
    : undefined;
  const executionConfig = codexCredentialRuntime
    ? withCodexCredentialRuntime(config, codexCredentialRuntime)
    : config;
  // #2395: per-run proxy credential; removed in every exit path below.
  const egressCredentials = egressEnabled(executionConfig)
    ? await prepareEgressRunCredentials(executionConfig, runToken)
    : undefined;
  let args: string[];
  let proofSigningKeyPem: string | undefined;
  try {
    args = buildRunArgs(executionConfig, normalizedTask, workDir, runToken, egressCredentials?.envFile);
    // Load the execution-proof signing key BEFORE the container runs (BUG-B7).
    // It used to be read at proof-build time, i.e. after a full task execution:
    // a missing/unreadable key file threw out of runTask only once the container
    // had already cloned, patched and possibly pushed a PR — burning the whole
    // run on a config error that is knowable up front. Fail fast instead.
    proofSigningKeyPem = config.proofSigningKeyFile
      ? readProofSigningKey(config.proofSigningKeyFile)
      : undefined;
  } catch (error) {
    await egressCredentials?.cleanup();
    throw error;
  }
  const timeoutMs = normalizedTask.timeoutMs ?? config.defaultTimeoutMs;
  const engine = config.engine ?? "docker";
  // Use retry harness for transient container failures.
  // runContainerWithRetry handles backoff, jitter, and retry evidence tracking.
  let execution: Awaited<ReturnType<typeof runContainerWithRetry>>;
  try {
    execution = await runContainerWithRetry(engine, args, timeoutMs);
    if (codexCredentialRuntime) {
      try {
        await commitCodexCredentialRefresh(codexCredentialRuntime);
      } catch (error) {
        // A rejected credential refresh (e.g. the validator finds a changed
        // protected field) must NOT discard an otherwise-successful run — the
        // container may already have opened a PR. Skip persisting the refresh
        // and surface it, rather than throwing out of runTask (BUG-16).
        console.warn(`[a2a-docker-runner] codex credential refresh not committed: ${redactSecrets((error as Error).message)}`);
      }
    }
  } finally {
    if (codexCredentialRuntime) {
      await cleanupCodexCredentialRuntime(codexCredentialRuntime);
    }
    await egressCredentials?.cleanup();
  }
  const { result: completed, retryEvidence } = execution;
  const subagentReport = config.containedSubagents?.enabled
    ? extractStructuredSubagentReport(completed.stdout, {
        maxCount: config.containedSubagents.maxCount,
        maxOutputBytes: config.containedSubagents.outputBytes,
        allowedRoles: config.containedSubagents.roles,
      })
    : undefined;
  await writeSanitizedTaskArtifact(workDir, normalizedTask);
  // S3 (#1601) ceremony-latency instrumentation: the container script touches
  // /work/.a2a-first-model-call right before the first model call, so its mtime
  // approximates the first-model-call time. Measurement-only: any read failure
  // (marker absent on the commands=none path, unreadable, ...) leaves the field
  // absent instead of failing the run.
  let firstModelCallAt: string | undefined;
  try {
    const marker = await stat(join(workDir, ".a2a-first-model-call"));
    firstModelCallAt = marker.mtime.toISOString();
  } catch {
    // Marker not present — field stays absent (additive run.json contract).
  }
  const evidenceAssemblyStartedAt = Date.now();
  // #2083: the five evidence reads are mutually independent — run them
  // concurrently instead of serially awaiting each one.
  const [claudeTurnBudgetArtifact, executionTelemetryArtifact, artifactEntries, postPatchVerification, diffHygiene, reproducibility] = await Promise.all([
    readArtifactJson<RunnerClaudeTurnBudgetDiagnostic>(workDir, "claude-turn-budget.json", isClaudeTurnBudgetDiagnostic),
    readArtifactJson<RunnerExecutionTelemetry>(workDir, EXECUTION_TELEMETRY_ARTIFACT, isRunnerExecutionTelemetry, 64 * 1024),
    listArtifacts(workDir),
    readArtifactJson<RunnerPostPatchVerificationEvidence>(workDir, "post-patch-verification.json", isPostPatchVerificationEvidence),
    readArtifactJson<RunnerDiffHygieneEvidence>(workDir, "diff-hygiene.json", isDiffHygieneEvidence),
    buildReproducibilityMetadata(config, normalizedTask, workDir),
  ]);
  // S3 (#1601): wall-clock ms spent assembling execution evidence (bounded
  // artifact reads above). Integer ms; surfaced via run.json.
  const evidenceAssemblyMs = Math.max(0, Math.round(Date.now() - evidenceAssemblyStartedAt));
  const claudeTurnBudget = claudeTurnBudgetArtifact
    ?? extractClaudeTurnBudgetDiagnostic(completed.stderr);
  // #2518: same precedence as the turn budget — the artifact, else the
  // bridge's stderr line. Recorded on every outcome (done, failed,
  // budget_limited): the tokens were spent either way.
  const executionTelemetry = normalizeRunnerExecutionTelemetry(executionTelemetryArtifact)
    ?? extractExecutionTelemetryLine(completed.stderr);
  const maxTurnsStopped = (
    claudeTurnBudget?.outcome === "failure"
    && claudeTurnBudget.failureReason === "max_turns"
  ) || /(?:^|\n)terminal_reason=max_turns(?:\n|$)/.test(completed.stderr);
  const safeCheckpointAvailable = maxTurnsStopped
    && claudeTurnBudget?.checkpointRef === "artifacts/claude-max-turn-checkpoint.json"
    && await hasSafeClaudeMaxTurnCheckpoint(workDir);
  const checkpointRef = maxTurnsStopped
    && safeCheckpointAvailable
    ? "artifacts/claude-max-turn-checkpoint.json" as const
    : undefined;
  const artifacts = artifactEntries.map((entry) => entry.path);
  // runContainerWithRetry already redacted the captured streams at spawn time,
  // so bounding is the only remaining pass here.
  const stdout = boundRedacted(completed.stdout);
  const stderr = boundRedacted(completed.stderr);
  const detectedPrUrls = extractPrUrls(completed.stdout);
  const prUrlCandidates = !maxTurnsStopped && shouldTreatDetectedPrUrlAsCanonical(
    normalizedTask,
    completed.stdout,
    completed.stderr,
    detectedPrUrls[0],
  )
    ? detectedPrUrls
    : [];
  const pushedBranch = extractPushedBranch(completed.stdout);
  const budgetStop = inferBudgetStopEvidence(stdout, stderr)
    ?? (maxTurnsStopped && claudeTurnBudget
      ? {
          budget: {
            limitKind: "turn" as const,
            limit: String(claudeTurnBudget.effectiveMaxTurns),
            ...(claudeTurnBudget.turnsUsed !== undefined ? { used: String(claudeTurnBudget.turnsUsed) } : {}),
            reason: "max_turns",
          },
          continuation: {
            recommended: true,
            requiresApproval: true,
            ...(checkpointRef
              ? { nextPrompt: `Deliberately verify ${checkpointRef} against its exact base commit before retrying.` }
              : {}),
          },
        }
      : undefined);
  const receiptTrace = sanitizeReceiptTrace(normalizedTask.receiptTrace ?? parseReceiptTraceEnv(normalizedTask.env));
  const manifest = await buildArtifactManifest(workDir, artifacts, {
    task: normalizedTask,
    status: budgetStop ? "budget_limited" : completed.timedOut ? "failed" : completed.code === 0 ? "done" : "failed",
    stdout,
    stderr,
    receiptTrace,
    postPatchVerification,
    diffHygiene,
    reproducibility,
    claudeTurnBudget,
    executionTelemetry,
    checkpointRef,
    ...(budgetStop ? budgetStop : {}),
    artifactSizes: new Map(artifactEntries.map((entry) => [entry.path, entry.sizeBytes])),
  });
  await writeArtifactManifest(workDir, manifest);
  const retryAttempted = retryEvidence.totalAttempts > 1;
  const resultSummary = buildResultSummary(completed, stdout, stderr, artifacts, manifest, config.buildMetadata);
  if (retryAttempted) {
    resultSummary.containerRetryEvidence = retryEvidence;
  }

  const runFailed = maxTurnsStopped || completed.code !== 0 || completed.timedOut;
  // Already-redacted streams (see above): one combined string serves both the
  // actionable error and the failure-output log without re-running redaction.
  const redactedCombinedOutput = runFailed
    ? [completed.stderr, completed.stdout].filter(Boolean).join("\n").trim()
    : "";

  const result: RunnerResult = {
    ok: !runFailed,
    taskId: task.id,
    status: completed.timedOut
      ? "timeout"
      : !maxTurnsStopped && completed.code === 0
        ? "completed"
        : "failed",
    workDir,
    exitCode: completed.code,
    signal: completed.signal,
    stdout,
    stderr,
    ...(subagentReport ? { subagentReport } : {}),
    artifacts,
    artifactManifest: manifest,
    resultSummary,
    runnerBuild: config.buildMetadata,
    ...(prUrlCandidates.length > 0 ? { prUrlCandidates } : {}),
    ...(pushedBranch ? { pushedBranch } : {}),
    ...(claudeTurnBudget ? { claudeTurnBudget } : {}),
    ...(executionTelemetry ? { executionTelemetry } : {}),
    ...(maxTurnsStopped ? { terminalReason: "max_turns" as const } : {}),
    ...(checkpointRef ? { checkpointRef } : {}),
    error: maxTurnsStopped
      ? `Claude Code max-turn budget exhausted; task remains failed (terminal_reason=max_turns).${checkpointRef ? ` Safe checkpoint: ${checkpointRef}.` : ""}`
      : completed.code === 0 && !completed.timedOut
        ? undefined
        : buildActionableError(engine, config.image, completed, redactedCombinedOutput),
  };

  if (!result.ok) {
    // #1610 item 2: containers are --rm, so persist the failed run's output
    // on the worker host (redacted, tail-bounded) and keep the volume capped.
    await writeFailureOutputLog(workDir, {
      // TAIL-bounded, so the actual error at the end of the output survives (#1610)
      redactedCombined: redactedCombinedOutput,
      maxBytes: config.failureLogMaxBytes,
    });
    await pruneFailureOutputLogs(root, config.failureLogKeep);
  }

  if (isMissingPatchCommand(stdout, stderr)) {
    result.ok = false;
    result.status = "failed";
    result.error = "GitHub patch task reached the default pipeline, but no coding-agent patch command was configured. Configure A2A_DOCKER_RUNNER_PATCH_COMMAND_SCRIPT or A2A_DOCKER_RUNNER_PATCH_COMMAND_JSON and retry.";
  }

  // Collect structured GitHub evidence for propose_patch / github-propose-patch mode.
  const github = await collectGitHubEvidence(config, normalizedTask, result);
  if (github) {
    result.github = github;
    // Only metadata-verified PR evidence becomes canonical at the top level.
    if (github.prUrl) {
      result.prUrl = github.prUrl;
      result.artifactManifest = {
        ...result.artifactManifest!,
        prUrl: github.prUrl,
        ...(github.branch ? { branch: github.branch } : {}),
      };
    }
    // Non-zero recovery is allowed only after GitHub confirms that the PR
    // targets the declared repo and uses the exact explicitly pushed branch.
    const prUrlRecoveredAfterNonzero = Boolean(
      !maxTurnsStopped
      && github.outcome === "pr"
      && github.prUrl
      && !completed.timedOut
      && completed.code !== 0,
    );
    if (prUrlRecoveredAfterNonzero) {
      result.ok = true;
      result.status = "completed";
      result.error = undefined;
      result.resultSummary = {
        ...result.resultSummary!,
        status: "done",
      };
      result.artifactManifest = {
        ...result.artifactManifest!,
        status: "done",
        summary: `Runner recovered verified PR evidence after post-PR failure: ${github.prUrl}`,
      };
      if (result.github.validation) result.github.validation.status = "completed";
    }
    // Fail closed: GitHub patch tasks must end with PR/Done/Block evidence.
    if (github.outcome === "missing_evidence" || github.outcome === "evidence_url_unverified") {
      result.ok = false;
      result.status = "failed";
      if (!maxTurnsStopped) {
        result.error = github.outcome === "evidence_url_unverified"
          ? "evidence_url_unverified: reported PR evidence did not match the declared repository and explicitly pushed branch."
          : "GitHub patch task completed without PR/Done/Block evidence. Treating as failed closed until canonical evidence is available.";
      }
      if (result.github.validation) {
        result.github.validation.status = result.status;
      }
    }
    const evidenceHints = buildRunnerEvidenceHints(normalizedTask, result);
    const githubCommentProjection = buildGitHubCommentProjection(normalizedTask, result);
    if (evidenceHints || githubCommentProjection) {
      result.artifactManifest = { ...result.artifactManifest!, ...(evidenceHints ? { evidenceHints } : {}), ...(githubCommentProjection ? { githubCommentProjection } : {}) };
      result.resultSummary = { ...result.resultSummary!, ...(evidenceHints ? { evidenceHints } : {}), ...(githubCommentProjection ? { githubCommentProjection } : {}) };
      await writeArtifactManifest(workDir, result.artifactManifest);
    }
  }

  // ── Execution Proof (Team1 workerAlpha lane, A2A R23) ──────────────────
  // Parent: a2a-docker-runner#261
  // Parent: a2a-plane#335
  const executionProof = buildExecutionProof({
    task: normalizedTask,
    result,
    expanded: expandedTask,
    runToken,
    // Read pre-execution (see proofSigningKeyPem above) — never re-read here.
    ...(proofSigningKeyPem !== undefined
      ? {
          signingKeyPem: proofSigningKeyPem,
          signingKid: config.proofSigningKid,
        }
      : {}),
  });
  result.executionProof = executionProof;
  result.templateExpansion = templateExpansionEv;
  if (result.artifactManifest) {
    result.artifactManifest = {
      ...result.artifactManifest,
      executionProof,
    };
    await writeArtifactManifest(workDir, result.artifactManifest);
  }

  // S3 (#1601): merge ceremony-latency metrics into run.json additively and
  // atomically (temp + rename). run.json must stay valid JSON for scanner/ops
  // consumers; a merge failure here is telemetry-only and must never flip a
  // finished run's verdict, so it is swallowed by design.
  try {
    const runJsonPath = join(workDir, "run.json");
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(await readFile(runJsonPath, "utf8")) as Record<string, unknown>;
    } catch {
      // Missing or malformed run.json: rebuild from the known base fields so
      // the merged file remains a valid JSON object.
      payload = { taskId: task.id, safeTaskId, runToken };
    }
    if (firstModelCallAt !== undefined) payload.firstModelCallAt = firstModelCallAt;
    if (evidenceAssemblyMs !== undefined) payload.evidenceAssemblyMs = evidenceAssemblyMs;
    const tmpPath = `${runJsonPath}.tmp-${runToken}`;
    await writeFile(tmpPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
    try {
      await rename(tmpPath, runJsonPath);
    } catch (error) {
      await unlink(tmpPath).catch(() => {});
      throw error;
    }
  } catch {
    // Non-fatal: run.json latency metrics are best-effort instrumentation.
  }
  // S3 (#1601): mirror the latency metrics onto the in-process result so
  // direct callers see the same fields the run.json contract exposes.
  if (firstModelCallAt !== undefined) result.firstModelCallAt = firstModelCallAt;
  if (evidenceAssemblyMs !== undefined) result.evidenceAssemblyMs = evidenceAssemblyMs;

  return result;
}

export async function prepareWorkDirForContainerUser(workDir: string, user?: string): Promise<void> {
  const parsed = parseNumericContainerUser(user);
  if (!parsed) return;

  await chownTreeBestEffort(workDir, parsed.uid, parsed.gid);
}

function requireFullyRedactedSubagentBrief(brief: string): string {
  const runnerRedacted = redactSecrets(brief);
  if (runnerRedacted !== brief) {
    throw new Error("task.subagentContextBrief is not fully redacted at the broker boundary");
  }
  return brief;
}

export function sanitizeSubagentContextBrief<T extends RunnerTask>(task: T): T {
  const brief = task.subagentContextBrief;
  if (typeof brief !== "string" || brief.length === 0) return task;
  if (Buffer.byteLength(brief, "utf8") > 64 * 1024) {
    throw new Error("task.subagentContextBrief exceeds the 65536-byte limit");
  }
  return { ...task, subagentContextBrief: requireFullyRedactedSubagentBrief(brief) };
}

export async function materializeSubagentContextBrief(
  workDir: string,
  task: RunnerTask,
): Promise<string | undefined> {
  const brief = task.subagentContextBrief;
  if (typeof brief !== "string" || brief.length === 0) return undefined;
  if (Buffer.byteLength(brief, "utf8") > 64 * 1024) {
    throw new Error("task.subagentContextBrief exceeds the 65536-byte limit");
  }
  const materializedBrief = requireFullyRedactedSubagentBrief(brief);
  const artifactsDir = join(workDir, "artifacts");
  await mkdir(artifactsDir, { recursive: true, mode: 0o700 });
  const artifactPath = join(artifactsDir, "context-brief.md");
  await writeFile(artifactPath, materializedBrief, { mode: 0o600 });
  return artifactPath;
}

function parseNumericContainerUser(user?: string): { uid: number; gid: number } | undefined {
  const trimmed = user?.trim();
  if (!trimmed || /^(0|root)(?::(?:0|root))?$/i.test(trimmed)) return undefined;

  const [uidText, gidText] = trimmed.split(":", 2);
  if (!/^\d+$/.test(uidText)) return undefined;

  const uid = Number(uidText);
  const gid = gidText === undefined || gidText === "" ? uid : /^\d+$/.test(gidText) ? Number(gidText) : NaN;
  if (!Number.isSafeInteger(uid) || uid <= 0 || !Number.isSafeInteger(gid) || gid < 0) return undefined;

  return { uid, gid };
}

async function chownTreeBestEffort(path: string, uid: number, gid: number): Promise<void> {
  try {
    await chown(path, uid, gid);
  } catch {
    await chmod(path, 0o777).catch(() => undefined);
  }

  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) {
      await chownTreeBestEffort(child, uid, gid);
      continue;
    }
    await chown(child, uid, gid).catch(async () => {
      await chmod(child, 0o777).catch(() => undefined);
    });
  }
}

function isMissingPatchCommand(stdout: string, stderr: string): boolean {
  return [stdout, stderr]
    .flatMap((text) => text.split(/\r?\n/).map((line) => line.trim()))
    .some((line) => line === "notice=no_patch_command_configured" || line === "error=no_patch_command_configured");
}

export function buildRunnerEvidenceHints(task: NormalizedRunnerTask, result: RunnerResult): RunnerEvidenceHints | undefined {
  const github = result.github;
  const branch = safeHintText(github?.branch ?? result.artifactManifest?.branch);
  const repo = safeGitHubRepoSlug(github?.repo ?? result.artifactManifest?.repo ?? task.repo);
  const failureCategory = inferEvidenceFailureCategory(result);
  const prUrl = canonicalHintPrUrl(result);
  const doneUrl = canonicalHintDoneUrl(result);
  const blockUrl = canonicalHintBlockUrl(result);
  const hint: RunnerEvidenceHints = {
    schemaVersion: "a2a.runner.evidence-hints.v1",
    ...(safeGitHubUrl(task.issueUrl ?? result.artifactManifest?.issueUrl, "issues") ? { issueUrl: task.issueUrl ?? result.artifactManifest?.issueUrl } : {}),
    ...(safeGitHubUrl(github?.startCommentUrl, "issues") ? { startCommentUrl: github?.startCommentUrl } : {}),
    ...(safeGitHubUrl(prUrl, "pull") ? { prUrl } : {}),
    ...(safeGitHubUrl(doneUrl, "issues") ? { doneUrl } : {}),
    ...(safeGitHubUrl(blockUrl, "issues") ? { blockUrl } : {}),
    ...(branch ? { branch } : {}),
    ...(repo && branch ? { branchUrl: buildBranchUrl(repo, branch) } : {}),
    ...(failureCategory ? { failureCategory } : {}),
  };
  return Object.keys(hint).length > 1 ? hint : undefined;
}

function canonicalHintPrUrl(result: RunnerResult): string | undefined {
  const github = result.github;
  if (!github) return result.prUrl ?? result.artifactManifest?.prUrl;
  if (github.outcome === "pr") return github.prUrl ?? result.prUrl ?? result.artifactManifest?.prUrl;
  if (github.outcome) return undefined;
  return github.prUrl ?? result.prUrl ?? result.artifactManifest?.prUrl;
}

function canonicalHintDoneUrl(result: RunnerResult): string | undefined {
  const github = result.github;
  if (!github) return undefined;
  if (github.outcome === "done" || github.outcome === "succeeded_no_changes_with_done_evidence") return github.doneUrl ?? github.doneCommentUrl;
  if (github.outcome) return undefined;
  if (github.prUrl || result.prUrl || result.artifactManifest?.prUrl) return undefined;
  if (github.blockUrl || github.blockCommentUrl) return undefined;
  return github.doneUrl ?? github.doneCommentUrl;
}

function canonicalHintBlockUrl(result: RunnerResult): string | undefined {
  const github = result.github;
  if (!github) return undefined;
  if (github.outcome === "block" || github.outcome === "blocked_no_changes_with_evidence") return github.blockUrl ?? github.blockCommentUrl;
  if (github.outcome) return undefined;
  if (github.prUrl || result.prUrl || result.artifactManifest?.prUrl) return undefined;
  return github.blockUrl ?? github.blockCommentUrl;
}

export function buildGitHubCommentProjection(task: NormalizedRunnerTask, result: RunnerResult): GitHubCommentProjection | undefined {
  const github = result.github;
  const projectionSource = canonicalGitHubCommentProjectionSource(result);
  const kind = projectionSource?.kind;
  const url = projectionSource?.url;
  if (!kind || !url || !safeGitHubUrl(url, kind === "pr" ? "pull" : "issues")) return undefined;
  const projectedUrl = url;

  const issueUrl = safeGitHubUrl(task.issueUrl ?? github?.issueUrl ?? result.artifactManifest?.issueUrl, "issues")
    ? task.issueUrl ?? github?.issueUrl ?? result.artifactManifest?.issueUrl
    : undefined;
  const manifestPath = result.artifactManifest?.manifestPath ?? result.resultSummary?.manifestPath ?? "artifacts/manifest.json";
  const taskId = safeHintText(task.id) ?? "task";
  const dedupeKey = ["a2a-github-comment", taskId, kind, projectedUrl]
    .join(":")
    .replace(/[^A-Za-z0-9_.:/#-]+/g, "_")
    .slice(0, 300);

  return {
    schemaVersion: "a2a.runner.github-comment-projection.v1",
    kind,
    url: projectedUrl,
    ...(issueUrl ? { issueUrl } : {}),
    manifestPath: sanitizeManifestPath(manifestPath),
    dedupeKey,
    commentIsTerminalAck: false,
    commentIsVisibilityReceipt: false,
    commentIsOperatorApproval: false,
  };
}

function canonicalGitHubCommentProjectionSource(result: RunnerResult): { kind: GitHubCommentProjectionKind; url: string } | undefined {
  const blockUrl = canonicalHintBlockUrl(result);
  const doneUrl = canonicalHintDoneUrl(result);
  const prUrl = canonicalHintPrUrl(result);
  if (blockUrl) return { kind: "block", url: blockUrl };
  if (doneUrl) return { kind: "done", url: doneUrl };
  if (prUrl) return { kind: "pr", url: prUrl };
  return undefined;
}

function sanitizeManifestPath(_value: string): string {
  return "artifacts/manifest.json";
}

function inferEvidenceFailureCategory(result: RunnerResult): RunnerEvidenceHints["failureCategory"] | undefined {
  const outcome = result.github?.outcome;
  if (outcome === "succeeded_no_changes_with_done_evidence") return "no_changes_allowed";
  if (outcome === "blocked_no_changes_with_evidence") return outcome;
  if (outcome === "failed_infrastructure") return outcome;
  if (outcome === "block" || outcome === "budget_limited" || outcome === "timed_out" || outcome === "missing_evidence" || outcome === "evidence_url_unverified" || outcome === "worker_profile_blocked") return outcome;
  if (result.status === "timeout") return "timed_out";
  if (result.resultSummary?.status === "budget_limited" || result.artifactManifest?.status === "budget_limited") return "budget_limited";
  if (isResourceLimitedFailure(result)) return "resource_limited";
  if (isOpenClawCliUnavailableFailure(result)) return "openclaw_cli_unavailable";
  if (isOpenClawProfileUnavailableFailure(result)) return "openclaw_profile_unavailable";
  if (isOpenClawVersionFailedFailure(result)) return "openclaw_version_failed";
  if (detectEmbeddedModelTimeoutNoFallback(result)) return "embedded_model_timeout_no_fallback";
  if (!result.ok && typeof result.exitCode === "number" && result.exitCode !== 0) return "exit_nonzero";
  if (!result.ok) return "failed";
  return undefined;
}

function isOpenClawCliUnavailableFailure(result: RunnerResult): boolean {
  const text = [
    result.stdout,
    result.stderr,
    result.error,
    result.artifactManifest?.summary,
  ].filter(Boolean).join("\n");
  return /(^|\n)(error=openclaw_install_failed|failure_category=openclaw_cli_unavailable)\b/.test(text);
}

function isOpenClawProfileUnavailableFailure(result: RunnerResult): boolean {
  const text = [
    result.stdout,
    result.stderr,
    result.error,
    result.artifactManifest?.summary,
  ].filter(Boolean).join("\n");
  return /(^|\n)(error=openclaw_config_mount_missing|failure_category=openclaw_profile_unavailable)\b/.test(text);
}

function isOpenClawVersionFailedFailure(result: RunnerResult): boolean {
  const text = [
    result.stdout,
    result.stderr,
    result.error,
    result.artifactManifest?.summary,
  ].filter(Boolean).join("\n");
  return /(^|\n)failure_category=openclaw_version_failed\b/.test(text);
}

function isResourceLimitedFailure(result: RunnerResult): boolean {
  if (result.ok) return false;
  if (result.exitCode === 137 || result.signal === "SIGKILL") return true;
  const text = `${result.resultSummary?.stderr ?? result.stderr ?? ""}\n${result.resultSummary?.stdout ?? result.stdout ?? ""}`;
  return /(?:oomkilled|out of memory|cannot allocate memory|allocation failed|heap limit allocation failed|javaScript heap out of memory|no space left on device|\bENOSPC\b|resource temporarily unavailable|Killed)$/im.test(text);
}

function buildBranchUrl(repo: string, branch: string): string {
  return "https://github.com/" + repo + "/tree/" + branch.split("/").map(encodeURIComponent).join("/");
}

function safeGitHubRepoSlug(value: string | undefined): string | undefined {
  if (!value || hasUnsafeHintContent(value)) return undefined;
  const slugPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
  if (slugPattern.test(value)) return value;
  const match = value.match(/^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:[/?#].*)?$/);
  return match?.[1] && slugPattern.test(match[1]) ? match[1] : undefined;
}

// #2083: compiled once at module load instead of per call.
const SAFE_GITHUB_URL_PATTERNS: Record<"issues" | "pull", RegExp> = {
  issues: new RegExp("^/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/" + "issues" + "/\\d+(?:#issuecomment-\\d+)?$"),
  pull: new RegExp("^/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/" + "pull" + "/\\d+(?:#issuecomment-\\d+)?$"),
};

function safeGitHubUrl(value: string | undefined, kind: "issues" | "pull"): boolean {
  if (!value || hasUnsafeHintContent(value)) return false;
  try {
    const url = new URL(value);
    // #2083: compiled once at module load instead of per call.
    const urlPattern = SAFE_GITHUB_URL_PATTERNS[kind];
    return url.protocol === "https:" && url.hostname === "github.com" && urlPattern.test(url.pathname + url.hash);
  } catch {
    return false;
  }
}

function safeHintText(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const safe = redactAndBound(value.replace(/[\r\n]+/g, " ").trim(), 160);
  if (!safe || hasUnsafeHintContent(safe)) return undefined;
  return safe;
}

function hasUnsafeHintContent(value: string): boolean {
  return /(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|Authorization:\s*(?:Bearer|token)|\/root\/|\/home\/|\/tmp\/|\/var\/folders\/|token=|password=|secret=|api[_-]?key=)/i.test(value);
}

function validateTask(task: RunnerTask): void {
  if (!task.id) throw new Error("task.id is required");
  if (!task.intent) throw new Error("task.intent is required");
}

/**
 * Build a deterministic block RunnerResult for non-Docker workerProfile tasks.
 *
 * Called from runTask when the task carries a Hermes/native A2A worker profile
 * such as "termux-hermes", "external-harness", or "hermes".  Returns a result
 * with github.outcome = "worker_profile_blocked" so the broker sees a clean
 * Block outcome and can re-route the task.
 *
 * Parent: a2a-docker-runner#340
 * Parent: a2a-plane#464
 */
function buildWorkerProfileBlockResult(
  task: RunnerTask,
  workerProfile: string,
  blockError: string,
): RunnerResult {
  const normalizedTask = normalizeTask(task);
  const repo = normalizedTask.repos[0]?.url ?? task.repo ?? "";
  const blockMessage = `blocked: ${blockError}`;
  return {
    ok: false,
    taskId: task.id,
    status: "failed",
    workDir: "",
    exitCode: 4,
    signal: null,
    stdout: blockMessage,
    stderr: `worker_profile=${workerProfile}\n`,
    artifacts: [],
    error: blockError,
    github: {
      schemaVersion: "a2a.runner.github-evidence.v1",
      repo,
      issue: task.issue ? (typeof task.issue === "number" ? `#${task.issue}` : String(task.issue)) : undefined,
      issueUrl: task.issueUrl,
      taskId: task.id,
      outcome: "worker_profile_blocked",
      validation: {
        status: "failed",
        exitCode: 4,
        signal: null,
        timedOut: false,
        artifactCount: 0,
      },
      safetyState: {
        noLiveProviderSend: true,
        terminalAck: "not_attempted",
        providerSendIsReceiptEvidence: false,
      },
    },
  };
}

function buildClaudeCredentialWindowBlockResult(
  task: RunnerTask,
  window: { expiresAt?: string; requiredUntil: string },
  hostRefresh: ClaudeHostRefreshResult,
): RunnerResult {
  const hostRefreshSummary = formatClaudeHostRefreshSummary(hostRefresh);
  const blockError = `claude credential expires at ${window.expiresAt ?? "unknown"}, before the task could finish (needs >= ${window.requiredUntil}); `
    + "the container cannot refresh it (#2234), so the task was not started — retry after a host Claude session refreshes the credential"
    + ` (${hostRefreshSummary})`;
  return buildClaudeStartGateBlockResult(
    task,
    blockError,
    `error=claude_credential_window\nfailure_category=claude_credential_window\nretryable=true\n${hostRefreshSummary}\n`,
  );
}

/** #2373 option 2: the long-lived OAuth token file (per its meta) expires inside the task window. */
function buildClaudeOauthTokenWindowBlockResult(
  task: RunnerTask,
  window: { expiresAt: string; requiredUntil: string },
): RunnerResult {
  const blockError = `claude oauth token file expires at ${window.expiresAt}, before the task could finish (needs >= ${window.requiredUntil}); `
    + "the task was not started — reissue the token on the host with `claude setup-token`, replace the token file and update expiresAt in its .meta.json";
  return buildClaudeStartGateBlockResult(
    task,
    blockError,
    "error=claude_oauth_token_window\nfailure_category=claude_oauth_token_window\nretryable=true\n",
  );
}

function buildClaudeStartGateBlockResult(task: RunnerTask, blockError: string, stderr: string): RunnerResult {
  const normalizedTask = normalizeTask(task);
  const repo = normalizedTask.repos[0]?.url ?? task.repo ?? "";
  return {
    ok: false,
    taskId: task.id,
    status: "failed",
    workDir: "",
    exitCode: 4,
    signal: null,
    stdout: `blocked: ${blockError}`,
    stderr,
    artifacts: [],
    error: blockError,
    github: {
      schemaVersion: "a2a.runner.github-evidence.v1",
      repo,
      issue: task.issue ? (typeof task.issue === "number" ? `#${task.issue}` : String(task.issue)) : undefined,
      issueUrl: task.issueUrl,
      taskId: task.id,
      outcome: "block",
      validation: {
        status: "failed",
        exitCode: 4,
        signal: null,
        timedOut: false,
        artifactCount: 0,
      },
      safetyState: {
        noLiveProviderSend: true,
        terminalAck: "not_attempted",
        providerSendIsReceiptEvidence: false,
      },
    },
  };
}

/**
 * Read the execution-proof signing key up front so a misconfigured key file
 * fails the run before any container work happens (BUG-B7).
 */
function readProofSigningKey(keyFile: string): string {
  try {
    return readFileSync(keyFile, "utf8");
  } catch (error) {
    throw new Error(
      `execution proof signing key is not readable before container start: ${redactSecrets((error as Error).message)}`,
    );
  }
}

function safeId(id: string): string {
  const safe = id.replace(/[^a-zA-Z0-9_.-]/g, "_").replace(/^[-.]+/, "_").slice(0, 80);
  return safe || "task";
}

function createRunToken(): string {
  const stamp = new Date().toISOString().replace(/[^0-9A-Za-z]/g, "").slice(0, 15);
  const random = Math.random().toString(36).slice(2, 10);
  return `${stamp}-${process.pid.toString(36)}-${random}`;
}

function buildContainerName(taskId: string, runToken: string): string {
  return `a2a-${safeId(taskId)}-${runToken}`.slice(0, 128);
}

/**
 * Allowlist for `task.env` pass-through into the container (BUG-B5).
 *
 * This was a denylist of a handful of GitHub/patch keys, which is unsound: any
 * key not explicitly named reached the container, including ones that hijack
 * the in-container toolchain rather than merely configure it —
 * `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_*`/`GIT_CONFIG_VALUE_*` (inject arbitrary
 * git config such as `core.sshCommand` / `credential.helper`),
 * `GIT_SSH_COMMAND` and `GIT_PROXY_COMMAND` (arbitrary command execution on
 * every git remote op), `LD_PRELOAD`/`LD_LIBRARY_PATH` (code injection into
 * every binary the run script spawns), `PATH`/`BASH_ENV`/`ENV` (shadow `gh`,
 * `git`, `node` with task-controlled binaries), and `HTTP_PROXY`/`HTTPS_PROXY`/
 * `ALL_PROXY`/`NO_PROXY` (redirect the token-bearing GitHub traffic through a
 * task-chosen endpoint, defeating the egress allowlist). All of these run with
 * the mounted GH token, so the runner — not the task — must own them.
 *
 * Tasks legitimately need only runner/worker knobs, which are `A2A_`-prefixed
 * (`A2A_OPENCLAW_MODEL`, `A2A_HERMES_THINKING`, `A2A_RUNNER_BASE_BRANCH`,
 * `A2A_DOCKER_RUNNER_NO_LIVE`, … — see `normalizeTaskEnv` and the built-in task
 * templates), so the allowlist is prefix-based with a small explicit tail for
 * the correlation ids the broker/evidence path already reads off `task.env`.
 */
const TASK_ENV_ALLOWED_PREFIXES = ["A2A_"] as const;

/** Non-`A2A_` keys kept for compatibility; correlation ids only, never behaviour. */
const TASK_ENV_ALLOWED_KEYS = new Set([
  "RUN_ID",
  "TRACE_ID",
]);

/** POSIX-ish env name syntax; blocks `-e` smuggling via `=`/whitespace in a key. */
const TASK_ENV_KEY_SYNTAX = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * #2256 A5: upper bound for one task.env VALUE in UTF-8 bytes. Well under the
 * kernel's per-string exec limit (MAX_ARG_STRLEN, 128 KiB), so an oversized
 * value is rejected here with a named key instead of failing `docker run`
 * with E2BIG or silently bloating every container's environment.
 */
export const TASK_ENV_VALUE_MAX_BYTES = 32 * 1024;

/**
 * C0 controls and DEL except tab/LF/CR. NUL makes spawn throw
 * (ERR_INVALID_ARG_VALUE); the others have no legitimate use in a knob or
 * correlation id and can corrupt logs/terminals downstream.
 */
const TASK_ENV_VALUE_FORBIDDEN_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/**
 * Validate one task.env value. Strings pass through; finite numbers and
 * booleans are stringified (what `${value}` produced before). Anything else,
 * oversized values, and forbidden control characters are rejected — the
 * caller drops the key and reports the key NAME only, never the value.
 */
export function normalizeTaskEnvValue(value: unknown): { ok: true; value: string } | { ok: false; reason: "type" | "size" | "control" } {
  let text: string;
  if (typeof value === "string") text = value;
  else if ((typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean") text = String(value);
  else return { ok: false, reason: "type" };
  if (Buffer.byteLength(text, "utf8") > TASK_ENV_VALUE_MAX_BYTES) return { ok: false, reason: "size" };
  if (TASK_ENV_VALUE_FORBIDDEN_CONTROL.test(text)) return { ok: false, reason: "control" };
  return { ok: true, value: text };
}

export function buildRunArgs(
  config: RunnerConfig,
  task: RunnerTask,
  workDir: string,
  runToken = createRunToken(),
  egressEnvFile?: string,
): string[] {
  const containerName = buildContainerName(task.id, runToken);
  const args = [
    "run",
    "--rm",
    // PID 1 in the task container is `bash /work/run.sh`, and a shell ignores
    // SIGTERM while it waits on a child. Without an init process a stop/kill
    // (including the runner's own timeout path) leaves the workload running
    // until SIGKILL, and reaped agent children become zombies. `--init` puts a
    // signal-forwarding, zombie-reaping init at PID 1 (BUG-B2).
    "--init",
    "--name",
    containerName,
    "--network",
    config.network ?? "bridge",
    "--label",
    `a2a.task.id=${safeId(task.id)}`,
    "--label",
    `a2a.run.id=${runToken}`,
    "--memory",
    config.memory ?? "2g",
    "--cpus",
    config.cpus ?? "2",
    "--pids-limit",
    config.pidsLimit ?? "512",
    "-v",
    `${workDir}:/work`,
    "-w",
    "/work",
  ];

  // Task containers run arbitrary task commands with a GitHub token mounted;
  // setuid escalation inside the container buys an attacker nothing extra.
  if (config.noNewPrivileges !== false) {
    args.push("--security-opt", "no-new-privileges");
  }
  if (config.readOnlyRootFilesystem === true) {
    args.push("--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,size=256m");
  }
  if (config.user) {
    args.push("--user", config.user);
  }
  for (const cap of config.capDrop ?? []) {
    args.push("--cap-drop", cap);
  }
  for (const cap of config.capAdd ?? []) {
    args.push("--cap-add", cap);
  }
  // #2395: proxy URL (with the per-run token) and proxy-only env come from a
  // runner-written 0600 file, never argv (`ps` shows argv). Tasks cannot set
  // these keys: task.env admits only A2A_-prefixed names.
  if (egressEnvFile) {
    args.push("--env-file", egressEnvFile);
  }

  if (config.githubTokenFile && config.trustedOperator) {
    // Only the mount is needed here: `githubAuthScript()` (script-generators.ts)
    // reads this mounted file INSIDE the container, copies it to
    // /tmp/a2a-gh/hosts.yml (never the host-bound /work, #2256 A3), and
    // exports the real GH_CONFIG_DIR (a
    // directory, not this file path) plus GH_TOKEN. `GH_CONFIG_HOSTS` is not
    // a real `gh` CLI environment variable (the documented one is
    // `GH_CONFIG_DIR`, which must point at a directory containing a file
    // literally named `hosts.yml`) — an `-e GH_CONFIG_HOSTS=...` line used to
    // be pushed here too, but `gh` never reads it, so it was dead code
    // (a2a-nexus#2137).
    args.push("-v", `${config.githubTokenFile}:/run/secrets/gh-hosts.yml:ro`);
  }

  // Distributed-trace propagation: surface the task trace id to the in-
  // container work and as a label so a container can be correlated back to
  // the originating A2A request.
  const rawTraceId = typeof task.traceId === "string" ? task.traceId.trim() : "";
  const traceId =
    rawTraceId && rawTraceId.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(rawTraceId) ? rawTraceId : "";
  if (traceId) {
    args.push("-e", `A2A_TRACE_ID=${traceId}`);
    args.push("--label", `a2a.trace.id=${safeId(traceId)}`);
  }

  // Contained-subagent conductor directive: the in-container agent harness is
  // the orchestra conductor for its own task — simple work is done directly,
  // heavy work may fan out to at most maxCount (hard cap 4) evidence-only
  // helpers. The config existed but was never advertised to the container;
  // without these env vars the in-container harness had no budget to honor.
  if (config.containedSubagents?.enabled) {
    args.push("-e", "A2A_CONTAINED_SUBAGENTS_ENABLED=1");
    args.push("-e", `A2A_CONTAINED_SUBAGENTS_MAX=${config.containedSubagents.maxCount}`);
    args.push("-e", `A2A_CONTAINED_SUBAGENTS_ROLES=${config.containedSubagents.roles.join(",")}`);
    args.push("-e", `A2A_CONTAINED_SUBAGENTS_OUTPUT_BYTES=${config.containedSubagents.outputBytes}`);
    args.push("-e", `A2A_CONTAINED_SUBAGENTS_REASONS=${config.containedSubagents.reasons.join(",")}`);
    if (typeof task.subagentContextBrief === "string" && task.subagentContextBrief.length > 0) {
      args.push("-e", "A2A_SUBAGENT_CONTEXT_BRIEF=/work/artifacts/context-brief.md");
    }
  }

  for (const mount of config.extraMounts ?? []) {
    const normalizedTarget = mount.target.replace(/\/+/g, "/").replace(/\/$/, "");
    if (normalizedTarget === CLAUDE_CREDENTIALS_FILE_MOUNT_TARGET || normalizedTarget === CLAUDE_OAUTH_TOKEN_MOUNT_TARGET) {
      // Single-file credential mount: `-v` would auto-create a root-owned
      // directory at the host path if the file vanished after validation,
      // breaking the host login. `--mount type=bind` fails closed instead.
      // #2373 option 2: the OAuth token file uses the same form.
      const label = normalizedTarget === CLAUDE_OAUTH_TOKEN_MOUNT_TARGET ? "Claude OAuth token file" : "Claude credentials file";
      if (mount.source.includes(",")) {
        throw new Error(`${label} mount source must not contain a comma (cannot be expressed in --mount syntax): ${normalizedTarget}`);
      }
      args.push("--mount", `type=bind,source=${mount.source},target=${normalizedTarget},readonly`);
      continue;
    }
    const mode = mount.readOnly === false ? "rw" : "ro";
    args.push("-v", `${mount.source}:${mount.target}:${mode}`);
  }

  // Safe patch command paths are mutually exclusive by priority:
  // commandScript > commandJson > commandTemplate (legacy eval).
  // commandScript is mounted as /work/patch-command.sh, so it needs no env var.
  if (config.commandScript) {
    // no-op: runTask writes /work/patch-command.sh
  } else if (config.commandJson) {
    args.push("-e", `A2A_PATCH_COMMAND_JSON=${config.commandJson}`);
  } else if (config.commandTemplate) {
    args.push("-e", `A2A_PATCH_COMMAND=${config.commandTemplate}`);
  }

  for (const [key, value] of Object.entries(buildMetadataEnv(config))) {
    args.push("-e", `${key}=${value}`);
  }

  // Reserved conductor keys are policy-controlled: a task-supplied env must
  // never override the opt-in flag or the hard-cap budget injected above.
  const reservedSubagentEnv = new Set([
    "GH_TOKEN",
    "GITHUB_TOKEN",
    // GH_CONFIG_HOSTS is not a real `gh` CLI env var (see the comment above
    // where the GH token file is mounted) and the runner no longer emits it,
    // so it doesn't need reserving here. GH_CONFIG_DIR below is the real one
    // and is still runner-controlled.
    "GH_CONFIG_DIR",
    "GIT_ASKPASS",
    "GIT_TERMINAL_PROMPT",
    // The patch pipeline runs `eval "${A2A_PATCH_COMMAND}"` in-container, so a
    // task-supplied env entry must never be able to inject it (or its JSON
    // form) and reach that eval with the mounted GH token — the runner, not the
    // task, controls the patch executor (BUG-03).
    "A2A_PATCH_COMMAND",
    "A2A_PATCH_COMMAND_JSON",
    "A2A_CONTAINED_SUBAGENTS_ENABLED",
    "A2A_CONTAINED_SUBAGENTS_MAX",
    "A2A_CONTAINED_SUBAGENTS_ROLES",
    "A2A_CONTAINED_SUBAGENTS_OUTPUT_BYTES",
    "A2A_CONTAINED_SUBAGENTS_REASONS",
    "A2A_SUBAGENT_CONTEXT_BRIEF",
  ]);
  const isAllowedTaskEnvKey = (key: string): boolean => {
    if (reservedSubagentEnv.has(key)) return false;
    if (!TASK_ENV_KEY_SYNTAX.test(key)) return false;
    if (TASK_ENV_ALLOWED_PREFIXES.some((prefix) => key.startsWith(prefix))) return true;
    return TASK_ENV_ALLOWED_KEYS.has(key);
  };
  // A dropped key is a silent behaviour change for any task payload written
  // against the previous denylist, so surface the key NAMES (never the values,
  // which may carry credentials) once per container build. Without this the
  // allowlist turns "my env var was ignored" into an unobservable failure.
  const droppedTaskEnvKeys: string[] = [];
  const rejectedTaskEnvValues: string[] = [];
  for (const [key, value] of Object.entries(task.env ?? {})) {
    if (!isAllowedTaskEnvKey(key)) {
      droppedTaskEnvKeys.push(key);
      continue;
    }
    const normalized = normalizeTaskEnvValue(value);
    if (!normalized.ok) {
      rejectedTaskEnvValues.push(`${key}(${normalized.reason})`);
      continue;
    }
    args.push("-e", `${key}=${normalized.value}`);
  }
  if (droppedTaskEnvKeys.length > 0) {
    console.warn(
      `[a2a-docker-runner] task ${safeId(task.id)}: dropped ${droppedTaskEnvKeys.length} task.env ` +
        `key(s) not permitted by the task-env allowlist: ${droppedTaskEnvKeys.join(", ")}`,
    );
  }
  if (rejectedTaskEnvValues.length > 0) {
    // #2256 A5: key NAMES and a reason code only — never the value.
    console.warn(
      `[a2a-docker-runner] task ${safeId(task.id)}: dropped ${rejectedTaskEnvValues.length} task.env ` +
        `value(s) failing validation (type/size>${TASK_ENV_VALUE_MAX_BYTES}B/control chars): ${rejectedTaskEnvValues.join(", ")}`,
    );
  }

  args.push(config.image, "bash", "/work/run.sh");
  return args;
}

function buildMetadataEnv(config: RunnerConfig): Record<string, string> {
  const build = config.buildMetadata;
  if (!build) return {};
  return Object.fromEntries(Object.entries({
    A2A_RUNNER_BUILD_VERSION: build.version,
    A2A_RUNNER_BUILD_SOURCE: build.source,
    A2A_RUNNER_BUILD_REVISION: build.revision,
    A2A_RUNNER_BUILD_BUILT_AT: build.builtAt,
    A2A_RUNNER_BUILD_IMAGE: build.image,
  }).filter(([, value]) => typeof value === "string" && value.length > 0)) as Record<string, string>;
}

export function sanitizeTaskArtifactPayload(value: unknown, fieldName?: string): unknown {
  if (isSensitiveFieldName(fieldName)) return "<redacted>";
  if (typeof value === "string") {
    return redactSecrets(value);
  }
  if (Array.isArray(value)) return value.map((entry) => sanitizeTaskArtifactPayload(entry, fieldName));
  if (!value || typeof value !== "object") return value;

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
      key,
      sanitizeTaskArtifactPayload(entry, key),
    ]),
  );
}

function isSensitiveFieldName(fieldName: string | undefined): boolean {
  return Boolean(fieldName && /(?:token|password|secret|api[_-]?key|authorization|credential|oauth)/i.test(fieldName));
}

async function writeSanitizedTaskArtifact(workDir: string, task: NormalizedRunnerTask): Promise<void> {
  await mkdir(join(workDir, "artifacts"), { recursive: true, mode: 0o700 });
  await writeFile(
    join(workDir, "artifacts", "task.json"),
    `${JSON.stringify(sanitizeTaskArtifactPayload(task), null, 2)}\n`,
  );
}

export function buildResultSummary(
  completed: SpawnResult,
  stdout: string,
  stderr: string,
  artifacts: string[],
  manifest: ArtifactManifest,
  runnerBuild?: RunnerConfig["buildMetadata"],
): ResultSummary {
  return {
    exitCode: completed.code,
    signal: completed.signal,
    timedOut: completed.timedOut,
    stdout,
    stderr,
    stdoutTruncated: stdout.includes("\n<truncated "),
    stderrTruncated: stderr.includes("\n<truncated "),
    artifactCount: artifacts.length,
    manifestPath: manifest.manifestPath,
    status: manifest.status,
    ...(manifest.budget ? { budget: manifest.budget } : {}),
    ...(manifest.claudeTurnBudget ? { claudeTurnBudget: manifest.claudeTurnBudget } : {}),
    ...(manifest.executionTelemetry ? { executionTelemetry: manifest.executionTelemetry } : {}),
    ...(manifest.claudeTurnBudget?.failureReason === "max_turns" ? { terminalReason: "max_turns" as const } : {}),
    ...(manifest.checkpointRef ? { checkpointRef: manifest.checkpointRef } : {}),
    ...(manifest.receiptTrace ? { receiptTrace: manifest.receiptTrace } : {}),
    ...(manifest.continuation ? { continuation: manifest.continuation } : {}),
    ...(manifest.cleanupRehearsal ? { cleanupRehearsal: manifest.cleanupRehearsal } : {}),
    ...(manifest.evidenceHints ? { evidenceHints: manifest.evidenceHints } : {}),
    ...(manifest.githubCommentProjection ? { githubCommentProjection: manifest.githubCommentProjection } : {}),
    ...(manifest.sourcePublicApprovalRehearsal ? { sourcePublicApprovalRehearsal: manifest.sourcePublicApprovalRehearsal } : {}),
    ...(manifest.sourcePublicExecutionPreflight ? { sourcePublicExecutionPreflight: manifest.sourcePublicExecutionPreflight } : {}),
    ...(manifest.postPatchVerification ? { postPatchVerification: manifest.postPatchVerification } : {}),
    ...(manifest.diffHygiene ? { diffHygiene: manifest.diffHygiene } : {}),
    ...(manifest.reproducibility ? { reproducibility: manifest.reproducibility } : {}),
    ...(runnerBuild ? { runnerBuild } : {}),
  };
}

async function readArtifactJson<T>(
  workDir: string,
  artifactName: string,
  guard: (value: unknown) => value is T,
  maxBytes = 1024 * 1024,
): Promise<T | undefined> {
  try {
    const artifactPath = join(workDir, "artifacts", artifactName);
    const info = await lstat(artifactPath);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > maxBytes) return undefined;
    const parsed = JSON.parse(await readFile(artifactPath, "utf8"));
    return guard(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isClaudeTurnBudgetDiagnostic(value: unknown): value is RunnerClaudeTurnBudgetDiagnostic {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  const knownModes = new Set(["agentic-patch", "deterministic-single-shot", "fanout-patch"]);
  const knownSources = new Set(["canonical_default", "explicit_override"]);
  const knownFailures = new Set(["max_turns", "claude_error", "bridge_error"]);
  const knownOverrideKeys = new Set([
    "A2A_CLAUDE_CODE_MAX_TURNS",
    "A2A_CLAUDE_CODE_DETERMINISTIC_MAX_TURNS",
    "A2A_CLAUDE_CODE_PATCH_MAX_TURNS",
    "A2A_CLAUDE_CODE_FANOUT_MAX_TURNS",
  ]);
  if (entry.schemaVersion !== "a2a.claude.turn-budget.v1") return false;
  if (!knownModes.has(String(entry.mode)) || !knownSources.has(String(entry.source))) return false;
  if (!Number.isSafeInteger(entry.effectiveMaxTurns) || (entry.effectiveMaxTurns as number) <= 0) return false;
  if (entry.outcome !== "success" && entry.outcome !== "failure") return false;
  if (entry.turnsUsed !== undefined && (!Number.isSafeInteger(entry.turnsUsed) || (entry.turnsUsed as number) < 0)) return false;
  if (entry.invocationCount !== undefined && (!Number.isSafeInteger(entry.invocationCount) || (entry.invocationCount as number) <= 0)) return false;
  if (entry.overrideKey !== undefined && !knownOverrideKeys.has(String(entry.overrideKey))) return false;
  if (entry.failureReason !== undefined && !knownFailures.has(String(entry.failureReason))) return false;
  if (entry.checkpointRef !== undefined && entry.checkpointRef !== "artifacts/claude-max-turn-checkpoint.json") return false;
  if (entry.hardCap !== undefined && (!Number.isSafeInteger(entry.hardCap) || (entry.hardCap as number) <= 0)) return false;
  if (entry.hardCapApplied !== undefined && typeof entry.hardCapApplied !== "boolean") return false;
  if (entry.checkpointStatus !== undefined && (
    typeof entry.checkpointStatus !== "string"
    || !/^[a-z][a-z0-9_]{0,63}$/.test(entry.checkpointStatus)
  )) return false;
  return true;
}

export function extractClaudeTurnBudgetDiagnostic(...streams: string[]): RunnerClaudeTurnBudgetDiagnostic | undefined {
  const prefix = "claude_turn_budget=";
  for (const stream of [...streams].reverse()) {
    const lines = stream.split(/\r?\n/);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index];
      if (!line.startsWith(prefix)) continue;
      try {
        const parsed: unknown = JSON.parse(line.slice(prefix.length));
        if (isClaudeTurnBudgetDiagnostic(parsed)) return parsed;
      } catch {
        // Ignore malformed or model-controlled lookalikes.
      }
    }
  }
  return undefined;
}

interface ClaudeMaxTurnCheckpoint {
  schemaVersion: "a2a.claude.max-turn-checkpoint.v1";
  createdAt: "1970-01-01T00:00:00.000Z";
  checkpointId: string;
  reason: "max_turns";
  resumable: true;
  repository?: string;
  base: { ref: string; commit: string };
  head: { ref: string; commit: string };
  changedPaths: string[];
  diffPath: "artifacts/claude-max-turn-checkpoint.diff";
  statusPath: "artifacts/claude-max-turn-checkpoint.status";
  includesUntracked: false;
  pushPerformed: false;
  pullRequestOpened: false;
  taskSucceeded: false;
  evidenceGatesBypassed: false;
  secretScan: { status: "passed"; scanner: "a2a-checkpoint-pattern-v1" };
  limits: { maxBytes: number; diffBytes: number; statusBytes: number };
}

function isSafeCheckpointPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) return false;
  const path = value.replace(/\\/g, "/");
  if (path.startsWith("/") || /^[A-Za-z]:\//.test(path) || /[\u0000-\u001f\u007f]/.test(path)) return false;
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function isClaudeMaxTurnCheckpoint(value: unknown): value is ClaudeMaxTurnCheckpoint {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  const base = entry.base as Record<string, unknown> | undefined;
  const head = entry.head as Record<string, unknown> | undefined;
  const secretScan = entry.secretScan as Record<string, unknown> | undefined;
  const limits = entry.limits as Record<string, unknown> | undefined;
  const changedPaths = entry.changedPaths;
  const safeRef = (ref: unknown) => typeof ref === "string"
    && ref.length > 0
    && ref.length <= 240
    && /^[A-Za-z0-9._/-]+$/.test(ref)
    && !ref.startsWith("/")
    && !ref.split("/").includes("..");
  const safeCommit = (commit: unknown) => typeof commit === "string" && /^[a-f0-9]{40,64}$/.test(commit);
  const safeSize = (size: unknown) => Number.isSafeInteger(size) && (size as number) >= 0;
  const knownKeys = new Set([
    "schemaVersion", "createdAt", "checkpointId", "reason", "resumable", "repository",
    "base", "head", "changedPaths", "diffPath", "statusPath", "includesUntracked",
    "pushPerformed", "pullRequestOpened", "taskSucceeded", "evidenceGatesBypassed",
    "secretScan", "limits",
  ]);
  const deniedCheckpointPath = /(^|\/)(?:AGENTS\.md|SOUL\.md|USER\.md|TOOLS\.md|HEARTBEAT\.md|IDENTITY\.md)$/i;
  const deniedCheckpointTree = /(^|\/)\.openclaw(\/|$)|(^|\/)\.env(?:\.|$)/i;
  return entry.schemaVersion === "a2a.claude.max-turn-checkpoint.v1"
    && Object.keys(entry).every((key) => knownKeys.has(key))
    && entry.createdAt === "1970-01-01T00:00:00.000Z"
    && typeof entry.checkpointId === "string"
    && /^sha256:[a-f0-9]{64}$/.test(entry.checkpointId)
    && entry.reason === "max_turns"
    && entry.resumable === true
    && (entry.repository === undefined
      || (typeof entry.repository === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(entry.repository)))
    && Boolean(base)
    && Object.keys(base!).length === 2
    && Object.keys(base!).every((key) => key === "ref" || key === "commit")
    && safeRef(base?.ref)
    && safeCommit(base?.commit)
    && Boolean(head)
    && Object.keys(head!).length === 2
    && Object.keys(head!).every((key) => key === "ref" || key === "commit")
    && safeRef(head?.ref)
    && safeCommit(head?.commit)
    && Array.isArray(changedPaths)
    && changedPaths.length > 0
    && changedPaths.length <= 2048
    && changedPaths.every(isSafeCheckpointPath)
    && changedPaths.every((path, index) => index === 0 || changedPaths[index - 1] < path)
    && changedPaths.every((path) => !deniedCheckpointPath.test(path) && !deniedCheckpointTree.test(path))
    && entry.diffPath === "artifacts/claude-max-turn-checkpoint.diff"
    && entry.statusPath === "artifacts/claude-max-turn-checkpoint.status"
    && entry.includesUntracked === false
    && entry.pushPerformed === false
    && entry.pullRequestOpened === false
    && entry.taskSucceeded === false
    && entry.evidenceGatesBypassed === false
    && Boolean(secretScan)
    && Object.keys(secretScan!).length === 2
    && Object.keys(secretScan!).every((key) => key === "status" || key === "scanner")
    && secretScan?.status === "passed"
    && secretScan.scanner === "a2a-checkpoint-pattern-v1"
    && Boolean(limits)
    && Object.keys(limits!).length === 3
    && Object.keys(limits!).every((key) => key === "maxBytes" || key === "diffBytes" || key === "statusBytes")
    && safeSize(limits?.maxBytes)
    && (limits?.maxBytes as number) > 0
    && (limits?.maxBytes as number) <= 1024 * 1024
    && safeSize(limits?.diffBytes)
    && safeSize(limits?.statusBytes);
}

async function hasSafeClaudeMaxTurnCheckpoint(workDir: string): Promise<boolean> {
  const checkpoint = await readArtifactJson<ClaudeMaxTurnCheckpoint>(
    workDir,
    "claude-max-turn-checkpoint.json",
    isClaudeMaxTurnCheckpoint,
  );
  if (!checkpoint) return false;
  try {
    const [manifestInfo, diffInfo, statusInfo] = await Promise.all([
      lstat(join(workDir, "artifacts", "claude-max-turn-checkpoint.json")),
      lstat(join(workDir, "artifacts", "claude-max-turn-checkpoint.diff")),
      lstat(join(workDir, "artifacts", "claude-max-turn-checkpoint.status")),
    ]);
    const safeFile = (info: Awaited<ReturnType<typeof lstat>>) => (
      info.isFile() && !info.isSymbolicLink() && info.nlink === 1
    );
    return safeFile(manifestInfo)
      && safeFile(diffInfo)
      && safeFile(statusInfo)
      && diffInfo.size === checkpoint.limits.diffBytes
      && statusInfo.size === checkpoint.limits.statusBytes
      && manifestInfo.size + diffInfo.size + statusInfo.size <= checkpoint.limits.maxBytes;
  } catch {
    return false;
  }
}

function isPostPatchVerificationEvidence(value: unknown): value is RunnerPostPatchVerificationEvidence {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return entry.schemaVersion === "a2a.runner.post-patch-verification.v1"
    && Array.isArray(entry.command)
    && entry.command.every((part) => typeof part === "string")
    && typeof entry.exitCode === "number"
    && typeof entry.expectedExitCode === "number"
    && entry.logPath === "artifacts/post-patch-verification.log"
    && (entry.status === "passed" || entry.status === "failed")
    && isPostPatchVerificationBaselineEvidence(entry.baseline);
}

function isPostPatchVerificationBaselineEvidence(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return (entry.mode === "record" || entry.mode === "require-red")
    && typeof entry.exitCode === "number"
    && typeof entry.metExpectation === "boolean"
    && (entry.durationMs === undefined || (Number.isInteger(entry.durationMs) && (entry.durationMs as number) >= 0))
    && (entry.logSha256 === undefined || (typeof entry.logSha256 === "string" && /^[a-f0-9]{64}$/.test(entry.logSha256)))
    && entry.logPath === "artifacts/post-patch-verification-baseline.log"
    && (entry.verdict === "recorded" || entry.verdict === "vacuous");
}

function isDiffHygieneEvidence(value: unknown): value is RunnerDiffHygieneEvidence {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return entry.schemaVersion === "a2a.runner.diff-hygiene.v1"
    && (entry.status === "passed" || entry.status === "blocked")
    && Array.isArray(entry.changedPaths)
    && entry.changedPaths.every((part) => typeof part === "string")
    && Array.isArray(entry.blockedPaths)
    && entry.blockedPaths.every((part) => typeof part === "string")
    && Array.isArray(entry.lockfileChanges)
    && entry.lockfileChanges.every((part) => typeof part === "string")
    && typeof entry.whitespaceOnly === "boolean"
    && isDiffHygieneChurn(entry.churn)
    && isDiffHygieneScopeDrift(entry.scopeDrift);
}

function isDiffHygieneScopeDrift(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const scopeDrift = value as Record<string, unknown>;
  return Array.isArray(scopeDrift.declared)
    && scopeDrift.declared.every((part) => typeof part === "string")
    && Array.isArray(scopeDrift.outside)
    && scopeDrift.outside.every((part) => typeof part === "string")
    && (scopeDrift.level === "ok" || scopeDrift.level === "warn" || scopeDrift.level === "block");
}

function isDiffHygieneChurn(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const churn = value as Record<string, unknown>;
  return Number.isInteger(churn.totalLines) && (churn.totalLines as number) >= 0
    && Number.isInteger(churn.whitespaceLines) && (churn.whitespaceLines as number) >= 0
    && typeof churn.ratio === "number" && churn.ratio >= 0 && churn.ratio <= 1
    && (churn.level === "none" || churn.level === "warn" || churn.level === "block");
}

async function buildReproducibilityMetadata(config: RunnerConfig, task: NormalizedRunnerTask, workDir: string): Promise<RunnerReproducibilityMetadata> {
  const primaryRepo = task.repos.find((repo) => repo.primary) ?? task.repos[0];
  const lockfileSha256 = primaryRepo ? await hashFirstExisting([
    join(workDir, primaryRepo.path ?? "repo", "package-lock.json"),
    join(workDir, primaryRepo.path ?? "repo", "pnpm-lock.yaml"),
    join(workDir, primaryRepo.path ?? "repo", "yarn.lock"),
  ]) : undefined;
  return {
    schemaVersion: "a2a.runner.reproducibility.v1",
    image: config.image,
    nodeVersion: process.version,
    ...(config.buildMetadata?.revision ? { runnerRevision: config.buildMetadata.revision } : {}),
    ...(lockfileSha256 ? { lockfileSha256 } : {}),
    envProfile: {
      network: config.network ?? "bridge",
      readOnlyRootFilesystem: config.readOnlyRootFilesystem === true,
      trustedOperator: config.trustedOperator === true,
    },
  };
}

async function hashFirstExisting(paths: string[]): Promise<string | undefined> {
  for (const path of paths) {
    try {
      return createHash("sha256").update(await readFile(path)).digest("hex");
    } catch {
      // try next lockfile
    }
  }
  return undefined;
}

export interface ArtifactManifestContext {
  task?: NormalizedRunnerTask;
  status?: ArtifactManifestStatus;
  stdout?: string;
  stderr?: string;
  prUrl?: string;
  budget?: RunnerBudgetEvidence;
  claudeTurnBudget?: RunnerClaudeTurnBudgetDiagnostic;
  executionTelemetry?: RunnerExecutionTelemetry;
  checkpointRef?: "artifacts/claude-max-turn-checkpoint.json";
  receiptTrace?: RunnerReceiptTrace;
  continuation?: RunnerContinuationEvidence;
  postPatchVerification?: RunnerPostPatchVerificationEvidence;
  diffHygiene?: RunnerDiffHygieneEvidence;
  reproducibility?: RunnerReproducibilityMetadata;
  cleanupRehearsal?: CleanupRehearsalEvidence;
  evidenceHints?: RunnerEvidenceHints;
  githubCommentProjection?: GitHubCommentProjection;
  sourcePublicApprovalRehearsal?: SourcePublicApprovalRehearsal;
  sourcePublicExecutionPreflight?: SourcePublicExecutionPreflight;
  /** Sizes already collected by listArtifacts, keyed by absolute path. */
  artifactSizes?: ReadonlyMap<string, number>;
}

export async function buildArtifactManifest(workDir: string, artifacts: string[], context: ArtifactManifestContext = {}): Promise<ArtifactManifest> {
  const entries: ArtifactManifestEntry[] = await Promise.all(artifacts.map(async (artifact) => ({
    path: relative(workDir, artifact).split("/").join("/"),
    name: basename(artifact),
    sizeBytes: context.artifactSizes?.get(artifact) ?? (await stat(artifact)).size,
  })));
  entries.sort((a, b) => a.path.localeCompare(b.path));
  const evidence = await buildArtifactEvidenceParts(workDir, entries, context.status);
  const task = context.task;
  const primaryRepo = task?.repos.find((repo) => repo.primary) ?? task?.repos[0];
  const summary = buildArtifactManifestSummary(context, evidence.length);
  const sourcePublicApprovalRehearsal = sanitizeSourcePublicApprovalRehearsal(context.sourcePublicApprovalRehearsal);
  const sourcePublicExecutionPreflight = sanitizeSourcePublicExecutionPreflight(context.sourcePublicExecutionPreflight);
  const cleanupRehearsal = sanitizeCleanupRehearsal(context.cleanupRehearsal);
  return {
    artifactVersion: 1,
    schemaVersion: 1,
    manifestPath: "artifacts/manifest.json",
    generatedAt: "1970-01-01T00:00:00.000Z",
    ...(task?.id ? { taskId: task.id } : {}),
    ...(primaryRepo?.url ? { repo: primaryRepo.url } : task?.repo ? { repo: task.repo } : {}),
    ...(primaryRepo?.branch ?? task?.baseBranch ? { branch: primaryRepo?.branch ?? task?.baseBranch } : {}),
    ...(context.prUrl ? { prUrl: context.prUrl } : {}),
    ...(task?.issueUrl ? { issueUrl: task.issueUrl } : {}),
    status: context.status ?? "done",
    summary,
    evidence,
    artifacts: entries,
    ...(context.budget ? { budget: context.budget } : {}),
    ...(context.claudeTurnBudget ? { claudeTurnBudget: context.claudeTurnBudget } : {}),
    ...(context.executionTelemetry ? { executionTelemetry: context.executionTelemetry } : {}),
    ...(context.checkpointRef ? { checkpointRef: context.checkpointRef } : {}),
    ...(context.receiptTrace ? { receiptTrace: context.receiptTrace } : {}),
    ...(context.continuation ? { continuation: context.continuation } : {}),
    ...(context.postPatchVerification ? { postPatchVerification: context.postPatchVerification } : {}),
    ...(context.diffHygiene ? { diffHygiene: context.diffHygiene } : {}),
    ...(context.reproducibility ? { reproducibility: context.reproducibility } : {}),
    ...(cleanupRehearsal ? { cleanupRehearsal } : {}),
    ...(context.evidenceHints ? { evidenceHints: context.evidenceHints } : {}),
    ...(context.githubCommentProjection ? { githubCommentProjection: context.githubCommentProjection } : {}),
    ...(sourcePublicApprovalRehearsal ? { sourcePublicApprovalRehearsal } : {}),
    ...(sourcePublicExecutionPreflight ? { sourcePublicExecutionPreflight } : {}),
  };
}

function inferBudgetStopEvidence(stdout: string, stderr: string): Pick<ArtifactManifestContext, "budget" | "continuation"> | undefined {
  const text = `${stdout}\n${stderr}`;
  if (!/(?:^|\n)(?:status=budget_limited|budget_limited\b)/i.test(text)) return undefined;

  const limitKind = extractBudgetField(text, "limitKind");
  const limit = safeBudgetText(extractBudgetField(text, "limit"));
  const used = safeBudgetText(extractBudgetField(text, "used"));
  const reason = safeBudgetText(extractBudgetField(text, "reason"));
  const budget: RunnerBudgetEvidence = {
    limitKind: isRunnerBudgetLimitKind(limitKind) ? limitKind : "time",
    ...(limit ? { limit } : {}),
    ...(used ? { used } : {}),
    ...(reason ? { reason } : {}),
  };
  const nextPrompt = safeBudgetText(extractBudgetField(text, "nextPrompt"), 300);
  return {
    budget,
    continuation: {
      recommended: true,
      requiresApproval: true,
      ...(nextPrompt ? { nextPrompt } : {}),
    },
  };
}

function parseReceiptTraceEnv(env: Record<string, string> | undefined): unknown {
  const raw = env?.A2A_RUNNER_RECEIPT_TRACE ?? env?.A2A_RECEIPT_TRACE;
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return { status: "failed", reason: "invalid receipt trace metadata" };
  }
}

export function sanitizeCleanupRehearsal(input: unknown): CleanupRehearsalEvidence | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const value = input as Record<string, unknown>;
  if (value.schemaVersion !== "a2a.runner.cleanup-rehearsal.v1") return undefined;
  if (value.generatedAt !== "1970-01-01T00:00:00.000Z") return undefined;
  if (!isCleanupRehearsalTarget(value.target) || !isCleanupRehearsalMode(value.mode) || !isCleanupRehearsalStatus(value.status)) return undefined;

  const planId = safeBudgetText(typeof value.planId === "string" ? value.planId : undefined, 120);
  const runId = safeBudgetText(typeof value.runId === "string" ? value.runId : undefined, 160);
  const candidateCounts = sanitizeCleanupCandidateCounts(value.candidateCounts);
  const checkpoint = sanitizeCleanupCheckpoint(value.checkpoint);
  const rollback = sanitizeCleanupRollback(value.rollback);
  const safetyGates = value.safetyGates as Record<string, unknown> | undefined;
  if (!planId || !candidateCounts || !checkpoint || !rollback || !hasSafeCleanupRehearsalGates(safetyGates)) return undefined;

  const failClosedReasons = Array.isArray(value.failClosedReasons)
    ? value.failClosedReasons
      .filter((reason): reason is string => typeof reason === "string")
      .map((reason) => safeBudgetText(reason, 220))
      .filter((reason): reason is string => Boolean(reason))
      .slice(0, 10)
    : [];

  return {
    schemaVersion: "a2a.runner.cleanup-rehearsal.v1",
    generatedAt: "1970-01-01T00:00:00.000Z",
    ...(runId ? { runId } : {}),
    target: value.target,
    mode: value.mode,
    status: value.status,
    planId,
    candidateCounts,
    checkpoint,
    rollback,
    failClosedReasons,
    safetyGates: {
      explicitOperatorApprovalRequired: true,
      backupCheckpointRequired: true,
      dryRunOnly: true,
      liveExecutionBlocked: true,
      dbMutationPerformed: false,
      prunePerformed: false,
      migrationPerformed: false,
      deployOrRestartPerformed: false,
      liveProviderSendPerformed: false,
      terminalAckSent: false,
    },
  };
}

function isCleanupRehearsalTarget(value: unknown): value is CleanupRehearsalEvidence["target"] {
  return value === "broker_db" || value === "runner_artifacts";
}

function isCleanupRehearsalMode(value: unknown): value is CleanupRehearsalEvidence["mode"] {
  return value === "dry_run" || value === "simulate";
}

function isCleanupRehearsalStatus(value: unknown): value is CleanupRehearsalEvidence["status"] {
  return value === "ready_for_operator_approval" || value === "blocked";
}

function sanitizeCleanupCandidateCounts(input: unknown): CleanupRehearsalEvidence["candidateCounts"] | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const value = input as Record<string, unknown>;
  const total = safeNonNegativeInt(value.total);
  const highRisk = safeNonNegativeInt(value.highRisk);
  if (total === undefined || highRisk === undefined) return undefined;
  const counts: CleanupRehearsalEvidence["candidateCounts"] = { total, highRisk };
  for (const key of ["staleWorkerRows", "terminalOutboxRows", "artifactDirs"] as const) {
    const count = safeNonNegativeInt(value[key]);
    if (count !== undefined) counts[key] = count;
  }
  return counts;
}

function sanitizeCleanupCheckpoint(input: unknown): CleanupRehearsalEvidence["checkpoint"] | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const value = input as Record<string, unknown>;
  if (value.requiredBeforeExecution !== true || value.rehearsalOnly !== true || value.evidenceBundlePath !== "artifacts/manifest.json" || value.backupVerified !== false) return undefined;
  const checkpointId = safeBudgetText(typeof value.checkpointId === "string" ? value.checkpointId : undefined, 120);
  if (!checkpointId) return undefined;
  return {
    requiredBeforeExecution: true,
    rehearsalOnly: true,
    evidenceBundlePath: "artifacts/manifest.json",
    checkpointId,
    backupVerified: false,
  };
}

function sanitizeCleanupRollback(input: unknown): CleanupRehearsalEvidence["rollback"] | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const value = input as Record<string, unknown>;
  if (value.rehearsed !== true || value.restoreVerificationRequired !== true) return undefined;
  const rollbackPlanPath = safeRehearsalPath(typeof value.rollbackPlanPath === "string" ? value.rollbackPlanPath : undefined);
  const abortPlanPath = safeRehearsalPath(typeof value.abortPlanPath === "string" ? value.abortPlanPath : undefined);
  if (!rollbackPlanPath || !abortPlanPath) return undefined;
  return { rehearsed: true, rollbackPlanPath, abortPlanPath, restoreVerificationRequired: true };
}

function hasSafeCleanupRehearsalGates(value: Record<string, unknown> | undefined): boolean {
  return value?.explicitOperatorApprovalRequired === true
    && value.backupCheckpointRequired === true
    && value.dryRunOnly === true
    && value.liveExecutionBlocked === true
    && value.dbMutationPerformed === false
    && value.prunePerformed === false
    && value.migrationPerformed === false
    && value.deployOrRestartPerformed === false
    && value.liveProviderSendPerformed === false
    && value.terminalAckSent === false;
}

function safeNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export interface SourcePublicApprovalRehearsalInput {
  targetRepo: string;
  decision?: SourcePublicApprovalDecision;
  runId?: string;
  packetId?: string;
  dedupeKey?: string;
  rollbackPath?: string;
  abortPath?: string;
}

export function buildSourcePublicApprovalRehearsal(input: SourcePublicApprovalRehearsalInput): SourcePublicApprovalRehearsal {
  const targetRepo = safeSourcePublicRepo(input.targetRepo);
  if (!targetRepo) throw new Error("source-public rehearsal targetRepo must be owner/repo");
  const decision = input.decision ?? "NEEDS_OPERATOR_APPROVAL";
  const packetId = safeBudgetText(input.packetId ?? `source-public-${targetRepo.replace("/", "-")}`, 120);
  const dedupeKey = safeBudgetText(input.dedupeKey ?? `source-public:${targetRepo}:${packetId}:${decision}`, 240);
  const rollbackPath = safeRehearsalPath(input.rollbackPath ?? "rollback/source-public-approval-rehearsal.md");
  const abortPath = safeRehearsalPath(input.abortPath ?? "abort/source-public-approval-rehearsal.md");
  if (!isSourcePublicDecision(decision) || !packetId || !dedupeKey || !rollbackPath || !abortPath) {
    throw new Error("invalid source-public approval rehearsal input");
  }
  const rehearsal = sanitizeSourcePublicApprovalRehearsal({
    schemaVersion: "a2a.runner.source-public-approval-rehearsal.v1",
    generatedAt: "1970-01-01T00:00:00.000Z",
    ...(input.runId ? { runId: input.runId } : {}),
    decision,
    terminalBriefRehearsalOnly: true,
    approvalPackets: [{
      schemaVersion: "a2a.runner.source-public-approval-packet.v1",
      packetId,
      targetRepo,
      decision,
      dedupeKey,
      evidenceBundlePath: "artifacts/manifest.json",
      operatorApprovalRequired: true,
      approvalExecuted: false,
      releaseExecuted: false,
      visibilityChanged: false,
      terminalAckSent: false,
      providerSendPerformed: false,
      dbMutationPerformed: false,
      rollbackPath,
      abortPath,
    }],
    replayNoDuplicateProof: { dedupeKey, noDuplicatePacketIds: true },
    rollbackAbort: { rollbackPath, abortPath },
    safetyGates: {
      operatorApprovalRequired: true,
      sourcePublicExecutionBlocked: true,
      approvalExecuted: false,
      releaseExecuted: false,
      visibilityChanged: false,
      liveProviderSendPerformed: false,
      terminalAckSent: false,
      dbMutationPerformed: false,
    },
  });
  if (!rehearsal) throw new Error("failed to build source-public approval rehearsal");
  return rehearsal;
}

export function sanitizeSourcePublicApprovalRehearsal(input: unknown): SourcePublicApprovalRehearsal | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const value = input as Record<string, unknown>;
  if (value.schemaVersion !== "a2a.runner.source-public-approval-rehearsal.v1") return undefined;
  if (value.generatedAt !== "1970-01-01T00:00:00.000Z") return undefined;
  if (!isSourcePublicDecision(value.decision)) return undefined;
  if (value.terminalBriefRehearsalOnly !== true) return undefined;
  const packets = Array.isArray(value.approvalPackets)
    ? value.approvalPackets.map(sanitizeSourcePublicApprovalPacket).filter((packet): packet is SourcePublicApprovalPacket => Boolean(packet))
    : [];
  if (packets.length === 0 || packets.length > 10) return undefined;
  const packetIds = new Set(packets.map((packet) => packet.packetId));
  if (packetIds.size !== packets.length) return undefined;
  const replay = value.replayNoDuplicateProof as Record<string, unknown> | undefined;
  const rollbackAbort = value.rollbackAbort as Record<string, unknown> | undefined;
  const safetyGates = value.safetyGates as Record<string, unknown> | undefined;
  if (replay?.noDuplicatePacketIds !== true) return undefined;
  if (!hasSafeSourcePublicGates(safetyGates)) return undefined;
  const dedupeKey = safeBudgetText(typeof replay?.dedupeKey === "string" ? replay.dedupeKey : undefined, 240);
  const rollbackPath = safeRehearsalPath(typeof rollbackAbort?.rollbackPath === "string" ? rollbackAbort.rollbackPath : undefined);
  const abortPath = safeRehearsalPath(typeof rollbackAbort?.abortPath === "string" ? rollbackAbort.abortPath : undefined);
  if (!dedupeKey || !rollbackPath || !abortPath) return undefined;
  return {
    schemaVersion: "a2a.runner.source-public-approval-rehearsal.v1",
    generatedAt: "1970-01-01T00:00:00.000Z",
    ...(typeof value.runId === "string" && safeBudgetText(value.runId, 160) ? { runId: safeBudgetText(value.runId, 160) } : {}),
    decision: value.decision,
    approvalPackets: packets.sort((a, b) => a.packetId.localeCompare(b.packetId)),
    terminalBriefRehearsalOnly: true,
    replayNoDuplicateProof: { dedupeKey, noDuplicatePacketIds: true },
    rollbackAbort: { rollbackPath, abortPath },
    safetyGates: {
      operatorApprovalRequired: true,
      sourcePublicExecutionBlocked: true,
      approvalExecuted: false,
      releaseExecuted: false,
      visibilityChanged: false,
      liveProviderSendPerformed: false,
      terminalAckSent: false,
      dbMutationPerformed: false,
    },
  };
}

function sanitizeSourcePublicApprovalPacket(input: unknown): SourcePublicApprovalPacket | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const value = input as Record<string, unknown>;
  if (value.schemaVersion !== "a2a.runner.source-public-approval-packet.v1") return undefined;
  if (!isSourcePublicDecision(value.decision)) return undefined;
  if (value.evidenceBundlePath !== "artifacts/manifest.json") return undefined;
  if (value.operatorApprovalRequired !== true || value.approvalExecuted !== false || value.releaseExecuted !== false || value.visibilityChanged !== false || value.terminalAckSent !== false || value.providerSendPerformed !== false || value.dbMutationPerformed !== false) return undefined;
  const packetId = safeBudgetText(typeof value.packetId === "string" ? value.packetId : undefined, 120);
  const targetRepo = safeSourcePublicRepo(typeof value.targetRepo === "string" ? value.targetRepo : undefined);
  const dedupeKey = safeBudgetText(typeof value.dedupeKey === "string" ? value.dedupeKey : undefined, 240);
  const rollbackPath = safeRehearsalPath(typeof value.rollbackPath === "string" ? value.rollbackPath : undefined);
  const abortPath = safeRehearsalPath(typeof value.abortPath === "string" ? value.abortPath : undefined);
  if (!packetId || !targetRepo || !dedupeKey || !rollbackPath || !abortPath) return undefined;
  return {
    schemaVersion: "a2a.runner.source-public-approval-packet.v1",
    packetId,
    targetRepo,
    decision: value.decision,
    dedupeKey,
    evidenceBundlePath: "artifacts/manifest.json",
    operatorApprovalRequired: true,
    approvalExecuted: false,
    releaseExecuted: false,
    visibilityChanged: false,
    terminalAckSent: false,
    providerSendPerformed: false,
    dbMutationPerformed: false,
    rollbackPath,
    abortPath,
  };
}

function isSourcePublicDecision(value: unknown): value is SourcePublicApprovalDecision {
  return value === "GO_CANDIDATE" || value === "NO_GO" || value === "NEEDS_OPERATOR_APPROVAL";
}

function hasSafeSourcePublicGates(value: Record<string, unknown> | undefined): boolean {
  return value?.operatorApprovalRequired === true
    && value.sourcePublicExecutionBlocked === true
    && value.approvalExecuted === false
    && value.releaseExecuted === false
    && value.visibilityChanged === false
    && value.liveProviderSendPerformed === false
    && value.terminalAckSent === false
    && value.dbMutationPerformed === false;
}

function safeSourcePublicRepo(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const safe = safeBudgetText(value, 160);
  return safe && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(safe) ? safe : undefined;
}

function safeRehearsalPath(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const safe = safeBudgetText(value, 160);
  if (!safe || safe.includes("..") || safe.startsWith("/") || /^~(?:\/|$)/.test(safe)) return undefined;
  return safe;
}

export function sanitizeReceiptTrace(input: unknown): RunnerReceiptTrace | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const value = input as Record<string, unknown>;
  const trace: RunnerReceiptTrace = { schemaVersion: "a2a.runner.receipt-trace.v1" };
  copyReceiptText(trace, value, "outboxId", 160);
  copyReceiptText(trace, value, "notificationId", 160);
  copyReceiptText(trace, value, "dedupeKey", 240);
  copyReceiptText(trace, value, "channel", 60);
  copyReceiptText(trace, value, "receiptId", 160);
  copyReceiptText(trace, value, "acknowledgedAt", 80);
  copyReceiptText(trace, value, "updatedAt", 80);
  copyReceiptText(trace, value, "reason", 300);

  const status = typeof value.status === "string" ? value.status : undefined;
  if (isReceiptTraceStatus(status)) trace.status = status;
  const evidence = typeof value.evidence === "string" ? value.evidence : undefined;
  if (isReceiptEvidence(evidence)) trace.evidence = evidence;
  if (typeof value.attemptCount === "number" && Number.isInteger(value.attemptCount) && value.attemptCount >= 0) trace.attemptCount = value.attemptCount;
  if (typeof value.staleAfterMs === "number" && Number.isFinite(value.staleAfterMs) && value.staleAfterMs >= 0) trace.staleAfterMs = Math.floor(value.staleAfterMs);

  return Object.keys(trace).length > 1 ? trace : undefined;
}

function copyReceiptText(target: RunnerReceiptTrace, source: Record<string, unknown>, key: keyof RunnerReceiptTrace, limit: number): void {
  const value = source[key];
  if (typeof value !== "string") return;
  const safe = safeBudgetText(value, limit);
  if (safe) Object.assign(target, { [key]: safe });
}

function isReceiptTraceStatus(value: string | undefined): value is NonNullable<RunnerReceiptTrace["status"]> {
  return value === "pending"
    || value === "accepted"
    || value === "started"
    || value === "produced"
    || value === "provider_sent"
    || value === "operator_visible"
    || value === "operator_confirmed"
    || value === "provider_delivery_receipt"
    || value === "timed_out"
    || value === "stale"
    || value === "failed"
    || value === "receipt_confirmed";
}

function isReceiptEvidence(value: string | undefined): value is NonNullable<RunnerReceiptTrace["evidence"]> {
  return value === "operator_visible" || value === "operator_confirmed" || value === "provider_delivery_receipt";
}

// #2083: compiled once at module load instead of per call.
const BUDGET_FIELD_PATTERNS: Record<"limitKind" | "limit" | "used" | "reason" | "nextPrompt", RegExp[]> = Object.fromEntries(
  (Object.entries({
    limitKind: ["budget.limitKind", "budget_limit_kind"],
    limit: ["budget.limit", "budget_limit"],
    used: ["budget.used", "budget_used"],
    reason: ["budget.reason", "budget_reason"],
    nextPrompt: ["continuation.nextPrompt", "continuation_next_prompt"],
  } as const).map(([field, aliases]) => [
    field,
    aliases.map((alias) => new RegExp(`(?:^|\\n)${alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}=([^\\r\\n]+)`, "i")),
  ])),
) as typeof BUDGET_FIELD_PATTERNS;

function extractBudgetField(text: string, field: "limitKind" | "limit" | "used" | "reason" | "nextPrompt"): string | undefined {
  for (const pattern of BUDGET_FIELD_PATTERNS[field]) {
    const match = text.match(pattern);
    if (match?.[1]) return match[1].trim();
  }
  return undefined;
}

function isRunnerBudgetLimitKind(value: string | undefined): value is RunnerBudgetEvidence["limitKind"] {
  return value === "time" || value === "token" || value === "turn" || value === "attempt" || value === "command" || value === "safety";
}

function safeBudgetText(value: string | undefined, limit = 160): string | undefined {
  if (!value) return undefined;
  const safe = redactAndBound(value.replace(/[\r\n]+/g, " ").trim(), limit);
  return safe || undefined;
}

async function buildArtifactEvidenceParts(
  workDir: string,
  entries: ArtifactManifestEntry[],
  runStatus: ArtifactManifestStatus = "done",
): Promise<ArtifactEvidencePart[]> {
  return Promise.all(entries.map(async (entry): Promise<ArtifactEvidencePart> => {
    const lower = entry.path.toLowerCase();
    const kind = lower.endsWith(".diff") || lower.endsWith(".patch")
      ? "diff"
      : lower.includes("test") || lower.includes("check")
        ? "test"
        : lower.endsWith(".log") || lower.endsWith(".txt") || lower.endsWith(".md")
          ? "log"
          : "file";
    return {
      kind,
      label: entry.name,
      status: kind === "test" ? (runStatus === "done" ? "passed" : "failed") : runStatus === "blocked" ? "blocked" : "unknown",
      path: entry.path,
      ...(await readArtifactExcerpt(workDir, entry.path)),
    };
  }));
}

// Excerpts keep at most 600 redacted bytes, so a bounded prefix is enough and
// avoids loading + redacting arbitrarily large artifacts.
const ARTIFACT_EXCERPT_SCAN_BYTES = 4096;

async function readArtifactExcerpt(workDir: string, relativePath: string): Promise<Pick<ArtifactEvidencePart, "excerpt">> {
  try {
    const handle = await open(join(workDir, relativePath), "r");
    const buffer = Buffer.alloc(ARTIFACT_EXCERPT_SCAN_BYTES);
    let length = 0;
    try {
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
    } finally {
      await handle.close();
    }
    let end = length;
    if (length === buffer.length) {
      // The prefix may cut a UTF-8 sequence: drop a trailing incomplete one.
      let lead = end - 1;
      while (lead >= 0 && (buffer[lead] & 0xc0) === 0x80) lead -= 1;
      if (lead >= 0 && (buffer[lead] & 0x80) !== 0) {
        const sequenceLength = buffer[lead] >= 0xf0 ? 4 : buffer[lead] >= 0xe0 ? 3 : 2;
        if (lead + sequenceLength > end) end = lead;
      }
    }
    const excerpt = redactAndBound(buffer.toString("utf8", 0, end).trim(), 600);
    return excerpt ? { excerpt } : {};
  } catch {
    return {};
  }
}

function buildArtifactManifestSummary(context: ArtifactManifestContext, evidenceCount: number): string {
  if (context.prUrl) return `Runner produced PR evidence: ${context.prUrl}`;
  const status = context.status ?? "done";
  const stream = [context.stdout, context.stderr]
    .filter((value): value is string => Boolean(value?.trim()))
    .join("\n")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (stream) return stream.slice(0, 240);
  return `Runner ${status} with ${evidenceCount} evidence part${evidenceCount === 1 ? "" : "s"}.`;
}

async function writeArtifactManifest(workDir: string, manifest: ArtifactManifest): Promise<void> {
  const path = join(workDir, "artifacts", "manifest.json");
  await mkdir(join(workDir, "artifacts"), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
}


export function buildActionableError(engine: string, image: string, completed: SpawnResult, redactedCombined?: string): string {
  // redactedCombined callers (runTask) pass streams that were already redacted
  // at capture time; without it the raw streams are redacted here.
  const combined = redactedCombined ?? redactSecrets([completed.stderr, completed.stdout].filter(Boolean).join("\n")).trim();
  if (completed.errorCode === "ENOENT") {
    return `${engine} 실행 파일을 찾을 수 없습니다. Docker 또는 Podman을 설치하거나 A2A_DOCKER_RUNNER_ENGINE을 사용 가능한 엔진으로 설정하세요.`;
  }
  if (completed.timedOut) {
    const elapsedSec = ((completed.elapsedMs ?? 0) / 1000).toFixed(1);
    return `컨테이너 실행이 제한 시간 안에 끝나지 않았습니다 (elapsed=${elapsedSec}s). timeoutMs를 늘리거나 작업 명령을 줄이고, 남은 컨테이너가 있으면 '${engine} ps -a --filter label=a2a.task.id=<safeTaskId>'로 확인한 뒤 run별 container name을 지정해 정리하세요.\n${combined}`.trim();
  }
  const engineStderr = (redactedCombined === undefined ? redactSecrets(completed.stderr) : completed.stderr).trim();
  // OOM detection: Docker/Podman kills with SIGKILL (exit 137 = 128+9) when
  // the container exceeds its memory limit.  The daemon may also emit "Out of
  // memory" to stderr.  Report resource evidence for stability gates.
  // Parent: a2a-docker-runner#227
  if (completed.code === 137 || /out of memory|OOMKill|oom-kill/i.test(engineStderr)) {
    const elapsedSec = ((completed.elapsedMs ?? 0) / 1000).toFixed(1);
    return `컨테이너가 메모리 부족(OOM)으로 종료되었습니다 (exit=137, elapsed=${elapsedSec}s). --memory 값을 늘리거나 작업 명령을 줄이세요. '${engine} inspect <container>'의 OOMKilled 필드로 확인할 수 있습니다.\n${combined}`.trim();
  }
  if (/Conflict\.? The container name|container name .* is already in use|name is already in use/i.test(engineStderr)) {
    return `컨테이너 이름 충돌이 발생했습니다. runner는 task id와 run token을 포함한 고유 이름을 사용하므로, 같은 safeTaskId를 가진 오래된 컨테이너가 남았는지 '${engine} ps -a --filter label=a2a.task.id=<safeTaskId>'로 확인하고 해당 run만 정리하세요.\n${combined}`.trim();
  }
  // Image-pull error detection: only inspect stderr for Docker/Podman engine
  // errors.  Container-side command output (stdout) must not trigger a
  // misleading image-pull summary when the container actually started.
  // Parent: a2a-docker-runner#169
  {
    if (/Error response from daemon:.*pull access denied|manifest for.*not found|no such image: |repository does not exist|unauthorized:/i.test(engineStderr)) {
      return `이미지 '${image}'를 가져오거나 찾을 수 없습니다. 이미지 이름/태그와 registry 인증을 확인하세요.\n${combined}`.trim();
    }
  }
  if (/mkdir .*permission denied|EACCES|EROFS|read-only file system|permission denied.*work/i.test(combined)) {
    return `작업 디렉터리 생성 또는 마운트 권한 문제가 감지되었습니다. rootDir 소유권/권한과 컨테이너 볼륨 마운트 정책을 확인하고, 같은 task id의 run 디렉터리가 동시에 사용 중인지 확인하세요.\n${combined}`.trim();
  }
  if (/permission denied|cannot connect to the docker daemon|got permission denied|operation not permitted|rootless/i.test(combined)) {
    return `${engine} 실행 권한 또는 daemon 연결 권한이 없습니다. runner 사용자 권한, socket 접근, rootless Podman 설정을 확인하세요.\n${combined}`.trim();
  }
  return combined || `${engine} 실행이 실패했습니다(exit=${completed.code ?? "null"}, signal=${completed.signal ?? "none"}).`;
}

interface SpawnResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  errorCode?: string;
  /** Wall-clock elapsed milliseconds from spawn to close/error. */
  elapsedMs?: number;
}

async function listArtifacts(workDir: string): Promise<{ path: string; sizeBytes: number }[]> {
  const dir = join(workDir, "artifacts");
  try {
    const entries = await readdir(dir);
    const infos = await Promise.all(entries.map(async (entry) => {
      const path = join(dir, entry);
      return { path, info: await stat(path) };
    }));
    return infos
      .filter(({ info }) => info.isFile())
      .map(({ path, info }) => ({ path, sizeBytes: info.size }));
  } catch {
    return [];
  }
}

export function shouldTreatDetectedPrUrlAsCanonical(
  task: Pick<NormalizedRunnerTask, "allowNoChanges" | "readOnlyValidation">,
  stdout: string,
  stderr: string,
  detectedPrUrl: string | undefined,
): boolean {
  if (!detectedPrUrl) return false;
  const text = `${stdout}\n${stderr}`;
  if (!/(?:^|\n)(?:status=no_changes_allowed|openclaw_no_changes=allowed)\b/.test(text)) return true;
  if (/(?:^|\n)pr_created=1\b/.test(text)) return true;
  return !(task.allowNoChanges || task.readOnlyValidation);
}

export function extractPrUrl(stdout: string): string | undefined {
  return extractPrUrls(stdout)[0];
}

export function extractPrUrls(stdout: string): string[] {
  // Candidate order is not authority. collectGitHubEvidence checks every
  // distinct URL against GitHub metadata and the explicitly pushed branch.
  return [...new Set(Array.from(
    stdout.matchAll(/https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/g),
    (match) => match[0],
  ))];
}

export function extractPushedBranch(stdout: string): string | undefined {
  try {
    return findPushedBranch(JSON.parse(stdout));
  } catch {
    return undefined;
  }
}

function findPushedBranch(value: unknown, depth = 0): string | undefined {
  if (depth > 8 || value == null) return undefined;
  if (typeof value === "string") {
    try {
      return findPushedBranch(JSON.parse(value), depth + 1);
    } catch {
      return undefined;
    }
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const branch = findPushedBranch(entry, depth + 1);
      if (branch) return branch;
    }
    return undefined;
  }
  if (typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.branch === "string"
    && record.branch.trim().length > 0
    && record.branch.length <= 200
    && !/[\r\n]/.test(record.branch)
    && (typeof record.prUrl === "string" || record.status === "pr_opened")
  ) {
    return record.branch.trim();
  }
  for (const key of ["payloads", "text", "result", "content", "response", "output", "value"]) {
    const branch = findPushedBranch(record[key], depth + 1);
    if (branch) return branch;
  }
  return undefined;
}
