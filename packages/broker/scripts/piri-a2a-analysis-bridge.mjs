#!/usr/bin/env node
/**
 * piri A2A analysis bridge (jinwon-int/a2a-nexus#1745 Phase 0).
 *
 * OpenClaw-shaped analysis bridge surface (same argv/envelope contract as
 * hermes-a2a-analysis-bridge.mjs) backed by the fleet-owned piri harness
 * instead of an unpatchable one. The model's final answer is schema-locked
 * INSIDE the harness via `piri -p --output-schema` (jinwon-int/piri#6), so
 * this bridge needs no parseJsonFromLooseText repair pass: stdout either is
 * the validated contract JSON or the run failed honestly.
 *
 * Invocation runs in the a2a-docker-runner-piri image so the lane uses the
 * pinned harness, the baked analysis contract, and gets a live
 * content-free progress signal (piri-progress.jsonl) on the host for
 * stale-vs-working attribution (jinwon-int/piri#10, a2a-nexus#1751).
 *
 * Handler contract (packages/broker/scripts/a2a-task-handler.mjs):
 *   argv:   agent --local --agent <id> --session-id <id> --message <prompt>
 *           --model <m> --thinking <t> --timeout <sec> --json
 *   stdout: {"payloads":[{"text": "<analysis contract JSON string>"}]}
 *   stderr: A2A_BRIDGE_ERROR={...} on failure (structured, #1725 shape)
 *   payload: sourceBundle files >=16KB may arrive as contentRef={path,...}
 *            (#1880 detach); the bridge re-inlines them host-side (#1891).
 *
 * piri exit-code mapping (jinwon-int/piri#14 stable contract):
 *   2 usage/config   → analysis_bridge_invocation_invalid (handler_artifact_failure)
 *   3 provider/error → analysis_bridge_provider_failure (provider_or_model_failure)
 *   4 schema budget  → analysis_bridge_schema_unsatisfied (provider_or_model_failure)
 *   other non-zero   → analysis_bridge_internal_error — pre-contract piri builds
 *                      returned 1 for provider and schema failures alike.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { analysisCompletionMarker, buildAnalysisHarness } from "./lib/analysis-harness-fingerprint.mjs";
import { piriExecutionTelemetry } from "./lib/analysis-execution-telemetry.mjs";
import {
	collectSourceBundle as collectSharedSourceBundle,
	declaredRequiredCarrierPath,
	extractPayload,
	payloadFromStructuredEnv,
	positiveIntegerEnv,
} from "./lib/analysis-source-bundle.mjs";
import {
	normalizeAnalysisLists,
	normalizeAnalysisStatus,
	rejectedValueLabel,
	sourceCarrierStatsFromEnv,
	trimmedText as safeText,
} from "./lib/source-carriers.mjs";
import { redactSecrets } from "./lib/secret-redaction.mjs";
import { truncateUtf16Safe, truncateUtf8ToBytesSafe } from "./lib/utf8-byte-budget.mjs";

// #2621: env-rejection warnings name this bridge (positiveIntegerEnv prefix).
const ENV_WARNING_SOURCE = Object.freeze({ source: "piri-a2a-analysis-bridge" });

const BRIDGE_FILE = fileURLToPath(import.meta.url);

const ENV_PREFIX = "A2A_PIRI_ANALYSIS";
const DEFAULT_TIMEOUT_SEC = 300;
const DEFAULT_MAX_PROMPT_BYTES = 96 * 1024;
const DEFAULT_PIRI_MODEL = "kimi-coding/k3";
const DEFAULT_PIRI_THINKING = "high";
const DEFAULT_PIRI_IMAGE = "a2a-docker-runner-piri:latest";
const DEFAULT_PIRI_CONFIG_DIR = "/var/lib/a2a-runner/piri-dir";
const DEFAULT_PIRI_WORK_ROOT = "/var/lib/a2a-runner/piri-tasks";
// Native exec (#1899): Docker-less worker hosts (Termux/Android mobile
// workers) reuse the repo contract schema on the host and a work root that
// does not assume the docker-runner's /var/lib layout.
const DEFAULT_NATIVE_WORK_ROOT = join(tmpdir(), "a2a-piri-analysis-tasks");
const DEFAULT_NATIVE_SCHEMA_PATH = resolve(import.meta.dirname, "../../docker-runner/docker/piri-analysis-output.schema.json");
// Linux MAX_ARG_STRLEN is 128 KiB per argument; the default prompt budget is
// 96 KiB. Fail closed above this line instead of surfacing E2BIG at spawn.
const NATIVE_PROMPT_ARGV_LIMIT_BYTES = 120 * 1024;
const BRIDGE_CONTRACT_VERSION = "piri-a2a-analysis.v1";
const STRUCTURED_OUTPUT_MODE = "piri_output_schema";
const IMAGE_SCHEMA_PATH = "/etc/a2a-runner/piri-analysis-output.schema.json";

function die(message, code = 1) {
	console.error(redactSecrets(message));
	process.exit(code);
}

function parseArgs(argv) {
	const args = argv.slice(2);
	const subcommand = args.shift();
	const flags = { subcommand };
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (!arg.startsWith("--")) {
			flags._ = [...(flags._ || []), arg];
			continue;
		}
		const key = arg.slice(2);
		if (["local", "json"].includes(key)) {
			flags[key] = true;
			continue;
		}
		if (i + 1 >= args.length) die(`missing value for --${key}`);
		flags[key] = args[++i];
	}
	return flags;
}

/**
 * Read-only source bundle via the shared lib (#2295, #2621): the
 * A2A_PIRI_ANALYSIS_* limits (each falling back to A2A_HERMES_ANALYSIS_*),
 * #1880/#1891 host-side contentRef resolution and #2005 UTF-8-safe caps are
 * the former private copy's behavior; rejected limit values now warn once
 * under the piri prefix (#2535).
 */
