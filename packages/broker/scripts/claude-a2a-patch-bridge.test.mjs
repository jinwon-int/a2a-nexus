import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  __test,
  buildFanoutSubagentPrompt,
  CLAUDE_ARGV_PROMPT_MAX_BYTES,
  captureMaxTurnCheckpoint,
  claudePromptTransport,
  describeHunkHeaderMismatches,
  diagnoseHunkHeaderCounts,
  isSafeCheckpointRepoPath,
  resolveClaudeTurnBudget,
} from "./claude-a2a-patch-bridge.mjs";

const bridgePath = new URL("./claude-a2a-patch-bridge.mjs", import.meta.url).pathname;

function bridgeArgs(message) {
  return [
    "agent",
    "--local",
    "--agent", "main",
    "--session-id", "a2a-claude-code-patch",
    "--message", message,
    "--model", "claude-code/default",
    "--thinking", "low",
    "--timeout", "60",
    "--json",
  ];
}

// A message that triggers PATCH intent: it mirrors the handler's patch prompt markers
// ("GitHub development assignment", '"prUrl"', "pr_opened", "open a pull request").
function patchMessage() {
  return [
    "You are A2A worker workeralpha. Complete this GitHub development assignment end-to-end.",
    "Do not report success unless you opened a pull request, posted a Done comment, or posted a Block comment on GitHub.",
    'Return JSON only with: {"status":"pr_opened|blocked|done","summary":"...","prUrl":"...","blockCommentUrl":"...","doneCommentUrl":"..."}',
    "Repository: jinwon-int/example\nIssue: #42",
  ].join("\n\n");
}

// A message that triggers ANALYSIS intent (no patch markers) — same shape as the analysis bridge tests.
function analysisMessage() {
  return "Payload JSON:\n" + JSON.stringify({ mode: "analysis-only", noLive: true, sourceOnly: true });
}

function writeStubClaude(path, bodyLines) {
  writeFileSync(path, ["#!/usr/bin/env node", ...bodyLines, ""].join("\n"));
  chmodSync(path, 0o755);
}

function setupCheckpointRepo(tempDir, files = { "tracked.txt": "before\n" }) {
  const workspace = join(tempDir, "workspace");
  const repo = join(workspace, "repo");
  const artifacts = join(tempDir, "artifacts");
  mkdirSync(repo, { recursive: true });
  mkdirSync(artifacts, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "A2A Test"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "a2a-test@example.invalid"], { cwd: repo });
  for (const [path, content] of Object.entries(files)) {
    const target = join(repo, path);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content);
  }
  execFileSync("git", ["add", "-A"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: repo });
  return { workspace, repo, artifacts };
}

test("patch bridge is executable JavaScript", () => {
  assert.equal(existsSync(bridgePath), true, "bridge script should exist");
  const check = spawnSync(process.execPath, ["--check", bridgePath], { encoding: "utf8" });
  assert.equal(check.status, 0, check.stderr);
});

test("Claude turn budgets resolve by distinct mode with agentic default=80 and backward-compatible overrides", () => {
  assert.deepEqual(resolveClaudeTurnBudget("agentic-patch", {}), {
    mode: "agentic-patch",
    effectiveMaxTurns: 80,
    source: "canonical_default",
  });
  assert.deepEqual(resolveClaudeTurnBudget("analysis", {}), {
    mode: "analysis",
    effectiveMaxTurns: 80,
    source: "canonical_default",
  });
  assert.deepEqual(resolveClaudeTurnBudget("analysis", {
    A2A_CLAUDE_CODE_ANALYSIS_MAX_TURNS: "12",
    A2A_CLAUDE_CODE_MAX_TURNS: "99",
  }), {
    mode: "analysis",
    effectiveMaxTurns: 12,
    source: "explicit_override",
    overrideKey: "A2A_CLAUDE_CODE_ANALYSIS_MAX_TURNS",
  });
  assert.deepEqual(resolveClaudeTurnBudget("analysis", {
    A2A_CLAUDE_CODE_MAX_TURNS: "13",
  }), {
    mode: "analysis",
    effectiveMaxTurns: 13,
    source: "explicit_override",
    overrideKey: "A2A_CLAUDE_CODE_MAX_TURNS",
  });
  assert.deepEqual(resolveClaudeTurnBudget("deterministic-single-shot", {}), {
    mode: "deterministic-single-shot",
    effectiveMaxTurns: 6,
    source: "canonical_default",
  });
  assert.deepEqual(
    resolveClaudeTurnBudget("deterministic-single-shot", {
      A2A_CLAUDE_CODE_PATCH_MAX_TURNS: "8",
      A2A_CLAUDE_CODE_DETERMINISTIC_MAX_TURNS: "9",
    }),
    {
      mode: "deterministic-single-shot",
      effectiveMaxTurns: 9,
      source: "explicit_override",
      overrideKey: "A2A_CLAUDE_CODE_DETERMINISTIC_MAX_TURNS",
    },
  );
  assert.deepEqual(resolveClaudeTurnBudget("deterministic-single-shot", {
    A2A_CLAUDE_CODE_PATCH_MAX_TURNS: "8",
  }), {
    mode: "deterministic-single-shot",
    effectiveMaxTurns: 8,
    source: "explicit_override",
    overrideKey: "A2A_CLAUDE_CODE_PATCH_MAX_TURNS",
  });
  assert.deepEqual(resolveClaudeTurnBudget("fanout-patch", {
    A2A_CLAUDE_CODE_FANOUT_MAX_TURNS: "500",
  }), {
    mode: "fanout-patch",
    effectiveMaxTurns: 200,
    source: "explicit_override",
    overrideKey: "A2A_CLAUDE_CODE_FANOUT_MAX_TURNS",
    hardCap: 200,
    hardCapApplied: true,
  });
});

test("PATCH intent + stub claude returning a PR url -> envelope contains patch JSON with prUrl, exit 0", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-pr-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const cwdCapturePath = join(tempDir, "claude-cwd.txt");
  const argsCapturePath = join(tempDir, "claude-args.json");
  try {
    writeStubClaude(fakeClaudePath, [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync(process.env.CAPTURE_CWD_PATH, process.cwd());",
      "if (process.env.CAPTURE_ENV_PATH) writeFileSync(process.env.CAPTURE_ENV_PATH, JSON.stringify(process.env));",
      "const args = process.argv.slice(2);",
      "writeFileSync(process.env.CAPTURE_ARGS_PATH, JSON.stringify(args));",
      "const promptIndex = args.indexOf('-p');",
      "const prompt = args[promptIndex + 1];",
      "if (!prompt.includes('GitHub PATCH bridge')) throw new Error('patch hardening preamble missing');",
      "if (args[args.indexOf('--allowedTools') + 1] !== 'Bash Edit Write Read Glob Grep') throw new Error('allowedTools missing');",
      "if (args.includes('--dangerously-skip-permissions')) throw new Error('must not skip permissions');",
      "const result = {",
      "  status: 'pr_opened',",
      "  summary: 'PR 생성 완료',",
      "  prUrl: 'https://github.com/jinwon-int/example/pull/7',",
      "  branch: 'feat/x',",
      "  tests: ['node --test -> pass'],",
      "  filesChanged: ['src/x.mjs'],",
      "  risks: []",
      "};",
      "console.log(JSON.stringify({ type: 'result', subtype: 'success', num_turns: 4, result: JSON.stringify(result) }));",
    ]);

    const result = spawnSync(bridgePath, bridgeArgs(patchMessage()), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_MODEL: "",
        A2A_CLAUDE_EFFORT: "",
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        A2A_CLAUDE_CODE_MAX_TURNS: "5",
        CAPTURE_CWD_PATH: cwdCapturePath,
        CAPTURE_ARGS_PATH: argsCapturePath,
        CAPTURE_ENV_PATH: join(tempDir, "child-env.json"),
      },
    });

    assert.equal(result.status, 0, result.stderr);
    // #2383: a patch lane is an automated session — the node's distill hook must
    // keep the owner's resume.md (ccc-node#2319). Default verdict, no host value.
    assert.equal(JSON.parse(readFileSync(join(tempDir, "child-env.json"), "utf8")).CCC_DISTILL_RESUME_POLICY, "skip:a2a-lane");
    const envelope = JSON.parse(result.stdout);
    assert.ok(Array.isArray(envelope.payloads));
    const payload = JSON.parse(envelope.payloads[0]?.text);
    assert.equal(payload.status, "pr_opened");
    assert.equal(payload.bridgeContractVersion, "claude-a2a-patch.v1");
    assert.equal(payload.bridgeAdapter, "claude_code");
    assert.equal(payload.requestedModel, "claude-code/default");
    assert.equal(payload.requestedThinking, "low");
    assert.equal(payload.actualRuntimeModel, undefined);
    assert.equal(payload.modelInheritanceMode, "metadata_only");
    assert.equal(payload.claudeModelArgumentApplied, false);
    assert.match(payload.modelInheritanceNote, /actual runtime model is unknown/);
    assert.equal(payload.prUrl, "https://github.com/jinwon-int/example/pull/7");
    assert.equal(payload.branch, "feat/x");
    assert.deepEqual(payload.tests, ["node --test -> pass"]);
    assert.deepEqual(payload.turnBudget, {
      schemaVersion: "a2a.claude.turn-budget.v1",
      mode: "agentic-patch",
      effectiveMaxTurns: 5,
      source: "explicit_override",
      overrideKey: "A2A_CLAUDE_CODE_MAX_TURNS",
      outcome: "success",
      turnsUsed: 4,
      invocationCount: 1,
    });
    assert.match(result.stderr, /"turnsUsed":4/);
    // max-turns env override threaded through
    const args = JSON.parse(readFileSync(argsCapturePath, "utf8"));
    assert.equal(args[args.indexOf("--max-turns") + 1], "5");
    // #2425: the cwd is the cloned target repo, so no cwd-scoped setting source
    // (project/local) may be loaded — the repo's .claude/* must not configure
    // hooks, CLAUDE.md or skills. Default knob (`project`) resolves to no source.
    assert.deepEqual(settingSourcesOf(args), { count: 1, value: "" });
    assert.equal(args.filter((value) => value === "--strict-mcp-config").length, 1);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// #2425 helper: the single `--setting-sources` value a spawned claude received.
function settingSourcesOf(args) {
  const positions = args.map((value, index) => (value === "--setting-sources" ? index : -1)).filter((index) => index >= 0);
  return { count: positions.length, value: positions.length === 1 ? args[positions[0] + 1] : null };
}

