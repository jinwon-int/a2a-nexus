import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { __test } from "./piri-a2a-analysis-bridge.mjs";
import { ENV_WARNING_LINE_RE, __resetEnvWarningsForTest } from "./lib/analysis-source-bundle.mjs";

const BRIDGE = resolve(import.meta.dirname, "piri-a2a-analysis-bridge.mjs");

function makeConfigDir(dir) {
	const configDir = join(dir, "cfg");
	mkdirSync(join(configDir, "agent"), { recursive: true });
	writeFileSync(join(configDir, "agent", "auth.json"), "{}\n", { mode: 0o600 });
	return configDir;
}

function makeFakeDocker(dir, behavior) {
	const bin = join(dir, "fake-docker.mjs");
	writeFileSync(bin, `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
const behavior = ${JSON.stringify(behavior)};
if (behavior.argsFile) writeFileSync(behavior.argsFile, JSON.stringify(process.argv.slice(2)));
const workMount = process.argv.slice(2).find((arg) => arg.endsWith(":/work"));
if (workMount && Array.isArray(behavior.progressLines)) {
  const workDir = workMount.slice(0, -":/work".length);
  mkdirSync(workDir + "/artifacts", { recursive: true });
  writeFileSync(workDir + "/artifacts/piri-progress.jsonl", behavior.progressLines.join("\\n") + "\\n");
}
if (behavior.stdout) process.stdout.write(behavior.stdout);
if (behavior.stderr) process.stderr.write(behavior.stderr);
process.exit(behavior.exitCode ?? 0);
`);
	chmodSync(bin, 0o755);
	return bin;
}

function runBridge(args, env) {
	return spawnSync(process.execPath, [BRIDGE, ...args], {
		env: { ...process.env, ...env },
		encoding: "utf8",
		timeout: 20000,
	});
}

function sampleMessage(payload) {
	return `Task message:\nAnalyze the thing\n\nPayload JSON:\n${JSON.stringify(payload, null, 2)}`;
}

test("extractPayload parses the Payload JSON section", () => {
	const payload = __test.extractPayload(sampleMessage({ repo: "jinwon-int/a2a-nexus", issue: "#1745" }));
	assert.equal(payload.repo, "jinwon-int/a2a-nexus");
	assert.equal(payload.issue, "#1745");
	assert.deepEqual(__test.extractPayload("no payload here"), {});
});