function collectSourceBundle(payload, env) {
	return collectSharedSourceBundle(payload, env, { prefix: ENV_PREFIX, source: ENV_WARNING_SOURCE.source });
}

function truncateUtf8ToBytes(text, maxBytes) {
	return truncateUtf8ToBytesSafe(text, maxBytes);
}

function buildPiriPrompt({ message, payload, sourceBundle, flags, model, thinking }) {
	const sourceSections = sourceBundle.files.map((file) => [
		`### ${file.repo}:${file.path}${file.truncated ? " (truncated)" : ""}`,
		"```text",
		file.content,
		"```",
	].join("\n"));

	const warningSection = sourceBundle.warnings.length
		? `\n\nRead-only source warnings:\n${sourceBundle.warnings.map((item) => `- ${item}`).join("\n")}`
		: "";

	const reviewRequired = payload?.review?.required === true;
	return [
		"You are a read-only A2A worker analysis bridge running under the piri harness.",
		"Your job is to inspect the provided task and source bundle, then produce substantive design/code-analysis evidence.",
		"Hard safety rules: do not write files, deploy, restart services, send external messages, acknowledge terminal rows, mutate databases, move secrets, create commits, or open PRs.",
		"Use only the task text and the read-only source bundle below. If source evidence is insufficient, return status=blocked and explain the missing evidence.",
		"Your final answer must satisfy the attached output schema: a JSON object with status (done|blocked), summary, findings, risks, recommendations, evidenceRefs (string arrays), optional verdict (pass|fail), and optional doneCommentUrl/blockCommentUrl/startCommentUrl. No markdown, no commentary outside the JSON value.",
		reviewRequired
			? "This task has payload.review.required=true. The top-level verdict field is REQUIRED: use pass for PASS and fail for BLOCK. Do not rely on summary wording as the verdict carrier."
			: "",
		"Human-readable text should be Korean unless quoting code, paths, or test output.",
		`OpenClaw-shaped session id: ${safeText(flags["session-id"], "")}`,
		`Effective model requested by worker: ${model}`,
		`Effective thinking requested by worker: ${thinking}`,
		`Task payload JSON:\n${JSON.stringify(payload, null, 2)}`,
		`Original worker message:\n${message}`,
		`Read-only source bundle (${sourceBundle.files.length} files):`,
		sourceSections.length ? sourceSections.join("\n\n") : "<no source files available>",
		warningSection,
	].join("\n\n");
}