// MCP Tasks (Claude Code GA 2026-11-24): a remote task keeps running after the
// session exits, so a patch lane that could start one would leave work outside
// the finalizer's evidence. Same two locks as the analysis bridge (see
// claude-a2a-analysis-bridge.test.mjs): no MCP server route, and the host's
// MCP Tasks / auto-background / protocol-generation knobs never reach the child.
test("MCP Tasks: PATCH lane child claude gets no MCP server route and no MCP Tasks/background env", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-mcp-tasks-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const argsCapturePath = join(tempDir, "claude-args.json");
  const envCapturePath = join(tempDir, "child-env.json");
  const hostEnv = {
    CLAUDE_AUTO_BACKGROUND_TASKS: "1",
    CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "1",
    CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND: "0",
    MCP_SDK_GENERATION: "v2",
    MCP_PROTOCOL_NEGOTIATION: "latest",
  };
  try {
    writeStubClaude(fakeClaudePath, [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync(process.env.CAPTURE_ARGS_PATH, JSON.stringify(process.argv.slice(2)));",
      "writeFileSync(process.env.CAPTURE_ENV_PATH, JSON.stringify(process.env));",
      "const result = { status: 'pr_opened', summary: 'ok', prUrl: 'https://github.com/jinwon-int/example/pull/1' };",
      "console.log(JSON.stringify({ type: 'result', result: JSON.stringify(result) }));",
    ]);
    const result = spawnSync(bridgePath, bridgeArgs(patchMessage()), {
      encoding: "utf8",
      env: { ...process.env, ...hostEnv, A2A_CLAUDE_CODE_BIN: fakeClaudePath, CAPTURE_ARGS_PATH: argsCapturePath, CAPTURE_ENV_PATH: envCapturePath },
    });
    assert.equal(result.status, 0, result.stderr);
    const childEnv = JSON.parse(readFileSync(envCapturePath, "utf8"));
    for (const key of Object.keys(hostEnv)) {
      assert.equal(childEnv[key], undefined, `${key} must not reach the patch lane's claude`);
    }
    assert.deepEqual(
      Object.keys(childEnv).filter((key) => /^(CLAUDE_AUTO_BACKGROUND|CLAUDE_CODE_MCP_|CLAUDE_CODE_DISABLE_MCP_|MCP_)/.test(key)),
      [],
    );
    const args = JSON.parse(readFileSync(argsCapturePath, "utf8"));
    assert.equal(args.filter((value) => value === "--strict-mcp-config").length, 1);
    assert.equal(args.some((value) => value === "--mcp-config" || value.startsWith("--mcp-config=")), false);
    assert.equal(args.includes("-p"), true, "the patch lane stays a one-shot print run (MCP Tasks are not offered to `claude -p`)");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("#2425 PATCH lane keeps only non-cwd setting sources from the knob (legacy user,project,local -> user)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-iso-knob-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const argsCapturePath = join(tempDir, "claude-args.json");
  try {
    writeStubClaude(fakeClaudePath, [
      "import { writeFileSync, mkdirSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "writeFileSync(process.env.CAPTURE_ARGS_PATH, JSON.stringify(process.argv.slice(2)));",
      "const result = { status: 'pr_opened', summary: 'ok', prUrl: 'https://github.com/jinwon-int/example/pull/1' };",
      "console.log(JSON.stringify({ type: 'result', result: JSON.stringify(result) }));",
    ]);
    const result = spawnSync(bridgePath, bridgeArgs(patchMessage()), {
      encoding: "utf8",
      env: { ...process.env, A2A_CLAUDE_CODE_BIN: fakeClaudePath, CAPTURE_ARGS_PATH: argsCapturePath, A2A_CLAUDE_SETTING_SOURCES: "user,project,local" },
    });
    assert.equal(result.status, 0, result.stderr);
    const args = JSON.parse(readFileSync(argsCapturePath, "utf8"));
    assert.deepEqual(settingSourcesOf(args), { count: 1, value: "user" });
    assert.equal(args.filter((value) => value === "--strict-mcp-config").length, 1);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("#2425 buildClaudeIsolationArgsForUntrustedCwd always strips project and local", async () => {
  const { buildClaudeIsolationArgsForUntrustedCwd, buildClaudeIsolationArgs, CWD_SCOPED_CLAUDE_SETTING_SOURCES } = await import("./lib/claude-session-isolation.mjs");
  assert.deepEqual([...CWD_SCOPED_CLAUDE_SETTING_SOURCES], ["project", "local"]);
  assert.deepEqual(buildClaudeIsolationArgsForUntrustedCwd({}), ["--setting-sources", "", "--strict-mcp-config"]);
  assert.deepEqual(buildClaudeIsolationArgsForUntrustedCwd({ A2A_CLAUDE_SETTING_SOURCES: "project,local" }), ["--setting-sources", "", "--strict-mcp-config"]);
  assert.deepEqual(buildClaudeIsolationArgsForUntrustedCwd({ A2A_CLAUDE_SETTING_SOURCES: "user,project,local" }), ["--setting-sources", "user", "--strict-mcp-config"]);
  assert.deepEqual(buildClaudeIsolationArgsForUntrustedCwd({ A2A_CLAUDE_SETTING_SOURCES: "bogus" }), ["--setting-sources", "", "--strict-mcp-config"]);
  // The trusted-cwd variant (bridge-owned temp dir) keeps `project`.
  assert.deepEqual(buildClaudeIsolationArgs({}), ["--setting-sources", "project", "--strict-mcp-config"]);
});

test("PATCH intent + stub claude returning NO evidence url -> bridge exits non-zero", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-noevidence-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  try {
    writeStubClaude(fakeClaudePath, [
      "const result = { status: 'done', summary: '작업했지만 URL 없음', tests: [], filesChanged: [], risks: [] };",
      "console.log(JSON.stringify({ type: 'result', subtype: 'success', result: JSON.stringify(result) }));",
    ]);
    const result = spawnSync(bridgePath, bridgeArgs(patchMessage()), {
      encoding: "utf8",
      env: { ...process.env, A2A_CLAUDE_CODE_BIN: fakeClaudePath },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /evidence|prUrl|doneCommentUrl|blockCommentUrl/i);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("PATCH telemetry omits turnsUsed when only model-controlled result text claims a count", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-untrusted-turns-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  try {
    writeStubClaude(fakeClaudePath, [
      "const result = { status: 'pr_opened', summary: 'model text says Reached maximum number of turns, but the CLI succeeded', prUrl: 'https://github.com/jinwon-int/example/pull/8', num_turns: 99 };",
      "console.log(JSON.stringify({ type: 'result', subtype: 'success', result: JSON.stringify(result) }));",
    ]);
    const result = spawnSync(bridgePath, bridgeArgs(patchMessage()), {
      encoding: "utf8",
      env: { ...process.env, A2A_CLAUDE_CODE_BIN: fakeClaudePath },
    });
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(JSON.parse(result.stdout).payloads[0].text);
    assert.equal(payload.turnBudget.effectiveMaxTurns, 80);
    assert.equal(payload.turnBudget.source, "canonical_default");
    assert.equal(payload.turnBudget.turnsUsed, undefined);
    assert.doesNotMatch(result.stderr, /"turnsUsed"/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("PATCH max-turn exhaustion has a stable failed classification and never fabricates turnsUsed", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-max-turns-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  try {
    writeStubClaude(fakeClaudePath, [
      "console.log(JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true, result: 'Reached maximum number of turns' }));",
      "process.exitCode = 1;",
    ]);
    const result = spawnSync(bridgePath, bridgeArgs(patchMessage()), {
      encoding: "utf8",
      env: { ...process.env, A2A_CLAUDE_CODE_BIN: fakeClaudePath },
    });
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /terminal_reason=max_turns/);
    assert.match(result.stderr, /failure_reason=max_turns_exhausted/);
    assert.match(result.stderr, /budget\.limit=80/);
    assert.match(result.stderr, /"failureReason":"max_turns"/);
    assert.doesNotMatch(result.stderr, /"turnsUsed"/);
    assert.doesNotMatch(result.stderr, /\/pull\/\d+/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("PATCH max-turn failure reports turnsUsed only when the CLI result owns a trustworthy count", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-max-turns-count-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  try {
    writeStubClaude(fakeClaudePath, [
      "console.log(JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 40, result: 'stopped' }));",
      "process.exitCode = 1;",
    ]);
    const result = spawnSync(bridgePath, bridgeArgs(patchMessage()), {
      encoding: "utf8",
      env: { ...process.env, A2A_CLAUDE_CODE_BIN: fakeClaudePath },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /terminal_reason=max_turns/);
    assert.match(result.stderr, /"turnsUsed":40/);
    assert.match(result.stderr, /budget\.used=40/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("PATCH intent + bootstrap-leak file reported as changed -> bridge exits non-zero (blocked)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-leak-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  try {
    writeStubClaude(fakeClaudePath, [
      "const result = {",
      "  status: 'pr_opened',",
      "  summary: 'leak',",
      "  prUrl: 'https://github.com/jinwon-int/example/pull/9',",
      "  filesChanged: ['src/x.mjs', 'AGENTS.md']",
      "};",
      "console.log(JSON.stringify({ type: 'result', result: JSON.stringify(result) }));",
    ]);
    const result = spawnSync(bridgePath, bridgeArgs(patchMessage()), {
      encoding: "utf8",
      env: { ...process.env, A2A_CLAUDE_CODE_BIN: fakeClaudePath },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /bootstrap|AGENTS\.md|blocked/i);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("ANALYSIS intent -> bridge behaves like the analysis bridge (no regression)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-analysis-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const promptPath = join(tempDir, "claude-prompt.txt");
  const argsPath = join(tempDir, "claude-args.json");
  try {
    writeStubClaude(fakeClaudePath, [
      "import { writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "writeFileSync(process.env.CAPTURE_ARGS_PATH, JSON.stringify(args));",
      "const prompt = args[args.indexOf('-p') + 1];",
      "writeFileSync(process.env.CAPTURE_PROMPT_PATH, prompt);",
      "if (!prompt.includes('Do not modify files')) throw new Error('read-only instruction missing');",
      "if (!prompt.includes('Return JSON only')) throw new Error('strict JSON instruction missing');",
      "const analysis = {",
      "  status: 'done',",
      "  summary: 'analysis complete via patch bridge analysis mode',",
      "  findings: ['received task prompt'],",
      "  risks: [],",
      "  recommendations: ['keep contract'],",
      "  evidenceRefs: ['embedded:analysis-mode-test']",
      "};",
      "console.log(JSON.stringify({ type: 'result', subtype: 'success', result: JSON.stringify(analysis) }));",
    ]);
    const result = spawnSync(bridgePath, bridgeArgs(analysisMessage()), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_MODEL: "",
        A2A_CLAUDE_EFFORT: "",
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        CAPTURE_ARGS_PATH: argsPath,
        CAPTURE_PROMPT_PATH: promptPath,
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    const payload = JSON.parse(envelope.payloads[0]?.text);
    assert.equal(payload.status, "done");
    assert.equal(payload.bridgeContractVersion, "claude-a2a-patch.v1");
    assert.equal(payload.bridgeAdapter, "claude_code");
    assert.equal(payload.requestedModel, "claude-code/default");
    assert.equal(payload.requestedThinking, "low");
    assert.equal(payload.actualRuntimeModel, undefined);
    assert.equal(payload.modelInheritanceMode, "metadata_only");
    assert.equal(payload.claudeModelArgumentApplied, false);
    assert.match(payload.modelInheritanceNote, /actual runtime model is unknown/);
    assert.equal(payload.summary, "analysis complete via patch bridge analysis mode");
    assert.deepEqual(payload.evidenceRefs, ["embedded:analysis-mode-test"]);
    const args = JSON.parse(readFileSync(argsPath, "utf8"));
    assert.equal(args[args.indexOf("--allowedTools") + 1], "Read Glob Grep");
    assert.equal(args[args.indexOf("--disallowedTools") + 1], "Bash Edit Write NotebookEdit WebFetch WebSearch");
    // #2425: analysis mode runs in a bridge-owned temp dir — same isolation as the analysis bridge (#2422).
    assert.deepEqual(settingSourcesOf(args), { count: 1, value: "project" });
    assert.equal(args.filter((value) => value === "--strict-mcp-config").length, 1);
    // analysis mode must NOT inject the patch preamble
    assert.match(readFileSync(promptPath, "utf8"), /Claude Code CLI-backed A2A analysis bridge/);
    assert.doesNotMatch(readFileSync(promptPath, "utf8"), /GitHub PATCH bridge/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("PATCH mode runs claude in a fresh temp dir and removes it afterward (isolation)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-isolation-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const cwdCapturePath = join(tempDir, "claude-cwd.txt");
  try {
    writeStubClaude(fakeClaudePath, [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync(process.env.CAPTURE_CWD_PATH, process.cwd());",
      "const result = { status: 'pr_opened', summary: 'ok', prUrl: 'https://github.com/jinwon-int/example/pull/1' };",
      "console.log(JSON.stringify({ type: 'result', result: JSON.stringify(result) }));",
    ]);
    const bridgeCwd = mkdtempSync(join(tmpdir(), "claude-patch-bridge-cwd-"));
    const result = spawnSync(bridgePath, bridgeArgs(patchMessage()), {
      encoding: "utf8",
      cwd: bridgeCwd,
      env: { ...process.env, A2A_CLAUDE_CODE_BIN: fakeClaudePath, CAPTURE_CWD_PATH: cwdCapturePath },
    });

    assert.equal(result.status, 0, result.stderr);
    const claudeCwd = readFileSync(cwdCapturePath, "utf8").trim();
    // claude ran in a fresh a2a-patch- temp dir, NOT the bridge/worker cwd.
    assert.match(claudeCwd, /a2a-patch-/, `claude cwd should be an isolated temp dir, got ${claudeCwd}`);
    assert.notEqual(claudeCwd, bridgeCwd, "claude must not run in the worker cwd");
    assert.equal(existsSync(claudeCwd), false, "isolated temp workspace must be removed afterward");

    rmSync(bridgeCwd, { recursive: true, force: true });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("max-turn checkpoint preserves only tracked diff/status with deterministic exact metadata", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-checkpoint-allow-"));
  try {
    const { workspace, repo, artifacts } = setupCheckpointRepo(tempDir);
    writeFileSync(join(repo, "tracked.txt"), "after\n");
    writeFileSync(join(repo, "untracked-secret.txt"), "GH_TOKEN=not-in-checkpoint\n");

    const first = await captureMaxTurnCheckpoint(workspace, {
      outputDir: artifacts,
      repository: "jinwon-int/example",
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.checkpointRef, "artifacts/claude-max-turn-checkpoint.json");
    const manifestText = readFileSync(join(artifacts, "claude-max-turn-checkpoint.json"), "utf8");
    const diff = readFileSync(join(artifacts, "claude-max-turn-checkpoint.diff"), "utf8");
    const status = readFileSync(join(artifacts, "claude-max-turn-checkpoint.status"), "utf8");
    const manifest = JSON.parse(manifestText);
    assert.equal(manifest.schemaVersion, "a2a.claude.max-turn-checkpoint.v1");
    assert.equal(manifest.base.commit, execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim());
    assert.equal(manifest.head.commit, manifest.base.commit);
    assert.deepEqual(manifest.changedPaths, ["tracked.txt"]);
    assert.equal(manifest.includesUntracked, false);
    assert.equal(manifest.pushPerformed, false);
    assert.equal(manifest.pullRequestOpened, false);
    assert.equal(manifest.taskSucceeded, false);
    assert.equal(manifest.evidenceGatesBypassed, false);
    assert.match(diff, /tracked\.txt/);
    assert.doesNotMatch(diff, /untracked-secret/);
    assert.match(status, /tracked\.txt/);
    assert.doesNotMatch(status, /untracked-secret/);

    const second = await captureMaxTurnCheckpoint(workspace, {
      outputDir: artifacts,
      repository: "jinwon-int/example",
    });
    assert.equal(second.ok, true);
    assert.equal(readFileSync(join(artifacts, "claude-max-turn-checkpoint.json"), "utf8"), manifestText);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("max-turn checkpoint rejects bootstrap paths and reports exact repo-relative offenders", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-checkpoint-bootstrap-"));
  try {
    const { workspace, repo, artifacts } = setupCheckpointRepo(tempDir, {
      "tracked.txt": "before\n",
      "AGENTS.md": "base context\n",
    });
    writeFileSync(join(repo, "AGENTS.md"), "changed context\n");
    const result = await captureMaxTurnCheckpoint(workspace, { outputDir: artifacts });
    assert.equal(result.ok, false);
    assert.equal(result.status, "rejected_bootstrap_path");
    assert.deepEqual(result.offendingPaths, ["AGENTS.md"]);
    assert.equal(existsSync(join(artifacts, "claude-max-turn-checkpoint.json")), false);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("max-turn checkpoint rejects secret-shaped tracked content and oversized payloads", async () => {
  const secretDir = mkdtempSync(join(tmpdir(), "claude-checkpoint-secret-"));
  const sizeDir = mkdtempSync(join(tmpdir(), "claude-checkpoint-size-"));
  try {
    const secretRepo = setupCheckpointRepo(secretDir);
    writeFileSync(join(secretRepo.repo, "tracked.txt"), `GH_TOKEN=${"ghp_" + "A".repeat(40)}\n`);
    const secret = await captureMaxTurnCheckpoint(secretRepo.workspace, { outputDir: secretRepo.artifacts });
    assert.equal(secret.ok, false);
    assert.equal(secret.status, "rejected_secret_scan");
    assert.equal(secret.risk, "github_token");

    const largeRepo = setupCheckpointRepo(sizeDir);
    writeFileSync(join(largeRepo.repo, "tracked.txt"), "source line\n".repeat(200));
    const oversized = await captureMaxTurnCheckpoint(largeRepo.workspace, {
      outputDir: largeRepo.artifacts,
      maxBytes: 256,
    });
    assert.equal(oversized.ok, false);
    assert.equal(oversized.status, "rejected_size_limit");
    assert.equal(existsSync(join(largeRepo.artifacts, "claude-max-turn-checkpoint.json")), false);
  } finally {
    rmSync(secretDir, { recursive: true, force: true });
    rmSync(sizeDir, { recursive: true, force: true });
  }
});

test("max-turn checkpoint rejects tracked symlink diffs instead of preserving an unsafe apply target", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-checkpoint-symlink-"));
  try {
    const { workspace, repo, artifacts } = setupCheckpointRepo(tempDir);
    rmSync(join(repo, "tracked.txt"));
    symlinkSync("../outside", join(repo, "tracked.txt"));
    const result = await captureMaxTurnCheckpoint(workspace, { outputDir: artifacts });
    assert.equal(result.ok, false);
    assert.equal(result.status, "rejected_symlink_diff");
    assert.equal(existsSync(join(artifacts, "claude-max-turn-checkpoint.json")), false);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("max-turn checkpoint path guard rejects traversal, absolute, control, and empty paths", () => {
  assert.equal(isSafeCheckpointRepoPath("packages/broker/src/worker.ts"), true);
  for (const path of ["", "../secret", "a/../../secret", "/etc/passwd", "C:\\Users\\private", "bad\u0000path"]) {
    assert.equal(isSafeCheckpointRepoPath(path), false, path);
  }
});

// ---------------------------------------------------------------------------
// SINGLE-SHOT deterministic harness tests (issue #1020)
// ---------------------------------------------------------------------------

// Mirrors the handler's prompt so parseTaskContext can find Repository:/Issue: lines.
function singleShotMessage() {
  return [
    "You are A2A worker workeralpha. Complete this GitHub development assignment end-to-end.",
    "Do not report success unless you opened a pull request, posted a Done comment, or posted a Block comment on GitHub.",
    "Return JSON only with: {\"status\":\"pr_opened|blocked|done\",\"summary\":\"...\",\"prUrl\":\"...\",\"blockCommentUrl\":\"...\",\"doneCommentUrl\":\"...\"}",
    "Repository: jinwon-int/a2a-nexus",
    "Issue: #1020",
    "Issue URL: https://github.com/jinwon-int/a2a-nexus/issues/1020",
    "Declared write-set: [\"hello.txt\"]",
  ].join("\n\n");
}

// Set up a real local bare repo + working clone with an initial commit.
// The fake git stub will cp -r from the working clone during `git clone`,
// and the working clone's `origin` remote points at the bare repo so
// `git push origin HEAD:<branch>` succeeds end-to-end in the test.
function setupLocalFakeOrigin(parentDir) {
  const originBare = join(parentDir, "origin.git");
  const workSeed = join(parentDir, "origin-work");
  execFileSync("git", ["init", "--bare", "--initial-branch=main", originBare], { stdio: "ignore" });
  execFileSync("git", ["clone", originBare, workSeed], { stdio: "ignore" });
  execFileSync("git", ["-C", workSeed, "config", "user.email", "a2a-test@example.com"]);
  execFileSync("git", ["-C", workSeed, "config", "user.name", "A2A Test"]);
  writeFileSync(join(workSeed, "hello.txt"), "hello world\n");
  writeFileSync(join(workSeed, "README.md"), "# test\n");
  execFileSync("git", ["-C", workSeed, "add", "-A"]);
  execFileSync("git", ["-C", workSeed, "commit", "-m", "initial"], { stdio: "ignore" });
  execFileSync("git", ["-C", workSeed, "push", "origin", "main"], { stdio: "ignore" });
  return { originBare, workSeed };
}

// Write a fake `git` binary. Handles `clone` via cp -r from a seed; everything
// else delegates to the real `git` (resolved via REAL_GIT_BIN env).
function writeFakeGitStub(path) {
  const script = [
    "#!/usr/bin/env node",
    "import { spawnSync } from 'node:child_process';",
    "import { cpSync, rmSync } from 'node:fs';",
    "const args = process.argv.slice(2);",
    "const sub = args[0];",
    "if (sub === 'clone') {",
    "  const dir = args[args.length - 1];",
    "  const seed = process.env.FAKE_GIT_SEED_PATH;",
    "  if (!seed) { console.error('FAKE_GIT_SEED_PATH not set'); process.exit(2); }",
    "  rmSync(dir, { recursive: true, force: true });",
    "  cpSync(seed, dir, { recursive: true });",
    "  process.exit(0);",
    "}",
    "const realGit = process.env.REAL_GIT_BIN || 'git';",
    "const res = spawnSync(realGit, args, { cwd: process.cwd(), encoding: 'utf8', stdio: 'inherit' });",
    "process.exit(res.status ?? 1);",
    "",
  ].join("\n");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}

// Write a fake `gh` binary. Handles `pr create` by printing a fake URL;
// `repo clone` delegates to the bridge's A2A_CLAUDE_CODE_GIT_BIN. Everything
// else is forwarded to the real `gh` (resolved via REAL_GH_BIN env).
function writeFakeGhStub(path) {
  const script = [
    "#!/usr/bin/env node",
    "import { spawnSync } from 'node:child_process';",
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "const args = process.argv.slice(2);",
    "const sub = args[0];",
    "const statePath = new URL(import.meta.url).pathname + '.state.json';",
    "if (sub === 'repo' && args[1] === 'clone') {",
    "  const sep = args.indexOf('--');",
    "  const before = sep >= 0 ? args.slice(2, sep) : args.slice(2);",
    "  const repo = before[0];",
    "  const dir = before[1];",
    "  const realGit = process.env.A2A_CLAUDE_CODE_GIT_BIN || 'git';",
    "  const res = spawnSync(realGit, ['clone', '--depth=1', '--branch', 'main', `https://github.com/${repo}.git`, dir], { encoding: 'utf8' });",
    "  process.exit(res.status ?? 1);",
    "}",
    "if (sub === 'pr' && args[1] === 'list') {",
    "  const branch = args[args.indexOf('--head') + 1];",
    "  const repo = args[args.indexOf('--repo') + 1];",
    "  writeFileSync(statePath, JSON.stringify({ branch, repo }));",
    "  const existing = process.env.FAKE_GH_EXISTING_PR_URL",
    "    ? [{ url: process.env.FAKE_GH_EXISTING_PR_URL, headRefName: branch, baseRepository: { nameWithOwner: repo } }]",
    "    : JSON.parse(process.env.FAKE_GH_EXISTING_PRS || '[]');",
    "  process.stdout.write(JSON.stringify(existing));",
    "  process.exit(0);",
    "}",
    "if (sub === 'pr' && args[1] === 'create') {",
    "  if (process.env.FAKE_GH_CREATE_ARGS_PATH) writeFileSync(process.env.FAKE_GH_CREATE_ARGS_PATH, JSON.stringify(args));",
    "  const url = process.env.FAKE_GH_PR_URL || 'https://github.com/jinwon-int/a2a-nexus/pull/42';",
    "  if (process.env.FAKE_GH_CREATE_COUNT_PATH) {",
    "    let count = 0;",
    "    try { count = Number(readFileSync(process.env.FAKE_GH_CREATE_COUNT_PATH, 'utf8')); } catch {}",
    "    writeFileSync(process.env.FAKE_GH_CREATE_COUNT_PATH, String(count + 1));",
    "  }",
    "  process.stdout.write(url + '\\n');",
    "  process.exit(0);",
    "}",
    "if (sub === 'pr' && args[1] === 'view') {",
    "  const url = args[2];",
    "  const state = JSON.parse(readFileSync(statePath, 'utf8'));",
    "  process.stdout.write(JSON.stringify({ url, headRefName: state.branch, baseRepository: { nameWithOwner: state.repo } }));",
    "  process.exit(0);",
    "}",
    "const realGh = process.env.REAL_GH_BIN || 'gh';",
    "const res = spawnSync(realGh, args, { encoding: 'utf8', stdio: 'inherit' });",
    "process.exit(res.status ?? 1);",
    "",
  ].join("\n");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}

// Fake claude that returns a single fenced diff block in its stdout (any
// surrounding JSON envelope is fine — the bridge scans for the fence).
function writeDiffClaudeStub(path, diffText) {
  const diffJson = JSON.stringify(diffText);
  // Emulate `claude --output-format json` shape: the diff is the value of the
  // `result` field as a real string with literal newlines. The bridge walks
  // the JSON envelope to recover the diff.
  const script = [
    "#!/usr/bin/env node",
    "import { writeFileSync } from 'node:fs';",
    "const args = process.argv.slice(2);",
    "const idx = args.indexOf('-p');",
    "const prompt = args[idx + 1];",
    "if (process.env.CAPTURE_PROMPT_PATH) writeFileSync(process.env.CAPTURE_PROMPT_PATH, prompt);",
    "if (process.env.CAPTURE_ARGS_PATH) writeFileSync(process.env.CAPTURE_ARGS_PATH, JSON.stringify(args));",
    "const diff = " + diffJson + ";",
    "const wrapped = '```diff\\n' + diff + '\\n```';",
    "const envelope = { type: 'result', subtype: 'success', result: wrapped };",
    "process.stdout.write(JSON.stringify(envelope));",
    "",
  ].join("\n");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}

// Fake claude that returns different diffs on the 1st vs 2nd call. Used to
// exercise the corrective-retry path (first call's diff fails `git apply --check`).
// `argsCapturePrefix` (optional): each call's argv is written to
// `<prefix>-<call number>.json` so a test can inspect the corrective call (#2422).
function writeCorrectiveRetryClaudeStub(path, firstDiff, secondDiff, callCountPath, argsCapturePrefix = "") {
  const firstJson = JSON.stringify(firstDiff);
  const secondJson = JSON.stringify(secondDiff);
  const script = [
    "#!/usr/bin/env node",
    "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
    "let count = 0;",
    "if (existsSync(" + JSON.stringify(callCountPath) + ")) {",
    "  count = Number(readFileSync(" + JSON.stringify(callCountPath) + ", 'utf8'));",
    "}",
    "count += 1;",
    "writeFileSync(" + JSON.stringify(callCountPath) + ", String(count));",
    ...(argsCapturePrefix
      ? ["writeFileSync(" + JSON.stringify(argsCapturePrefix) + " + '-' + count + '.json', JSON.stringify(process.argv.slice(2)));"]
      : []),
    "const diff = count === 1 ? " + firstJson + " : " + secondJson + ";",
    "const wrapped = '```diff\\n' + diff + '\\n```';",
    "const envelope = { type: 'result', subtype: 'success', result: wrapped };",
    "process.stdout.write(JSON.stringify(envelope));",
    "",
  ].join("\n");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}

test("SINGLE-SHOT happy path: 1 claude call, valid diff, deterministic plumbing -> prUrl", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-singleshot-happy-"));
  const { workSeed } = setupLocalFakeOrigin(tempDir);
  const fakeGitPath = join(tempDir, "fake-git.mjs");
  const fakeGhPath = join(tempDir, "fake-gh.mjs");
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const promptCapturePath = join(tempDir, "captured-prompt.txt");
  const argsCapturePath = join(tempDir, "captured-args.json");
  const createCountPath = join(tempDir, "gh-create-count.txt");
  try {
    writeFakeGitStub(fakeGitPath);
    writeFakeGhStub(fakeGhPath);
    const validDiff = [
      "diff --git a/hello.txt b/hello.txt",
      "index ce01362..6b0f5f6 100644",
      "--- a/hello.txt",
      "+++ b/hello.txt",
      "@@ -1 +1 @@",
      "-hello world",
      "+hello world (patched by single-shot)",
    ].join("\n");
    writeDiffClaudeStub(fakeClaudePath, validDiff);

    const result = spawnSync(bridgePath, bridgeArgs(singleShotMessage()), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        A2A_CLAUDE_CODE_GIT_BIN: fakeGitPath,
        A2A_CLAUDE_CODE_GH_BIN: fakeGhPath,
        A2A_CLAUDE_CODE_PATCH_MODE: "single-shot",
        FAKE_GIT_SEED_PATH: workSeed,
        FAKE_GH_PR_URL: "https://github.com/jinwon-int/a2a-nexus/pull/1020",
        FAKE_GH_EXISTING_PR_URL: "https://github.com/jinwon-int/a2a-nexus/pull/1020",
        FAKE_GH_CREATE_COUNT_PATH: createCountPath,
        CAPTURE_PROMPT_PATH: promptCapturePath,
        CAPTURE_ARGS_PATH: argsCapturePath,
        REAL_GIT_BIN: "git",
        REAL_GH_BIN: "gh",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    const payload = JSON.parse(envelope.payloads[0].text);
    assert.equal(payload.status, "pr_opened");
    assert.equal(payload.prUrl, "https://github.com/jinwon-int/a2a-nexus/pull/1020");
    assert.equal(payload.claudeCalls, 1, "happy path should only call claude once");
    assert.ok(payload.branch && payload.branch.startsWith("a2a/single-shot-"));
    assert.equal(existsSync(createCountPath), false, "matching existing PR must be reused instead of creating a duplicate");
    assert.ok(Array.isArray(payload.filesChanged));
    assert.ok(payload.filesChanged.some((f) => f.endsWith("hello.txt")));

    // The captured prompt must use the single-shot harness contract, not the legacy one.
    const capturedPrompt = readFileSync(promptCapturePath, "utf8");
    assert.match(capturedPrompt, /DETERMINISTIC SINGLE-SHOT MODE/);
    assert.match(capturedPrompt, /Repository: jinwon-int\/a2a-nexus/);
    assert.match(capturedPrompt, /Issue: #1020/);
    // A small read-only tool budget (default 6 turns) lets claude inspect the
    // checked-out repo and emit an applying diff; single-shot is preserved by the
    // bridge owning all git plumbing (still one primary claude call).
    const args = JSON.parse(readFileSync(argsCapturePath, "utf8"));
    assert.equal(args[args.indexOf("--max-turns") + 1], "6");
    assert.equal(args[args.indexOf("--tools") + 1], "Read Grep Glob");
    // #2425: cwd is the clone — no cwd-scoped setting source, strict MCP.
    assert.deepEqual(settingSourcesOf(args), { count: 1, value: "" });
    assert.equal(args.filter((value) => value === "--strict-mcp-config").length, 1);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});


// #2568: run single-shot end-to-end (new PR, no reuse) and return what
// `gh pr create` received plus the pushed commit subject.
function runSingleShotPrCapture(message) {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-singleshot-2568-"));
  const { originBare, workSeed } = setupLocalFakeOrigin(tempDir);
  const fakeGitPath = join(tempDir, "fake-git.mjs");
  const fakeGhPath = join(tempDir, "fake-gh.mjs");
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const createArgsPath = join(tempDir, "gh-create-args.json");
  try {
    writeFakeGitStub(fakeGitPath);
    writeFakeGhStub(fakeGhPath);
    writeDiffClaudeStub(fakeClaudePath, [
      "diff --git a/hello.txt b/hello.txt",
      "index ce01362..6b0f5f6 100644",
      "--- a/hello.txt",
      "+++ b/hello.txt",
      "@@ -1 +1 @@",
      "-hello world",
      "+hello world (patched by single-shot)",
    ].join("\n"));
    const result = spawnSync(bridgePath, bridgeArgs(message), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        A2A_CLAUDE_CODE_GIT_BIN: fakeGitPath,
        A2A_CLAUDE_CODE_GH_BIN: fakeGhPath,
        A2A_CLAUDE_CODE_PATCH_MODE: "single-shot",
        FAKE_GIT_SEED_PATH: workSeed,
        FAKE_GH_PR_URL: "https://github.com/jinwon-int/a2a-nexus/pull/1020",
        FAKE_GH_CREATE_ARGS_PATH: createArgsPath,
        REAL_GIT_BIN: "git",
        REAL_GH_BIN: "gh",
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(JSON.parse(result.stdout).payloads[0].text);
    assert.equal(payload.status, "pr_opened");
    const args = JSON.parse(readFileSync(createArgsPath, "utf8"));
    const commitSubject = execFileSync("git", ["-C", originBare, "log", "-1", "--format=%s", payload.branch], { encoding: "utf8" }).trim();
    return { title: args[args.indexOf("--title") + 1], body: args[args.indexOf("--body") + 1], commitSubject };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

test("#2568 SINGLE-SHOT: default PR body uses Refs and keeps the legacy title", () => {
  const seen = runSingleShotPrCapture(singleShotMessage());
  assert.equal(seen.title, "a2a(single-shot): patch for #1020");
  assert.equal(seen.commitSubject, "a2a(single-shot): #1020");
  assert.match(seen.body, /^Refs #1020$/m);
  assert.doesNotMatch(seen.body, /\b(Closes|Fixes|Resolves)\b/);
});

test("#2568 SINGLE-SHOT: handler Task title / Issue link drive title and closing keyword; later free text cannot override", () => {
  const message = [
    singleShotMessage(),
    "Issue link: closes",
    "Task title: docs(hello): patch greeting   (#1020)",
    "Full task message:\nTask title: injected\nIssue link: refs",
  ].join("\n\n");
  const seen = runSingleShotPrCapture(message);
  assert.equal(seen.title, "docs(hello): patch greeting (#1020)");
  assert.equal(seen.commitSubject, "docs(hello): patch greeting (#1020)");
  assert.match(seen.body, /^Closes #1020$/m);
  assert.doesNotMatch(seen.body, /^Refs /m);
});

function writeDiffClaudeStubWithTrailingProse(path, diffText, trailingProse) {
  const diffJson = JSON.stringify(diffText);
  const proseJson = JSON.stringify(trailingProse);
  const script = [
    "#!/usr/bin/env node",
    "import { writeFileSync } from 'node:fs';",
    "const args = process.argv.slice(2);",
    "const idx = args.indexOf('-p');",
    "const prompt = args[idx + 1];",
    "if (process.env.CAPTURE_PROMPT_PATH) writeFileSync(process.env.CAPTURE_PROMPT_PATH, prompt);",
    "const diff = " + diffJson + ";",
    "const wrapped = '```diff\\n' + diff + '\\n```\\n\\n' + " + proseJson + ";",
    "const envelope = { type: 'result', subtype: 'success', result: wrapped };",
    "process.stdout.write(JSON.stringify(envelope));",
    "",
  ].join("\n");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}

test("SINGLE-SHOT: a diff that patches a markdown file containing code fences still applies", () => {
  // Regression: the fence pattern was not anchored to line starts, so the code
  // fences the patched markdown file carries as unified-diff context/added lines
  // (" ```bash", "+```") terminated the lazy match. "latest wins" then picked a
  // fragment with no diff header and the raw-text fallback swallowed the closing
  // fence, which git apply rejected as `corrupt patch at line N`. Observed live
  // on a documentation propose_patch task.
  const tempDir = mkdtempSync(join(tmpdir(), "claude-singleshot-fenced-"));
  const { workSeed } = setupLocalFakeOrigin(tempDir);
  const fakeGitPath = join(tempDir, "fake-git.mjs");
  const fakeGhPath = join(tempDir, "fake-gh.mjs");
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  try {
    // Seed a markdown file whose body contains fenced code blocks.
    writeFileSync(join(workSeed, "guide.md"), [
      "# Guide",
      "",
      "Set it via:",
      "",
      "```bash",
      "EXISTING=1",
      "```",
      "",
    ].join("\n"));
    execFileSync("git", ["-C", workSeed, "add", "-A"]);
    execFileSync("git", ["-C", workSeed, "commit", "-m", "add guide"], { stdio: "ignore" });
    execFileSync("git", ["-C", workSeed, "push", "origin", "main"], { stdio: "ignore" });

    writeFakeGitStub(fakeGitPath);
    writeFakeGhStub(fakeGhPath);

    // The diff keeps the file's own fences as context and adds new fenced lines.
    const fencedDiff = [
      "diff --git a/guide.md b/guide.md",
      "--- a/guide.md",
      "+++ b/guide.md",
      "@@ -3,5 +3,11 @@",
      " Set it via:",
      " ",
      " ```bash",
      " EXISTING=1",
      " ```",
      "+",
      "+Also:",
      "+",
      "+```bash",
      "+ADDED=1",
      "+```",
    ].join("\n");
    // Real model output continues past the closing fence. That trailing prose is
    // what the raw-text fallback swallowed into the patch body once the fence
    // match had failed, which is the observed `corrupt patch` failure.
    writeDiffClaudeStubWithTrailingProse(
      fakeClaudePath,
      fencedDiff,
      "Applied the documentation update as requested.",
    );

    const message = singleShotMessage().replace(
      'Declared write-set: ["hello.txt"]',
      'Declared write-set: ["guide.md"]',
    );
    const result = spawnSync(bridgePath, bridgeArgs(message), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        A2A_CLAUDE_CODE_GIT_BIN: fakeGitPath,
        A2A_CLAUDE_CODE_GH_BIN: fakeGhPath,
        A2A_CLAUDE_CODE_PATCH_MODE: "single-shot",
        FAKE_GIT_SEED_PATH: workSeed,
        FAKE_GH_PR_URL: "https://github.com/jinwon-int/a2a-nexus/pull/1643",
        REAL_GIT_BIN: "git",
        REAL_GH_BIN: "gh",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(JSON.parse(result.stdout).payloads[0].text);
    assert.equal(payload.status, "pr_opened", JSON.stringify(payload).slice(0, 400));
    assert.equal(payload.claudeCalls, 1, "a well-formed diff must not need a corrective retry");
    assert.ok(payload.filesChanged.some((f) => f.endsWith("guide.md")));
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});


function writeRecordingGitStub(path) {
  const script = [
    "#!/usr/bin/env node",
    "import { spawnSync } from 'node:child_process';",
    "import { appendFileSync, cpSync, rmSync } from 'node:fs';",
    "const args = process.argv.slice(2);",
    "if (process.env.CAPTURE_GIT_ARGS_PATH) appendFileSync(process.env.CAPTURE_GIT_ARGS_PATH, JSON.stringify(args) + '\\n');",
    "const sub = args[0];",
    "if (sub === 'clone') {",
    "  const dir = args[args.length - 1];",
    "  const seed = process.env.FAKE_GIT_SEED_PATH;",
    "  if (!seed) { console.error('FAKE_GIT_SEED_PATH not set'); process.exit(2); }",
    "  rmSync(dir, { recursive: true, force: true });",
    "  cpSync(seed, dir, { recursive: true });",
    "  process.exit(0);",
    "}",
    "const realGit = process.env.REAL_GIT_BIN || 'git';",
    "const res = spawnSync(realGit, args, { cwd: process.cwd(), encoding: 'utf8', stdio: 'inherit' });",
    "process.exit(res.status ?? 1);",
    "",
  ].join("\n");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}

test("SINGLE-SHOT: the bridge configures a commit identity in its own workspace", () => {
  // Regression: the bridge commits inside its own clone. The docker runner
  // configures /work/repo, not that workspace, and the container has neither a
  // global git config nor the host's GIT_AUTHOR_* variables, so git fell back to
  // auto-detection and died with "Author identity unknown" after the patch had
  // already applied. Assert the identity is set explicitly rather than relying on
  // ambient config, which happens to exist on developer hosts but not in the
  // container.
  const tempDir = mkdtempSync(join(tmpdir(), "claude-singleshot-identity-"));
  const { workSeed } = setupLocalFakeOrigin(tempDir);
  const fakeGitPath = join(tempDir, "fake-git.mjs");
  const fakeGhPath = join(tempDir, "fake-gh.mjs");
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const gitArgsPath = join(tempDir, "git-args.jsonl");
  try {
    writeRecordingGitStub(fakeGitPath);
    writeFakeGhStub(fakeGhPath);
    writeDiffClaudeStub(fakeClaudePath, [
      "diff --git a/hello.txt b/hello.txt",
      "--- a/hello.txt",
      "+++ b/hello.txt",
      "@@ -1 +1 @@",
      "-hello world",
      "+hello world (identity test)",
    ].join("\n"));

    const result = spawnSync(bridgePath, bridgeArgs(singleShotMessage()), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        A2A_CLAUDE_CODE_GIT_BIN: fakeGitPath,
        A2A_CLAUDE_CODE_GH_BIN: fakeGhPath,
        A2A_CLAUDE_CODE_PATCH_MODE: "single-shot",
        FAKE_GIT_SEED_PATH: workSeed,
        FAKE_GH_PR_URL: "https://github.com/jinwon-int/a2a-nexus/pull/1644",
        CAPTURE_GIT_ARGS_PATH: gitArgsPath,
        REAL_GIT_BIN: "git",
        REAL_GH_BIN: "gh",
        GIT_COMMITTER_NAME: "seoseo-ai",
        GIT_COMMITTER_EMAIL: "seoseo-ai@users.noreply.github.com",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const invocations = readFileSync(gitArgsPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const configs = invocations.filter((a) => a[0] === "config");
    const commitIdx = invocations.findIndex((a) => a[0] === "commit");

    assert.deepEqual(
      configs.find((a) => a[1] === "user.email"),
      ["config", "user.email", "seoseo-ai@users.noreply.github.com"],
    );
    assert.deepEqual(configs.find((a) => a[1] === "user.name"), ["config", "user.name", "seoseo-ai"]);
    const lastConfigIdx = invocations.map((a) => a[0]).lastIndexOf("config");
    assert.ok(lastConfigIdx < commitIdx, "identity must be configured before the commit");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("SINGLE-SHOT: commit identity falls back to the docker runner identity", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-singleshot-identity-default-"));
  const { workSeed } = setupLocalFakeOrigin(tempDir);
  const fakeGitPath = join(tempDir, "fake-git.mjs");
  const fakeGhPath = join(tempDir, "fake-gh.mjs");
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const gitArgsPath = join(tempDir, "git-args.jsonl");
  try {
    writeRecordingGitStub(fakeGitPath);
    writeFakeGhStub(fakeGhPath);
    writeDiffClaudeStub(fakeClaudePath, [
      "diff --git a/hello.txt b/hello.txt",
      "--- a/hello.txt",
      "+++ b/hello.txt",
      "@@ -1 +1 @@",
      "-hello world",
      "+hello world (default identity)",
    ].join("\n"));

    const env = {
      ...process.env,
      A2A_CLAUDE_CODE_BIN: fakeClaudePath,
      A2A_CLAUDE_CODE_GIT_BIN: fakeGitPath,
      A2A_CLAUDE_CODE_GH_BIN: fakeGhPath,
      A2A_CLAUDE_CODE_PATCH_MODE: "single-shot",
      FAKE_GIT_SEED_PATH: workSeed,
      FAKE_GH_PR_URL: "https://github.com/jinwon-int/a2a-nexus/pull/1645",
      CAPTURE_GIT_ARGS_PATH: gitArgsPath,
      REAL_GIT_BIN: "git",
      REAL_GH_BIN: "gh",
    };
    delete env.GIT_AUTHOR_NAME;
    delete env.GIT_AUTHOR_EMAIL;
    delete env.GIT_COMMITTER_NAME;
    delete env.GIT_COMMITTER_EMAIL;

    const result = spawnSync(bridgePath, bridgeArgs(singleShotMessage()), { encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);

    const invocations = readFileSync(gitArgsPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const configs = invocations.filter((a) => a[0] === "config");
    // Matches the identity the docker runner sets for /work/repo, so a commit
    // through either path is attributable to the same actor.
    assert.deepEqual(
      configs.find((a) => a[1] === "user.email"),
      ["config", "user.email", "a2a-runner@openclaw.ai"],
    );
    assert.deepEqual(configs.find((a) => a[1] === "user.name"), ["config", "user.name", "A2A Docker Runner"]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// #2422: the corrective retry honours the A2A_CLAUDE_SETTING_SOURCES opt-in the
// same way callClaudeOnce does — only `user` survives, because cwd is the clone.
test("SINGLE-SHOT corrective retry keeps only the user setting source when opted in (#2422)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-singleshot-retry-sources-"));
  const { workSeed } = setupLocalFakeOrigin(tempDir);
  const fakeGitPath = join(tempDir, "fake-git.mjs");
  const fakeGhPath = join(tempDir, "fake-gh.mjs");
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const callCountPath = join(tempDir, "call-count.txt");
  const argsCapturePrefix = join(tempDir, "claude-args");
  try {
    writeFakeGitStub(fakeGitPath);
    writeFakeGhStub(fakeGhPath);
    const firstDiff = [
      "diff --git a/no-such-file.txt b/no-such-file.txt",
      "index 0000000..ce01362 100644",
      "--- a/no-such-file.txt",
      "+++ b/no-such-file.txt",
      "@@ -0,0 +1 @@",
      "+leaked",
    ].join("\n");
    const secondDiff = [
      "diff --git a/hello.txt b/hello.txt",
      "index ce01362..6b0f5f6 100644",
      "--- a/hello.txt",
      "+++ b/hello.txt",
      "@@ -1 +1 @@",
      "-hello world",
      "+hello world (corrected on retry)",
    ].join("\n");
    writeCorrectiveRetryClaudeStub(fakeClaudePath, firstDiff, secondDiff, callCountPath, argsCapturePrefix);

    const result = spawnSync(bridgePath, bridgeArgs(singleShotMessage()), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        A2A_CLAUDE_CODE_GIT_BIN: fakeGitPath,
        A2A_CLAUDE_CODE_GH_BIN: fakeGhPath,
        A2A_CLAUDE_CODE_PATCH_MODE: "single-shot",
        A2A_CLAUDE_SETTING_SOURCES: "user,project,local",
        FAKE_GIT_SEED_PATH: workSeed,
        FAKE_GH_PR_URL: "https://github.com/jinwon-int/a2a-nexus/pull/1021",
        REAL_GIT_BIN: "git",
        REAL_GH_BIN: "gh",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(Number(readFileSync(callCountPath, "utf8")), 2);
    const correctiveArgs = JSON.parse(readFileSync(`${argsCapturePrefix}-2.json`, "utf8"));
    assert.deepEqual(settingSourcesOf(correctiveArgs), { count: 1, value: "user" });
    assert.equal(correctiveArgs.filter((value) => value === "--strict-mcp-config").length, 1);
    assert.equal(correctiveArgs.includes("--model"), false, "no model configured -> no --model");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("SINGLE-SHOT corrective retry: first diff fails git apply --check, second diff applies -> prUrl with 2 calls", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-singleshot-retry-"));
  const { workSeed } = setupLocalFakeOrigin(tempDir);
  const fakeGitPath = join(tempDir, "fake-git.mjs");
  const fakeGhPath = join(tempDir, "fake-gh.mjs");
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const callCountPath = join(tempDir, "call-count.txt");
  const argsCapturePrefix = join(tempDir, "claude-args");
  try {
    writeFakeGitStub(fakeGitPath);
    writeFakeGhStub(fakeGhPath);

    // First diff references a non-existent file -> `git apply --check` will reject.
    const firstDiff = [
      "diff --git a/no-such-file.txt b/no-such-file.txt",
      "index 0000000..ce01362 100644",
      "--- a/no-such-file.txt",
      "+++ b/no-such-file.txt",
      "@@ -0,0 +1 @@",
      "+leaked",
    ].join("\n");
    // Second diff modifies the existing hello.txt -> applies cleanly.
    const secondDiff = [
      "diff --git a/hello.txt b/hello.txt",
      "index ce01362..6b0f5f6 100644",
      "--- a/hello.txt",
      "+++ b/hello.txt",
      "@@ -1 +1 @@",
      "-hello world",
      "+hello world (corrected on retry)",
    ].join("\n");
    writeCorrectiveRetryClaudeStub(fakeClaudePath, firstDiff, secondDiff, callCountPath, argsCapturePrefix);

    const result = spawnSync(bridgePath, bridgeArgs(singleShotMessage()), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        A2A_CLAUDE_CODE_GIT_BIN: fakeGitPath,
        A2A_CLAUDE_CODE_GH_BIN: fakeGhPath,
        A2A_CLAUDE_CODE_PATCH_MODE: "single-shot",
        A2A_CLAUDE_MODEL: "claude-sonnet-5",
        FAKE_GIT_SEED_PATH: workSeed,
        FAKE_GH_PR_URL: "https://github.com/jinwon-int/a2a-nexus/pull/1021",
        REAL_GIT_BIN: "git",
        REAL_GH_BIN: "gh",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const callCount = Number(readFileSync(callCountPath, "utf8"));
    assert.equal(callCount, 2, "corrective retry must call claude exactly twice");
    const envelope = JSON.parse(result.stdout);
    const payload = JSON.parse(envelope.payloads[0].text);
    assert.equal(payload.status, "pr_opened");
    assert.equal(payload.claudeCalls, 2, "payload must reflect 2 claude calls");
    assert.equal(payload.prUrl, "https://github.com/jinwon-int/a2a-nexus/pull/1021");
    // #2422: the corrective call produced the output, and it now carries the
    // same runtime + isolation args as the first call. Before the fix it ran
    // without --model (telemetry read metadata_only) and loaded the worker's
    // CLAUDE.md/hooks/MCP plus the clone's .claude/* settings.
    assert.equal(payload.actualRuntimeModel, "claude-sonnet-5");
    assert.equal(payload.claudeModelArgumentApplied, true);
    assert.equal(payload.modelInheritanceMode, "cli_argument");
    const firstArgs = JSON.parse(readFileSync(`${argsCapturePrefix}-1.json`, "utf8"));
    const correctiveArgs = JSON.parse(readFileSync(`${argsCapturePrefix}-2.json`, "utf8"));
    for (const args of [firstArgs, correctiveArgs]) {
      assert.equal(args[args.indexOf("--model") + 1], "claude-sonnet-5");
      assert.deepEqual(settingSourcesOf(args), { count: 1, value: "" });
      assert.equal(args.filter((value) => value === "--strict-mcp-config").length, 1);
      assert.equal(args[args.indexOf("--tools") + 1], "Read Grep Glob");
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("SINGLE-SHOT NO_DIFF response -> bridge exits non-zero (blocked)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-singleshot-nodiff-"));
  const { workSeed } = setupLocalFakeOrigin(tempDir);
  const fakeGitPath = join(tempDir, "fake-git.mjs");
  const fakeGhPath = join(tempDir, "fake-gh.mjs");
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const callCountPath = join(tempDir, "call-count.txt");
  try {
    writeFakeGitStub(fakeGitPath);
    writeFakeGhStub(fakeGhPath);
    writeStubClaude(fakeClaudePath, [
      "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
      "let n = existsSync(" + JSON.stringify(callCountPath) + ") ? Number(readFileSync(" + JSON.stringify(callCountPath) + ", 'utf8')) : 0;",
      "n += 1;",
      "writeFileSync(" + JSON.stringify(callCountPath) + ", String(n));",
      "const inner = JSON.stringify({ status: 'pr_opened', summary: 'no diff' });",
      "console.log(JSON.stringify({ type: 'result', subtype: 'success', result: inner }));",
    ]);

    const result = spawnSync(bridgePath, bridgeArgs(singleShotMessage()), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        A2A_CLAUDE_CODE_GIT_BIN: fakeGitPath,
        A2A_CLAUDE_CODE_GH_BIN: fakeGhPath,
        A2A_CLAUDE_CODE_PATCH_MODE: "single-shot",
        FAKE_GIT_SEED_PATH: workSeed,
        REAL_GIT_BIN: "git",
        REAL_GH_BIN: "gh",
      },
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /no diff/i);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("SINGLE-SHOT bootstrap-leak diff -> bridge exits non-zero (blocked)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-singleshot-leak-"));
  const { workSeed } = setupLocalFakeOrigin(tempDir);
  const fakeGitPath = join(tempDir, "fake-git.mjs");
  const fakeGhPath = join(tempDir, "fake-gh.mjs");
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  try {
    writeFakeGitStub(fakeGitPath);
    writeFakeGhStub(fakeGhPath);
    // Diff creates USER.md -> expanded bootstrap-leak guard must block the commit.
    const leakedDiff = [
      "diff --git a/USER.md b/USER.md",
      "new file mode 100644",
      "index 0000000..ce01362",
      "--- /dev/null",
      "+++ b/USER.md",
      "@@ -0,0 +1 @@",
      "+leaked user context",
    ].join("\n");
    writeDiffClaudeStub(fakeClaudePath, leakedDiff);

    const result = spawnSync(bridgePath, bridgeArgs(singleShotMessage()), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        A2A_CLAUDE_CODE_GIT_BIN: fakeGitPath,
        A2A_CLAUDE_CODE_GH_BIN: fakeGhPath,
        A2A_CLAUDE_CODE_PATCH_MODE: "single-shot",
        FAKE_GIT_SEED_PATH: workSeed,
        REAL_GIT_BIN: "git",
        REAL_GH_BIN: "gh",
      },
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /bootstrap|USER\.md|blocked/i);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("SINGLE-SHOT out-of-scope diff -> bridge exits non-zero before PR", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-singleshot-scope-"));
  const { workSeed } = setupLocalFakeOrigin(tempDir);
  const fakeGitPath = join(tempDir, "fake-git.mjs");
  const fakeGhPath = join(tempDir, "fake-gh.mjs");
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  try {
    writeFakeGitStub(fakeGitPath);
    writeFakeGhStub(fakeGhPath);
    const outOfScopeDiff = [
      "diff --git a/README.md b/README.md",
      "index 8b13789..f00cafe 100644",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1 +1 @@",
      "-# test",
      "+# changed outside declared scope",
    ].join("\n");
    writeDiffClaudeStub(fakeClaudePath, outOfScopeDiff);

    const result = spawnSync(bridgePath, bridgeArgs(singleShotMessage()), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        A2A_CLAUDE_CODE_GIT_BIN: fakeGitPath,
        A2A_CLAUDE_CODE_GH_BIN: fakeGhPath,
        A2A_CLAUDE_CODE_PATCH_MODE: "single-shot",
        FAKE_GIT_SEED_PATH: workSeed,
        REAL_GIT_BIN: "git",
        REAL_GH_BIN: "gh",
      },
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /outside declared write-set|README\.md/i);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("SINGLE-SHOT missing Repository: in message -> bridge exits non-zero with clear error", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-singleshot-norepo-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  try {
    const messageNoRepo = [
      "You are A2A worker workeralpha. Complete this GitHub development assignment end-to-end.",
      "Repository is missing from this message.",
      "Issue: #42",
    ].join("\n\n");

    const result = spawnSync(bridgePath, bridgeArgs(messageNoRepo), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        A2A_CLAUDE_CODE_PATCH_MODE: "single-shot",
      },
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Repository/i);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("SINGLE-SHOT with default A2A_CLAUDE_CODE_PATCH_MODE unset -> legacy agentic path is used (no regression)", () => {
  // The 6 original tests already exercise the legacy path. This test pins the
  // contract that "no env var" still means the legacy runClaudePatch path runs,
  // not the new single-shot path. We assert by inspecting the prompt the
  // stub claude receives: legacy uses the GitHub PATCH bridge preamble, not
  // DETERMINISTIC SINGLE-SHOT MODE.
  const tempDir = mkdtempSync(join(tmpdir(), "claude-singleshot-default-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const promptCapturePath = join(tempDir, "captured-prompt.txt");
  try {
    writeStubClaude(fakeClaudePath, [
      "import { writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "writeFileSync(process.env.CAPTURE_PROMPT_PATH, args[args.indexOf('-p') + 1]);",
      "const result = { status: 'pr_opened', summary: 'legacy path', prUrl: 'https://github.com/jinwon-int/a2a-nexus/pull/9' };",
      "console.log(JSON.stringify({ type: 'result', subtype: 'success', result: JSON.stringify(result) }));",
    ]);

    const result = spawnSync(bridgePath, bridgeArgs(patchMessage()), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        CAPTURE_PROMPT_PATH: promptCapturePath,
        // Intentionally NOT setting A2A_CLAUDE_CODE_PATCH_MODE.
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const capturedPrompt = readFileSync(promptCapturePath, "utf8");
    assert.match(capturedPrompt, /GitHub PATCH bridge/, "legacy path should use the 1019 preamble");
    assert.doesNotMatch(capturedPrompt, /DETERMINISTIC SINGLE-SHOT MODE/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Issue #1129 — process-tree timeout / session isolation tests
// ---------------------------------------------------------------------------

test("ANALYSIS intent timeout kills the whole child process group", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-tree-kill-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const grandchildPidFile = join(tempDir, "grandchild.pid");
  try {
    writeStubClaude(fakeClaudePath, [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      "const pidFile = process.env.GRANDCHILD_PID_FILE;",
      "const gc = spawn('sh', ['-c', 'echo $$ > ' + pidFile + '; sleep 60'], { stdio: 'ignore' });",
      "setTimeout(() => {}, 60000);",
    ]);
    // Use a short timeout (2s) to trigger the timeout path quickly.
    const result = spawnSync(bridgePath, [
      "agent",
      "--local",
      "--agent", "main",
      "--session-id", "a2a-patch-tree-kill-analysis",
      "--message", analysisMessage(),
      "--model", "claude-code/default",
      "--thinking", "low",
      "--timeout", "2",
      "--json",
    ], {
      encoding: "utf8",
      env: { ...process.env, A2A_CLAUDE_CODE_BIN: fakeClaudePath, GRANDCHILD_PID_FILE: grandchildPidFile },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /timed out|timeout/i);
    if (existsSync(grandchildPidFile)) {
      const pid = Number(readFileSync(grandchildPidFile, "utf8").trim());
      if (pid > 0) {
        try {
          process.kill(pid, 0);
          assert.fail("grandchild survived the bridge timeout");
        } catch { /* expected */ }
      }
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("PATCH intent timeout kills the whole child process group", () => {
  // Tests the legacy agentic path (default without single-shot env).
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-legacy-tree-kill-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const grandchildPidFile = join(tempDir, "grandchild.pid");
  try {
    writeStubClaude(fakeClaudePath, [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      "const pidFile = process.env.GRANDCHILD_PID_FILE;",
      "const gc = spawn('sh', ['-c', 'echo $$ > ' + pidFile + '; sleep 60'], { stdio: 'ignore' });",
      "const result = { status: 'pr_opened', summary: 'ok', prUrl: 'https://github.com/jinwon-int/example/pull/1' };",
      "console.log(JSON.stringify({ type: 'result', result: JSON.stringify(result) }));",
      "setTimeout(() => {}, 60000);",
    ]);
    // Use a very short timeout to force the timeout code path.
    const result = spawnSync(bridgePath, [
      "agent",
      "--local",
      "--agent", "main",
      "--session-id", "a2a-patch-tree-kill-legacy",
      "--message", patchMessage(),
      "--model", "claude-code/default",
      "--thinking", "low",
      "--timeout", "2",
      "--json",
    ], {
      encoding: "utf8",
      env: { ...process.env, A2A_CLAUDE_CODE_BIN: fakeClaudePath, GRANDCHILD_PID_FILE: grandchildPidFile },
    });
    assert.notEqual(result.status, 0);
    if (existsSync(grandchildPidFile)) {
      const pid = Number(readFileSync(grandchildPidFile, "utf8").trim());
      if (pid > 0) {
        try {
          process.kill(pid, 0);
          assert.fail("grandchild survived the patch bridge timeout");
        } catch { /* expected */ }
      }
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("session-scoped workspace uses session-id in patch mode for task isolation", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-session-scope-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const cwdCaptureA = join(tempDir, "cwd-patch-a.txt");
  const cwdCaptureB = join(tempDir, "cwd-patch-b.txt");
  try {
    writeStubClaude(fakeClaudePath, [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync(process.env.CAPTURE_CWD_PATH, process.cwd());",
      "const result = { status: 'pr_opened', summary: 'ok', prUrl: 'https://github.com/jinwon-int/example/pull/1' };",
      "console.log(JSON.stringify({ type: 'result', result: JSON.stringify(result) }));",
    ]);

    // Session "task-alpha"
    const resA = spawnSync(bridgePath, [
      "agent",
      "--local",
      "--agent", "main",
      "--session-id", "task-alpha",
      "--message", patchMessage(),
      "--model", "claude-code/default",
      "--thinking", "low",
      "--timeout", "60",
      "--json",
    ], {
      encoding: "utf8",
      env: { ...process.env, A2A_CLAUDE_CODE_BIN: fakeClaudePath, CAPTURE_CWD_PATH: cwdCaptureA },
    });
    assert.equal(resA.status, 0, resA.stderr);

    // Session "task-beta"
    const resB = spawnSync(bridgePath, [
      "agent",
      "--local",
      "--agent", "main",
      "--session-id", "task-beta",
      "--message", patchMessage(),
      "--model", "claude-code/default",
      "--thinking", "low",
      "--timeout", "60",
      "--json",
    ], {
      encoding: "utf8",
      env: { ...process.env, A2A_CLAUDE_CODE_BIN: fakeClaudePath, CAPTURE_CWD_PATH: cwdCaptureB },
    });
    assert.equal(resB.status, 0, resB.stderr);

    const cwdA = readFileSync(cwdCaptureA, "utf8").trim();
    const cwdB = readFileSync(cwdCaptureB, "utf8").trim();

    assert.notEqual(cwdA, cwdB, "different session ids must produce different isolated workspaces");
    assert.match(cwdA, /a2a-patch-task-alpha/);
    assert.match(cwdB, /a2a-patch-task-beta/);

    // Session workspace must be cleaned up after use.
    assert.equal(existsSync(cwdA), false, "session workspace A must be cleaned up");
    assert.equal(existsSync(cwdB), false, "session workspace B must be cleaned up");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// ---- Explicit Claude model passthrough (#1508) ----

function modelCaptureStub() {
  return [
    "import { writeFileSync } from 'node:fs';",
    "const args = process.argv.slice(2);",
    "writeFileSync(process.env.CAPTURE_ARGS_PATH, JSON.stringify(args));",
    "const result = {",
    "  status: 'pr_opened',",
    "  summary: 'ok',",
    "  prUrl: 'https://github.com/jinwon-int/example/pull/9',",
    "  branch: 'feat/model',",
    "  tests: [],",
    "  filesChanged: [],",
    "  risks: []",
    "};",
    "console.log(JSON.stringify({ type: 'result', subtype: 'success', result: JSON.stringify(result) }));",
  ];
}

test("PATCH: A2A_CLAUDE_MODEL=claude-sonnet-5 -> spawned claude argv includes --model claude-sonnet-5 (#1508)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-model-env-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const argsCapturePath = join(tempDir, "claude-args.json");
  try {
    writeStubClaude(fakeClaudePath, modelCaptureStub());
    const result = spawnSync(bridgePath, bridgeArgs(patchMessage()), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        A2A_CLAUDE_MODEL: "claude-sonnet-5",
        CAPTURE_ARGS_PATH: argsCapturePath,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const args = JSON.parse(readFileSync(argsCapturePath, "utf8"));
    const modelIndex = args.indexOf("--model");
    assert.notEqual(modelIndex, -1, "claude argv must include --model when A2A_CLAUDE_MODEL is claude-shaped");
    assert.equal(args[modelIndex + 1], "claude-sonnet-5");
    const payload = JSON.parse(JSON.parse(result.stdout).payloads[0].text);
    assert.equal(payload.bridgeAdapter, "claude_code");
    assert.equal(payload.requestedModel, "claude-code/default");
    assert.equal(payload.requestedThinking, "low");
    assert.equal(payload.actualRuntimeModel, "claude-sonnet-5");
    assert.equal(payload.modelInheritanceMode, "cli_argument");
    assert.equal(payload.claudeModelArgumentApplied, true);
    assert.match(payload.modelInheritanceNote, /passed an explicit --model argument/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("PATCH: non-Claude A2A_CLAUDE_MODEL (legacy leftover) is ignored -> no --model in claude argv (#1508)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-model-legacy-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const argsCapturePath = join(tempDir, "claude-args.json");
  try {
    writeStubClaude(fakeClaudePath, modelCaptureStub());
    const result = spawnSync(bridgePath, bridgeArgs(patchMessage()), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        A2A_CLAUDE_MODEL: "openai-codex/gpt-5.5",
        CAPTURE_ARGS_PATH: argsCapturePath,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const args = JSON.parse(readFileSync(argsCapturePath, "utf8"));
    assert.equal(args.indexOf("--model"), -1,
      "legacy non-Claude identifiers must NOT reach claude argv (mounted config default keeps deciding)");
    const payload = JSON.parse(JSON.parse(result.stdout).payloads[0].text);
    assert.equal(payload.actualRuntimeModel, undefined);
    assert.equal(payload.modelInheritanceMode, "metadata_only");
    assert.equal(payload.claudeModelArgumentApplied, false);
    assert.match(payload.modelInheritanceNote, /actual runtime model is unknown/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("PATCH: informational flags --model claude-code/default stays ignored (provider-style id, no regression) (#1508)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-model-flag-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const argsCapturePath = join(tempDir, "claude-args.json");
  try {
    writeStubClaude(fakeClaudePath, modelCaptureStub());
    // bridgeArgs() already passes --model claude-code/default (host-lane informational value).
    const result = spawnSync(bridgePath, bridgeArgs(patchMessage()), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        CAPTURE_ARGS_PATH: argsCapturePath,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const args = JSON.parse(readFileSync(argsCapturePath, "utf8"));
    assert.equal(args.indexOf("--model"), -1,
      "provider-style flags.model must not be forwarded to claude argv");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("ANALYSIS: A2A_CLAUDE_MODEL=sonnet alias -> spawned claude argv includes --model sonnet (#1508)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-analysis-model-env-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const argsCapturePath = join(tempDir, "claude-args.json");
  try {
    writeStubClaude(fakeClaudePath, [
      "import { writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "writeFileSync(process.env.CAPTURE_ARGS_PATH, JSON.stringify(args));",
      "const analysis = {",
      "  status: 'done',",
      "  summary: 'model alias passthrough analysis',",
      "  findings: [],",
      "  risks: [],",
      "  recommendations: [],",
      "  evidenceRefs: ['embedded:model-alias-test']",
      "};",
      "console.log(JSON.stringify({ type: 'result', subtype: 'success', result: JSON.stringify(analysis) }));",
    ]);
    const result = spawnSync(bridgePath, bridgeArgs(analysisMessage()), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        A2A_CLAUDE_MODEL: "sonnet",
        CAPTURE_ARGS_PATH: argsCapturePath,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const args = JSON.parse(readFileSync(argsCapturePath, "utf8"));
    const modelIndex = args.indexOf("--model");
    assert.notEqual(modelIndex, -1, "analysis claude argv must include --model for alias values");
    assert.equal(args[modelIndex + 1], "sonnet");
    const payload = JSON.parse(JSON.parse(result.stdout).payloads[0].text);
    assert.equal(payload.bridgeAdapter, "claude_code");
    assert.equal(payload.bridgeContractVersion, "claude-a2a-patch.v1");
    assert.equal(payload.actualRuntimeModel, "sonnet");
    assert.equal(payload.modelInheritanceMode, "cli_argument");
    assert.equal(payload.claudeModelArgumentApplied, true);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("ANALYSIS: CLAUDE_CODE_EFFORT_LEVEL reaches the isolated Claude child", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-analysis-effort-env-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const effortCapturePath = join(tempDir, "claude-effort.txt");
  try {
    writeStubClaude(fakeClaudePath, [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync(process.env.CAPTURE_EFFORT_PATH, process.env.CLAUDE_CODE_EFFORT_LEVEL || '');",
      "const analysis = { status: 'done', summary: 'effort passthrough', findings: [], risks: [], recommendations: [], evidenceRefs: [] };",
      "console.log(JSON.stringify({ type: 'result', subtype: 'success', result: JSON.stringify(analysis) }));",
    ]);
    const result = spawnSync(bridgePath, bridgeArgs(analysisMessage()), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        CLAUDE_CODE_EFFORT_LEVEL: "xhigh",
        CAPTURE_EFFORT_PATH: effortCapturePath,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(effortCapturePath, "utf8"), "xhigh");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("SINGLE-SHOT: A2A_CLAUDE_MODEL=claude-sonnet-5 -> claude argv includes --model (docker runner path) (#1508)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-singleshot-model-"));
  const { workSeed } = setupLocalFakeOrigin(tempDir);
  const fakeGitPath = join(tempDir, "fake-git.mjs");
  const fakeGhPath = join(tempDir, "fake-gh.mjs");
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const argsCapturePath = join(tempDir, "captured-args.json");
  try {
    writeFakeGitStub(fakeGitPath);
    writeFakeGhStub(fakeGhPath);
    const validDiff = [
      "diff --git a/hello.txt b/hello.txt",
      "index ce01362..6b0f5f6 100644",
      "--- a/hello.txt",
      "+++ b/hello.txt",
      "@@ -1 +1 @@",
      "-hello world",
      "+hello world (patched by single-shot)",
    ].join("\n");
    writeDiffClaudeStub(fakeClaudePath, validDiff);

    const result = spawnSync(bridgePath, bridgeArgs(singleShotMessage()), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        A2A_CLAUDE_CODE_GIT_BIN: fakeGitPath,
        A2A_CLAUDE_CODE_GH_BIN: fakeGhPath,
        A2A_CLAUDE_CODE_PATCH_MODE: "single-shot",
        A2A_CLAUDE_MODEL: "claude-sonnet-5",
        FAKE_GIT_SEED_PATH: workSeed,
        FAKE_GH_PR_URL: "https://github.com/jinwon-int/a2a-nexus/pull/1021",
        CAPTURE_ARGS_PATH: argsCapturePath,
        REAL_GIT_BIN: "git",
        REAL_GH_BIN: "gh",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    const payload = JSON.parse(envelope.payloads[0].text);
    assert.equal(payload.status, "pr_opened");
    const args = JSON.parse(readFileSync(argsCapturePath, "utf8"));
    const modelIndex = args.indexOf("--model");
    assert.notEqual(modelIndex, -1, "single-shot claude argv must include --model when A2A_CLAUDE_MODEL is claude-shaped");
    assert.equal(args[modelIndex + 1], "claude-sonnet-5");
    assert.equal(payload.bridgeAdapter, "claude_code");
    assert.equal(payload.bridgeContractVersion, "claude-a2a-patch.v1");
    assert.equal(payload.actualRuntimeModel, "claude-sonnet-5");
    assert.equal(payload.modelInheritanceMode, "cli_argument");
    assert.equal(payload.claudeModelArgumentApplied, true);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("buildFanoutSubagentPrompt encodes the fanout policy when advertised, empty otherwise (Phase-2 WS4)", () => {
  assert.equal(buildFanoutSubagentPrompt({}), "");
  assert.equal(buildFanoutSubagentPrompt({ A2A_CONTAINED_SUBAGENTS_ENABLED: "1", A2A_CONTAINED_SUBAGENTS_MAX: "0" }), "");
  const p = buildFanoutSubagentPrompt({
    A2A_CONTAINED_SUBAGENTS_ENABLED: "1",
    A2A_CONTAINED_SUBAGENTS_MAX: "3",
    A2A_CONTAINED_SUBAGENTS_ROLES: "explorer,implementer,verifier",
    A2A_CONTAINED_SUBAGENTS_OUTPUT_BYTES: "12000",
  });
  assert.ok(p.includes("up to 3"));
  assert.ok(p.includes("Task tool"));
  assert.ok(p.includes("single finalizer"));
  assert.ok(p.includes("explorer,implementer,verifier"));
  assert.ok(/never emit secrets/i.test(p));
  assert.ok(/Zero sub-agents is always valid/.test(p));
});

test("buildFanoutSubagentPrompt points authorized helpers at the mounted context brief (Phase-2 WS5)", () => {
  const prompt = buildFanoutSubagentPrompt({
    A2A_CONTAINED_SUBAGENTS_ENABLED: "1",
    A2A_CONTAINED_SUBAGENTS_MAX: "2",
    A2A_SUBAGENT_CONTEXT_BRIEF: "/work/artifacts/context-brief.md",
  });
  assert.match(prompt, /Read the shared redacted context brief at \/work\/artifacts\/context-brief\.md/);
});

test("fanout mode runs the agentic patch with Task tool + spawn prompt + fanout max-turns (Phase-2 WS3/WS4)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-fanout-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const argsCapturePath = join(tempDir, "claude-args.json");
  try {
    writeStubClaude(fakeClaudePath, [
      "import { writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "writeFileSync(process.env.CAPTURE_ARGS_PATH, JSON.stringify(args));",
      "if (args[args.indexOf('--allowedTools') + 1] !== 'Task Bash Edit Write Read Glob Grep') throw new Error('fanout must add Task to allowedTools');",
      "const ap = args[args.indexOf('--append-system-prompt') + 1] || '';",
      "if (!ap.includes('Task tool') || !ap.includes('single finalizer') || !ap.includes('subagentReport')) throw new Error('fanout spawn/report prompt missing');",
      "const result = { status: 'pr_opened', summary: 'ok', prUrl: 'https://github.com/jinwon-int/example/pull/42', filesChanged: ['src/x.mjs'], subagentReport: { count: 1, entries: [{ role: 'verifier', id: 'helper-1', writeSet: [], status: 'complete', output: 'checked TOKEN=runtime-synthetic' }] } };",
      "console.log(JSON.stringify({ type: 'result', subtype: 'success', result: JSON.stringify(result) }));",
    ]);

    const result = spawnSync(bridgePath, bridgeArgs(patchMessage()), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_PATCH_MODE: "fanout",
        A2A_CONTAINED_SUBAGENTS_ENABLED: "1",
        A2A_CONTAINED_SUBAGENTS_MAX: "3",
        A2A_CONTAINED_SUBAGENTS_ROLES: "explorer,implementer,verifier",
        A2A_CLAUDE_CODE_FANOUT_MAX_TURNS: "500",
        A2A_CLAUDE_MODEL: "claude-sonnet-5",
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        CAPTURE_ARGS_PATH: argsCapturePath,
      },
    });

    assert.match(result.stderr ?? "", /A2A_CLAUDE_CODE_PATCH_MODE=fanout: agentic patch with sub-agent orchestration/);
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(JSON.parse(result.stdout).payloads[0].text);
    assert.equal(payload.prUrl, "https://github.com/jinwon-int/example/pull/42");
    assert.equal(payload.bridgeAdapter, "claude_code");
    assert.equal(payload.actualRuntimeModel, "claude-sonnet-5");
    assert.equal(payload.modelInheritanceMode, "cli_argument");
    assert.equal(payload.claudeModelArgumentApplied, true);
    assert.equal(payload.subagentReport.count, 1);
    assert.equal(payload.subagentReport.entries[0].id, "helper-1");
    assert.match(payload.subagentReport.entries[0].output, /TOKEN=runtime-synthetic/);
    const args = JSON.parse(readFileSync(argsCapturePath, "utf8"));
    assert.equal(args[args.indexOf("--allowedTools") + 1], "Task Bash Edit Write Read Glob Grep");
    assert.equal(args[args.indexOf("--max-turns") + 1], "200");
    assert.ok(args.includes("--append-system-prompt"));
    assert.equal(payload.turnBudget.effectiveMaxTurns, 200);
    assert.equal(payload.turnBudget.source, "explicit_override");
    assert.equal(payload.turnBudget.hardCap, 200);
    assert.equal(payload.turnBudget.hardCapApplied, true);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// --- hunk header count diagnosis (a2a-nexus#1642 canary5) ------------------
//
// canary5 emitted a hunk body of 9 old / 55 new lines under `@@ -78,6 +78,44 @@`.
// git rejected the whole patch with "patch does not apply", which says nothing
// about counts, so the corrective retry flew blind and reproduced the defect.
//
// The bridge DIAGNOSES this and hands the model the numbers. It deliberately does
// NOT rewrite the header: a recomputed count is derived from the body, so it can
// only certify the body against itself. The declared count is the sole signal that
// does not come from the body, which is what turns a truncated hunk or a wrong
// start offset into a loud failure instead of a silent partial or misplaced commit.

test("diagnoseHunkHeaderCounts reports the canary5 miscount with both sides", () => {
  const pre = ["Or via `X`:", "", "```", "X='{\"a\":1}'", "```", ""];
  const adds = Array.from({ length: 46 }, (_, i) => `added ${i + 1}`);
  const post = ["## Enrollment Health", "", "Enrollment health tracks workers."];
  const body = [
    "--- a/doc.md",
    "+++ b/doc.md",
    "@@ -78,6 +78,44 @@ WORKER_MODE=mobile",
    ...pre.map((l) => ` ${l}`),
    ...adds.map((l) => `+${l}`),
    ...post.map((l) => ` ${l}`),
  ].join("\n");

  const mismatches = diagnoseHunkHeaderCounts(body);

  assert.equal(mismatches.length, 1);
  assert.deepEqual(mismatches[0], {
    index: 0,
    file: "doc.md",
    header: "@@ -78,6 +78,44 @@",
    declaredOld: 6,
    actualOld: 9,
    declaredNew: 44,
    actualNew: 55,
  });
});

test("diagnoseHunkHeaderCounts reports nothing for a correct header", () => {
  const body = [
    "--- a/a.txt",
    "+++ b/a.txt",
    "@@ -1,3 +1,4 @@",
    " one",
    "+two",
    " three",
    " four",
  ].join("\n");

  assert.deepEqual(diagnoseHunkHeaderCounts(body), []);
});

test("diagnoseHunkHeaderCounts treats an omitted count as 1", () => {
  // `@@ -1 +1 @@` is the canonical git form for a single-line hunk.
  const body = [
    "diff --git a/hello.txt b/hello.txt",
    "index ce01362..6b0f5f6 100644",
    "--- a/hello.txt",
    "+++ b/hello.txt",
    "@@ -1 +1 @@",
    "-hello world",
    "+hello world (patched)",
  ].join("\n");

  assert.deepEqual(diagnoseHunkHeaderCounts(body), []);
});

test("diagnoseHunkHeaderCounts counts deletions, blank context and every hunk", () => {
  const body = [
    "--- a/a.txt",
    "+++ b/a.txt",
    "@@ -1,1 +1,1 @@",
    " keep",
    "",
    "-drop",
    "+add",
    "@@ -20,9 +20,9 @@ section",
    " ctx",
    "-gone",
    "",
  ].join("\n");

  const mismatches = diagnoseHunkHeaderCounts(body);

  assert.equal(mismatches.length, 2);
  // hunk 1: context "keep" + blank context + 1 deletion / + 1 addition
  assert.equal(mismatches[0].actualOld, 3);
  assert.equal(mismatches[0].actualNew, 3);
  // hunk 2 body is " ctx" + "-gone"; the final "" is the trailing EOL.
  assert.equal(mismatches[1].actualOld, 2);
  assert.equal(mismatches[1].actualNew, 1);
});

test("diagnoseHunkHeaderCounts ignores the no-newline marker", () => {
  const body = [
    "--- a/a.txt",
    "+++ b/a.txt",
    "@@ -1,1 +1,2 @@",
    " one",
    "+two",
    "\\ No newline at end of file",
    "",
  ].join("\n");

  assert.deepEqual(diagnoseHunkHeaderCounts(body), []);
});

test("diagnoseHunkHeaderCounts is inert on non-diff input", () => {
  for (const input of ["", null, undefined, "no hunks here"]) {
    assert.deepEqual(diagnoseHunkHeaderCounts(input), []);
  }
});

test("diagnoseHunkHeaderCounts does not mistake a deleted '-- ' line for a file header", () => {
  // Deleting a line whose content starts with "-- " emits `--- <content>`, which is
  // textually a file header. "-- " is the line-comment token in SQL, Lua, Haskell
  // and Ada, and this bridge patches whatever repository the task names. Truncating
  // the body there would report a mismatch on a header that is in fact correct.
  const body = [
    "diff --git a/m.sql b/m.sql",
    "index 7c1077c..954c691 100644",
    "--- a/m.sql",
    "+++ b/m.sql",
    "@@ -1,3 +1,3 @@",
    " SELECT 1;",
    "--- old comment",
    "+-- new comment",
    " SELECT 2;",
  ].join("\n");

  assert.deepEqual(diagnoseHunkHeaderCounts(body), [], "a correct header must not be flagged");
});

test("diagnoseHunkHeaderCounts does not mistake an added '++ ' line for a file header", () => {
  const body = [
    "--- a/n.txt",
    "+++ b/n.txt",
    "@@ -1,1 +1,3 @@",
    " keep",
    "+++ added marker",
    "+tail",
  ].join("\n");

  assert.deepEqual(diagnoseHunkHeaderCounts(body), []);
});

test("describeHunkHeaderMismatches renders both sides and warns about truncation", () => {
  const body = [
    "--- a/a.txt",
    "+++ b/a.txt",
    "@@ -1,2 +1,2 @@",
    "-l1",
    "+L1",
    " l2",
    " l3",
  ].join("\n");

  const hint = describeHunkHeaderMismatches(body);

  assert.match(hint, /a\.txt `@@ -1,2 \+1,2 @@` declares 2 old \/ 2 new but the hunk body carries 3 old \/ 3 new/);
  assert.match(hint, /cut short mid-edit/);
});

test("describeHunkHeaderMismatches is empty when every header agrees", () => {
  const body = ["--- a/a.txt", "+++ b/a.txt", "@@ -1,1 +1,2 @@", " one", "+two"].join("\n");
  assert.equal(describeHunkHeaderMismatches(body), "");
});

// A claude stub that captures the SECOND (corrective) prompt so a test can assert
// what diagnosis the retry was actually given.
function writeRetryPromptCapturingClaudeStub(path, firstDiff, secondDiff, promptCapturePath) {
  const script = [
    "#!/usr/bin/env node",
    "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
    "const capture = " + JSON.stringify(promptCapturePath) + ";",
    "const args = process.argv.slice(2);",
    "const prompt = args[args.indexOf('-p') + 1];",
    "let count = existsSync(capture + '.count') ? Number(readFileSync(capture + '.count', 'utf8')) : 0;",
    "count += 1;",
    "writeFileSync(capture + '.count', String(count));",
    "if (count === 2) writeFileSync(capture, prompt);",
    "const diff = count === 1 ? " + JSON.stringify(firstDiff) + " : " + JSON.stringify(secondDiff) + ";",
    "const wrapped = '```diff\\n' + diff + '\\n```';",
    "process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: wrapped }));",
    "",
  ].join("\n");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}

// End-to-end proof for a2a-nexus#1642. The bridge must NOT rewrite the model's
// header — it must tell the model exactly what is wrong so the one corrective
// retry is informed instead of blind. git's own error never mentions counts,
// which is why canaries 1, 4 and 5 all died here.
test("SINGLE-SHOT: a miscounted hunk header is diagnosed into the corrective prompt -> prUrl", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-singleshot-hunkdiag-"));
  const { workSeed } = setupLocalFakeOrigin(tempDir);
  const fakeGitPath = join(tempDir, "fake-git.mjs");
  const fakeGhPath = join(tempDir, "fake-gh.mjs");
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const retryPromptPath = join(tempDir, "retry-prompt.txt");
  try {
    writeFakeGitStub(fakeGitPath);
    writeFakeGhStub(fakeGhPath);
    // The seed's files are single-line, and `git apply` is lenient about counts
    // when a hunk runs to EOF with no trailing context. Give the hunk trailing
    // context so git enforces the header, as it did on the real canary.
    writeFileSync(join(workSeed, "hello.txt"), "hello world\nb\nc\nd\ne\n");
    execFileSync("git", ["-C", workSeed, "add", "-A"]);
    execFileSync("git", ["-C", workSeed, "commit", "-m", "multi-line seed"], { stdio: "ignore" });
    execFileSync("git", ["-C", workSeed, "push", "origin", "main"], { stdio: "ignore" });

    const header = (old, nw) => `@@ -1,${old} +1,${nw} @@`;
    const hunkBody = [" hello world", "-b", "+B", "+B2", " c", " d", " e"];
    const fileHeader = [
      "diff --git a/hello.txt b/hello.txt",
      "index 1111111..2222222 100644",
      "--- a/hello.txt",
      "+++ b/hello.txt",
    ];
    // Body is complete; the header undercounts it (canary5's shape).
    const miscounted = [...fileHeader, header(3, 3), ...hunkBody].join("\n");
    const corrected = [...fileHeader, header(5, 6), ...hunkBody].join("\n");
    writeRetryPromptCapturingClaudeStub(fakeClaudePath, miscounted, corrected, retryPromptPath);

    const result = spawnSync(bridgePath, bridgeArgs(singleShotMessage()), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        A2A_CLAUDE_CODE_GIT_BIN: fakeGitPath,
        A2A_CLAUDE_CODE_GH_BIN: fakeGhPath,
        A2A_CLAUDE_CODE_PATCH_MODE: "single-shot",
        FAKE_GIT_SEED_PATH: workSeed,
        FAKE_GH_PR_URL: "https://github.com/jinwon-int/a2a-nexus/pull/1642",
        REAL_GIT_BIN: "git",
        REAL_GH_BIN: "gh",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(JSON.parse(result.stdout).payloads[0].text);
    assert.equal(payload.status, "pr_opened");
    assert.equal(payload.prUrl, "https://github.com/jinwon-int/a2a-nexus/pull/1642");
    assert.equal(payload.claudeCalls, 2, "the retry is used — informed, not skipped");

    // The whole point: the retry was told the counts, which git never reports.
    const retryPrompt = readFileSync(retryPromptPath, "utf8");
    assert.match(retryPrompt, /Hunk header line counts do not match/);
    assert.match(retryPrompt, /declares 3 old \/ 3 new but the hunk body carries 5 old \/ 6 new/);
    assert.match(result.stderr, /hunk_header_mismatch=1/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// The bridge must never alter the model's bytes. This pins the CRITICAL regression
// found in review: `--- <content>` produced by deleting a line that starts with
// "-- " (SQL/Lua/Haskell comments) was mistaken for a file header, and an earlier
// design rewrote the header and broke a patch that git accepted verbatim.
test("SINGLE-SHOT: a valid diff whose body contains diff-like lines is applied verbatim", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-singleshot-verbatim-"));
  const { workSeed } = setupLocalFakeOrigin(tempDir);
  const fakeGitPath = join(tempDir, "fake-git.mjs");
  const fakeGhPath = join(tempDir, "fake-gh.mjs");
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  try {
    writeFakeGitStub(fakeGitPath);
    writeFakeGhStub(fakeGhPath);
    writeFileSync(join(workSeed, "hello.txt"), "SELECT 1;\n-- old comment\nSELECT 2;\n");
    execFileSync("git", ["-C", workSeed, "add", "-A"]);
    execFileSync("git", ["-C", workSeed, "commit", "-m", "sql seed"], { stdio: "ignore" });
    execFileSync("git", ["-C", workSeed, "push", "origin", "main"], { stdio: "ignore" });

    // Deleting `-- old comment` emits `--- old comment`, textually a file header.
    // The header below is CORRECT; real `git apply` accepts this verbatim.
    const validDiff = [
      "diff --git a/hello.txt b/hello.txt",
      "index 7c1077c..954c691 100644",
      "--- a/hello.txt",
      "+++ b/hello.txt",
      "@@ -1,3 +1,3 @@",
      " SELECT 1;",
      "--- old comment",
      "+-- new comment",
      " SELECT 2;",
    ].join("\n");
    writeDiffClaudeStub(fakeClaudePath, validDiff);

    const result = spawnSync(bridgePath, bridgeArgs(singleShotMessage()), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        A2A_CLAUDE_CODE_GIT_BIN: fakeGitPath,
        A2A_CLAUDE_CODE_GH_BIN: fakeGhPath,
        A2A_CLAUDE_CODE_PATCH_MODE: "single-shot",
        FAKE_GIT_SEED_PATH: workSeed,
        FAKE_GH_PR_URL: "https://github.com/jinwon-int/a2a-nexus/pull/1655",
        REAL_GIT_BIN: "git",
        REAL_GH_BIN: "gh",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(JSON.parse(result.stdout).payloads[0].text);
    assert.equal(payload.status, "pr_opened");
    assert.equal(payload.claudeCalls, 1);
    assert.doesNotMatch(result.stderr, /hunk_header_mismatch=/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// --- the diagnosis must never be confidently wrong ---------------------------
//
// The hint goes straight into the corrective prompt. A wrong number is worse than
// no number: it tells the model to "recount" a header that is already correct and
// points the retry away from the real failure. These cases were found by review —
// each is a diff real `git apply` ACCEPTS, or a header that is genuinely correct.

test("diagnoseHunkHeaderCounts stays silent on a blank line between file sections", () => {
  // The standard multi-file shape an LLM emits. git accepts it; counting the
  // separator as context inflated hunk 1 and flagged a correct header.
  const body = [
    "--- a/f1",
    "+++ b/f1",
    "@@ -1,1 +1,1 @@",
    "-a",
    "+A",
    "",
    "--- a/f2",
    "+++ b/f2",
    "@@ -1,1 +1,1 @@",
    "-b",
    "+B",
  ].join("\n");

  assert.deepEqual(diagnoseHunkHeaderCounts(body), []);
});

test("diagnoseHunkHeaderCounts stays silent on a blank line before a diff --git section", () => {
  const body = [
    "diff --git a/f1 b/f1",
    "--- a/f1",
    "+++ b/f1",
    "@@ -1,1 +1,1 @@",
    "-a",
    "+A",
    "",
    "diff --git a/f2 b/f2",
    "--- a/f2",
    "+++ b/f2",
    "@@ -1,1 +1,1 @@",
    "-b",
    "+B",
  ].join("\n");

  assert.deepEqual(diagnoseHunkHeaderCounts(body), []);
});

test("diagnoseHunkHeaderCounts stays silent when a body line is unclassifiable", () => {
  // A line with no valid prefix means the scan is no longer a count. Reporting
  // the partial tally would contradict a header that may well be correct.
  const body = [
    "--- a/a.txt",
    "+++ b/a.txt",
    "@@ -1,5 +1,5 @@",
    " one",
    "garbage with no diff prefix",
    "-two",
    "+TWO",
  ].join("\n");

  assert.deepEqual(diagnoseHunkHeaderCounts(body), []);
});

test("diagnoseHunkHeaderCounts still reports a real miscount in a multi-file diff", () => {
  const body = [
    "--- a/f1",
    "+++ b/f1",
    "@@ -1,1 +1,1 @@",
    "-a",
    "+A",
    "--- a/f2",
    "+++ b/f2",
    "@@ -1,9 +1,9 @@",
    " k",
    "-b",
    "+B",
  ].join("\n");

  const mismatches = diagnoseHunkHeaderCounts(body);

  assert.equal(mismatches.length, 1, "only the genuinely wrong hunk is reported");
  assert.equal(mismatches[0].file, "f2");
  assert.equal(mismatches[0].declaredOld, 9);
  assert.equal(mismatches[0].actualOld, 2);
});

test("diagnoseHunkHeaderCounts reports a miscount in a NON-final file of a multi-file diff", () => {
  // `bodyEnd` is the next `@@` anywhere in the input, so the last hunk of file N is
  // scanned across file N+1's header lines. Treating that boundary as lost evidence
  // silenced every file but the last — most of an ordinary multi-file diff.
  const body = [
    "diff --git a/f1 b/f1",
    "--- a/f1",
    "+++ b/f1",
    "@@ -1,9 +1,9 @@",
    " keep",
    "-a",
    "+A",
    "diff --git a/f2 b/f2",
    "--- a/f2",
    "+++ b/f2",
    "@@ -1,2 +1,2 @@",
    " keep",
    "-b",
    "+B",
  ].join("\n");

  const mismatches = diagnoseHunkHeaderCounts(body);

  assert.equal(mismatches.length, 1, "the first file's miscount must not be swallowed");
  assert.equal(mismatches[0].file, "f1");
  assert.equal(mismatches[0].actualOld, 2);
});

test("diagnoseHunkHeaderCounts decodes git's quoted-path escapes", () => {
  const mk = (name) => [
    `--- "a/${name}"`,
    `+++ "b/${name}"`,
    "@@ -1,9 +1,9 @@",
    " a",
    "-b",
    "+B",
  ].join("\n");

  // core.quotePath=true octal bytes -> UTF-8
  assert.equal(diagnoseHunkHeaderCounts(mk("\\355\\225\\234\\352\\270\\200.txt"))[0].file, "한글.txt");
  // C escapes
  assert.equal(diagnoseHunkHeaderCounts(mk('we\\"ird.txt'))[0].file, 'we"ird.txt');
  assert.equal(diagnoseHunkHeaderCounts(mk("we\\\\ird.txt"))[0].file, "we\\ird.txt");
  // core.quotePath=false still quotes for `"`, and the literal UTF-8 must survive
  assert.equal(diagnoseHunkHeaderCounts(mk('한글 \\"x\\".txt'))[0].file, '한글 "x".txt');
});

test("describeHunkHeaderMismatches names the file so the retry is not left counting hunks", () => {
  const body = [
    "--- a/docs/x.md",
    "+++ b/docs/x.md",
    "@@ -78,6 +78,44 @@",
    " c1",
    " c2",
    "+a1",
    "+a2",
  ].join("\n");

  const hint = describeHunkHeaderMismatches(body);

  assert.match(hint, /docs\/x\.md `@@ -78,6 \+78,44 @@` declares 6 old \/ 44 new/);
});

test("diagnoseHunkHeaderCounts handles CRLF bodies without inventing a mismatch", () => {
  const body = [
    "--- a/a.txt\r",
    "+++ b/a.txt\r",
    "@@ -1,3 +1,3 @@\r",
    " one\r",
    "-two\r",
    "+TWO\r",
    " three\r",
  ].join("\n");

  assert.deepEqual(diagnoseHunkHeaderCounts(body), []);
});

// --- the silence guard must not swallow real miscounts ----------------------
//
// Abandoning a hunk's diagnosis is right when the evidence is genuinely ambiguous
// and wrong otherwise: it hands the corrective retry nothing on a diff git just
// rejected, which is the blind retry #1642 exists to fix.

test("diagnoseHunkHeaderCounts still reports when the last body line is whitespace-only context", () => {
  // " " prefix + "   " content. A file separator is empty, never space-padded, so
  // this is not ambiguous and must count as ordinary context.
  const body = [
    "--- a/a.txt",
    "+++ b/a.txt",
    "@@ -1,9 +1,9 @@",
    " one",
    "-two",
    "+TWO",
    "    ",
  ].join("\n");

  const mismatches = diagnoseHunkHeaderCounts(body);

  assert.equal(mismatches.length, 1);
  assert.equal(mismatches[0].actualOld, 3);
});

test("diagnoseHunkHeaderCounts stays silent on a correct header with a trailing blank line", () => {
  // Extraction does not guarantee a body free of trailing formatting slop. Counting
  // a stray final blank inflates both sides by one and would hand the corrective
  // retry a confident wrong number for a header that is in fact correct.
  const body = [
    "--- a/a.txt",
    "+++ b/a.txt",
    "@@ -1,4 +1,4 @@",
    " one",
    "-two",
    "+TWO",
    " three",
    " four",
    "",
  ].join("\n");

  assert.deepEqual(diagnoseHunkHeaderCounts(body), []);
});

test("diagnoseHunkHeaderCounts counts a blank before the same file's next hunk", () => {
  // A separator by definition has a file section after it, so a blank followed by
  // another `@@` of the same file is an ordinary context line — not ambiguous.
  const body = [
    "--- a/a.txt",
    "+++ b/a.txt",
    "@@ -1,9 +1,9 @@",
    " one",
    "-two",
    "+TWO",
    "",
    "@@ -50,9 +50,9 @@",
    " x",
    "-y",
    "+Y",
  ].join("\n");

  const mismatches = diagnoseHunkHeaderCounts(body);

  assert.ok(mismatches.length > 0, "the blank must be counted, not treated as a separator");
  assert.equal(mismatches[0].actualOld, 3);
});

test("diagnoseHunkHeaderCounts unquotes a core.quotePath filename", () => {
  // git's default core.quotePath wraps non-ASCII paths in quotes with octal escapes.
  const body = [
    '--- "a/\\355\\225\\234\\352\\270\\200.txt"',
    '+++ "b/\\355\\225\\234\\352\\270\\200.txt"',
    "@@ -1,9 +1,9 @@",
    " a",
    "-b",
    "+B",
  ].join("\n");

  assert.equal(diagnoseHunkHeaderCounts(body)[0].file, "한글.txt");
});

test("diagnoseHunkHeaderCounts attributes a deletion hunk to the deleted file", () => {
  // `+++ /dev/null` names no file, so only the old side identifies it. Carrying the
  // previous section's name over would put a confidently wrong path in the hint.
  const body = [
    "--- a/f1",
    "+++ b/f1",
    "@@ -1,1 +1,1 @@",
    "-a",
    "+A",
    "--- a/f2",
    "+++ /dev/null",
    "@@ -1,5 +0,0 @@",
    "-b",
  ].join("\n");

  const mismatches = diagnoseHunkHeaderCounts(body);

  assert.equal(mismatches.length, 1);
  assert.equal(mismatches[0].file, "f2");
});

test("diagnoseHunkHeaderCounts attributes a creation hunk to the created file", () => {
  const body = [
    "--- /dev/null",
    "+++ b/n.txt",
    "@@ -0,0 +1,9 @@",
    "+a",
    "+b",
  ].join("\n");

  const mismatches = diagnoseHunkHeaderCounts(body);

  assert.equal(mismatches.length, 1);
  assert.equal(mismatches[0].file, "n.txt");
});

test("diagnoseHunkHeaderCounts does not let a '+++ ' body line rename later hunks", () => {
  const body = [
    "--- a/f1",
    "+++ b/f1",
    "@@ -1,1 +1,2 @@",
    " k",
    "+++ marker",
    "@@ -20,9 +20,9 @@",
    " z",
    "-y",
  ].join("\n");

  const mismatches = diagnoseHunkHeaderCounts(body);

  assert.ok(mismatches.length > 0, "the loop below is vacuous if nothing is reported");
  for (const m of mismatches) {
    assert.equal(m.file, "f1", "attribution must not follow a body line");
  }
});

test("diagnoseHunkHeaderCounts leaves --no-prefix paths intact", () => {
  // Only strip a//b/ when BOTH sides carry them, so a directory literally named
  // "b/" in a --no-prefix diff is not truncated to "uild/x.js".
  const body = [
    "--- b/build/x.js",
    "+++ b/build/x.js",
    "@@ -1,9 +1,9 @@",
    " k",
    "-y",
    "+Y",
  ].join("\n");

  assert.equal(diagnoseHunkHeaderCounts(body)[0].file, "b/build/x.js");
});

// --- shapes the differential matrix flagged --------------------------------

test("diagnoseHunkHeaderCounts finds a non-final file in plain diff -u output", () => {
  // No `diff --git` lines: sections are separated only by the ordered
  // `--- `/`+++ `/`@@ ` triple. The boundary must still end the previous hunk's
  // body cleanly rather than abandoning it, or every file but the last is lost.
  const body = [
    "--- a/f1.txt",
    "+++ b/f1.txt",
    "@@ -1,9 +1,9 @@",
    " keep",
    "-a",
    "+A",
    "--- a/f2.txt",
    "+++ b/f2.txt",
    "@@ -1,2 +1,2 @@",
    " keep",
    "-b",
    "+B",
  ].join("\n");

  const mismatches = diagnoseHunkHeaderCounts(body);

  assert.equal(mismatches.length, 1, "the first file's miscount must not be swallowed");
  assert.equal(mismatches[0].file, "f1.txt");
});

test("diagnoseHunkHeaderCounts: documented -U0 forged-triple limitation", () => {
  // Byte-for-byte `git diff -U0` output. With zero context a deleted "-- " line
  // and an added "++ " line sit directly before the next `@@`, forming a triple
  // that is textually a file header. The body truncates there and the hint is
  // wrong. This is the known cost of not silencing multi-file diffs (see the
  // comment in diagnoseHunkHeaderCounts); -U1 and wider are unaffected because
  // trailing context always separates the pair from the next `@@`.
  const body = [
    "diff --git a/q.sql b/q.sql",
    "index 3338770..0dd8c69 100644",
    "--- a/q.sql",
    "+++ b/q.sql",
    "@@ -5,2 +5 @@ line4",
    "-stale",
    "--- old sql comment",
    "+++ new sql comment",
    "@@ -25 +24 @@ line24",
    "-line25",
    "+CHANGED24",
  ].join("\n");

  const mismatches = diagnoseHunkHeaderCounts(body);

  // Pinned so a future change that alters this is a deliberate decision, not a
  // silent drift: the first hunk is mis-reported, the second is correct.
  assert.equal(mismatches.length, 1);
  assert.equal(mismatches[0].index, 0);
  assert.equal(mismatches[0].actualOld, 1, "body truncated at the forged triple");
});

test("diagnoseHunkHeaderCounts stays silent on unmodified diff -U0 without the forged shape", () => {
  const body = [
    "diff --git a/f.txt b/f.txt",
    "--- a/f.txt",
    "+++ b/f.txt",
    "@@ -5 +5 @@ line4",
    "-old",
    "+new",
    "@@ -25 +25 @@ line24",
    "-x",
    "+y",
  ].join("\n");

  assert.deepEqual(diagnoseHunkHeaderCounts(body), []);
});

// ── Runner context (#1855): the docker runner owns checkout/commit/push/PR ──

test("runner context: model JSON without GitHub evidence still succeeds (runner owns the PR)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-runnerctx-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const cwdCapturePath = join(tempDir, "claude-cwd.txt");
  try {
    writeStubClaude(fakeClaudePath, [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync(process.env.CAPTURE_CWD_PATH, process.cwd());",
      "const args = process.argv.slice(2);",
      "const prompt = args[args.indexOf('-p') + 1];",
      "if (!prompt.includes('inside the A2A docker runner')) throw new Error('runner-context preamble missing');",
      "if (!prompt.includes('do NOT clone')) throw new Error('no-clone instruction missing');",
      "if (/clone the target repo/.test(prompt)) throw new Error('termux clone instruction leaked into runner context');",
      "const result = { status: 'done', summary: '파일 편집 완료', filesChanged: ['README.md'], tests: [], risks: [] };",
      "console.log(JSON.stringify({ type: 'result', subtype: 'success', num_turns: 2, result: JSON.stringify(result) }));",
    ]);
    const result = spawnSync(bridgePath, bridgeArgs(patchMessage()), {
      encoding: "utf8",
      cwd: tempDir,
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        A2A_CLAUDE_PATCH_RUNNER_CONTEXT: "1",
        CAPTURE_CWD_PATH: cwdCapturePath,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    const payload = JSON.parse(envelope.payloads[0]?.text);
    assert.equal(payload.status, "done");
    assert.equal(payload.prUrl, undefined);
    assert.deepEqual(payload.filesChanged, ["README.md"]);
    // The model ran in the runner's checkout (cwd), not an isolated clone.
    assert.equal(readFileSync(cwdCapturePath, "utf8"), tempDir);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("runner context + fanout: missing model subagentReport is derived from session transcripts", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-runnerctx-fanout-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const configDir = join(tempDir, "claude-config");
  const transcriptDir = join(configDir, "projects", "p1");
  mkdirSync(transcriptDir, { recursive: true });
  try {
    writeStubClaude(fakeClaudePath, [
      "import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';",
      "const transcriptDir = process.env.CAPTURE_TRANSCRIPT_DIR;",
      "mkdirSync(transcriptDir, { recursive: true });",
      "appendFileSync(`${transcriptDir}/session.jsonl`, JSON.stringify({ message: { content: [",
      "  { type: 'tool_use', name: 'Task', input: { agent: 'a2a-explorer', description: 'read the README' } },",
      "  { type: 'tool_use', name: 'Task', input: { agent: 'a2a-verifier', description: 'check wording' } },",
      "] } }) + '\\n');",
      "const result = { status: 'done', summary: 'ok', filesChanged: ['README.md'], tests: [], risks: [] };",
      "console.log(JSON.stringify({ type: 'result', subtype: 'success', num_turns: 5, result: JSON.stringify(result) }));",
    ]);
    const result = spawnSync(bridgePath, bridgeArgs(patchMessage()), {
      encoding: "utf8",
      cwd: tempDir,
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        A2A_CLAUDE_PATCH_RUNNER_CONTEXT: "1",
        A2A_DOCKER_RUNNER_CLAUDE_CODE_FANOUT_ENABLED: "1",
        A2A_CLAUDE_CODE_PATCH_MODE: "fanout",
        A2A_CONTAINED_SUBAGENTS_ENABLED: "1",
        A2A_CONTAINED_SUBAGENTS_MAX: "3",
        A2A_CONTAINED_SUBAGENTS_ROLES: "explorer,implementer,verifier",
        CLAUDE_CONFIG_DIR: configDir,
        CAPTURE_TRANSCRIPT_DIR: transcriptDir,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /A2A_FANOUT_SUBAGENT_REPORT_SOURCE=session_transcript count=2/);
    const envelope = JSON.parse(result.stdout);
    const payload = JSON.parse(envelope.payloads[0]?.text);
    assert.equal(payload.subagentReport.count, 2);
    assert.deepEqual(payload.subagentReport.entries.map((e) => e.role), ["explorer", "verifier"]);
    assert.ok(payload.subagentReport.entries.every((e) => /^[A-Za-z0-9._:-]{1,128}$/.test(e.id)));
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("runner context + fanout: no Task events in transcripts yields the 0-subagent escape hatch, not a failure", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-runnerctx-zero-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const configDir = join(tempDir, "claude-config");
  const transcriptDir = join(configDir, "projects", "p1");
  mkdirSync(transcriptDir, { recursive: true });
  try {
    writeStubClaude(fakeClaudePath, [
      "import { appendFileSync } from 'node:fs';",
      "appendFileSync(`${process.env.CAPTURE_TRANSCRIPT_DIR}/session.jsonl`, JSON.stringify({ message: { content: [",
      "  { type: 'tool_use', name: 'Read', input: { path: 'README.md' } }",
      "] } }) + '\\n');",
      "const result = { status: 'done', summary: 'solo', filesChanged: ['README.md'], tests: [], risks: [] };",
      "console.log(JSON.stringify({ type: 'result', subtype: 'success', num_turns: 1, result: JSON.stringify(result) }));",
    ]);
    const result = spawnSync(bridgePath, bridgeArgs(patchMessage()), {
      encoding: "utf8",
      cwd: tempDir,
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        A2A_CLAUDE_PATCH_RUNNER_CONTEXT: "1",
        A2A_DOCKER_RUNNER_CLAUDE_CODE_FANOUT_ENABLED: "1",
        A2A_CLAUDE_CODE_PATCH_MODE: "fanout",
        A2A_CONTAINED_SUBAGENTS_ENABLED: "1",
        A2A_CONTAINED_SUBAGENTS_MAX: "3",
        A2A_CONTAINED_SUBAGENTS_ROLES: "explorer,implementer,verifier",
        CLAUDE_CONFIG_DIR: configDir,
        CAPTURE_TRANSCRIPT_DIR: transcriptDir,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    const payload = JSON.parse(envelope.payloads[0]?.text);
    assert.equal(payload.subagentReport.count, 0);
    assert.deepEqual(payload.subagentReport.entries, []);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("non-runner context keeps the Termux evidence contract unchanged", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-termux-contract-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  try {
    writeStubClaude(fakeClaudePath, [
      "const result = { status: 'done', summary: 'no url', tests: [], filesChanged: [], risks: [] };",
      "console.log(JSON.stringify({ type: 'result', subtype: 'success', result: JSON.stringify(result) }));",
    ]);
    const result = spawnSync(bridgePath, bridgeArgs(patchMessage()), {
      encoding: "utf8",
      env: { ...process.env, A2A_CLAUDE_CODE_BIN: fakeClaudePath },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /missing GitHub evidence/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// #2314: prompts too large for one argv string (MAX_ARG_STRLEN = 131072 bytes)
// ---------------------------------------------------------------------------

const MAX_ARG_STRLEN = 128 * 1024;

function bridgeArgsWithMessageFile(messageFile) {
  return bridgeArgs("__placeholder__").flatMap((arg, i, all) => {
    if (arg === "--message") return ["--message-file"];
    if (all[i - 1] === "--message") return [messageFile];
    return [arg];
  });
}

// Fake claude that takes its prompt from argv (`-p <prompt>`) or, when `-p` is
// followed by another flag, from stdin — the real CLI's two input modes.
function promptRecordingClaude(resultLines) {
  return [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "const args = process.argv.slice(2);",
    "const next = args[args.indexOf('-p') + 1];",
    "const fromArgv = next !== undefined && !next.startsWith('--');",
    "const prompt = fromArgv ? next : readFileSync(0, 'utf8');",
    "writeFileSync(process.env.CAPTURE_RECORD_PATH, JSON.stringify({",
    "  transport: fromArgv ? 'argv' : 'stdin',",
    "  promptBytes: Buffer.byteLength(prompt),",
    "  promptHasPadding: prompt.includes('PADDING-2314'),",
    "  promptHead: prompt.slice(0, 200),",
    "  argvMaxBytes: Math.max(...args.map((a) => Buffer.byteLength(a))),",
    "  argvTotalBytes: args.reduce((n, a) => n + Buffer.byteLength(a) + 1, 0),",
    "  hasPatchPreamble: prompt.includes('GitHub PATCH bridge'),",
    "}));",
    ...resultLines,
  ];
}

test("claudePromptTransport keeps argv for normal prompts and switches to stdin above the margin", () => {
  assert.ok(CLAUDE_ARGV_PROMPT_MAX_BYTES < MAX_ARG_STRLEN - 16 * 1024, "margin leaves room for wrapper text");
  const small = claudePromptTransport("hello");
  assert.deepEqual(small.promptArgs, ["-p", "hello"]);
  assert.equal(small.input, undefined);
  assert.equal(small.transport, "argv");

  const atLimit = "a".repeat(CLAUDE_ARGV_PROMPT_MAX_BYTES);
  assert.equal(claudePromptTransport(atLimit).transport, "argv");

  // Multi-byte text is measured in UTF-8 bytes, not UTF-16 code units.
  const multiByte = "가".repeat(Math.ceil(CLAUDE_ARGV_PROMPT_MAX_BYTES / 3) + 1);
  assert.ok(multiByte.length < CLAUDE_ARGV_PROMPT_MAX_BYTES);
  const viaStdin = claudePromptTransport(multiByte);
  assert.deepEqual(viaStdin.promptArgs, ["-p"]);
  assert.equal(viaStdin.input, multiByte);
  assert.equal(viaStdin.transport, "stdin");
});

test("--message-file: a >128 KiB PATCH assignment reaches claude on stdin, never in argv", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-2314-patch-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const recordPath = join(tempDir, "record.json");
  const messageFile = join(tempDir, "assignment.md");
  try {
    writeFileSync(messageFile, `${patchMessage()}\n\nPADDING-2314 ${"x".repeat(200 * 1024)}`);
    writeStubClaude(fakeClaudePath, promptRecordingClaude([
      "const result = { status: 'pr_opened', summary: 'ok', prUrl: 'https://github.com/jinwon-int/example/pull/7', tests: [], filesChanged: ['a'], risks: [] };",
      "console.log(JSON.stringify({ type: 'result', subtype: 'success', num_turns: 2, result: JSON.stringify(result) }));",
    ]));
    const result = spawnSync(bridgePath, bridgeArgsWithMessageFile(messageFile), {
      encoding: "utf8",
      env: { ...process.env, A2A_CLAUDE_MODEL: "", A2A_CLAUDE_EFFORT: "", A2A_CLAUDE_CODE_BIN: fakeClaudePath, CAPTURE_RECORD_PATH: recordPath },
    });

    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(JSON.parse(result.stdout).payloads[0]?.text);
    assert.equal(payload.status, "pr_opened");
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.equal(record.transport, "stdin");
    assert.ok(record.promptHasPadding, "the full assignment reached claude");
    assert.ok(record.hasPatchPreamble, "patch hardening preamble still wraps the assignment");
    assert.ok(record.promptBytes > MAX_ARG_STRLEN);
    assert.ok(record.argvMaxBytes < 8 * 1024, `largest argv element ${record.argvMaxBytes}B`);
    assert.ok(record.argvTotalBytes < MAX_ARG_STRLEN);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("--message-file: a >128 KiB ANALYSIS assignment reaches claude on stdin; small files keep argv", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-2314-analysis-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const recordPath = join(tempDir, "record.json");
  const messageFile = join(tempDir, "assignment.md");
  try {
    writeStubClaude(fakeClaudePath, promptRecordingClaude([
      "const analysis = { status: 'done', summary: 'ok', findings: [], risks: [], recommendations: [], evidenceRefs: ['embedded:2314'] };",
      "console.log(JSON.stringify({ type: 'result', subtype: 'success', result: JSON.stringify(analysis) }));",
    ]));
    const env = { ...process.env, A2A_CLAUDE_MODEL: "", A2A_CLAUDE_EFFORT: "", A2A_CLAUDE_CODE_BIN: fakeClaudePath, CAPTURE_RECORD_PATH: recordPath };

    writeFileSync(messageFile, `${analysisMessage()}\nPADDING-2314 ${"y".repeat(200 * 1024)}`);
    const large = spawnSync(bridgePath, bridgeArgsWithMessageFile(messageFile), { encoding: "utf8", env });
    assert.equal(large.status, 0, large.stderr);
    assert.equal(JSON.parse(JSON.parse(large.stdout).payloads[0]?.text).status, "done");
    const largeRecord = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.equal(largeRecord.transport, "stdin");
    assert.ok(largeRecord.promptHasPadding);
    assert.ok(largeRecord.argvMaxBytes < 8 * 1024, `largest argv element ${largeRecord.argvMaxBytes}B`);

    writeFileSync(messageFile, analysisMessage());
    const small = spawnSync(bridgePath, bridgeArgsWithMessageFile(messageFile), { encoding: "utf8", env });
    assert.equal(small.status, 0, small.stderr);
    const smallRecord = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.equal(smallRecord.transport, "argv");
    assert.match(smallRecord.promptHead, /Claude Code CLI-backed A2A analysis bridge/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("--message-file is exclusive with --message and rejects unreadable or non-UTF-8 files without echoing them", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-2314-reject-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const calledPath = join(tempDir, "called");
  try {
    writeStubClaude(fakeClaudePath, ["import { writeFileSync } from 'node:fs';", "writeFileSync(process.env.CALLED_PATH, '1');"]);
    const env = { ...process.env, A2A_CLAUDE_CODE_BIN: fakeClaudePath, CALLED_PATH: calledPath };
    const goodFile = join(tempDir, "ok.md");
    writeFileSync(goodFile, analysisMessage());

    const both = spawnSync(bridgePath, [...bridgeArgs(analysisMessage()), "--message-file", goodFile], { encoding: "utf8", env });
    assert.equal(both.status, 1);
    assert.match(both.stderr, /mutually exclusive/);

    const missing = spawnSync(bridgePath, bridgeArgsWithMessageFile(join(tempDir, "absent.md")), { encoding: "utf8", env });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /cannot read --message-file \(ENOENT\)/);

    const badFile = join(tempDir, "bad.md");
    writeFileSync(badFile, Buffer.concat([Buffer.from("SECRET-BODY-2314 "), Buffer.from([0xff, 0xfe, 0xfd])]));
    const bad = spawnSync(bridgePath, bridgeArgsWithMessageFile(badFile), { encoding: "utf8", env });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /not valid UTF-8/);
    assert.doesNotMatch(bad.stderr, /SECRET-BODY-2314/);

    const emptyFile = join(tempDir, "empty.md");
    writeFileSync(emptyFile, "");
    const empty = spawnSync(bridgePath, bridgeArgsWithMessageFile(emptyFile), { encoding: "utf8", env });
    assert.equal(empty.status, 1);
    assert.match(empty.stderr, /missing --message/);

    assert.equal(existsSync(calledPath), false, "claude must not run on rejected input");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("#2373 option 2: CLAUDE_CODE_OAUTH_TOKEN reaches the isolated Claude child and nothing else leaks with it", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-analysis-oauth-env-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const capturePath = join(tempDir, "claude-env.json");
  try {
    writeStubClaude(fakeClaudePath, [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync(process.env.CAPTURE_ENV_PATH, JSON.stringify({ token: process.env.CLAUDE_CODE_OAUTH_TOKEN || '', leaked: process.env.A2A_TEST_NOT_ALLOWLISTED || '' }));",
      "const analysis = { status: 'done', summary: 'oauth env passthrough', findings: [], risks: [], recommendations: [], evidenceRefs: [] };",
      "console.log(JSON.stringify({ type: 'result', subtype: 'success', result: JSON.stringify(analysis) }));",
    ]);
    const result = spawnSync(bridgePath, bridgeArgs(analysisMessage()), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-TEST-ONLY-passthrough",
        A2A_TEST_NOT_ALLOWLISTED: "must-not-reach-claude",
        CAPTURE_ENV_PATH: capturePath,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const captured = JSON.parse(readFileSync(capturePath, "utf8"));
    assert.equal(captured.token, "sk-ant-oat01-TEST-ONLY-passthrough");
    assert.equal(captured.leaked, "", "non-allowlisted env must still be dropped");
    assert.equal(`${result.stdout}${result.stderr}`.includes("TEST-ONLY-passthrough"), false, "the bridge must never print the token");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("a2a-nexus#2395: runner-set proxy env reaches the isolated Claude child; other env still does not", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-egress-env-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  const capturePath = join(tempDir, "claude-env.json");
  const keys = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy"];
  try {
    writeStubClaude(fakeClaudePath, [
      "import { writeFileSync } from 'node:fs';",
      `const keys = ${JSON.stringify(keys)};`,
      "writeFileSync(process.env.CAPTURE_ENV_PATH, JSON.stringify({ proxy: Object.fromEntries(keys.map((k) => [k, process.env[k] ?? null])), leaked: process.env.A2A_TEST_NOT_ALLOWLISTED || '' }));",
      "const analysis = { status: 'done', summary: 'egress env passthrough', findings: [], risks: [], recommendations: [], evidenceRefs: [] };",
      "console.log(JSON.stringify({ type: 'result', subtype: 'success', result: JSON.stringify(analysis) }));",
    ]);
    const proxyUrl = "http://run-1:TEST-ONLY-egress-token-0123456789abcdef@a2a-egress-proxy:3128";
    const result = spawnSync(bridgePath, bridgeArgs(analysisMessage()), {
      encoding: "utf8",
      env: {
        ...process.env,
        A2A_CLAUDE_CODE_BIN: fakeClaudePath,
        HTTPS_PROXY: proxyUrl,
        HTTP_PROXY: proxyUrl,
        https_proxy: proxyUrl,
        http_proxy: proxyUrl,
        NO_PROXY: "",
        no_proxy: "",
        A2A_TEST_NOT_ALLOWLISTED: "must-not-reach-claude",
        CAPTURE_ENV_PATH: capturePath,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const captured = JSON.parse(readFileSync(capturePath, "utf8"));
    assert.deepEqual(captured.proxy, { HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, NO_PROXY: "", https_proxy: proxyUrl, http_proxy: proxyUrl, no_proxy: "" });
    assert.equal(captured.leaked, "", "non-allowlisted env must still be dropped");
    assert.equal(`${result.stdout}${result.stderr}`.includes("TEST-ONLY-egress-token"), false, "the bridge must never print the proxy credential");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("a2a-nexus#2395: the bridge carries the egress-proxy-env capability marker the claude-code runner profile greps for", () => {
  const source = readFileSync(bridgePath, "utf8");
  assert.ok(source.includes("// a2a-bridge-capability: egress-proxy-env\n"));
  const profile = readFileSync(new URL("../../docker-runner/profiles/claude-code.sh", import.meta.url), "utf8");
  assert.ok(profile.includes("grep -Fq 'a2a-bridge-capability: egress-proxy-env' \"$A2A_CLAUDE_PATCH_BRIDGE\""));
  assert.ok(profile.includes("error=claude_egress_proxy_bridge_unsupported"));
});

test("#2373 option 2: the bridge carries the oauth-token-env capability marker the claude-code runner profile greps for", () => {
  const source = readFileSync(bridgePath, "utf8");
  assert.ok(source.includes("// a2a-bridge-capability: oauth-token-env\n"));
  const profile = readFileSync(new URL("../../docker-runner/profiles/claude-code.sh", import.meta.url), "utf8");
  assert.ok(profile.includes("grep -Fq 'a2a-bridge-capability: oauth-token-env' \"$A2A_CLAUDE_PATCH_BRIDGE\""));
});

test("the bridge carries the message-file capability marker the claude-code runner profile greps for", () => {
  const source = readFileSync(bridgePath, "utf8");
  assert.ok(source.includes("// a2a-bridge-capability: message-file\n"));
  const profile = readFileSync(new URL("../../docker-runner/profiles/claude-code.sh", import.meta.url), "utf8");
  assert.ok(profile.includes("grep -Fq 'a2a-bridge-capability: message-file' \"$A2A_CLAUDE_PATCH_BRIDGE\""));
});

// #2528 B8 audit: the transcript fallback cut the subagent description with
// a UTF-16 slice under a byte-named limit, so multi-byte text could exceed
// maxOutputBytes (which the validated path enforces in bytes) and a cut
// between a surrogate pair left a lone surrogate.
test("transcript subagent fallback caps output in UTF-8 bytes on a character boundary (#2528)", () => {
  const configDir = mkdtempSync(join(tmpdir(), "claude-fallback-utf8-"));
  try {
    const projects = join(configDir, "projects", "p");
    mkdirSync(projects, { recursive: true });
    const description = `조사 ${"가".repeat(20)} 😀😀`;
    const line = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Task", input: { subagent_type: "a2a-explorer", description } }] } });
    writeFileSync(join(projects, "s.jsonl"), `${line}\n`);
    const options = { maxSubagents: 4, allowedRoles: new Set(["explorer", "implementer", "verifier"]), maxOutputBytes: 10 };
    const report = __test.extractSubagentReportFromSessionTranscripts({ CLAUDE_CONFIG_DIR: configDir }, 0, options);
    assert.equal(report.count, 1);
    const output = report.entries[0].output;
    assert.ok(Buffer.byteLength(output, "utf8") <= 10, `output is ${Buffer.byteLength(output, "utf8")} bytes`);
    assert.ok(!output.includes("\uFFFD") && !/[\uD800-\uDBFF]$/.test(output));
    assert.equal(output, "조사 가"); // 3 + 3 + 1 + 3 = 10 bytes
    // A cut inside a 4-byte character backs off to the boundary.
    writeFileSync(join(projects, "s.jsonl"), `${JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Task", input: { subagent_type: "a2a-explorer", description: "ab😀c" } }] } })}\n`);
    assert.equal(__test.extractSubagentReportFromSessionTranscripts({ CLAUDE_CONFIG_DIR: configDir }, 0, { ...options, maxOutputBytes: 5 }).entries[0].output, "ab");
    // No finite cap keeps the whole description, as before (#2532 review).
    const { maxOutputBytes: _ignored, ...uncapped } = options;
    assert.equal(__test.extractSubagentReportFromSessionTranscripts({ CLAUDE_CONFIG_DIR: configDir }, 0, uncapped).entries[0].output, "ab😀c");
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

// #2533: tool failure text is cut to a UTF-16 budget; the cut must not leave
// a lone surrogate (it becomes U+FFFD in the published error).
test("#2533 patch-bridge failure excerpts never split a surrogate pair at the cut", () => {
  const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  assert.equal(typeof __test.toolError, "function", "toolError is exposed for tests");
  // safeText keeps leading text; index 3999 is the high half of the emoji.
  const stderr = `${"e".repeat(3999)}😀tail`;
  const error = __test.toolError("git", "apply", { status: 1, signal: null, stderr, stdout: "" });
  const detail = error.message.slice(error.message.indexOf(": ") + 2);
  assert.ok(detail.length <= 4000);
  assert.equal(detail, "e".repeat(3999), "backs off exactly the split pair");
  assert.equal(LONE_SURROGATE.test(error.message), false);

  assert.equal(typeof __test.childOutputExcerpt, "function", "childOutputExcerpt is exposed for tests");
  const excerpt = __test.childOutputExcerpt({ stderr: `${"s".repeat(9)}😀z`, stdout: `${"o".repeat(9)}😀z` }, 10);
  assert.equal(excerpt, `stderr: ${"s".repeat(9)}\nstdout: ${"o".repeat(9)}`);
  assert.equal(LONE_SURROGATE.test(excerpt), false);
});

// #2533 review items 4/6: firstSentence never splits a pair at max - 1, and a
// non-finite or < 1 max falls back to the 240 default instead of an empty or
// uncut summary.
test("#2533 patch-bridge firstSentence is surrogate-safe and guards its max", () => {
  const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const first = __test.firstSentence;
  assert.equal(typeof first, "function", "firstSentence is exposed for tests");
  const text = `${"a".repeat(238)}😀${"b".repeat(100)}`; // index 238 = high half, cut at 239
  assert.equal(first(text), `${"a".repeat(238)}…`);
  assert.equal(LONE_SURROGATE.test(first(text)), false);
  const long = "w ".repeat(300).trim();
  const byDefault = first(long);
  assert.equal(byDefault.length, 240);
  for (const max of [Number.NaN, Number.POSITIVE_INFINITY, 0, -5, 0.5, "abc"]) {
    assert.equal(first(long, max), byDefault, `max ${String(max)} uses the default`);
  }
  assert.equal(first("short text", Number.NaN), "short text");
  assert.equal(first(long, 10), "w w w w w…");
});

test("#2533 checkDiff/applyDiff error text never splits a surrogate pair", async () => {
  const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  assert.equal(typeof __test.checkDiff, "function", "checkDiff is exposed for tests");
  assert.equal(typeof __test.applyDiff, "function", "applyDiff is exposed for tests");
  const dir = mkdtempSync(join(tmpdir(), "claude-patch-utf16-git-"));
  try {
    const fakeGit = join(dir, "fake-git.mjs");
    writeFileSync(fakeGit, [
      "#!/usr/bin/env node",
      // index 3999 is the high half of the emoji
      `process.stderr.write(${JSON.stringify(`${"g".repeat(3999)}😀tail`)});`,
      "process.exitCode = 1;",
      "",
    ].join("\n"));
    chmodSync(fakeGit, 0o755);
    const env = { PATH: process.env.PATH, A2A_CLAUDE_CODE_GIT_BIN: fakeGit };
    for (const run of [__test.checkDiff, __test.applyDiff]) {
      const res = await run(dir, join(dir, "x.diff"), env);
      assert.equal(res.ok, false);
      assert.equal(res.error, "g".repeat(3999), "backs off exactly the split pair");
      assert.equal(LONE_SURROGATE.test(res.error), false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// #2518: patch-lane usage telemetry. The bridge sums the usage/cost of every
// Claude CLI envelope of the run and writes it as artifacts/execution-
// telemetry.json (runner boundary, absent here) plus one
// `a2a_execution_telemetry=` stderr line, on success and failure alike.
// ---------------------------------------------------------------------------
const PATCH_USAGE = { input_tokens: 40, output_tokens: 3_000, cache_read_input_tokens: 200_000, cache_creation_input_tokens: 9_000 };

function telemetryLine(stderr) {
  const lines = stderr.split("\n").filter((line) => line.startsWith("a2a_execution_telemetry="));
  return lines.length > 0 ? JSON.parse(lines.at(-1).slice("a2a_execution_telemetry=".length)) : undefined;
}

test("#2518 PATCH success reports the envelope usage and cost on the telemetry line", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-usage-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  try {
    writeStubClaude(fakeClaudePath, [
      "const result = { status: 'pr_opened', summary: 'done', prUrl: 'https://github.com/jinwon-int/example/pull/9', filesChanged: ['src/x.mjs'], tests: [], risks: [] };",
      `console.log(JSON.stringify({ type: 'result', subtype: 'success', num_turns: 12, duration_ms: 90000, total_cost_usd: 1.25, usage: ${JSON.stringify(PATCH_USAGE)}, result: JSON.stringify(result) }));`,
    ]);
    const result = spawnSync(bridgePath, bridgeArgs(patchMessage()), {
      encoding: "utf8",
      env: { ...process.env, A2A_CLAUDE_CODE_BIN: fakeClaudePath },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(telemetryLine(result.stderr), {
      schemaVersion: "a2a.analysis-execution-telemetry.v1",
      source: "claude_cli_envelope",
      elapsedMs: 90000,
      modelRequests: 12,
      inputTokens: 40,
      outputTokens: 3_000,
      cacheReadInputTokens: 200_000,
      cacheCreationInputTokens: 9_000,
      costUsd: 1.25,
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("#2518 PATCH max-turn failure (budget_limited) still reports the spent usage", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-usage-max-turns-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  try {
    writeStubClaude(fakeClaudePath, [
      `console.log(JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 80, total_cost_usd: 4.5, usage: ${JSON.stringify(PATCH_USAGE)}, result: 'stopped' }));`,
      "process.exitCode = 1;",
    ]);
    const result = spawnSync(bridgePath, bridgeArgs(patchMessage()), {
      encoding: "utf8",
      env: { ...process.env, A2A_CLAUDE_CODE_BIN: fakeClaudePath },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /terminal_reason=max_turns/);
    const telemetry = telemetryLine(result.stderr);
    assert.equal(telemetry.costUsd, 4.5);
    assert.equal(telemetry.modelRequests, 80);
    assert.equal(telemetry.outputTokens, 3_000);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("#2518 PATCH failure without a parseable envelope reports no telemetry line", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-usage-none-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  try {
    writeStubClaude(fakeClaudePath, ["console.error('boom');", "process.exitCode = 2;"]);
    const result = spawnSync(bridgePath, bridgeArgs(patchMessage()), {
      encoding: "utf8",
      env: { ...process.env, A2A_CLAUDE_CODE_BIN: fakeClaudePath },
    });
    assert.notEqual(result.status, 0);
    assert.equal(telemetryLine(result.stderr), undefined);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("#2518 ANALYSIS intent on the patch bridge returns executionTelemetry in the response", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "claude-patch-usage-analysis-"));
  const fakeClaudePath = join(tempDir, "fake-claude.mjs");
  try {
    writeStubClaude(fakeClaudePath, [
      "const analysis = { status: 'done', summary: 's', findings: ['f'], risks: [], recommendations: [], evidenceRefs: ['embedded:x'] };",
      `console.log(JSON.stringify({ type: 'result', subtype: 'success', num_turns: 2, total_cost_usd: 0.05, usage: ${JSON.stringify(PATCH_USAGE)}, result: JSON.stringify(analysis) }));`,
    ]);
    const result = spawnSync(bridgePath, bridgeArgs(analysisMessage()), {
      encoding: "utf8",
      env: { ...process.env, A2A_CLAUDE_MODEL: "", A2A_CLAUDE_EFFORT: "", A2A_CLAUDE_CODE_BIN: fakeClaudePath },
    });
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(JSON.parse(result.stdout).payloads[0].text);
    assert.equal(payload.executionTelemetry.source, "claude_cli_envelope");
    assert.equal(payload.executionTelemetry.costUsd, 0.05);
    assert.equal(payload.executionTelemetry.inputTokens, 40);
    assert.deepEqual(telemetryLine(result.stderr), payload.executionTelemetry);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

function writeUsageRetryClaudeStub(path, firstDiff, secondDiff, callCountPath, secondCost) {
  const script = [
    "#!/usr/bin/env node",
    "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
    `const countPath = ${JSON.stringify(callCountPath)};`,
    "const count = (existsSync(countPath) ? Number(readFileSync(countPath, 'utf8')) : 0) + 1;",
    "writeFileSync(countPath, String(count));",
    `const diff = count === 1 ? ${JSON.stringify(firstDiff)} : ${JSON.stringify(secondDiff)};`,
    "const usage = count === 1 ? { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 } : { input_tokens: 5, output_tokens: 60, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 };",
    `const cost = count === 1 ? 0.2 : ${JSON.stringify(secondCost)};`,
    "const envelope = { type: 'result', subtype: 'success', num_turns: 1, usage, result: '```diff\\n' + diff + '\\n```' };",
    "if (cost !== null) envelope.total_cost_usd = cost;",
    "process.stdout.write(JSON.stringify(envelope));",
    "",
  ].join("\n");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}

for (const [label, secondCost, expectedCost] of [["both priced", 0.1, 0.30000000000000004], ["one unpriced", null, undefined]]) {
  test(`#2518 SINGLE-SHOT corrective retry sums both invocations (${label})`, () => {
    const tempDir = mkdtempSync(join(tmpdir(), "claude-singleshot-usage-"));
    const { workSeed } = setupLocalFakeOrigin(tempDir);
    const fakeGitPath = join(tempDir, "fake-git.mjs");
    const fakeGhPath = join(tempDir, "fake-gh.mjs");
    const fakeClaudePath = join(tempDir, "fake-claude.mjs");
    const callCountPath = join(tempDir, "call-count.txt");
    try {
      writeFakeGitStub(fakeGitPath);
      writeFakeGhStub(fakeGhPath);
      const firstDiff = ["diff --git a/no-such-file.txt b/no-such-file.txt", "index 0000000..ce01362 100644", "--- a/no-such-file.txt", "+++ b/no-such-file.txt", "@@ -0,0 +1 @@", "+leaked"].join("\n");
      const secondDiff = ["diff --git a/hello.txt b/hello.txt", "index ce01362..6b0f5f6 100644", "--- a/hello.txt", "+++ b/hello.txt", "@@ -1 +1 @@", "-hello world", "+hello world (corrected on retry)"].join("\n");
      writeUsageRetryClaudeStub(fakeClaudePath, firstDiff, secondDiff, callCountPath, secondCost);
      const result = spawnSync(bridgePath, bridgeArgs(singleShotMessage()), {
        encoding: "utf8",
        env: {
          ...process.env,
          A2A_CLAUDE_CODE_BIN: fakeClaudePath,
          A2A_CLAUDE_CODE_GIT_BIN: fakeGitPath,
          A2A_CLAUDE_CODE_GH_BIN: fakeGhPath,
          A2A_CLAUDE_CODE_PATCH_MODE: "single-shot",
          FAKE_GIT_SEED_PATH: workSeed,
          FAKE_GH_PR_URL: "https://github.com/jinwon-int/a2a-nexus/pull/1021",
          REAL_GIT_BIN: "git",
          REAL_GH_BIN: "gh",
        },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(callCountPath, "utf8"), "2");
      const telemetry = telemetryLine(result.stderr);
      assert.equal(telemetry.modelRequests, 2);
      assert.equal(telemetry.inputTokens, 15);
      assert.equal(telemetry.outputTokens, 160);
      assert.equal(telemetry.cacheReadInputTokens, 1500);
      assert.equal(telemetry.cacheCreationInputTokens, 50);
      assert.equal(telemetry.costUsd, expectedCost, "cost is known only when every invocation priced its run");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
}

test("patch bridge analysis mode keeps object list items and reports contractViolations (#2617)", () => {
  const pickLists = (value) => Object.fromEntries(["findings", "risks", "recommendations", "evidenceRefs", "contractViolations"].map((key) => [key, value[key]]));
  const result = __test.normalizeAnalysisResponse({ status: "done", summary: "s", ...{
    findings: ["plain finding", { id: "F1", claim: "carrier drift", severity: "high" }],
    risks: [{ risk: "lost evidence", likelihood: "low" }],
    recommendations: ["  keep strings as they are  "],
    evidenceRefs: ["docs/a.md:1", 42],
    contractViolations: ["findings[7]: object"],
  } });
  assert.deepEqual(pickLists(result), {
    findings: ["plain finding", '{"id":"F1","claim":"carrier drift","severity":"high"}'],
    risks: ['{"risk":"lost evidence","likelihood":"low"}'],
    recommendations: ["keep strings as they are"],
    evidenceRefs: ["docs/a.md:1", "42"],
    contractViolations: ["findings[1]: object", "risks[0]: object", "evidenceRefs[1]: number"],
  });
  assert.equal(result.status, "done");
});