test("payloadFromStructuredEnv prefers the full payload file (excerpt-mode dispatch)", () => {
	const dir = mkdtempSync(join(tmpdir(), "piri-payload-file-"));
	try {
		const file = join(dir, "payload.json");
		writeFileSync(file, JSON.stringify({ repo: "jinwon-int/a2a-nexus", paths: ["a.ts"] }));
		const payload = __test.payloadFromStructuredEnv({ A2A_ANALYSIS_PAYLOAD_FILE: file });
		assert.equal(payload.repo, "jinwon-int/a2a-nexus");
		assert.equal(__test.payloadFromStructuredEnv({}), undefined);
		assert.throws(() => __test.payloadFromStructuredEnv({ A2A_ANALYSIS_PAYLOAD_FILE: join(dir, "missing.json") }), /does not exist/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("collectSourceBundle inlines #1880 contentRef detach files from the payload dir (#1891)", () => {
	const dir = mkdtempSync(join(tmpdir(), "piri-contentref-"));
	try {
		const splitDir = join(dir, "payload-files");
		mkdirSync(splitDir, { recursive: true });
		writeFileSync(join(splitDir, "000-case-a.ts"), "const detached = 1;\n");
		writeFileSync(join(splitDir, "001-case-b.ts"), "const detachedB = 2;\n");
		const payloadFile = join(dir, "payload.json");
		writeFileSync(payloadFile, JSON.stringify({ repo: "embedded" }));
		const payload = {
			sourceBundle: {
				files: [
					{ path: "cases/a.ts", contentRef: { path: join(splitDir, "000-case-a.ts"), bytes: 19, field: "content" } },
					{ path: "cases/b.ts", contentRef: { path: join(splitDir, "001-case-b.ts"), bytes: 20, field: "content" } },
				],
			},
		};
		const bundle = __test.collectSourceBundle(payload, { A2A_ANALYSIS_PAYLOAD_FILE: payloadFile });
		assert.equal(bundle.files.length, 2);
		assert.equal(bundle.files[0].repo, "embedded");
		assert.equal(bundle.files[0].path, "cases/a.ts");
		assert.equal(bundle.files[0].content, "const detached = 1;\n");
		assert.equal(bundle.files[1].content, "const detachedB = 2;\n");
		assert.deepEqual(bundle.warnings, []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("collectSourceBundle never emits U+FFFD when a detached file exceeds the byte cap (#2005)", () => {
	const dir = mkdtempSync(join(tmpdir(), "piri-contentref-utf8-"));
	try {
		const splitDir = join(dir, "payload-files");
		mkdirSync(splitDir, { recursive: true });
		// '돼' is 3 bytes (EB 8F BC). Build content whose byte cap lands inside it.
		const prefix = "걸어가도 "; // 13 bytes
		const content = `${prefix}돼요. 나머지 내용`;
		const cap = Buffer.byteLength(prefix, "utf8") + 1; // 14 — mid-character
		writeFileSync(join(splitDir, "000-bundle.json"), content, "utf8");
		const payloadFile = join(dir, "payload.json");
		writeFileSync(payloadFile, JSON.stringify({ repo: "embedded" }));
		const payload = {
			sourceBundle: {
				files: [
					{ path: "bundle.json", contentRef: { path: join(splitDir, "000-bundle.json"), bytes: Buffer.byteLength(content, "utf8"), field: "content" } },
				],
			},
		};
		const bundle = __test.collectSourceBundle(payload, {
			A2A_ANALYSIS_PAYLOAD_FILE: payloadFile,
			A2A_PIRI_ANALYSIS_MAX_FILE_BYTES: String(cap),
		});
		assert.equal(bundle.files.length, 1);
		assert.equal(bundle.files[0].truncated, true);
		assert.ok(!bundle.files[0].content.includes("\uFFFD"), "cut must not produce replacement characters");
		assert.equal(bundle.files[0].content, prefix);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("collectSourceBundle refuses contentRef paths outside the payload dir (#1891 fail-closed)", () => {
	const dir = mkdtempSync(join(tmpdir(), "piri-contentref-outside-"));
	try {
		const outside = join(dir, "outside.txt");
		writeFileSync(outside, "secret");
		const payloadDir = join(dir, "bridge");
		mkdirSync(payloadDir, { recursive: true });
		const payloadFile = join(payloadDir, "payload.json");
		writeFileSync(payloadFile, "{}");
		const payload = {
			sourceBundle: { files: [{ path: "x.ts", contentRef: { path: outside, bytes: 6, field: "content" } }] },
		};
		assert.throws(
			() => __test.collectSourceBundle(payload, { A2A_ANALYSIS_PAYLOAD_FILE: payloadFile }),
			/escapes the payload directory/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("collectSourceBundle fails fast when a contentRef file is missing (#1891)", () => {
	const dir = mkdtempSync(join(tmpdir(), "piri-contentref-missing-"));
	try {
		const payloadFile = join(dir, "payload.json");
		writeFileSync(payloadFile, "{}");
		const payload = {
			sourceBundle: { files: [{ path: "gone.ts", contentRef: { path: join(dir, "payload-files", "000-gone.ts"), bytes: 1, field: "content" } }] },
		};
		assert.throws(
			() => __test.collectSourceBundle(payload, { A2A_ANALYSIS_PAYLOAD_FILE: payloadFile }),
			/contentRef file is unreadable/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("collectSourceBundle refuses contentRef without the payload-file carrier (#1891)", () => {
	const payload = {
		sourceBundle: { files: [{ path: "x.ts", contentRef: { path: "/tmp/anywhere.txt", bytes: 1, field: "content" } }] },
	};
	assert.throws(() => __test.collectSourceBundle(payload, {}), /requires the payload-file carrier/);
});

test("collectSourceBundle applies the per-file byte cap to detached content (#1891)", () => {
	const dir = mkdtempSync(join(tmpdir(), "piri-contentref-cap-"));
	try {
		const splitDir = join(dir, "payload-files");
		mkdirSync(splitDir, { recursive: true });
		writeFileSync(join(splitDir, "000-big.ts"), "x".repeat(4096));
		const payloadFile = join(dir, "payload.json");
		writeFileSync(payloadFile, "{}");
		const payload = {
			sourceBundle: { files: [{ path: "big.ts", contentRef: { path: join(splitDir, "000-big.ts"), bytes: 4096, field: "content" } }] },
		};
		const bundle = __test.collectSourceBundle(payload, {
			A2A_ANALYSIS_PAYLOAD_FILE: payloadFile,
			A2A_PIRI_ANALYSIS_MAX_FILE_BYTES: "1024",
		});
		assert.equal(bundle.files.length, 1);
		assert.equal(bundle.files[0].truncated, true);
		assert.equal(bundle.files[0].bytes, 4096);
		assert.equal(Buffer.byteLength(bundle.files[0].content, "utf8"), 1024);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("collectSourceBundle prefers inline content over contentRef (#1891)", () => {
	const payload = {
		sourceBundle: {
			files: [{ path: "a.ts", content: "inline wins", contentRef: { path: "/nonexistent/000-a.ts", bytes: 11, field: "content" } }],
		},
	};
	const bundle = __test.collectSourceBundle(payload, {});
	assert.equal(bundle.files.length, 1);
	assert.equal(bundle.files[0].content, "inline wins");
});

const PIRI_DEFAULT_LIMITS = Object.freeze({ maxFiles: 16, maxFileBytes: 24576, maxTotalBytes: 163840, maxTreeEntries: 80 });

/**
 * Run `fn` with process.stderr.write captured. The lib's warn-once set is a
 * module global, so it is re-armed before and after each capture.
 */
function captureEnvWarnings(fn) {
	const original = process.stderr.write;
	let captured = "";
	process.stderr.write = (chunk, ...rest) => {
		captured += String(chunk);
		const callback = rest.find((arg) => typeof arg === "function");
		if (callback) callback();
		return true;
	};
	__resetEnvWarningsForTest();
	try {
		return { value: fn(), captured, lines: () => captured.split("\n").filter(Boolean) };
	} finally {
		process.stderr.write = original;
		__resetEnvWarningsForTest();
	}
}

// #2621: the source bundle now comes from the shared lib, so a rejected
// A2A_PIRI_ANALYSIS_* / A2A_HERMES_ANALYSIS_* limit is reported once on stderr
// under the piri prefix (name and default only, never the value). The fallback
// limits are unchanged, and the prompt-budget parse stays silent.
test("piri source-bundle limit warnings use the piri prefix (#2621)", () => {
	const run = captureEnvWarnings(() => ({
		bundle: __test.collectSourceBundle({}, { A2A_PIRI_ANALYSIS_MAX_FILES: "junk-files", A2A_HERMES_ANALYSIS_MAX_TREE_ENTRIES: "junk-tree" }),
		prompt: __test.applyPiriPromptBudget("short prompt", { A2A_PIRI_ANALYSIS_MAX_PROMPT_BYTES: "junk-bytes" }),
	}));
	assert.deepEqual(run.value.bundle.limits, PIRI_DEFAULT_LIMITS, "the fallbacks are unchanged");
	assert.equal(run.value.prompt, "short prompt");
	const lines = run.lines();
	assert.deepEqual(lines, [
		"piri-a2a-analysis-bridge: ignoring A2A_PIRI_ANALYSIS_MAX_FILES (not a positive integer); falling back to the default 16",
		"piri-a2a-analysis-bridge: ignoring A2A_HERMES_ANALYSIS_MAX_TREE_ENTRIES (not a positive integer); falling back to the default 80",
	]);
	for (const line of lines) assert.match(line, ENV_WARNING_LINE_RE, "the task handler recognises the line");
	assert.equal(run.captured.includes("junk-"), false, "the value is never printed");
});

// #2621 review: the warning is once per env name per process, not per call.
test("piri limit warnings are printed once per env name across bundle calls (#2621)", () => {
	const env = { A2A_PIRI_ANALYSIS_MAX_FILES: "junk-files", A2A_PIRI_ANALYSIS_MAX_TOTAL_BYTES: "junk-total" };
	const run = captureEnvWarnings(() => [__test.collectSourceBundle({}, env), __test.collectSourceBundle({}, env)]);
	for (const bundle of run.value) assert.deepEqual(bundle.limits, PIRI_DEFAULT_LIMITS);
	assert.deepEqual(run.lines(), [
		"piri-a2a-analysis-bridge: ignoring A2A_PIRI_ANALYSIS_MAX_FILES (not a positive integer); falling back to the default 16",
		"piri-a2a-analysis-bridge: ignoring A2A_PIRI_ANALYSIS_MAX_TOTAL_BYTES (not a positive integer); falling back to the default 163840",
	]);
});

// #2621 review: a set A2A_PIRI_ANALYSIS_* value is the one read even when it is
// junk and a valid A2A_HERMES_ANALYSIS_* value exists (the former `piri || hermes`
// semantics): the default is used, not the hermes value, and the warning names
// the piri variable.
test("a junk piri limit falls back to the default, not to a valid hermes value (#2621)", () => {
	const run = captureEnvWarnings(() => __test.collectSourceBundle({}, { A2A_PIRI_ANALYSIS_MAX_FILES: "junk", A2A_HERMES_ANALYSIS_MAX_FILES: "5" }));
	assert.equal(run.value.limits.maxFiles, 16);
	assert.deepEqual(run.lines(), [
		"piri-a2a-analysis-bridge: ignoring A2A_PIRI_ANALYSIS_MAX_FILES (not a positive integer); falling back to the default 16",
	]);
});

// #2621 review: a junk A2A_PIRI_ANALYSIS_MAX_PROMPT_BYTES keeps the 96 KiB
// default budget (and stays silent): a prompt one byte over it is cut to exactly
// 96 KiB including the truncation note; a prompt at the limit is untouched.
test("a junk A2A_PIRI_ANALYSIS_MAX_PROMPT_BYTES keeps the 96 KiB prompt budget (#2621)", () => {
	const env = { A2A_PIRI_ANALYSIS_MAX_PROMPT_BYTES: "junk" };
	const maxBytes = 96 * 1024;
	const run = captureEnvWarnings(() => ({
		over: __test.applyPiriPromptBudget("x".repeat(maxBytes + 1), env),
		atLimit: __test.applyPiriPromptBudget("x".repeat(maxBytes), env),
	}));
	const note = `\n\n[truncated by piri-a2a-analysis-bridge prompt budget: originalBytes=${maxBytes + 1} maxBytes=${maxBytes}.]`;
	assert.equal(Buffer.byteLength(run.value.over, "utf8"), maxBytes);
	assert.equal(run.value.over, `${"x".repeat(maxBytes - note.length)}${note}`);
	assert.equal(run.value.atLimit, "x".repeat(maxBytes));
	assert.equal(run.captured, "", "the prompt-budget parse passes no env name, so it stays silent");
});

test("unreadable contentRef fails closed before any docker invocation (#1891)", () => {
	const dir = mkdtempSync(join(tmpdir(), "piri-contentref-flow-"));
	try {
		const payloadFile = join(dir, "payload.json");
		writeFileSync(payloadFile, JSON.stringify({
			sourceBundle: { files: [{ path: "gone.ts", contentRef: { path: join(dir, "payload-files", "000-gone.ts"), bytes: 1, field: "content" } }] },
		}));
		const result = runBridge(
			["agent", "--local", "--agent", "t", "--session-id", "s", "--message", "review", "--model", "m", "--thinking", "high", "--json"],
			{ A2A_ANALYSIS_PAYLOAD_FILE: payloadFile },
		);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /contentRef/);
		assert.equal(result.stdout.trim(), "");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("buildPiriPrompt embeds source bundle and schema instruction", () => {
	const prompt = __test.buildPiriPrompt({
		message: "msg",
		payload: { repo: "x/y" },
		sourceBundle: { files: [{ repo: "x/y", path: "a.ts", content: "const a = 1;", truncated: false }], warnings: ["w1"] },
		flags: { "session-id": "s1" },
		model: "kimi-coding/k3",
		thinking: "high",
	});
	assert.match(prompt, /output schema/);
	assert.match(prompt, /### x\/y:a\.ts/);
	assert.match(prompt, /const a = 1;/);
	assert.match(prompt, /- w1/);
});

test("buildPiriPrompt requires a top-level verdict for review tasks", () => {
	const prompt = __test.buildPiriPrompt({
		message: "review",
		payload: { review: { required: true } },
		sourceBundle: { files: [], warnings: [] },
		flags: {},
		model: "kimi-coding/k3",
		thinking: "high",
	});
	assert.match(prompt, /top-level verdict field is REQUIRED/);
});

test("normalizeResponse enforces the operative contract shape", () => {
	const ok = __test.normalizeResponse({
		status: "done",
		summary: "s",
		findings: ["f"],
		risks: [],
		recommendations: ["r"],
		evidenceRefs: ["#1"],
		verdict: "BLOCK",
		confidence: "high", // dropped
	});
	assert.deepEqual(ok, { status: "done", summary: "s", findings: ["f"], risks: [], recommendations: ["r"], evidenceRefs: ["#1"], verdict: "fail" });
	assert.throws(() => __test.normalizeResponse({ status: "maybe", summary: "s" }), /done\|blocked/);
});

test("piri output schema permits the independent review verdict carrier", () => {
	const schema = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../docker-runner/docker/piri-analysis-output.schema.json"), "utf8"));
	assert.deepEqual(schema.properties.verdict.enum, ["pass", "fail", "PASS", "BLOCK"]);
});

test("full flow emits the OpenClaw envelope around schema-valid piri output", () => {
	const dir = mkdtempSync(join(tmpdir(), "piri-bridge-"));
	try {
		const contract = { status: "done", summary: "분석 완료", findings: ["f1"], risks: [], recommendations: ["r1"], evidenceRefs: ["#1745"], verdict: "PASS" };
		const docker = makeFakeDocker(dir, {
			argsFile: join(dir, "docker-args.json"),
			stdout: `${JSON.stringify(contract)}\n`,
			progressLines: [
				JSON.stringify({ type: "turn_start" }),
				JSON.stringify({ type: "tool_execution_start", tool: "read" }),
				JSON.stringify({ type: "turn_start" }),
				JSON.stringify({ type: "marker", marker: "output_schema_retry" }),
				// jinwon-int/piri#14 terminal usage marker: its request count
				// covers the schema-retry round-trip the turn count misses.
				JSON.stringify({
					type: "marker",
					marker: "usage",
					requests: 3,
					inputTokens: 1200,
					outputTokens: 340,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					totalTokens: 1540,
					costUsd: 0.0042,
					models: ["kimi-coding/k3"],
				}),
			],
		});
		const workRoot = join(dir, "tasks");
		const configDir = makeConfigDir(dir);
		const child = runBridge(
			["agent", "--local", "--session-id", "sess-1", "--message", sampleMessage({ embeddedSourceEvidence: [{ path: "a.ts", content: "x" }] }), "--model", "m", "--thinking", "t", "--timeout", "30", "--json"],
			{ A2A_PIRI_DOCKER_BIN: docker, A2A_PIRI_WORK_ROOT: workRoot, A2A_PIRI_CONFIG_DIR: configDir },
		);
		assert.equal(child.status, 0, child.stderr);
		const envelope = JSON.parse(child.stdout);
		const response = JSON.parse(envelope.payloads[0].text);
		assert.deepEqual(response, {
			...contract,
			verdict: "pass",
			bridgeAdapter: "piri",
			bridgeContractVersion: "piri-a2a-analysis.v1",
			requestedModel: "m",
			requestedThinking: "t",
			actualRuntimeModel: "kimi-coding/k3",
			modelInheritanceMode: "bridge_env_pin",
			executionTelemetry: response.executionTelemetry,
			// #2403: piri fingerprints its own harness and marks completion like the Claude bridge.
			harness: response.harness,
			completion: response.completion,
		});
		assert.equal(response.harness.fingerprintVersion, "a2a.harness-fingerprint.v2");
		assert.equal(response.harness.runtime, "piri");
		assert.equal(response.harness.model, "kimi-coding/k3");
		assert.match(response.harness.bridgeFileSha256, /^[0-9a-f]{64}$/);
		assert.match(response.harness.harnessFingerprint, /^[0-9a-f]{64}$/);
		assert.equal(response.completion.marked, true);
		assert.equal(response.completion.reason, "analysis_json_parsed");
		assert.equal(response.bridgeAdapter, "piri");
		assert.equal(response.requestedModel, "m");
		assert.equal(response.actualRuntimeModel, "kimi-coding/k3");
		assert.equal(response.modelInheritanceMode, "bridge_env_pin");
		assert.equal(response.executionTelemetry.source, "piri_progress_file");
		assert.equal(response.executionTelemetry.modelRequests, 3);
		assert.equal(response.executionTelemetry.toolCalls, 1);
		assert.equal(response.executionTelemetry.schemaRetries, 1);
		// The retry marker above carries no errors field: it still counts as a
		// schema retry, but its reason is unknown (other), not no_json_candidate
		// (#1815 7b).
		assert.deepEqual(response.executionTelemetry.schemaRetryReasons, { other: 1 });
		assert.equal(response.executionTelemetry.inputTokens, 1200);
		assert.equal(response.executionTelemetry.outputTokens, 340);
		assert.equal(response.executionTelemetry.costUsd, 0.0042);
		// prompt file landed in the host workdir for the run
		const promptFile = join(workRoot, "sess-1", "prompt.md");
		assert.equal(existsSync(promptFile), true);
		assert.match(readFileSync(promptFile, "utf8"), /output schema/);
		const dockerArgs = JSON.parse(readFileSync(join(dir, "docker-args.json"), "utf8"));
		assert.ok(dockerArgs.includes(`${join(configDir, "agent", "auth.json")}:/work/piri-home/.piri/agent/auth.json:ro`));
		assert.doesNotMatch(dockerArgs.join(" "), /run\/secrets\/piri-dir|cp -a/);
		assert.equal(existsSync(join(workRoot, "sess-1", "piri-home", ".piri", "agent", "auth.json")), false);
		// piri reads the prompt file itself (@file); the prompt never rides argv.
		const inner = dockerArgs[dockerArgs.length - 1];
		assert.match(inner, /exec piri -p @\/work\/prompt\.md --model '[^']+' --thinking '[^']+' --approve /);
		assert.doesNotMatch(inner, /\$\(cat /);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("docker lane hands a prompt above MAX_ARG_STRLEN to piri as @file, not argv", () => {
	const dir = mkdtempSync(join(tmpdir(), "piri-bridge-bigprompt-"));
	try {
		const contract = { status: "done", summary: "ok", findings: [], risks: [], recommendations: [], evidenceRefs: [] };
		const docker = makeFakeDocker(dir, { argsFile: join(dir, "docker-args.json"), stdout: `${JSON.stringify(contract)}\n` });
		const workRoot = join(dir, "tasks");
		const big = "x".repeat(70 * 1024);
		const child = runBridge(
			["agent", "--local", "--session-id", "sess-big", "--message", sampleMessage({ embeddedSourceEvidence: [{ path: "big.ts", content: big }] }), "--model", "m", "--thinking", "t", "--timeout", "30", "--json"],
			{
				A2A_PIRI_DOCKER_BIN: docker,
				A2A_PIRI_WORK_ROOT: workRoot,
				A2A_PIRI_CONFIG_DIR: makeConfigDir(dir),
				A2A_PIRI_ANALYSIS_MAX_PROMPT_BYTES: String(256 * 1024),
				A2A_PIRI_ANALYSIS_MAX_FILE_BYTES: String(192 * 1024),
				A2A_PIRI_ANALYSIS_MAX_TOTAL_BYTES: String(256 * 1024),
			},
		);
		assert.equal(child.status, 0, child.stderr);
		const promptBytes = readFileSync(join(workRoot, "sess-big", "prompt.md")).length;
		assert.ok(promptBytes > 128 * 1024, `prompt should exceed MAX_ARG_STRLEN, got ${promptBytes}`);
		const dockerArgs = JSON.parse(readFileSync(join(dir, "docker-args.json"), "utf8"));
		const inner = dockerArgs[dockerArgs.length - 1];
		assert.match(inner, /exec piri -p @\/work\/prompt\.md /);
		assert.ok(Buffer.byteLength(inner, "utf8") < 4096, "container command must not embed the prompt");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ── Native exec mode (A2A_PIRI_EXEC=native, #1899) ───────────────────────
// Docker-less worker hosts (Termux/Android mobile workers) run the host piri
// CLI directly, mirroring the host patch bridge (#1886). The fake piri writes
// its argv so the tests can assert the exact invocation contract.

function makeFakePiri(dir, behavior) {
	const bin = join(dir, "fake-piri.mjs");
	writeFileSync(bin, `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
const behavior = ${JSON.stringify(behavior)};
if (behavior.argsFile) writeFileSync(behavior.argsFile, JSON.stringify(process.argv.slice(2)));
if (behavior.cwdFile) writeFileSync(behavior.cwdFile, process.cwd());
const progressIndex = process.argv.indexOf("--progress-file");
if (progressIndex !== -1 && Array.isArray(behavior.progressLines)) {
  mkdirSync(dirname(process.argv[progressIndex + 1]), { recursive: true });
  writeFileSync(process.argv[progressIndex + 1], behavior.progressLines.join("\\n") + "\\n");
}
if (behavior.stdout) process.stdout.write(behavior.stdout);
if (behavior.stderr) process.stderr.write(behavior.stderr);
process.exit(behavior.exitCode ?? 0);
`);
	chmodSync(bin, 0o755);
	return bin;
}

function makeNativeHome(dir) {
	const home = join(dir, "home");
	mkdirSync(join(home, ".piri", "agent"), { recursive: true });
	writeFileSync(join(home, ".piri", "agent", "auth.json"), "{}\n", { mode: 0o600 });
	return home;
}

function bridgeErrorDetail(stderr) {
	return JSON.parse(stderr.split("\n").find((line) => line.startsWith("A2A_BRIDGE_ERROR=")).slice("A2A_BRIDGE_ERROR=".length));
}

test("native exec mode (A2A_PIRI_EXEC=native) runs the host piri CLI without docker (#1899)", () => {
	const dir = mkdtempSync(join(tmpdir(), "piri-bridge-native-"));
	try {
		const contract = { status: "done", summary: "native lane 완료", findings: ["f1"], risks: [], recommendations: [], evidenceRefs: [] };
		const piri = makeFakePiri(dir, {
			argsFile: join(dir, "piri-args.json"),
			cwdFile: join(dir, "piri-cwd.txt"),
			stdout: `${JSON.stringify(contract)}\n`,
		});
		const workRoot = join(dir, "tasks");
		const child = runBridge(
			["agent", "--local", "--session-id", "sess-native", "--message", sampleMessage({}), "--model", "req-m", "--thinking", "req-t", "--timeout", "30", "--json"],
			{
				A2A_PIRI_EXEC: "native",
				A2A_PIRI_CLI: piri,
				A2A_PIRI_WORK_ROOT: workRoot,
				A2A_PIRI_MODEL: "zai/glm-5.3",
				A2A_PIRI_THINKING: "high",
				// Native mode must never resolve the docker binary.
				A2A_PIRI_DOCKER_BIN: "/nonexistent/docker",
				HOME: makeNativeHome(dir),
			},
		);
		assert.equal(child.status, 0, child.stderr);
		const response = JSON.parse(JSON.parse(child.stdout).payloads[0].text);
		assert.equal(response.status, "done");
		assert.equal("piriExecMode" in response, false);
		assert.equal(response.actualRuntimeModel, "zai/glm-5.3");
		assert.equal(response.modelInheritanceMode, "bridge_env_pin");
		assert.equal(response.requestedModel, "req-m");
		const args = JSON.parse(readFileSync(join(dir, "piri-args.json"), "utf8"));
		// Env pin beats the OpenClaw-shaped --model/--thinking flags, same as docker.
		assert.equal(args[args.indexOf("--model") + 1], "zai/glm-5.3");
		assert.equal(args[args.indexOf("--thinking") + 1], "high");
		assert.ok(args.includes("--approve"));
		assert.ok(args.includes("--no-session"));
		// Default schema is the repo contract, host-side.
		assert.equal(args[args.indexOf("--output-schema") + 1], resolve(import.meta.dirname, "../../docker-runner/docker/piri-analysis-output.schema.json"));
		const progressPath = args[args.indexOf("--progress-file") + 1];
		assert.ok(progressPath.startsWith(workRoot), progressPath);
		assert.match(args[args.indexOf("-p") + 1], /output schema/);
		// Prompt + progress artifacts land in the host workdir, docker-free.
		assert.equal(existsSync(join(workRoot, "sess-native", "prompt.md")), true);
		assert.equal(existsSync(join(workRoot, "sess-native", "artifacts", "piri-progress.jsonl")), true);
		assert.equal(readFileSync(join(dir, "piri-cwd.txt"), "utf8"), join(workRoot, "sess-native"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("invalid A2A_PIRI_EXEC fails closed as an invocation error before any spawn (#1899)", () => {
	const child = runBridge(
		["agent", "--local", "--message", sampleMessage({}), "--timeout", "30", "--json"],
		{ A2A_PIRI_EXEC: "podman", A2A_PIRI_CLI: "/nonexistent/piri", A2A_PIRI_DOCKER_BIN: "/nonexistent/docker" },
	);
	assert.equal(child.status, 1);
	const detail = bridgeErrorDetail(child.stderr);
	assert.equal(detail.code, "analysis_bridge_invocation_invalid");
	assert.equal(detail.stage, "preflight");
	assert.equal(detail.failureShape, "handler_artifact_failure");
	assert.match(child.stderr, /A2A_PIRI_EXEC/);
});

test("native preflight rejects a missing output schema before spawning piri (#1899)", () => {
	const dir = mkdtempSync(join(tmpdir(), "piri-bridge-native-schema-"));
	try {
		const child = runBridge(
			["agent", "--local", "--message", sampleMessage({}), "--timeout", "30", "--json"],
			{
				A2A_PIRI_EXEC: "native",
				A2A_PIRI_CLI: "/nonexistent/piri",
				A2A_PIRI_SCHEMA_PATH: join(dir, "missing.schema.json"),
				HOME: makeNativeHome(dir),
			},
		);
		assert.equal(child.status, 1);
		const detail = bridgeErrorDetail(child.stderr);
		assert.equal(detail.code, "analysis_bridge_invocation_invalid");
		assert.equal(detail.stage, "preflight");
		assert.equal(detail.failureShape, "handler_artifact_failure");
		assert.match(child.stderr, /schema does not exist/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("native preflight fails closed when the host piri credential is absent (#1899)", () => {
	const dir = mkdtempSync(join(tmpdir(), "piri-bridge-native-cred-"));
	try {
		const child = runBridge(
			["agent", "--local", "--message", sampleMessage({}), "--timeout", "30", "--json"],
			{
				A2A_PIRI_EXEC: "native",
				A2A_PIRI_CLI: "/nonexistent/piri",
				HOME: "",
			},
		);
		assert.equal(child.status, 1);
		const detail = bridgeErrorDetail(child.stderr);
		assert.equal(detail.code, "analysis_bridge_credential_unavailable");
		assert.equal(detail.stage, "preflight");
		assert.equal(detail.failureShape, "handler_artifact_failure");
		assert.match(child.stderr, /credential file does not exist/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("native mode rejects prompts above the per-argument argv budget instead of failing at spawn (#1899)", () => {
	const dir = mkdtempSync(join(tmpdir(), "piri-bridge-native-argv-"));
	try {
		const payloadFile = join(dir, "payload.json");
		writeFileSync(payloadFile, JSON.stringify({
			sourceBundle: { files: [{ path: "big.ts", content: "x".repeat(140 * 1024) }] },
		}));
		const child = runBridge(
			["agent", "--local", "--message", sampleMessage({}), "--timeout", "30", "--json"],
			{
				A2A_PIRI_EXEC: "native",
				A2A_PIRI_CLI: "/nonexistent/piri",
				A2A_ANALYSIS_PAYLOAD_FILE: payloadFile,
				A2A_PIRI_ANALYSIS_MAX_FILE_BYTES: String(200 * 1024),
				A2A_PIRI_ANALYSIS_MAX_TOTAL_BYTES: String(200 * 1024),
				A2A_PIRI_ANALYSIS_MAX_PROMPT_BYTES: String(200 * 1024),
				HOME: makeNativeHome(dir),
			},
		);
		assert.equal(child.status, 1);
		const detail = bridgeErrorDetail(child.stderr);
		assert.equal(detail.code, "analysis_bridge_invocation_invalid");
		assert.equal(detail.stage, "preflight");
		assert.equal(detail.failureShape, "handler_artifact_failure");
		assert.match(child.stderr, /argv budget/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("schema exhaustion (piri exit 4) maps to a structured provider_or_model_failure", () => {
	const dir = mkdtempSync(join(tmpdir(), "piri-bridge-"));
	try {
		const docker = makeFakeDocker(dir, { exitCode: 4, stderr: "--output-schema not satisfied after 3 attempt(s)\n" });
		const configDir = makeConfigDir(dir);
		const child = runBridge(
			["agent", "--local", "--message", sampleMessage({}), "--timeout", "30", "--json"],
			{ A2A_PIRI_DOCKER_BIN: docker, A2A_PIRI_WORK_ROOT: join(dir, "tasks"), A2A_PIRI_CONFIG_DIR: configDir },
		);
		assert.equal(child.status, 1);
		const line = child.stderr.split("\n").find((l) => l.startsWith("A2A_BRIDGE_ERROR="));
		const detail = JSON.parse(line.slice("A2A_BRIDGE_ERROR=".length));
		assert.equal(detail.code, "analysis_bridge_schema_unsatisfied");
		assert.equal(detail.stage, "validate");
		assert.equal(detail.failureShape, "provider_or_model_failure");
		assert.equal(detail.adapterClass, "piri");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("failure records carry execution telemetry, model fields, and source counts (#1725/#1815)", () => {
	const dir = mkdtempSync(join(tmpdir(), "piri-bridge-"));
	try {
		const docker = makeFakeDocker(dir, {
			exitCode: 4,
			stderr: "--output-schema not satisfied after 3 attempt(s)\n",
			progressLines: [
				JSON.stringify({ ts: "t", type: "turn_start" }),
				JSON.stringify({ ts: "t", type: "marker", marker: "output_schema_retry", attempt: 1, maxAttempts: 3, errors: ["/ : Unexpected property"] }),
				JSON.stringify({ ts: "t", type: "marker", marker: "output_schema_retry", attempt: 2, maxAttempts: 3, errors: ["/status: Expected union value"] }),
				JSON.stringify({ ts: "t", type: "marker", marker: "usage", requests: 4, inputTokens: 10, outputTokens: 5 }),
			],
		});
		const configDir = makeConfigDir(dir);
		const child = runBridge(
			["agent", "--local", "--message", sampleMessage({}), "--model", "kimi-coding/k3", "--thinking", "low", "--timeout", "30", "--json"],
			{
				A2A_PIRI_DOCKER_BIN: docker,
				A2A_PIRI_WORK_ROOT: join(dir, "tasks"),
				A2A_PIRI_CONFIG_DIR: configDir,
				A2A_PIRI_MODEL: "zai/glm-5.2",
				A2A_ANALYSIS_SOURCE_CARRIER_STATS: JSON.stringify({ sourceFiles: 3, totalFiles: 3, totalBytes: 4096 }),
			},
		);
		assert.equal(child.status, 1);
		const detail = JSON.parse(child.stderr.split("\n").find((l) => l.startsWith("A2A_BRIDGE_ERROR=")).slice("A2A_BRIDGE_ERROR=".length));
		assert.equal(detail.code, "analysis_bridge_schema_unsatisfied");
		// requested/actual model split survives into the failure record.
		assert.equal(detail.requestedModel, "kimi-coding/k3");
		assert.equal(detail.requestedThinking, "low");
		assert.equal(detail.actualRuntimeModel, "zai/glm-5.2");
		assert.equal(detail.modelInheritanceMode, "bridge_env_pin");
		// source counts echo what the lane actually saw.
		assert.deepEqual(detail.sourceCarrierStats, { sourceFiles: 3, totalFiles: 3, totalBytes: 4096 });
		// execution telemetry incl. the classified schema-retry reasons.
		assert.equal(detail.executionTelemetry.schemaVersion, "a2a.analysis-execution-telemetry.v1");
		assert.equal(detail.executionTelemetry.source, "piri_progress_file");
		assert.equal(detail.executionTelemetry.schemaRetries, 2);
		assert.deepEqual(detail.executionTelemetry.schemaRetryReasons, { extra_property: 1, invalid_value: 1 });
		assert.equal(detail.executionTelemetry.modelRequests, 4);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("provider failure (piri exit 3) maps to analysis_bridge_provider_failure", () => {
	const dir = mkdtempSync(join(tmpdir(), "piri-bridge-"));
	try {
		const docker = makeFakeDocker(dir, { exitCode: 3, stderr: "Request error: 401 unauthorized\n" });
		const configDir = makeConfigDir(dir);
		const child = runBridge(
			["agent", "--local", "--message", sampleMessage({}), "--timeout", "30", "--json"],
			{ A2A_PIRI_DOCKER_BIN: docker, A2A_PIRI_WORK_ROOT: join(dir, "tasks"), A2A_PIRI_CONFIG_DIR: configDir },
		);
		assert.equal(child.status, 1);
		const detail = JSON.parse(child.stderr.split("\n").find((l) => l.startsWith("A2A_BRIDGE_ERROR=")).slice(17));
		assert.equal(detail.code, "analysis_bridge_provider_failure");
		assert.equal(detail.stage, "invoke");
		assert.equal(detail.failureShape, "provider_or_model_failure");
		assert.equal(detail.adapterClass, "piri");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// #2621 P3: piri stderr is relayed through the shared redaction.
test("provider failure stderr is redacted before it is relayed", () => {
	const dir = mkdtempSync(join(tmpdir(), "piri-bridge-"));
	const gh = ["ghp", "A".repeat(36)].join("_");
	try {
		const docker = makeFakeDocker(dir, { exitCode: 3, stderr: `Request error: 401 token ${gh} Authorization: Bearer leak-me\n` });
		const configDir = makeConfigDir(dir);
		const child = runBridge(
			["agent", "--local", "--message", sampleMessage({}), "--timeout", "30", "--json"],
			{ A2A_PIRI_DOCKER_BIN: docker, A2A_PIRI_WORK_ROOT: join(dir, "tasks"), A2A_PIRI_CONFIG_DIR: configDir },
		);
		assert.equal(child.status, 1);
		assert.match(child.stderr, /Request error: 401 token \[redacted-token\] Authorization: Bearer \[redacted\]/);
		assert.equal(child.stderr.includes(gh), false, child.stderr);
		assert.equal(child.stderr.includes("leak-me"), false, child.stderr);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("other non-zero exits (pre-contract piri exit 1) map to analysis_bridge_internal_error", () => {
	const dir = mkdtempSync(join(tmpdir(), "piri-bridge-"));
	try {
		const docker = makeFakeDocker(dir, { exitCode: 1, stderr: "unexpected failure\n" });
		const configDir = makeConfigDir(dir);
		const child = runBridge(
			["agent", "--local", "--message", sampleMessage({}), "--timeout", "30", "--json"],
			{ A2A_PIRI_DOCKER_BIN: docker, A2A_PIRI_WORK_ROOT: join(dir, "tasks"), A2A_PIRI_CONFIG_DIR: configDir },
		);
		assert.equal(child.status, 1);
		const detail = JSON.parse(child.stderr.split("\n").find((l) => l.startsWith("A2A_BRIDGE_ERROR=")).slice(17));
		assert.equal(detail.code, "analysis_bridge_internal_error");
		assert.equal(detail.stage, "invoke");
		assert.equal(detail.failureShape, "provider_or_model_failure");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("piri usage error (exit 2) maps to handler_artifact_failure", () => {
	const dir = mkdtempSync(join(tmpdir(), "piri-bridge-"));
	try {
		const docker = makeFakeDocker(dir, { exitCode: 2, stderr: "Invalid --output-schema\n" });
		const configDir = makeConfigDir(dir);
		const child = runBridge(
			["agent", "--local", "--message", sampleMessage({}), "--timeout", "30", "--json"],
			{ A2A_PIRI_DOCKER_BIN: docker, A2A_PIRI_WORK_ROOT: join(dir, "tasks"), A2A_PIRI_CONFIG_DIR: configDir },
		);
		assert.equal(child.status, 1);
		const detail = JSON.parse(child.stderr.split("\n").find((l) => l.startsWith("A2A_BRIDGE_ERROR=")).slice(17));
		assert.equal(detail.code, "analysis_bridge_invocation_invalid");
		assert.equal(detail.failureShape, "handler_artifact_failure");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("missing piri credential fails closed before docker invocation", () => {
	const dir = mkdtempSync(join(tmpdir(), "piri-bridge-"));
	try {
		const child = runBridge(
			["agent", "--local", "--message", sampleMessage({}), "--timeout", "30", "--json"],
			{ A2A_PIRI_DOCKER_BIN: "/nonexistent/docker", A2A_PIRI_WORK_ROOT: join(dir, "tasks"), A2A_PIRI_CONFIG_DIR: join(dir, "missing") },
		);
		assert.equal(child.status, 1);
		const detail = JSON.parse(child.stderr.split("\n").find((line) => line.startsWith("A2A_BRIDGE_ERROR=")).slice(17));
		assert.equal(detail.code, "analysis_bridge_credential_unavailable");
		assert.equal(detail.stage, "preflight");
		assert.equal(detail.failureShape, "handler_artifact_failure");
		// Pre-invocation failures still carry the resolved model fields but no
		// execution telemetry (the run never started).
		assert.equal(detail.actualRuntimeModel, "kimi-coding/k3");
		assert.equal(detail.modelInheritanceMode, "bridge_env_pin");
		assert.equal(detail.executionTelemetry, undefined);
		assert.equal(existsSync(join(dir, "tasks")), false, "credential preflight must not persist the prompt");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("missing --message fails before any docker invocation", () => {
	const child = runBridge(["agent", "--local", "--json"], { A2A_PIRI_DOCKER_BIN: "/nonexistent/docker" });
	assert.equal(child.status, 1);
	assert.match(child.stderr, /missing --message/);
});

// ── Schema-retry reason telemetry (#1815 item 1) ─────────────────────────
// Bounded-enum classification of piri's output_schema_retry markers; the
// marker's validator errors are classified here, never relayed raw, so lane
// telemetry stays content-free while naming the dominant failure shape.

import {
	classifySchemaRetryErrors,
	piriExecutionTelemetry,
	normalizeAnalysisExecutionTelemetry,
	SCHEMA_RETRY_REASONS,
} from "./lib/analysis-execution-telemetry.mjs";

test("classifySchemaRetryErrors maps validator error shapes onto the bounded enum (#1815)", () => {
	// Empty error list: the model's text had no extractable JSON candidate at
	// all (markdown/wrapper shape).
	assert.equal(classifySchemaRetryErrors([]), "no_json_candidate");
	assert.equal(classifySchemaRetryErrors(["output candidate was not parseable JSON"]), "no_json_candidate");
	// additionalProperties:false violations.
	assert.equal(
		classifySchemaRetryErrors(["/ : Unexpected property", "/ : Unexpected external member"]),
		"extra_property",
	);
	// Deployed-field shapes: the pinned piri's TypeBox Compile emits "must not
	// have additional properties" — captured from retained worker-host
	// clinical-lane progress files (2026-08-16), where it is the DOMINANT retry
	// shape (every observed output_schema_retry carried it). Before this fix
	// those markers fell through the path-prefix match to invalid_value.
	assert.equal(
		classifySchemaRetryErrors(["/: must not have additional properties"]),
		"extra_property",
	);
	assert.equal(
		classifySchemaRetryErrors(["/: must not have additional properties", "/status: must be string"]),
		"extra_property",
	);
	// Root type mismatch (model returned a non-object root) stays invalid_value.
	assert.equal(classifySchemaRetryErrors(["/: must be object"]), "invalid_value");
	// required-field violations.
	assert.equal(classifySchemaRetryErrors(["/findings: Expected required property"]), "missing_field");
	// enum/type/value violations.
	assert.equal(
		classifySchemaRetryErrors(["/status: Expected union value", "/summary: Expected string"]),
		"invalid_value",
	);
	// provider-side failure text wins before shape classification.
	assert.equal(
		classifySchemaRetryErrors(["provider request failed after 3 attempts", "/status: Expected union value"]),
		"provider_failure",
	);
	// unknown shapes fall into other, still bounded.
	assert.equal(classifySchemaRetryErrors(["something novel happened"]), "other");
	assert.ok(SCHEMA_RETRY_REASONS.includes("other"));
});

test("classifySchemaRetryErrors does not let schema field names masquerade as provider failures (#1815 7a)", () => {
	// Genuine schema violations whose JSON-pointer path names a field called
	// timeout*/provider* are value-shape violations, not provider failures.
	assert.equal(classifySchemaRetryErrors(["/timeoutMs: Expected number"]), "invalid_value");
	assert.equal(classifySchemaRetryErrors(["/provider: must be string"]), "invalid_value");
	assert.equal(classifySchemaRetryErrors(["/rateLimit: Expected integer"]), "invalid_value");
	assert.equal(classifySchemaRetryErrors(["/provider: Expected required property"]), "missing_field");
	assert.equal(
		classifySchemaRetryErrors(["/: must not have additional properties", "/timeoutMs: Expected number"]),
		"extra_property",
	);
	// Provider text on a non-path line still wins, even alongside path lines
	// that mention provider/timeout field names.
	assert.equal(
		classifySchemaRetryErrors(["/timeoutMs: Expected number", "request timeout after 120s"]),
		"provider_failure",
	);
	assert.equal(classifySchemaRetryErrors(["rate limit exceeded"]), "provider_failure");
});

test("classifySchemaRetryErrors separates a missing errors field from an empty error list (#1815 7b)", () => {
	// Explicit empty list: the validator ran and found no JSON candidate.
	assert.equal(classifySchemaRetryErrors([]), "no_json_candidate");
	// Missing / non-array errors: the marker carried no validator evidence, so
	// the reason is unknown — never folded into no_json_candidate.
	assert.equal(classifySchemaRetryErrors(undefined), "other");
	assert.equal(classifySchemaRetryErrors(null), "other");
	assert.equal(classifySchemaRetryErrors("/status: Expected string"), "other");
	// A present list with no string entries is a malformed marker, not an
	// observed "no JSON candidate".
	assert.equal(classifySchemaRetryErrors([1, null]), "other");
	// No new enum values were introduced.
	assert.deepEqual(
		[...SCHEMA_RETRY_REASONS],
		["extra_property", "missing_field", "invalid_value", "no_json_candidate", "provider_failure", "other"],
	);
});

test("piriExecutionTelemetry counts bounded retry reasons from progress markers (#1815)", () => {
	const dir = mkdtempSync(join(tmpdir(), "piri-retry-reasons-"));
	try {
		const progressPath = join(dir, "piri-progress.jsonl");
		writeFileSync(
			progressPath,
			[
				JSON.stringify({ ts: "t", type: "turn_start" }),
				JSON.stringify({ ts: "t", type: "marker", marker: "output_schema_retry", attempt: 1, maxAttempts: 3, errors: ["/ : Unexpected property"] }),
				JSON.stringify({ ts: "t", type: "marker", marker: "output_schema_retry", attempt: 2, maxAttempts: 3, errors: ["/status: Expected union value"] }),
				JSON.stringify({ ts: "t", type: "marker", marker: "output_schema_retry", attempt: 3, maxAttempts: 3, errors: [] }),
				JSON.stringify({ ts: "t", type: "marker", marker: "usage", requests: 4, inputTokens: 10, outputTokens: 5 }),
			].join("\n") + "\n",
		);
		const telemetry = piriExecutionTelemetry(progressPath, 1234);
		assert.equal(telemetry.schemaRetries, 3);
		assert.deepEqual(telemetry.schemaRetryReasons, { extra_property: 1, invalid_value: 1, no_json_candidate: 1 });

		// Round-trip through the task-handler normalizer keeps the bounded map
		// and drops nothing.
		const normalized = normalizeAnalysisExecutionTelemetry(telemetry);
		assert.deepEqual(normalized.schemaRetryReasons, telemetry.schemaRetryReasons);

		// A run with no retries stays clean — no empty map on the wire.
		writeFileSync(progressPath, JSON.stringify({ type: "turn_start" }) + "\n");
		const clean = piriExecutionTelemetry(progressPath, 10);
		assert.equal(clean.schemaRetries, 0);
		assert.equal(clean.schemaRetryReasons, undefined);
		assert.equal(normalizeAnalysisExecutionTelemetry(clean).schemaRetryReasons, undefined);

		// The normalizer rejects unknown enum keys instead of passing them on.
		const forged = normalizeAnalysisExecutionTelemetry({
			schemaVersion: "a2a.analysis-execution-telemetry.v1",
			source: "piri_progress_file",
			schemaRetryReasons: { not_an_enum_key: 2, invalid_value: "x", other: 1 },
		});
		assert.deepEqual(forged.schemaRetryReasons, { other: 1 });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// #2023 — carrier marker contract between the handler prompt and the bridge.
test("declaredRequiredCarrierPath extracts the required carrier path from the prompt", () => {
  const message = [
    "some preamble",
    "A2A_PAYLOAD_CARRIER_REQUIRED=/tmp/a2a-analysis-bridge-abc/payload.json — the payload excerpt below is intentionally truncated",
    "A2A_PAYLOAD_CARRIER=embedded should not confuse the parser",
  ].join("\n");
  assert.equal(
    __test.declaredRequiredCarrierPath(message),
    "/tmp/a2a-analysis-bridge-abc/payload.json",
  );
});

test("declaredRequiredCarrierPath returns empty when the payload is embedded (no file carrier required)", () => {
  assert.equal(__test.declaredRequiredCarrierPath("A2A_PAYLOAD_CARRIER=embedded — full payload below"), "");
  assert.equal(__test.declaredRequiredCarrierPath(""), "");
  assert.equal(__test.declaredRequiredCarrierPath(undefined), "");
});

test("normalizeResponse passes the structured reviewLineage block through (#2351)", () => {
	const block = { newFindings: [], resolvedFindingIds: ["F-1"], reopenedFindingIds: [] };
	const base = { status: "done", summary: "s", findings: ["f"], risks: [], recommendations: [], evidenceRefs: ["#1"], verdict: "pass" };
	assert.deepEqual(__test.normalizeResponse({ ...base, reviewLineage: block }).reviewLineage, block);
	assert.equal(__test.normalizeResponse({ ...base, reviewLineage: ["not", "an", "object"] }).reviewLineage, undefined);
	assert.equal(__test.normalizeResponse(base).reviewLineage, undefined);
});

test("piri output schema admits the reviewLineage block with the broker's finding enums (#2351)", () => {
	const schema = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../docker-runner/docker/piri-analysis-output.schema.json"), "utf8"));
	const block = schema.properties.reviewLineage;
	assert.equal(block.additionalProperties, false);
	assert.deepEqual(block.required, ["newFindings", "resolvedFindingIds", "reopenedFindingIds"]);
	const types = readFileSync(resolve(import.meta.dirname, "../../review-lifecycle/src/types.ts"), "utf8");
	const union = (name) => [...types.match(new RegExp(`export type ${name} =([^;]+);`))[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
	const item = block.properties.newFindings.items.properties;
	assert.deepEqual(item.severity.enum, union("FindingSeverity"));
	assert.deepEqual(item.category.enum, union("FindingCategory"));
	assert.equal(block.properties.resolvedFindingIds.items.pattern, "^F-[0-9]+$");
});

test("piri normalizeResponse keeps object list items and reports contractViolations (#2617)", () => {
	const pickLists = (value) => Object.fromEntries(["findings", "risks", "recommendations", "evidenceRefs", "contractViolations"].map((key) => [key, value[key]]));
	const result = __test.normalizeResponse({ status: "done", summary: "s", ...{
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
	assert.equal(result.status, "done", "the status is not changed by a contract violation");
});

test("piri status: the two older spellings of blocked are accepted, anything else is rejected (#2621 P6)", () => {
	const base = { findings: ["f"], risks: [], recommendations: [], evidenceRefs: ["#1"] };
	for (const [status, expected] of [["done", "done"], [" Done ", "done"], ["BLOCKED", "blocked"], ["block", "blocked"], ["source_blocked", "blocked"]]) {
		const result = __test.normalizeResponse({ ...base, status });
		assert.equal(result.status, expected, status);
		assert.equal(result.summary, expected === "blocked" ? "analysis blocked" : "analysis complete");
	}
	for (const [status, label] of [["maybe", "maybe"], [undefined, "undefined"], ["", "string"], [1, "number"]]) {
		assert.throws(() => __test.normalizeResponse({ ...base, status }), { message: `piri response status must be done|blocked, got ${label}` });
	}
});