function applyPiriPromptBudget(prompt, env) {
	const maxPromptBytes = positiveIntegerEnv(env.A2A_PIRI_ANALYSIS_MAX_PROMPT_BYTES, DEFAULT_MAX_PROMPT_BYTES);
	const promptBytes = Buffer.byteLength(prompt, "utf8");
	if (promptBytes <= maxPromptBytes) return prompt;
	const suffix = [
		"",
		"",
		`[truncated by piri-a2a-analysis-bridge prompt budget: originalBytes=${promptBytes} maxBytes=${maxPromptBytes}.]`,
	].join("\n");
	const suffixBytes = Buffer.byteLength(suffix, "utf8");
	const prefixBudget = Math.max(0, maxPromptBytes - suffixBytes);
	return truncateUtf8ToBytes(`${truncateUtf8ToBytes(prompt, prefixBudget)}${suffix}`, maxPromptBytes);
}

function sanitizeName(value) {
	return safeText(value, "task").replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "task";
}

function piriExecMode(env) {
	const mode = safeText(env.A2A_PIRI_EXEC, "docker").toLowerCase();
	if (mode === "docker") return "docker";
	if (mode === "native") return "native";
	throw new Error(`unsupported A2A_PIRI_EXEC "${mode}" (expected "docker" or "native")`);
}

// Same precedence as the host patch bridge (#1886): explicit CLI, the fleet
// launcher path, then PATH lookup.
function resolveNativePiriBin(env) {
	const explicit = safeText(env.A2A_PIRI_CLI);
	if (explicit) return explicit;
	if (existsSync("/opt/piri/piri-test.sh")) return "/opt/piri/piri-test.sh";
	return "piri";
}

function nativeSchemaPath(env) {
	return resolve(safeText(env.A2A_PIRI_SCHEMA_PATH, DEFAULT_NATIVE_SCHEMA_PATH));
}

function nativeCredentialFile(env) {
	const home = safeText(env.HOME, "");
	return home ? join(home, ".piri", "agent", "auth.json") : "";
}

function isRegularFile(path) {
	if (!path) return false;
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function requireDockerCredential(env) {
	const configDir = safeText(env.A2A_PIRI_CONFIG_DIR || env.A2A_DOCKER_RUNNER_PIRI_CONFIG_DIR, DEFAULT_PIRI_CONFIG_DIR);
	const authFile = join(configDir, "agent", "auth.json");
	if (!existsSync(authFile)) {
		throw new Error(`piri credential file does not exist: ${authFile}`);
	}
	return authFile;
}

function bridgeError({ code, stage, failureShape, message, elapsedMs, context }) {
	const detail = {
		code,
		stage,
		failureShape,
		adapterClass: "piri",
		bridgeContractVersion: BRIDGE_CONTRACT_VERSION,
		structuredOutputMode: STRUCTURED_OUTPUT_MODE,
		elapsedMs,
		...(context ?? {}),
	};
	// #1725 finding 1: the failure record must survive with bounded telemetry
	// (model fields, execution telemetry incl. schema-retry reasons, source
	// counts) so a schema-exhausted lane is diagnosable without rerunning the
	// provider. Undefined context fields drop off the wire.
	const bounded = Object.fromEntries(Object.entries(detail).filter(([, value]) => value !== undefined));
	console.error(`A2A_BRIDGE_ERROR=${JSON.stringify(bounded)}`);
	// #2621 P3: piri stderr is relayed redacted, then bounded.
	if (message) console.error(truncateUtf16Safe(redactSecrets(message), 2000));
	process.exit(1);
}

function normalizeResponse(parsed) {
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("piri response JSON must be an object");
	}
	const status = normalizeAnalysisStatus(parsed.status);
	if (!status) throw new Error(`piri response status must be done|blocked, got ${rejectedValueLabel(parsed.status)}`);
	const verdictRaw = safeText(parsed.verdict, "").toLowerCase();
	const verdict = ["pass", "passed", "approve", "approved"].includes(verdictRaw)
		? "pass"
		: ["fail", "failed", "block", "blocked", "reject", "rejected"].includes(verdictRaw)
			? "fail"
			: "";
	return {
		status,
		summary: safeText(parsed.summary, status === "blocked" ? "analysis blocked" : "analysis complete"),
		...normalizeAnalysisLists(parsed),
		// #2351: the structured review-lineage block is validated by the worker
		// producer; pass it through untouched so a fail verdict can be reported.
		...(parsed.reviewLineage && typeof parsed.reviewLineage === "object" && !Array.isArray(parsed.reviewLineage)
		  ? { reviewLineage: parsed.reviewLineage }
		  : {}),
		...(verdict ? { verdict } : {}),
		...(safeText(parsed.doneCommentUrl, "") ? { doneCommentUrl: safeText(parsed.doneCommentUrl) } : {}),
		...(safeText(parsed.blockCommentUrl, "") ? { blockCommentUrl: safeText(parsed.blockCommentUrl) } : {}),
		...(safeText(parsed.startCommentUrl, "") ? { startCommentUrl: safeText(parsed.startCommentUrl) } : {}),
	};
}

