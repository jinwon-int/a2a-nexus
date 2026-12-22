import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { buildArtifactManifest, buildContainerScript, buildGitHubCommentProjection, buildResultSummary, buildRunnerEvidenceHints, buildSourcePublicApprovalRehearsal, extractStructuredSubagentReport, redactAndBound, sanitizeCleanupRehearsal, RESULT_STREAM_LIMIT, sanitizeReceiptTrace, sanitizeSourcePublicApprovalRehearsal, sanitizeTaskArtifactPayload } from "./runner.js";
import { evaluateDeclaredScopeDrift, normalizeTask } from "./task-normalizer.js";
import { buildBlockCommentBody } from "./github-evidence.js";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

test("buildArtifactManifest returns deterministic schema sorted by relative path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "a2a-manifest-"));
  try {
    const artifactsDir = join(dir, "artifacts");
    await mkdir(artifactsDir, { recursive: true });
    const b = join(artifactsDir, "b.log");
    const a = join(artifactsDir, "a.txt");
    await writeFile(b, "bbbb");
    await writeFile(a, "aa");

    const manifest = await buildArtifactManifest(dir, [b, a]);

    assert.equal(manifest.artifactVersion, 1);
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.generatedAt, "1970-01-01T00:00:00.000Z");
    assert.equal(manifest.manifestPath, "artifacts/manifest.json");
    assert.equal(manifest.status, "done");
    assert.ok(manifest.summary.length > 0);
    assert.deepEqual(manifest.artifacts.map((entry) => entry.path), ["artifacts/a.txt", "artifacts/b.log"]);
    assert.deepEqual(manifest.artifacts.map((entry) => entry.sizeBytes), [2, 4]);
    assert.deepEqual(manifest.evidence.map((entry) => entry.label), ["a.txt", "b.log"]);
    assert.equal(manifest.evidence[0].kind, "log");
    assert.equal(manifest.evidence[0].excerpt, "aa");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildArtifactManifest supports executions with no task artifacts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "a2a-no-artifacts-"));
  try {
    const manifest = await buildArtifactManifest(dir, []);
    assert.equal(manifest.artifactVersion, 1);
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.summary, "Runner done with 0 evidence parts.");
    assert.deepEqual(manifest.evidence, []);
    assert.deepEqual(manifest.artifacts, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("artifact manifest persists failed max-turn telemetry and safe checkpoint reference without success", async () => {
  const dir = await mkdtemp(join(tmpdir(), "a2a-max-turn-manifest-"));
  try {
    const turnBudget = {
      schemaVersion: "a2a.claude.turn-budget.v1" as const,
      mode: "agentic-patch" as const,
      effectiveMaxTurns: 40,
      source: "canonical_default" as const,
      outcome: "failure" as const,
      failureReason: "max_turns" as const,
      checkpointStatus: "preserved",
      checkpointRef: "artifacts/claude-max-turn-checkpoint.json" as const,
    };
    const manifest = await buildArtifactManifest(dir, [], {
      status: "budget_limited",
      budget: { limitKind: "turn", limit: "40", reason: "max_turns" },
      claudeTurnBudget: turnBudget,
      checkpointRef: "artifacts/claude-max-turn-checkpoint.json",
    });
    assert.equal(manifest.status, "budget_limited");
    assert.equal(manifest.prUrl, undefined);
    assert.deepEqual(manifest.claudeTurnBudget, turnBudget);
    assert.equal(manifest.checkpointRef, "artifacts/claude-max-turn-checkpoint.json");

    const summary = buildResultSummary(
      { code: 1, signal: null, stdout: "", stderr: "terminal_reason=max_turns", timedOut: false },
      "",
      "terminal_reason=max_turns",
      [],
      manifest,
    );
    assert.equal(summary.status, "budget_limited");
    assert.equal(summary.terminalReason, "max_turns");
    assert.equal(summary.checkpointRef, "artifacts/claude-max-turn-checkpoint.json");
    assert.equal(summary.claudeTurnBudget?.effectiveMaxTurns, 40);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildArtifactManifest projects #1219 verification, hygiene, and reproducibility evidence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "a2a-1219-evidence-"));
  try {
    const manifest = await buildArtifactManifest(dir, [], {
      postPatchVerification: {
        schemaVersion: "a2a.runner.post-patch-verification.v1",
        command: ["npm", "run", "check"],
        exitCode: 0,
        expectedExitCode: 0,
        durationMs: 25,
        logSha256: "a".repeat(64),
        logPath: "artifacts/post-patch-verification.log",
        status: "passed",
      },
      diffHygiene: {
        schemaVersion: "a2a.runner.diff-hygiene.v1",
        status: "passed",
        changedPaths: ["packages/docker-runner/src/runner.ts"],
        blockedPaths: [],
        lockfileChanges: [],
        whitespaceOnly: false,
        churn: { totalLines: 400, whitespaceLines: 391, ratio: 0.9775, level: "block" },
        scopeDrift: {
          declared: ["packages/docker-runner/"],
          outside: [],
          level: "ok",
        },
      },
      reproducibility: {
        schemaVersion: "a2a.runner.reproducibility.v1",
        image: "a2a-docker-runner:test",
        nodeVersion: "v22.0.0",
        runnerRevision: "abc123",
        envProfile: { network: "bridge", readOnlyRootFilesystem: false, trustedOperator: true },
      },
    });
    assert.equal(manifest.postPatchVerification?.status, "passed");
    assert.equal(manifest.diffHygiene?.changedPaths[0], "packages/docker-runner/src/runner.ts");
    assert.equal(manifest.diffHygiene?.churn?.level, "block");
    assert.equal(manifest.diffHygiene?.scopeDrift?.level, "ok");
    assert.equal(manifest.reproducibility?.runnerRevision, "abc123");

    const summary = buildResultSummary(
      { code: 0, signal: null, stdout: "ok", stderr: "", timedOut: false },
      "ok",
      "",
      [],
      manifest,
    );
    assert.equal(summary.postPatchVerification?.expectedExitCode, 0);
    assert.equal(summary.diffHygiene?.status, "passed");
    assert.equal(summary.reproducibility?.image, "a2a-docker-runner:test");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildContainerScript embeds fail-closed post-patch and diff hygiene gates", () => {
  const task = normalizeTask({
    id: "issue-1219",
    intent: "patch",
    mode: "github-propose-patch",
    repo: "jinwon-int/a2a-nexus",
    baseBranch: "main",
    postPatchVerification: { command: ["node", "scripts/worker-artifact-rollout-guard.mjs", "--deployed"], expectExitCode: 0, timeoutMs: 120000 },
    diffHygiene: { forbiddenPaths: ["SOUL.md", ".openclaw/"], allowLockfileChanges: false, blockWhitespaceOnly: true },
  });

  const script = buildContainerScript(task);

  assert.match(script, /post_patch_verification_baseline=started/);
  assert.match(script, /post_patch_verification_baseline\.mode=%s/);
  assert.match(script, /'record'/);
  assert.match(script, /post_patch_verification=started/);
  assert.match(script, /timeout 120s 'node' 'scripts\/worker-artifact-rollout-guard\.mjs' '--deployed'/);
  assert.match(script, /diff_hygiene=started/);
  assert.match(script, /LOCKFILE_CHANGES=/);
  assert.match(script, /diff-hygiene\.json/);
  assert.ok(
    script.indexOf("post_patch_verification_baseline=started") < script.indexOf("patch_mode=script"),
    "baseline command runs before patch command",
  );
  assert.ok(
    script.indexOf("post_patch_verification_baseline=started") < script.indexOf("post_patch_verification=started"),
    "baseline command runs before post-patch command",
  );
});

test("buildContainerScript blocks vacuous require-red post-patch verification baselines", () => {
  const task = normalizeTask({
    id: "issue-1233-vacuous",
    intent: "patch",
    mode: "github-propose-patch",
    repo: "jinwon-int/a2a-nexus",
    baseBranch: "main",
    postPatchVerification: { command: ["npm", "run", "check"], expectExitCode: 0, timeoutMs: 120000, baseline: "require-red" },
  });

  const script = buildContainerScript(task);

  assert.match(script, /post_patch_verification_baseline\.mode=%s/);
  assert.match(script, /'require-red'/);
  assert.match(script, /post_patch_verification_baseline\.verdict=%s/);
  assert.match(script, /POST_PATCH_BASELINE_VERDICT=vacuous/);
  assert.match(script, /POST_PATCH_BASELINE_MET_EXPECTATION/);
  assert.match(script, /exit 44/);
});

test("buildContainerScript omits baseline evidence for explicit off policy", () => {
  const task = normalizeTask({
    id: "issue-1233-off",
    intent: "patch",
    mode: "github-propose-patch",
    repo: "jinwon-int/a2a-nexus",
    baseBranch: "main",
    postPatchVerification: { command: ["npm", "run", "check"], expectExitCode: 0, timeoutMs: 120000, baseline: "off" },
  });

  const script = buildContainerScript(task);

  assert.doesNotMatch(script, /post_patch_verification_baseline=started/);
  assert.doesNotMatch(script, /post-patch-verification-baseline\.log/);
  assert.match(script, /post_patch_verification=started/);
  assert.match(script, /POST_PATCH_BASELINE_JSON:=/);
});

test("normalizeTask rejects unknown post-patch baseline policies", () => {
  assert.throws(
    () => normalizeTask({
      id: "issue-1233-invalid",
      intent: "patch",
      mode: "github-propose-patch",
      repo: "jinwon-int/a2a-nexus",
      baseBranch: "main",
      postPatchVerification: { command: ["npm", "run", "check"], baseline: "green" as never },
    }),
    /task\.postPatchVerification\.baseline must be one of: off, record, require-red/,
  );
});

test("buildArtifactManifest preserves #1233 baseline evidence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "a2a-1233-baseline-"));
  try {
    const manifest = await buildArtifactManifest(dir, [], {
      postPatchVerification: {
        schemaVersion: "a2a.runner.post-patch-verification.v1",
        command: ["npm", "run", "check"],
        exitCode: 0,
        expectedExitCode: 0,
        durationMs: 25,
        logSha256: "a".repeat(64),
        logPath: "artifacts/post-patch-verification.log",
        status: "passed",
        baseline: {
          mode: "record",
          exitCode: 1,
          metExpectation: false,
          durationMs: 20,
          logSha256: "b".repeat(64),
          logPath: "artifacts/post-patch-verification-baseline.log",
          verdict: "recorded",
        },
      },
    });

    assert.equal(manifest.postPatchVerification?.baseline?.mode, "record");
    assert.equal(manifest.postPatchVerification?.baseline?.metExpectation, false);
    assert.equal(manifest.postPatchVerification?.baseline?.logPath, "artifacts/post-patch-verification-baseline.log");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("redactAndBound redacts secret-like values and truncates large output", () => {
  const syntheticSecret = "github" + "_pat" + "_" + "A".repeat(90);
  const output = `token=${syntheticSecret}\npassword=plain-text\n${"x".repeat(RESULT_STREAM_LIMIT + 50)}`;

  const bounded = redactAndBound(output);

  assert.ok(!bounded.includes(syntheticSecret));
  assert.ok(!bounded.includes("password=plain-text"));
  assert.ok(bounded.includes("token=<redacted>") || bounded.includes("<redacted-github-token>"));
  assert.ok(bounded.includes("password=<redacted>"));
  assert.ok(bounded.length < output.length);
  assert.match(bounded, /<truncated \d+ chars>/);
});

test("extractStructuredSubagentReport preserves a report beyond the 8KB stream view while redacting and byte-bounding entries", () => {
  const syntheticSecret = "github" + "_pat" + "_" + "C".repeat(90);
  const report = {
    count: 1,
    entries: [{
      role: "verifier",
      id: "verify-1",
      writeSet: [],
      status: "complete",
      output: `token=${syntheticSecret} telegram:123456789 /root/.hermes/config ${"😀".repeat(5000)}`,
    }],
  };
  const stdout = JSON.stringify({
    payloads: [{ text: JSON.stringify({ prUrl: "https://github.com/jinwon-int/a2a-nexus/pull/9995", subagentReport: report }) }],
  });

  assert.ok(stdout.length > RESULT_STREAM_LIMIT);
  const extracted = extractStructuredSubagentReport(stdout, {
    maxCount: 2,
    maxOutputBytes: 96,
    allowedRoles: ["explorer", "verifier"],
  });

  assert.equal(extracted?.count, 1);
  assert.ok(Buffer.byteLength(extracted.entries[0].output, "utf8") <= 96);
  assert.equal(extracted.entries[0].redacted, true);
  assert.equal(extracted.entries[0].truncated, true);
  assert.doesNotMatch(extracted.entries[0].output, new RegExp(syntheticSecret));
  assert.doesNotMatch(JSON.stringify(extracted), /123456789|\/root\/\.hermes/);
});

test("extractStructuredSubagentReport recovers the report from a noisy container stream (#1855 field canary)", () => {
  // Real canary14 shape (from the runner's own captured stdout): the bridge's
  // turn-budget diagnostic JSON lands on stdout BEFORE the envelope, the
  // envelope is not newline-terminated, and the Auto-patch commit appends
  // directly after it — a strict whole-stream parse finds nothing, and a
  // first-object-only scan grabs the turn budget instead of the envelope.
  const turnBudget = JSON.stringify({ schemaVersion: "a2a.claude.turn-budget.v1", mode: "fanout-patch", outcome: "success", turnsUsed: 11 });
  const envelope = JSON.stringify({
    payloads: [{ text: JSON.stringify({ status: "done", subagentReport: { count: 0, entries: [] } }) }],
  });
  const stdout = [
    "A2A Docker Runner task cc-fanout-canary14",
    "intent=propose_patch",
    "patch_mode=script",
    turnBudget,
    envelope + "[a2a-patch-20260816-174744-x c983bf6] Auto-patch: cc-fanout-canary14",
    " 1 file changed, 1 insertion(+), 1 deletion(-)",
    "branch=a2a-patch-20260816-174744-x",
    "https://github.com/jinwon-int/a2a-fanout-sandbox/pull/5",
  ].join("\n");

  const extracted = extractStructuredSubagentReport(stdout, {
    maxCount: 4,
    allowedRoles: ["explorer", "implementer", "verifier"],
    maxOutputBytes: 12000,
  });
  assert.deepEqual(extracted, { count: 0, entries: [] });

  // Bare piri shape inside narration: the final-answer JSON is mid-stream.
  const bare = JSON.stringify({ status: "done", summary: "ok", subagentReport: { count: 1, entries: [{ role: "explorer", id: "a2a-explorer-1", writeSet: [], status: "complete", output: "read the README" }] } });
  const stdout2 = `A2A Docker Runner task piri\n${bare}\n[a2a-patch-x abc123] Auto-patch: t\n`;
  const extracted2 = extractStructuredSubagentReport(stdout2, {
    maxCount: 4,
    allowedRoles: ["explorer", "implementer", "verifier"],
    maxOutputBytes: 12000,
  });
  assert.equal(extracted2?.count, 1);
  assert.equal(extracted2?.entries[0]?.id, "a2a-explorer-1");
});

test("extractStructuredSubagentReport hands over the bridge's writeSet records and nothing else (#2621 P6)", () => {
  const extract = (contractViolations: unknown) => extractStructuredSubagentReport(
    JSON.stringify({
      payloads: [{ text: JSON.stringify({
        prUrl: "https://github.com/jinwon-int/a2a-nexus/pull/9994",
        contractViolations,
        subagentReport: { count: 1, entries: [{ role: "implementer", id: "impl-1", writeSet: ["src/a.ts"], status: "complete", output: "edited" }] },
      }) }],
    }),
    { maxCount: 2, maxOutputBytes: 1024, allowedRoles: ["implementer"] },
  );
  const kept = ["subagentReport.entries[0].writeSet[1]: object", "subagentReport.entries[0].writeSet: string", "subagentReport.entries[0].writeSet[2]: object-text"];
  const report = extract([
    ...kept,
    "tests[0]: object", // a list this result does not carry
    "subagentReport.entries[0].writeSet[3]: /srv/private/path",
    "subagentReport.entries[0].writeSet[4]: object\nsrc/leak.ts",
    " subagentReport.entries[0].writeSet[5]: object",
    { entry: "subagentReport.entries[0].writeSet[6]: object" },
  ]);
  assert.deepEqual(report?.contractViolations, kept);
  assert.deepEqual(report?.entries[0]?.writeSet, ["src/a.ts"]);

  // Nothing recorded, or not a list: the report keeps its former shape.
  for (const value of [undefined, [], ["tests[0]: object"], "subagentReport.entries[0].writeSet[1]: object"]) {
    assert.equal("contractViolations" in extract(value)!, false);
  }
  assert.equal(extract(Array.from({ length: 150 }, (_, index) => `subagentReport.entries[0].writeSet[${index}]: null`))?.contractViolations?.length, 100);
});

test("extractStructuredSubagentReport accepts the bare piri final-answer JSON shape (piri fanout WS5)", () => {
  const report = {
    count: 2,
    entries: [
      { role: "explorer", id: "exp-1", writeSet: [], status: "complete", output: "read-only recon done" },
      { role: "implementer", id: "impl-1", writeSet: ["src/index.ts"], status: "complete", output: "edited src/index.ts" },
    ],
  };
  // piri `-p` stdout is the bare schema-validated final answer, not an envelope.
  const stdout = JSON.stringify({
    status: "done",
    summary: "implemented via fanout",
    findings: ["f"],
    risks: [],
    recommendations: [],
    evidenceRefs: ["src/index.ts"],
    subagentReport: report,
  });

  const extracted = extractStructuredSubagentReport(stdout, {
    maxCount: 2,
    maxOutputBytes: 1024,
    allowedRoles: ["explorer", "implementer", "verifier"],
  });

  assert.equal(extracted?.count, 2);
  assert.deepEqual(extracted.entries.map((e) => e.id), ["exp-1", "impl-1"]);
  assert.deepEqual(extracted.entries[1].writeSet, ["src/index.ts"]);
  assert.equal(extracted.entries[0].redacted, false);

  // Bare final answer without a report: extractor stays absent — broker-side
  // fanout mode fails closed on missing reports.
  const noReport = extractStructuredSubagentReport(
    JSON.stringify({ status: "done", summary: "s", findings: [], risks: [], recommendations: [], evidenceRefs: [] }),
    { maxCount: 2, maxOutputBytes: 1024, allowedRoles: ["explorer"] },
  );
  assert.equal(noReport, undefined);

  // Bare shape with a budget violation is refused exactly like the envelope path.
  const refused = extractStructuredSubagentReport(
    JSON.stringify({ status: "done", summary: "s", findings: [], risks: [], recommendations: [], evidenceRefs: [], subagentReport: report }),
    { maxCount: 1, maxOutputBytes: 1024, allowedRoles: ["explorer", "implementer", "verifier"] },
  );
  assert.equal(refused, undefined);
});

test("extractStructuredSubagentReport still refuses malformed envelopes without touching the bare path", () => {
  // Envelope with a non-JSON text payload: unchanged fail-undefined behavior.
  assert.equal(
    extractStructuredSubagentReport(
      JSON.stringify({ payloads: [{ text: "not json" }] }),
      { maxCount: 2, maxOutputBytes: 64, allowedRoles: ["explorer"] },
    ),
    undefined,
  );
  // Non-object stdout: unchanged.
  assert.equal(
    extractStructuredSubagentReport("[]", { maxCount: 2, maxOutputBytes: 64, allowedRoles: ["explorer"] }),
    undefined,
  );
  assert.equal(
    extractStructuredSubagentReport("garbage", { maxCount: 2, maxOutputBytes: 64, allowedRoles: ["explorer"] }),
    undefined,
  );
});

test("sanitizeTaskArtifactPayload redacts env secrets and secret-like prompt text", () => {
  const syntheticSecret = "github" + "_pat" + "_" + "B".repeat(90);
  const sanitized = sanitizeTaskArtifactPayload({
    id: "task",
    env: {
      GH_TOKEN: "short-but-sensitive",
      OPENAI_API_KEY: "also-sensitive",
      SAFE_VALUE: "kept",
    },
    prompt: `please do work with token=${syntheticSecret}`,
    credentials: { nested: "must not leak" },
  }) as Record<string, unknown>;

  const serialized = JSON.stringify(sanitized);
  assert.ok(!serialized.includes("short-but-sensitive"));
  assert.ok(!serialized.includes("also-sensitive"));
  assert.ok(!serialized.includes(syntheticSecret));
  assert.ok(!serialized.includes("must not leak"));
  assert.ok(serialized.includes("SAFE_VALUE"));
  assert.ok(serialized.includes("kept"));
  assert.ok(serialized.includes("<redacted>"));
});

test("buildResultSummary is bounded payload-compatible while RunnerResult fields remain additive", async () => {
  const dir = await mkdtemp(join(tmpdir(), "a2a-summary-"));
  try {
    await mkdir(join(dir, "artifacts"), { recursive: true });
    const artifact = join(dir, "artifacts", "summary.txt");
    await writeFile(artifact, "ok");
    const manifest = await buildArtifactManifest(dir, [artifact]);
    const stdout = redactAndBound("ok");
    const stderr = redactAndBound("secret=synthetic-value");

    const summary = buildResultSummary(
      { code: 0, signal: null, stdout: "ok", stderr: "", timedOut: false },
      stdout,
      stderr,
      [artifact],
      manifest,
    );

    assert.equal(summary.exitCode, 0);
    assert.equal(summary.timedOut, false);
    assert.equal(summary.artifactCount, 1);
    assert.equal(summary.manifestPath, manifest.manifestPath);
    assert.equal(summary.stderr, "secret=<redacted>");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("buildArtifactManifest and resultSummary preserve budget-limited continuation evidence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "a2a-budget-manifest-"));
  try {
    await mkdir(join(dir, "artifacts"), { recursive: true });
    const artifact = join(dir, "artifacts", "summary.txt");
    await writeFile(artifact, "status=budget_limited\nbudget.limitKind=time\nbudget.reason=time budget exhausted");
    const budget = { limitKind: "time" as const, limit: "45m", used: "45m", reason: "time budget exhausted" };
    const continuation = { recommended: true, requiresApproval: true as const, nextPrompt: "continue after approval" };
    const manifest = await buildArtifactManifest(dir, [artifact], {
      status: "budget_limited",
      stdout: "status=budget_limited",
      budget,
      continuation,
    });
    const summary = buildResultSummary(
      { code: 0, signal: null, stdout: "status=budget_limited", stderr: "", timedOut: false },
      redactAndBound("status=budget_limited"),
      "",
      [artifact],
      manifest,
    );

    assert.equal(manifest.status, "budget_limited");
    assert.deepEqual(manifest.budget, budget);
    assert.deepEqual(manifest.continuation, continuation);
    assert.equal(summary.status, "budget_limited");
    assert.deepEqual(summary.budget, budget);
    assert.deepEqual(summary.continuation, continuation);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("buildArtifactManifest and resultSummary preserve bounded receipt trace metadata", async () => {
  const dir = await mkdtemp(join(tmpdir(), "a2a-receipt-trace-"));
  try {
    await mkdir(join(dir, "artifacts"), { recursive: true });
    const artifact = join(dir, "artifacts", "summary.txt");
    await writeFile(artifact, "runner complete; raw notification body intentionally absent");
    const receiptTrace = sanitizeReceiptTrace({
      outboxId: "terminal-outbox-133",
      notificationId: "notify-133",
      dedupeKey: "task-133:succeeded",
      channel: "telegram",
      status: "stale",
      receiptId: "receipt-133",
      attemptCount: 2,
      staleAfterMs: 300000,
      reason: `pending receipt token=${"A".repeat(40)}`,
      rawOutput: "must not be copied",
    });
    assert.ok(receiptTrace);

    const manifest = await buildArtifactManifest(dir, [artifact], { receiptTrace });
    const summary = buildResultSummary(
      { code: 0, signal: null, stdout: "ok", stderr: "", timedOut: false },
      "ok",
      "",
      [artifact],
      manifest,
    );

    assert.equal(manifest.receiptTrace?.schemaVersion, "a2a.runner.receipt-trace.v1");
    assert.equal(manifest.receiptTrace?.status, "stale");
    assert.equal(manifest.receiptTrace?.attemptCount, 2);
    assert.equal(summary.receiptTrace?.outboxId, "terminal-outbox-133");
    assert.ok(!JSON.stringify(summary.receiptTrace).includes("rawOutput"));
    assert.ok(!JSON.stringify(summary.receiptTrace).includes("A".repeat(40)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("buildArtifactManifest and resultSummary preserve compact GitHub evidence hints", async () => {
  const dir = await mkdtemp(join(tmpdir(), "a2a-evidence-hints-"));
  try {
    await mkdir(join(dir, "artifacts"), { recursive: true });
    const artifact = join(dir, "artifacts", "summary.txt");
    await writeFile(artifact, "Block: https://github.com/jinwon-int/repo/issues/5#issuecomment-123");
    const evidenceHints = {
      schemaVersion: "a2a.runner.evidence-hints.v1" as const,
      issueUrl: "https://github.com/jinwon-int/repo/issues/5",
      blockUrl: "https://github.com/jinwon-int/repo/issues/5#issuecomment-123",
      branch: "fix/issue-5",
      branchUrl: "https://github.com/jinwon-int/repo/tree/fix/issue-5",
      failureCategory: "block" as const,
    };
    const manifest = await buildArtifactManifest(dir, [artifact], { status: "failed", evidenceHints });
    const summary = buildResultSummary(
      { code: 1, signal: null, stdout: "failed", stderr: "", timedOut: false },
      redactAndBound("failed"),
      "",
      [artifact],
      manifest,
    );

    assert.deepEqual(manifest.evidenceHints, evidenceHints);
    assert.deepEqual(summary.evidenceHints, evidenceHints);
    assert.ok(!JSON.stringify(summary.evidenceHints).includes("secret="));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildRunnerEvidenceHints recovers Block URL from non-zero GitHub evidence without raw logs", () => {
  const hints = buildRunnerEvidenceHints({
    id: "task-5",
    intent: "propose_patch",
    mode: "github-propose-patch",
    repo: "jinwon-int/repo",
    repos: [],
    commands: ["npm test"],
    issueUrl: "https://github.com/jinwon-int/repo/issues/5",
  }, {
    ok: false,
    taskId: "task-5",
    status: "failed",
    workDir: "/tmp/private-task",
    exitCode: 2,
    signal: null,
    stdout: "Authorization: Bearer ghp_abcdefghijklmnopqrstuvwxyz1234567890",
    stderr: "secret=synthetic-value",
    artifacts: [],
    github: {
      schemaVersion: "a2a.runner.github-evidence.v1",
      repo: "jinwon-int/repo",
      issue: "jinwon-int/repo#5",
      taskId: "task-5",
      worker: "worker-a",
      issueTitle: "Recovery proof",
      outcome: "block",
      startCommentUrl: "https://github.com/jinwon-int/repo/issues/5#issuecomment-111",
      blockCommentUrl: "https://github.com/jinwon-int/repo/issues/5#issuecomment-123",
      branch: "fix/issue-5",
      validation: { status: "failed", exitCode: 2, signal: null, timedOut: false, artifactCount: 0 },
    },
  });

  assert.deepEqual(hints, {
    schemaVersion: "a2a.runner.evidence-hints.v1",
    issueUrl: "https://github.com/jinwon-int/repo/issues/5",
    startCommentUrl: "https://github.com/jinwon-int/repo/issues/5#issuecomment-111",
    blockUrl: "https://github.com/jinwon-int/repo/issues/5#issuecomment-123",
    branch: "fix/issue-5",
    branchUrl: "https://github.com/jinwon-int/repo/tree/fix/issue-5",
    failureCategory: "block",
  });
  assert.ok(!JSON.stringify(hints).includes("ghp_"));
  assert.ok(!JSON.stringify(hints).includes("/tmp/private-task"));
});


test("buildRunnerEvidenceHints classifies resource-limited failures for stability gates", () => {
  const baseTask = {
    id: "task-oom",
    intent: "propose_patch",
    mode: "github-propose-patch" as const,
    repo: "jinwon-int/repo",
    repos: [],
    commands: ["npm test"],
    issueUrl: "https://github.com/jinwon-int/repo/issues/5",
  };

  const exit137Hints = buildRunnerEvidenceHints(baseTask, {
    ok: false,
    taskId: "task-oom",
    status: "failed",
    workDir: "/tmp/private-task",
    exitCode: 137,
    signal: null,
    stdout: "",
    stderr: "Killed",
    artifacts: [],
  });

  assert.equal(exit137Hints?.failureCategory, "resource_limited");

  const enospcHints = buildRunnerEvidenceHints(baseTask, {
    ok: false,
    taskId: "task-enospc",
    status: "failed",
    workDir: "/tmp/private-task",
    exitCode: 1,
    signal: null,
    stdout: "",
    stderr: "npm ERR! ENOSPC: no space left on device",
    artifacts: [],
  });

  assert.equal(enospcHints?.failureCategory, "resource_limited");
});

test("buildRunnerEvidenceHints classifies OpenClaw CLI provisioning failures", () => {
  const task = {
    id: "task-openclaw-install",
    intent: "propose_patch",
    mode: "github-propose-patch" as const,
    repo: "jinwon-int/repo",
    repos: [],
    commands: ["/work/patch-command.sh"],
    issueUrl: "https://github.com/jinwon-int/repo/issues/5",
  };

  const hints = buildRunnerEvidenceHints(task, {
    ok: false,
    taskId: "task-openclaw-install",
    status: "failed",
    workDir: "/tmp/private-task",
    exitCode: 2,
    signal: null,
    stdout: "error=openclaw_install_failed\nfailure_category=openclaw_cli_unavailable\n",
    stderr: "",
    artifacts: [],
  });

  assert.equal(hints?.failureCategory, "openclaw_cli_unavailable");
});

test("buildRunnerEvidenceHints classifies OpenClaw profile mount failures", () => {
  const task = {
    id: "task-openclaw-profile",
    intent: "propose_patch",
    mode: "github-propose-patch" as const,
    repo: "jinwon-int/repo",
    repos: [],
    commands: ["/work/patch-command.sh"],
    issueUrl: "https://github.com/jinwon-int/repo/issues/6",
  };

  const hints = buildRunnerEvidenceHints(task, {
    ok: false,
    taskId: "task-openclaw-profile",
    status: "failed",
    workDir: "/tmp/private-task",
    exitCode: 2,
    signal: null,
    stdout: "error=openclaw_config_mount_missing\nfailure_category=openclaw_profile_unavailable\n",
    stderr: "",
    artifacts: [],
  });

  assert.equal(hints?.failureCategory, "openclaw_profile_unavailable");
});

test("buildRunnerEvidenceHints classifies OpenClaw version probe failures", () => {
  const task = {
    id: "task-openclaw-version",
    intent: "propose_patch",
    mode: "github-propose-patch" as const,
    repo: "jinwon-int/repo",
    repos: [],
    commands: ["/work/patch-command.sh"],
    issueUrl: "https://github.com/jinwon-int/repo/issues/7",
  };

  const hints = buildRunnerEvidenceHints(task, {
    ok: false,
    taskId: "task-openclaw-version",
    status: "failed",
    workDir: "/tmp/private-task",
    exitCode: 2,
    signal: null,
    stdout: "failure_category=openclaw_version_failed\n",
    stderr: "",
    artifacts: [],
  });

  assert.equal(hints?.failureCategory, "openclaw_version_failed");
});

test("buildRunnerEvidenceHints classifies embedded OpenClaw model timeout without fallback", () => {
  const task = {
    id: "task-embedded-timeout",
    intent: "propose_patch",
    mode: "github-propose-patch" as const,
    repo: "jinwon-int/repo",
    repos: [],
    commands: ["/work/patch-command.sh"],
    issueUrl: "https://github.com/jinwon-int/repo/issues/8",
  };
  const stdout = [
    "[agent/embedded] embedded run agent end: runId=abc isError=true model=deepseek-v4-flash provider=deepseek error=LLM request timed out. rawError=terminated",
    "[agent/embedded] embedded run failover decision: runId=abc stage=assistant decision=surface_error reason=timeout from=deepseek/deepseek-v4-flash rawError=terminated",
    "[model-fallback/decision] model fallback decision: decision=candidate_failed requested=deepseek/deepseek-v4-flash candidate=deepseek/deepseek-v4-flash reason=timeout next=none detail=terminated",
    "[diagnostic] lane task error: lane=main durationMs=433591 error=\"FailoverError: LLM request timed out.\"",
  ].join("\n");

  const hints = buildRunnerEvidenceHints(task, {
    ok: false,
    taskId: "task-embedded-timeout",
    status: "failed",
    workDir: "/private-task",
    exitCode: 1,
    signal: null,
    stdout,
    stderr: "",
    artifacts: [],
  });

  assert.equal(hints?.failureCategory, "embedded_model_timeout_no_fallback");
});

test("Block comment explains embedded OpenClaw timeout without fallback as runtime failure", () => {
  const task = {
    id: "task-embedded-timeout",
    intent: "propose_patch",
    mode: "github-propose-patch" as const,
    repo: "jinwon-int/repo",
    repos: [],
    commands: ["/work/patch-command.sh"],
    issueUrl: "https://github.com/jinwon-int/repo/issues/8",
    reportLanguage: "ko",
  };
  const stdout = [
    "[agent/embedded] embedded run agent end: runId=abc isError=true model=deepseek-v4-flash provider=deepseek error=LLM request timed out. rawError=terminated",
    "[model-fallback/decision] model fallback decision: decision=candidate_failed requested=deepseek/deepseek-v4-flash candidate=deepseek/deepseek-v4-flash reason=timeout next=none detail=terminated",
    "[diagnostic] lane task error: lane=main durationMs=433591 error=\"FailoverError: LLM request timed out.\"",
  ].join("\n");

  const body = buildBlockCommentBody(task, {
    ok: false,
    taskId: "task-embedded-timeout",
    status: "failed",
    workDir: "/private-task",
    exitCode: 1,
    signal: null,
    stdout,
    stderr: "",
    artifacts: [],
  });

  assert.match(body, /Embedded OpenClaw 모델 호출이 timeout/);
  assert.match(body, /fallback=none/);
  assert.match(body, /worker\/runtime 실행 인프라 실패/);
  assert.match(body, /deepseek\/deepseek-v4-flash/);
});


test("artifact manifest schema and dummy sample stay aligned", async () => {
  const schema = JSON.parse(await readFile(join(repoRoot, "docs", "artifact-manifest.schema.json"), "utf8"));
  const sample = JSON.parse(await readFile(join(repoRoot, "examples", "artifact-manifest.dummy-task.json"), "utf8"));

  for (const field of schema.required) {
    assert.ok(Object.hasOwn(sample, field), `sample includes required field ${field}`);
  }
  assert.equal(sample.artifactVersion, 1);
  assert.equal(sample.schemaVersion, 1);
  assert.equal(sample.manifestPath, "artifacts/manifest.json");
  assert.match(sample.status, /^(done|blocked|failed|budget_limited)$/);
  assert.ok(sample.summary.length > 0);
  assert.ok(sample.evidence.length > 0);
  for (const part of sample.evidence) {
    assert.match(part.kind, /^(log|test|diff|file)$/);
    assert.ok(part.label.length > 0);
  }
  assert.equal(sample.receiptTrace.schemaVersion, "a2a.runner.receipt-trace.v1");
  assert.match(sample.receiptTrace.status, /^(pending|accepted|started|produced|provider_sent|operator_visible|operator_confirmed|provider_delivery_receipt|timed_out|stale|failed|receipt_confirmed)$/);
});

test("buildGitHubCommentProjection and manifest carry replay-safe ledger-only metadata", async () => {
  const dir = await mkdtemp(join(tmpdir(), "a2a-github-projection-"));
  try {
    await mkdir(join(dir, "artifacts"), { recursive: true });
    const artifact = join(dir, "artifacts", "summary.txt");
    await writeFile(artifact, "Done: https://github.com/jinwon-int/repo/issues/5#issuecomment-123");
    const task = {
      id: "task-5",
      intent: "propose_patch",
      mode: "github-propose-patch",
      repo: "jinwon-int/repo",
      repos: [],
      commands: ["npm test"],
      issueUrl: "https://github.com/jinwon-int/repo/issues/5",
    };
    const projection = buildGitHubCommentProjection(task, {
      ok: true,
      taskId: "task-5",
      status: "completed",
      workDir: dir,
      exitCode: 0,
      signal: null,
      stdout: "",
      stderr: "",
      artifacts: [artifact],
      artifactManifest: { artifactVersion: 1, schemaVersion: 1, manifestPath: "artifacts/manifest.json", generatedAt: "1970-01-01T00:00:00.000Z", status: "done", summary: "ok", evidence: [], artifacts: [] },
      github: {
        schemaVersion: "a2a.runner.github-evidence.v1",
        outcome: "done",
        doneCommentUrl: "https://github.com/jinwon-int/repo/issues/5#issuecomment-123",
        issueUrl: "https://github.com/jinwon-int/repo/issues/5",
      },
    });

    assert.deepEqual(projection, {
      schemaVersion: "a2a.runner.github-comment-projection.v1",
      kind: "done",
      url: "https://github.com/jinwon-int/repo/issues/5#issuecomment-123",
      issueUrl: "https://github.com/jinwon-int/repo/issues/5",
      manifestPath: "artifacts/manifest.json",
      dedupeKey: "a2a-github-comment:task-5:done:https://github.com/jinwon-int/repo/issues/5#issuecomment-123",
      commentIsTerminalAck: false,
      commentIsVisibilityReceipt: false,
      commentIsOperatorApproval: false,
    });

    const manifest = await buildArtifactManifest(dir, [artifact], { status: "done", githubCommentProjection: projection });
    const summary = buildResultSummary({ code: 0, signal: null, stdout: "ok", stderr: "", timedOut: false }, "ok", "", [artifact], manifest);
    assert.deepEqual(manifest.githubCommentProjection, projection);
    assert.deepEqual(summary.githubCommentProjection, projection);
    assert.ok(!JSON.stringify(projection).includes("/tmp/"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cleanup rehearsal is preserved only as no-live backup and rollback evidence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "a2a-cleanup-rehearsal-"));
  try {
    await mkdir(join(dir, "artifacts"), { recursive: true });
    const artifact = join(dir, "artifacts", "cleanup-rehearsal.json");
    await writeFile(artifact, "synthetic cleanup dry-run rehearsal only");
    const cleanupRehearsal = sanitizeCleanupRehearsal({
      schemaVersion: "a2a.runner.cleanup-rehearsal.v1",
      generatedAt: "1970-01-01T00:00:00.000Z",
      runId: "a2a-cleanup-20260512-1810r2-workerZeta",
      target: "broker_db",
      mode: "simulate",
      status: "ready_for_operator_approval",
      planId: "cleanup-rehearsal-workerZeta",
      candidateCounts: { total: 4, highRisk: 1, staleWorkerRows: 2, terminalOutboxRows: 2 },
      checkpoint: {
        requiredBeforeExecution: true,
        rehearsalOnly: true,
        evidenceBundlePath: "artifacts/manifest.json",
        checkpointId: "checkpoint-required-before-safe-prune",
        backupVerified: false,
      },
      rollback: {
        rehearsed: true,
        rollbackPlanPath: "rollback/cleanup-safe-prune.md",
        abortPlanPath: "abort/cleanup-safe-prune.md",
        restoreVerificationRequired: true,
      },
      failClosedReasons: [],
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
    });
    assert.ok(cleanupRehearsal);

    const manifest = await buildArtifactManifest(dir, [artifact], { status: "done", cleanupRehearsal });
    const summary = buildResultSummary({ code: 0, signal: null, stdout: "ok", stderr: "", timedOut: false }, "ok", "", [artifact], manifest);

    assert.equal(manifest.cleanupRehearsal?.schemaVersion, "a2a.runner.cleanup-rehearsal.v1");
    assert.equal(manifest.cleanupRehearsal?.checkpoint.requiredBeforeExecution, true);
    assert.equal(manifest.cleanupRehearsal?.checkpoint.backupVerified, false);
    assert.equal(manifest.cleanupRehearsal?.rollback.restoreVerificationRequired, true);
    assert.equal(manifest.cleanupRehearsal?.safetyGates.dbMutationPerformed, false);
    assert.equal(manifest.cleanupRehearsal?.safetyGates.prunePerformed, false);
    assert.equal(manifest.cleanupRehearsal?.safetyGates.migrationPerformed, false);
    assert.equal(manifest.cleanupRehearsal?.safetyGates.deployOrRestartPerformed, false);
    assert.equal(manifest.cleanupRehearsal?.safetyGates.liveProviderSendPerformed, false);
    assert.equal(manifest.cleanupRehearsal?.safetyGates.terminalAckSent, false);
    assert.deepEqual(summary.cleanupRehearsal, manifest.cleanupRehearsal);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cleanup rehearsal fails closed when live cleanup flags appear", () => {
  const unsafe = sanitizeCleanupRehearsal({
    schemaVersion: "a2a.runner.cleanup-rehearsal.v1",
    generatedAt: "1970-01-01T00:00:00.000Z",
    target: "broker_db",
    mode: "dry_run",
    status: "blocked",
    planId: "unsafe-cleanup",
    candidateCounts: { total: 1, highRisk: 1 },
    checkpoint: {
      requiredBeforeExecution: true,
      rehearsalOnly: true,
      evidenceBundlePath: "artifacts/manifest.json",
      checkpointId: "checkpoint-required-before-safe-prune",
      backupVerified: false,
    },
    rollback: {
      rehearsed: true,
      rollbackPlanPath: "rollback/cleanup-safe-prune.md",
      abortPlanPath: "abort/cleanup-safe-prune.md",
      restoreVerificationRequired: true,
    },
    failClosedReasons: ["unsafe live mutation flag present"],
    safetyGates: {
      explicitOperatorApprovalRequired: true,
      backupCheckpointRequired: true,
      dryRunOnly: true,
      liveExecutionBlocked: true,
      dbMutationPerformed: true,
      prunePerformed: false,
      migrationPerformed: false,
      deployOrRestartPerformed: false,
      liveProviderSendPerformed: false,
      terminalAckSent: false,
    },
  });

  assert.equal(unsafe, undefined);
});

test("source-public approval rehearsal is preserved only as no-live deterministic evidence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "a2a-source-public-rehearsal-"));
  try {
    await mkdir(join(dir, "artifacts"), { recursive: true });
    const artifact = join(dir, "artifacts", "source-public-approval-rehearsal.json");
    await writeFile(artifact, "synthetic source-public approval rehearsal only");
    const rehearsal = sanitizeSourcePublicApprovalRehearsal({
      schemaVersion: "a2a.runner.source-public-approval-rehearsal.v1",
      generatedAt: "1970-01-01T00:00:00.000Z",
      runId: "a2a-source-public-approval-rehearsal-20260511T014240Z",
      decision: "GO_CANDIDATE",
      terminalBriefRehearsalOnly: true,
      approvalPackets: [{
        schemaVersion: "a2a.runner.source-public-approval-packet.v1",
        packetId: "packet-001",
        targetRepo: "jinwon-int/a2a-docker-runner",
        decision: "GO_CANDIDATE",
        dedupeKey: "source-public:packet-001",
        evidenceBundlePath: "artifacts/manifest.json",
        operatorApprovalRequired: true,
        approvalExecuted: false,
        releaseExecuted: false,
        visibilityChanged: false,
        terminalAckSent: false,
        providerSendPerformed: false,
        dbMutationPerformed: false,
        rollbackPath: "rollback/source-public-rehearsal.md",
        abortPath: "abort/source-public-rehearsal.md",
      }],
      replayNoDuplicateProof: { dedupeKey: "source-public:packet-001", noDuplicatePacketIds: true },
      rollbackAbort: { rollbackPath: "rollback/source-public-rehearsal.md", abortPath: "abort/source-public-rehearsal.md" },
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
    assert.ok(rehearsal);

    const manifest = await buildArtifactManifest(dir, [artifact], { status: "done", sourcePublicApprovalRehearsal: rehearsal });
    const summary = buildResultSummary({ code: 0, signal: null, stdout: "ok", stderr: "", timedOut: false }, "ok", "", [artifact], manifest);

    assert.equal(manifest.sourcePublicApprovalRehearsal?.decision, "GO_CANDIDATE");
    assert.equal(manifest.sourcePublicApprovalRehearsal?.terminalBriefRehearsalOnly, true);
    assert.equal(manifest.sourcePublicApprovalRehearsal?.approvalPackets[0]?.approvalExecuted, false);
    assert.equal(manifest.sourcePublicApprovalRehearsal?.approvalPackets[0]?.releaseExecuted, false);
    assert.equal(manifest.sourcePublicApprovalRehearsal?.approvalPackets[0]?.visibilityChanged, false);
    assert.equal(manifest.sourcePublicApprovalRehearsal?.approvalPackets[0]?.terminalAckSent, false);
    assert.equal(manifest.sourcePublicApprovalRehearsal?.approvalPackets[0]?.providerSendPerformed, false);
    assert.equal(manifest.sourcePublicApprovalRehearsal?.approvalPackets[0]?.dbMutationPerformed, false);
    assert.deepEqual(summary.sourcePublicApprovalRehearsal, manifest.sourcePublicApprovalRehearsal);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("source-public approval rehearsal fails closed when live execution flags appear", () => {
  const unsafe = sanitizeSourcePublicApprovalRehearsal({
    schemaVersion: "a2a.runner.source-public-approval-rehearsal.v1",
    generatedAt: "1970-01-01T00:00:00.000Z",
    decision: "NEEDS_OPERATOR_APPROVAL",
    terminalBriefRehearsalOnly: true,
    approvalPackets: [{
      schemaVersion: "a2a.runner.source-public-approval-packet.v1",
      packetId: "packet-unsafe",
      targetRepo: "jinwon-int/a2a-docker-runner",
      decision: "NEEDS_OPERATOR_APPROVAL",
      dedupeKey: "source-public:packet-unsafe",
      evidenceBundlePath: "artifacts/manifest.json",
      operatorApprovalRequired: true,
      approvalExecuted: true,
      releaseExecuted: false,
      visibilityChanged: false,
      terminalAckSent: false,
      providerSendPerformed: false,
      dbMutationPerformed: false,
      rollbackPath: "rollback/source-public-rehearsal.md",
      abortPath: "abort/source-public-rehearsal.md",
    }],
    replayNoDuplicateProof: { dedupeKey: "source-public:packet-unsafe", noDuplicatePacketIds: true },
    rollbackAbort: { rollbackPath: "rollback/source-public-rehearsal.md", abortPath: "abort/source-public-rehearsal.md" },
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

  assert.equal(unsafe, undefined);
});

test("buildSourcePublicApprovalRehearsal produces deterministic packets", () => {
  const first = buildSourcePublicApprovalRehearsal({
    targetRepo: "jinwon-int/a2a-docker-runner",
    decision: "NO_GO",
    runId: "a2a-source-public-approval-rehearsal-20260511T014240Z",
  });
  const second = buildSourcePublicApprovalRehearsal({
    targetRepo: "jinwon-int/a2a-docker-runner",
    decision: "NO_GO",
    runId: "a2a-source-public-approval-rehearsal-20260511T014240Z",
  });

  assert.deepEqual(first, second);
  assert.equal(first.generatedAt, "1970-01-01T00:00:00.000Z");
  assert.equal(first.decision, "NO_GO");
  assert.equal(first.approvalPackets.length, 1);
  assert.equal(first.approvalPackets[0]?.operatorApprovalRequired, true);
  assert.equal(first.safetyGates.sourcePublicExecutionBlocked, true);
  assert.equal(first.safetyGates.approvalExecuted, false);
  assert.equal(first.safetyGates.releaseExecuted, false);
  assert.equal(first.safetyGates.visibilityChanged, false);
  assert.equal(first.safetyGates.liveProviderSendPerformed, false);
  assert.equal(first.safetyGates.terminalAckSent, false);
  assert.equal(first.safetyGates.dbMutationPerformed, false);
});

test("buildContainerScript embeds two-stage reformat churn detection (#1225)", () => {
  const task = normalizeTask({
    id: "issue-1225",
    intent: "patch",
    mode: "github-propose-patch",
    repo: "jinwon-int/a2a-nexus",
    baseBranch: "main",
    diffHygiene: { blockWhitespaceOnly: true },
  });

  const script = buildContainerScript(task);

  assert.match(script, /CHURN_RATIO=/);
  assert.match(script, /diff_hygiene_churn_level=/);
  assert.match(script, /"churn":\{"totalLines":/);
  // default two-stage thresholds: warn 0.5, block 0.9 with a 100-line floor
  assert.match(script, /-v warn=0\.5/);
  assert.match(script, /-v block=0\.9/);
  assert.match(script, /CHURN_MIN_LINES=100/);
});


test("declared-scope drift accepts in-scope fixtures", () => {
  const result = evaluateDeclaredScopeDrift(
    ["packages/docker-runner/src/runner.ts", "docs/operators.md"],
    ["packages/docker-runner/", "docs/operators.md"],
    "block",
  );

  assert.deepEqual(result, {
    declared: ["packages/docker-runner/", "docs/operators.md"],
    outside: [],
    level: "ok",
  });
});

test("declared-scope drift warns outside-path fixtures in warn mode", () => {
  const result = evaluateDeclaredScopeDrift(
    ["packages/docker-runner/src/runner.ts", "README.md"],
    ["packages/docker-runner/", "docs/operators.md"],
    "warn",
  );

  assert.deepEqual(result, {
    declared: ["packages/docker-runner/", "docs/operators.md"],
    outside: ["README.md"],
    level: "warn",
  });
});

test("declared-scope drift skips when disabled or undeclared", () => {
  assert.deepEqual(evaluateDeclaredScopeDrift(["README.md"], [], "block"), {
    declared: [],
    outside: [],
    level: "ok",
  });
  assert.deepEqual(evaluateDeclaredScopeDrift(["README.md"], ["packages/docker-runner/"], "off"), {
    declared: ["packages/docker-runner/"],
    outside: [],
    level: "ok",
  });
});

test("declared-scope drift default mode is warn", () => {
  const result = evaluateDeclaredScopeDrift(["README.md"], ["packages/docker-runner/"]);
  assert.deepEqual(result, {
    declared: ["packages/docker-runner/"],
    outside: ["README.md"],
    level: "warn",
  });
});

test("declared-scope drift blocks outside-path fixtures in block mode", () => {
  const result = evaluateDeclaredScopeDrift(
    ["packages/docker-runner/src/runner.ts", "README.md"],
    ["packages/docker-runner/", "docs/operators.md"],
    "block",
  );

  assert.deepEqual(result, {
    declared: ["packages/docker-runner/", "docs/operators.md"],
    outside: ["README.md"],
    level: "block",
  });
});

test("buildContainerScript embeds declared-scope drift evidence and block mode", () => {
  const task = normalizeTask({
    id: "issue-1235-scope-drift",
    intent: "patch",
    mode: "github-propose-patch",
    repo: "jinwon-int/a2a-nexus",
    baseBranch: "main",
    declaredScope: { paths: ["packages/docker-runner/", "docs/operators.md"] },
    diffHygiene: { scope: { mode: "block" } },
  });

  const script = buildContainerScript(task);

  assert.match(script, /SCOPE_MODE='block'/);
  assert.doesNotMatch(script, /SCOPE_DECLARED_PATHS=/);
  assert.match(script, /diff_hygiene_scope_drift_level=/);
  assert.match(script, /"scopeDrift":\{"declared":/);
  assert.match(script, /"level":"\$SCOPE_LEVEL"/);
  assert.match(script, /\[ "\$SCOPE_LEVEL" = block \]/);
});

test("buildContainerScript lists untracked files individually in the hygiene collection (#2188)", () => {
  const task = normalizeTask({
    id: "issue-2188-untracked-collapse",
    intent: "patch",
    mode: "github-propose-patch",
    repo: "jinwon-int/a2a-nexus",
    baseBranch: "main",
    declaredScope: { paths: ["docs/specs/new-packet/spec.md"] },
  });

  const script = buildContainerScript(task);

  // Regression (#2188): a wholly-untracked directory collapses to `?? dir/`
  // under plain `git status --porcelain`, and the collapsed directory path can
  // never match declared file paths — new-files-only patch lanes were
  // scope-drift-blocked even with a perfectly in-scope diff. The diff-hygiene
  // collection must list untracked files individually (`-uall`). The read-only
  // guards intentionally keep plain porcelain (non-empty check only).
  const hygieneBlock = script.match(/CHANGED_PATHS="\$\( \{[\s\S]*?\n\} \| sed '/);
  assert.ok(hygieneBlock, "CHANGED_PATHS collection block must exist");
  assert.match(hygieneBlock[0], /git status --porcelain -uall \| sed -E 's\/\^\.\.\.\/\/'/);
  // The scope matcher still receives one path per line from the same variable.
  assert.match(script, /done <<< "\$CHANGED_PATHS"/);
});

test("buildContainerScript enforces declaredScope.paths without a diffHygiene policy on patch lanes (#2136)", () => {
  const task = normalizeTask({
    id: "issue-2136-scope-enforce-no-policy",
    intent: "patch",
    mode: "github-propose-patch",
    repo: "jinwon-int/a2a-nexus",
    baseBranch: "main",
    declaredScope: { paths: ["packages/docker-runner/", "docs/operators.md"] },
  });

  const script = buildContainerScript(task);

  // The declared-scope gate must exist even when the payload omits diffHygiene.
  assert.match(script, /SCOPE_MODE='block'/);
  assert.match(script, /diff_hygiene_scope_drift_level=/);
  assert.match(script, /"scopeDrift":\{"declared":/);
  assert.match(script, /\[ "\$SCOPE_LEVEL" = block \]/);
  // Out-of-scope changes fail the run before commit/push/PR creation.
  assert.match(script, /DIFF_HYGIENE_STATUS=blocked/);
  assert.match(script, /diff_hygiene_scope_drift=blocked/);
  assert.match(script, /exit 5/);
});

test("buildContainerScript defaults diffHygiene.scope.mode to block on patch lanes (#2136)", () => {
  const task = normalizeTask({
    id: "issue-2136-scope-default-block",
    intent: "patch",
    mode: "github-propose-patch",
    repo: "jinwon-int/a2a-nexus",
    baseBranch: "main",
    declaredScope: { paths: ["packages/docker-runner/"] },
    diffHygiene: {},
  });

  const script = buildContainerScript(task);

  assert.match(script, /SCOPE_MODE='block'/);
});

test("buildContainerScript honors an explicit warn scope mode on patch lanes (#2136 back-compat)", () => {
  const task = normalizeTask({
    id: "issue-2136-scope-explicit-warn",
    intent: "patch",
    mode: "github-propose-patch",
    repo: "jinwon-int/a2a-nexus",
    baseBranch: "main",
    declaredScope: { paths: ["packages/docker-runner/"] },
    diffHygiene: { scope: { mode: "warn" } },
  });

  const script = buildContainerScript(task);

  assert.match(script, /SCOPE_MODE='warn'/);
});

test("buildContainerScript honors an explicit off scope mode as operator opt-out (#2136)", () => {
  const task = normalizeTask({
    id: "issue-2136-scope-explicit-off",
    intent: "patch",
    mode: "github-propose-patch",
    repo: "jinwon-int/a2a-nexus",
    baseBranch: "main",
    declaredScope: { paths: ["packages/docker-runner/"] },
    diffHygiene: { scope: { mode: "off" } },
  });

  const script = buildContainerScript(task);

  assert.doesNotMatch(script, /diff_hygiene_scope_drift_level=/);
});

test("artifact manifest schema accepts optional diffHygiene scopeDrift without requiring it", async () => {
  const schema = JSON.parse(await readFile(join(repoRoot, "docs", "artifact-manifest.schema.json"), "utf8"));
  const diffHygiene = schema.properties.diffHygiene;

  assert.equal(diffHygiene.additionalProperties, false);
  assert.ok(!diffHygiene.required.includes("scopeDrift"));
  assert.deepEqual(diffHygiene.properties.scopeDrift.required, ["declared", "outside", "level"]);
  assert.deepEqual(diffHygiene.properties.scopeDrift.properties.level.enum, ["ok", "warn", "block"]);
});