/**
 * Run piri with the schema-locked analysis contract. Both lanes share the
 * workdir layout (prompt.md + artifacts/piri-progress.jsonl) so progress-file
 * telemetry and the piri #14 exit-code mapping stay identical.
 */
function runPiri({ prompt, model, thinking, timeoutSec, sessionId, env, native = null }) {
	// Preserve the Docker-default preflight order: do not create a workdir or
	// persist the prompt when its credential is unavailable.
	const dockerAuthFile = native ? "" : requireDockerCredential(env);
	const taskName = sanitizeName(sessionId || `piri-${Date.now()}`);
	const workRoot = safeText(env.A2A_PIRI_WORK_ROOT, native ? DEFAULT_NATIVE_WORK_ROOT : DEFAULT_PIRI_WORK_ROOT);
	const workDir = join(workRoot, taskName);
	mkdirSync(join(workDir, "artifacts"), { recursive: true });
	writeFileSync(join(workDir, "prompt.md"), prompt, "utf8");
	// piri opens progress files in append mode. Reset this invocation's file so
	// a retried/reused session id cannot inherit request counts from an older run.
	writeFileSync(join(workDir, "artifacts", "piri-progress.jsonl"), "", "utf8");
	return native
		? runPiriNative({ model, thinking, timeoutSec, env, workDir, native })
		: runPiriDocker({ model, thinking, timeoutSec, env, workDir, taskName, authFile: dockerAuthFile });
}

/**
 * Docker lane: the task workdir is bind-mounted at /work so the model reads
 * the prompt from a file (no argv budget) and the content-free progress file
 * lands on the host while the task is still running.
 *
 * The prompt is handed over as piri's `@file` argument. Expanding it with
 * `"$(cat /work/prompt.md)"` put the whole prompt in one argv string, so any
 * prompt at or above Linux MAX_ARG_STRLEN (128 KiB) died with "Argument list
 * too long" before piri started (A2A_PIRI_ANALYSIS_MAX_PROMPT_BYTES may be
 * raised past that on docker nodes). `-p` never consumes an `@`-prefixed
 * next argument; piri reads the file itself, in every released runner image.
 */
function runPiriDocker({ model, thinking, timeoutSec, env, workDir, taskName, authFile }) {
	const image = safeText(env.A2A_PIRI_RUNNER_IMAGE, DEFAULT_PIRI_IMAGE);
	const network = safeText(env.A2A_PIRI_NETWORK, "bridge");
	const dockerBin = safeText(env.A2A_PIRI_DOCKER_BIN, "docker");
	const authMountPoint = join(workDir, "piri-home", ".piri", "agent", "auth.json");
	mkdirSync(join(workDir, "piri-home", ".piri", "agent"), { recursive: true });
	writeFileSync(authMountPoint, "", { mode: 0o600 });

	const inner = [
		"set -euo pipefail",
		"export HOME=/work/piri-home",
		`exec piri -p @/work/prompt.md --model ${shellQuote(model)} --thinking ${shellQuote(thinking)} --approve --no-session --output-schema ${IMAGE_SCHEMA_PATH} --progress-file /work/artifacts/piri-progress.jsonl`,
	].join(" && ");

	const containerName = `a2a-piri-analysis-${taskName}-${Date.now()}`;
	const args = [
		"run", "--rm", "--name", containerName,
		"--network", network,
		"-v", `${workDir}:/work`,
		"-v", `${authFile}:/work/piri-home/.piri/agent/auth.json:ro`,
		image,
		"bash", "-c", inner,
	];
	const startedAt = Date.now();
	const child = spawnSync(dockerBin, args, {
		env,
		encoding: "utf8",
		maxBuffer: 50 * 1024 * 1024,
		timeout: (timeoutSec + 30) * 1000,
		killSignal: "SIGKILL",
	});
	// Docker requires a target file for the nested bind mount. It remains empty
	// on the host and is removed after the container exits; credential bytes are
	// never copied into the task workdir.
	rmSync(authMountPoint, { force: true });
	const elapsedMs = Date.now() - startedAt;
	if (child.error || child.signal) {
		spawnSync(dockerBin, ["rm", "-f", containerName], { env, stdio: "ignore" });
	}
	return { child, elapsedMs, workDir };
}

/**
 * Native lane (#1899): run the host piri CLI directly on Docker-less worker
 * hosts, mirroring the host patch bridge (#1886). The worker environment is
 * inherited verbatim, so piri reads its own credential store under $HOME — no
 * credential bytes are copied anywhere. The prompt rides argv under the
 * NATIVE_PROMPT_ARGV_LIMIT_BYTES guard (enforced in main before spawn).
 */
function runPiriNative({ model, thinking, timeoutSec, env, workDir, native }) {
	const args = [
		"-p", readFileSync(join(workDir, "prompt.md"), "utf8"),
		"--model", model,
		"--thinking", thinking,
		"--approve",
		"--no-session",
		"--output-schema", native.schemaPath,
		"--progress-file", join(workDir, "artifacts", "piri-progress.jsonl"),
	];
	const startedAt = Date.now();
	const child = spawnSync(native.piriBin, args, {
		// `--approve` may enable filesystem tools. Keep the native analysis lane
		// rooted in its task workdir rather than the worker installation checkout.
		cwd: workDir,
		env,
		encoding: "utf8",
		maxBuffer: 50 * 1024 * 1024,
		timeout: (timeoutSec + 30) * 1000,
		killSignal: "SIGKILL",
	});
	return { child, elapsedMs: Date.now() - startedAt, workDir };
}

function shellQuote(value) {
	return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function main() {
	const flags = parseArgs(process.argv);
	if (flags.subcommand !== "agent") die("expected OpenClaw-shaped subcommand: agent");
	if (!flags.json) die("expected --json flag");
	const message = safeText(flags.message, "");
	if (!message) die("missing --message");

	const env = process.env;
	let payload;
	try {
		const structured = payloadFromStructuredEnv(env);
		// #2023 fail-closed: when the handler declared the file carrier REQUIRED
		// (truncated excerpt) and it is not readable in this bridge environment,
		// judging from the excerpt alone would silently drop evidence. Surface a
		// classified invocation error instead of degrading quietly.
		if (!structured) {
			const requiredCarrier = declaredRequiredCarrierPath(message);
			if (requiredCarrier) {
				bridgeError({
					code: "analysis_payload_carrier_missing",
					stage: "payload",
					failureShape: "blocked_infra",
					message: `handler declared a required full-payload carrier but it is not readable in this bridge environment: ${requiredCarrier}`,
					context: { declaredCarrierPath: requiredCarrier, envFileSet: Boolean(safeText(env.A2A_ANALYSIS_PAYLOAD_FILE, "")) },
				});
			}
		}
		payload = structured ?? extractPayload(message);
	} catch (error) {
		die(error.message);
	}

	let sourceBundle;
	try {
		sourceBundle = collectSourceBundle(payload, env);
	} catch (error) {
		die(`failed to collect read-only source bundle: ${error.message}`);
	}

	const model = safeText(env.A2A_PIRI_ANALYSIS_MODEL || env.A2A_PIRI_MODEL, DEFAULT_PIRI_MODEL);
	const thinking = safeText(env.A2A_PIRI_ANALYSIS_THINKING || env.A2A_PIRI_THINKING, DEFAULT_PIRI_THINKING);
	// #1899: resolve the exec lane before anything else so configuration
	// mistakes surface as invocation errors, never as a half-configured run.
	let execMode = "docker";
	try {
		execMode = piriExecMode(env);
	} catch (error) {
		bridgeError({
			code: "analysis_bridge_invocation_invalid",
			stage: "preflight",
			failureShape: "handler_artifact_failure",
			message: error instanceof Error ? error.message : String(error),
			elapsedMs: 0,
			context: {
				requestedModel: safeText(flags.model, undefined),
				requestedThinking: safeText(flags.thinking, undefined),
				actualRuntimeModel: model,
				modelInheritanceMode: "bridge_env_pin",
				sourceCarrierStats: sourceCarrierStatsFromEnv(env),
			},
		});
	}
	let native = null;
	if (execMode === "native") {
		const schema = nativeSchemaPath(env);
		if (!isRegularFile(schema)) {
			bridgeError({
				code: "analysis_bridge_invocation_invalid",
				stage: "preflight",
				failureShape: "handler_artifact_failure",
				message: `piri analysis output schema does not exist: ${schema}`,
				elapsedMs: 0,
				context: {
					requestedModel: safeText(flags.model, undefined),
					requestedThinking: safeText(flags.thinking, undefined),
					actualRuntimeModel: model,
					modelInheritanceMode: "bridge_env_pin",
					sourceCarrierStats: sourceCarrierStatsFromEnv(env),
				},
			});
		}
		const credential = nativeCredentialFile(env);
		if (!isRegularFile(credential)) {
			bridgeError({
				code: "analysis_bridge_credential_unavailable",
				stage: "preflight",
				failureShape: "handler_artifact_failure",
				message: `piri credential file does not exist: ${credential || "$HOME/.piri/agent/auth.json"}`,
				elapsedMs: 0,
				context: {
					requestedModel: safeText(flags.model, undefined),
					requestedThinking: safeText(flags.thinking, undefined),
					actualRuntimeModel: model,
					modelInheritanceMode: "bridge_env_pin",
					sourceCarrierStats: sourceCarrierStatsFromEnv(env),
				},
			});
		}
		native = { piriBin: resolveNativePiriBin(env), schemaPath: schema };
	}
	// #1725 finding 1 / #1815 item 1: bounded diagnostic context attached to
	// every failure record so a schema-exhausted lane carries the model fields,
	// source counts, and (once the run started) execution telemetry including
	// the classified schema-retry reasons — no provider rerun needed to explain
	// the failure. Mirrors the requested/actual split of the success path.
	const failureContext = (extra = {}) => ({
		requestedModel: safeText(flags.model, undefined),
		requestedThinking: safeText(flags.thinking, undefined),
		actualRuntimeModel: model,
		modelInheritanceMode: "bridge_env_pin",
		sourceCarrierStats: sourceCarrierStatsFromEnv(env),
		...extra,
	});
	const timeoutSec = positiveIntegerEnv(flags.timeout || env.A2A_PIRI_ANALYSIS_TIMEOUT_SEC, DEFAULT_TIMEOUT_SEC);
	const prompt = applyPiriPromptBudget(
		buildPiriPrompt({ message, payload, sourceBundle, flags, model, thinking }),
		env,
	);
	// Native lane: the prompt rides a single argv element, so guard the kernel
	// per-argument limit here instead of surfacing E2BIG at spawn.
	if (execMode === "native" && Buffer.byteLength(prompt, "utf8") > NATIVE_PROMPT_ARGV_LIMIT_BYTES) {
		bridgeError({
			code: "analysis_bridge_invocation_invalid",
			stage: "preflight",
			failureShape: "handler_artifact_failure",
			message: `native exec prompt is ${Buffer.byteLength(prompt, "utf8")} bytes, above the ${NATIVE_PROMPT_ARGV_LIMIT_BYTES}-byte per-argument argv budget; lower A2A_PIRI_ANALYSIS_MAX_PROMPT_BYTES or use the docker lane`,
			elapsedMs: 0,
			context: failureContext(),
		});
	}

	let invocation;
	try {
		invocation = runPiri({ prompt, model, thinking, timeoutSec, sessionId: safeText(flags["session-id"], ""), env, native });
	} catch (error) {
		bridgeError({
			code: "analysis_bridge_credential_unavailable",
			stage: "preflight",
			failureShape: "handler_artifact_failure",
			message: error instanceof Error ? error.message : String(error),
			elapsedMs: 0,
			context: failureContext(),
		});
	}
	const { child, elapsedMs, workDir } = invocation;
	const executionTelemetry = piriExecutionTelemetry(join(workDir, "artifacts", "piri-progress.jsonl"), elapsedMs);
	const invocationFailureContext = () => failureContext({ executionTelemetry });

	if (child.error) {
		bridgeError({
			code: "analysis_bridge_spawn_failed",
			stage: "spawn",
			failureShape: "handler_artifact_failure",
			message: child.error.message,
			elapsedMs,
			context: invocationFailureContext(),
		});
	}
	if (child.signal || child.status === null) {
		bridgeError({
			code: "analysis_bridge_timeout",
			stage: "invoke",
			failureShape: "provider_or_model_failure",
			message: `piri analysis run killed by signal ${child.signal || "unknown"}`,
			elapsedMs,
			context: invocationFailureContext(),
		});
	}
	if (child.status === 2) {
		bridgeError({
			code: "analysis_bridge_invocation_invalid",
			stage: "invoke",
			failureShape: "handler_artifact_failure",
			message: safeText(child.stderr, "piri exited 2 (usage/config error)"),
			elapsedMs,
			context: invocationFailureContext(),
		});
	}
	// jinwon-int/piri#14 stable exit contract: 3 = provider/request failure,
	// 4 = output schema unsatisfied within the attempt budget.
	if (child.status === 3) {
		bridgeError({
			code: "analysis_bridge_provider_failure",
			stage: "invoke",
			failureShape: "provider_or_model_failure",
			message: safeText(child.stderr, "piri exited 3 (provider/request failure)"),
			elapsedMs,
			context: invocationFailureContext(),
		});
	}
	if (child.status === 4) {
		bridgeError({
			code: "analysis_bridge_schema_unsatisfied",
			stage: "validate",
			failureShape: "provider_or_model_failure",
			message: safeText(child.stderr, "piri could not satisfy the output schema within the attempt budget"),
			elapsedMs,
			context: invocationFailureContext(),
		});
	}
	if (child.status !== 0) {
		// Pre-contract piri builds returned 1 for provider and schema failures
		// alike; treat any other non-zero as an internal harness failure.
		bridgeError({
			code: "analysis_bridge_internal_error",
			stage: "invoke",
			failureShape: "provider_or_model_failure",
			message: safeText(child.stderr, `piri exited ${child.status} (internal error)`),
			elapsedMs,
			context: invocationFailureContext(),
		});
	}

	let parsed;
	try {
		parsed = JSON.parse(safeText(child.stdout, ""));
	} catch {
		bridgeError({
			code: "analysis_bridge_invalid_json",
			stage: "extract",
			failureShape: "provider_or_model_failure",
			message: "schema-locked piri stdout was not valid JSON (contract regression)",
			elapsedMs,
			context: invocationFailureContext(),
		});
	}

	let response;
	try {
		response = {
			...normalizeResponse(parsed),
			bridgeAdapter: "piri",
			bridgeContractVersion: BRIDGE_CONTRACT_VERSION,
			requestedModel: safeText(flags.model, undefined),
			requestedThinking: safeText(flags.thinking, undefined),
			actualRuntimeModel: model,
			modelInheritanceMode: "bridge_env_pin",
			executionTelemetry,
			// #2403: harness fingerprint (this file's sha256, runtime piri, the pinned model).
			harness: buildAnalysisHarness({ bridgeFile: BRIDGE_FILE, runtime: "piri", model, env: process.env }),
		};
		response.completion = analysisCompletionMarker(response.status, response.recoverySource);
	} catch (error) {
		bridgeError({
			code: "analysis_bridge_invalid_shape",
			stage: "validate",
			failureShape: "provider_or_model_failure",
			message: error.message,
			elapsedMs,
			context: invocationFailureContext(),
		});
	}

	process.stdout.write(JSON.stringify({ payloads: [{ text: JSON.stringify(response) }] }));
}

const isDirectRun = process.argv[1] && import.meta.url === `file://${resolve(process.argv[1])}`;
if (isDirectRun) main();

export const __test = Object.freeze({
	extractPayload,
	declaredRequiredCarrierPath,
	payloadFromStructuredEnv,
	collectSourceBundle,
	buildPiriPrompt,
	normalizeResponse,
	applyPiriPromptBudget,
	parseArgs,
	sanitizeName,
});
