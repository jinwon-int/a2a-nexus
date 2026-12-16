/**
 * Read-only analysis payload + source-bundle assembly shared by analysis
 * bridges (jinwon-int/a2a-nexus#2295).
 *
 * The behavior was lifted verbatim from piri-a2a-analysis-bridge.mjs (#1880,
 * #1891, #2005, #2023 semantics included); the only change is that the
 * bridge-specific env prefix (A2A_PIRI_ANALYSIS_* / A2A_DANSO_ANALYSIS_*) is a
 * parameter instead of a literal (the limit env warnings came later, #2533).
 * Both the danso and the piri bridge import this module (piri since #2621,
 * which removed its private copy); analysis-source-bundle.test.mjs pins the
 * observable behavior with fixture snapshots recorded from that former piri
 * copy. The hermes bridge imports the payload/repo/path helpers (safeText,
 * parseJsonObject, extractBalancedJson, extractPayload, parseRepoMap, toArray,
 * collectRepos, collectPathValues, isSafeRelativePath, insideRoot, walkTree,
 * resolveRepoRoot, defaultAnalysisPaths) since #2621 P4a, but keeps its own
 * collectSourceBundle, readTextFile and prompt view. A change to this module
 * changes the danso bridge, the piri bridge, those hermes helpers and the task
 * handler (which imports ENV_WARNING_LINE_RE) together.
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { sliceUtf8AtBoundary } from "./utf8-byte-budget.mjs";

export const DEFAULT_MAX_FILES = 16;
export const DEFAULT_MAX_FILE_BYTES = 24 * 1024;
export const DEFAULT_MAX_TOTAL_BYTES = 160 * 1024;
export const DEFAULT_MAX_TREE_ENTRIES = 80;

export function safeText(value, fallback = "") {
	return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

const warnedEnvNames = new Set();

// #2535/#2536: the env-warning line contract, defined once. The task handler
// imports ENV_WARNING_LINE_RE to move these lines after the real failure. The
// source prefix and the env name are checked against the same character
// classes the regex is built from, so every non-empty string
// formatEnvWarningLine returns - and therefore every line positiveIntegerEnv
// writes - is a single line matching ENV_WARNING_LINE_RE. The regex covers the
// line up to "(not a positive integer)"; the fallback text after it is not
// part of the match (it only has CR/LF replaced so it cannot start a new line).
const ENV_WARNING_SOURCE_CHARS = String.raw`[\w.-]+`;
const ENV_WARNING_NAME_CHARS = "A-Z0-9_";
export const ENV_WARNING_DEFAULT_SOURCE = "a2a-analysis-source-bundle";
export const ENV_WARNING_SOURCE_RE = new RegExp(`^${ENV_WARNING_SOURCE_CHARS}$`);
export const ENV_WARNING_NAME_RE = new RegExp(`^[${ENV_WARNING_NAME_CHARS}]+$`);
export const ENV_WARNING_LINE_RE = new RegExp(`^${ENV_WARNING_SOURCE_CHARS}: ignoring [${ENV_WARNING_NAME_CHARS}]+ \\(not a positive integer\\)`);
// collectSourceBundle env-family prefixes (code constants such as
// "A2A_DANSO_ANALYSIS"): every `${prefix}_${suffix}` name stays in the class.
const ENV_PREFIX_RE = new RegExp(`^[A-Z][${ENV_WARNING_NAME_CHARS}]*$`);

function envWarningSource(source) {
	return typeof source === "string" && ENV_WARNING_SOURCE_RE.test(source) ? source : ENV_WARNING_DEFAULT_SOURCE;
}

/**
 * One env-rejection warning line (no trailing newline). An empty, non-string
 * or out-of-class `source` (e.g. "a b", "x:y") uses ENV_WARNING_DEFAULT_SOURCE
 * instead of throwing. A `name` outside ENV_WARNING_NAME_RE (a caller bug:
 * names are code constants) returns "" so no unrecognisable line is written.
 * Only the name and the default are printed.
 */
export function formatEnvWarningLine(source, name, fallback) {
	if (typeof name !== "string" || !ENV_WARNING_NAME_RE.test(name)) return "";
	const fallbackText = String(fallback).replace(/[\r\n]+/g, " ");
	return `${envWarningSource(source)}: ignoring ${name} (not a positive integer); falling back to the default ${fallbackText}`;
}

/**
 * Parse a positive-integer limit, falling back when the value does not floor
 * to >= 1. With the optional `name`, a non-blank rejected value is reported
 * once per name on stderr (#2531/#2533 D1) - the name and the default only,
 * never the value. An unset or blank value is not a rejection, and callers
 * that pass no name stay silent. The return value never depends on `name`.
 * `options.source` (default ENV_WARNING_DEFAULT_SOURCE) prefixes the warning
 * line so it names the reporting bridge; an invalid source falls back to the
 * default and `options` may be null/undefined (#2535). The line is written by
 * formatEnvWarningLine and matches ENV_WARNING_LINE_RE; a name outside
 * ENV_WARNING_NAME_RE prints nothing (#2536).
 */
export function positiveIntegerEnv(value, fallback, name, options) {
	// #2528 B7: a value that floors to 0 (e.g. "0.5") is not a positive
	// integer; use the fallback instead of silently disabling a limit.
	const parsed = Math.floor(Number(value));
	if (Number.isFinite(parsed) && parsed >= 1) return parsed;
	if (name && String(value ?? "").trim() !== "" && !warnedEnvNames.has(name)) {
		const line = formatEnvWarningLine((options ?? {}).source, name, fallback);
		if (line) {
			warnedEnvNames.add(name);
			process.stderr.write(`${line}\n`);
		}
	}
	return fallback;
}

/** Test-only: re-arm the once-per-name env warnings of positiveIntegerEnv. */
export function __resetEnvWarningsForTest() {
	warnedEnvNames.clear();
}

export function parseJsonObject(text, label = "JSON") {
	try {
		const parsed = JSON.parse(text);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error(`${label} must be an object`);
		}
		return parsed;
	} catch (error) {
		throw new Error(`invalid ${label}: ${error.message}`);
	}
}

export function extractBalancedJson(text, startIndex) {
	const first = text.slice(startIndex).search(/[\[{]/);
	if (first < 0) return "";
	const absoluteStart = startIndex + first;
	const opener = text[absoluteStart];
	const closer = opener === "{" ? "}" : "]";
	let depth = 0;
	let inString = false;
	let escape = false;
	for (let i = absoluteStart; i < text.length; i += 1) {
		const char = text[i];
		if (escape) {
			escape = false;
			continue;
		}
		if (char === "\\") {
			escape = true;
			continue;
		}
		if (char === '"') {
			inString = !inString;
			continue;
		}
		if (inString) continue;
		if (char === opener) depth += 1;
		if (char === closer) {
			depth -= 1;
			if (depth === 0) return text.slice(absoluteStart, i + 1);
		}
	}
	return "";
}

export function extractPayload(message) {
	const marker = /Payload JSON\s*:/i.exec(message);
	if (!marker) return {};
	const jsonText = extractBalancedJson(message, marker.index + marker[0].length);
	if (!jsonText) return {};
	try {
		return parseJsonObject(jsonText, "Payload JSON");
	} catch (error) {
		throw new Error(`could not parse task Payload JSON: ${error.message}`);
	}
}

/**
 * #2023: the handler stamps `A2A_PAYLOAD_CARRIER_REQUIRED=<path>` when the
 * prompt payload excerpt is truncated and the file carrier is therefore the
 * only complete evidence source.
 */
export function declaredRequiredCarrierPath(message) {
	const match = /A2A_PAYLOAD_CARRIER_REQUIRED=(\S+)/.exec(message || "");
	return match ? safeText(match[1], "").trim() : "";
}

/** Full-payload carrier (A2A_ANALYSIS_PAYLOAD_FILE, payload_file mode). */
export function payloadFromStructuredEnv(env = process.env) {
	const path = safeText(env.A2A_ANALYSIS_PAYLOAD_FILE, "");
	if (!path) return undefined;
	if (!existsSync(path)) throw new Error(`A2A_ANALYSIS_PAYLOAD_FILE does not exist: ${path}`);
	return parseJsonObject(readFileSync(path, "utf8"), "A2A_ANALYSIS_PAYLOAD_FILE");
}

export function parseRepoMap(env, prefix) {
	const raw = safeText(env.A2A_ANALYSIS_REPO_MAP_JSON || env[`${prefix}_REPO_MAP_JSON`], "");
	const map = new Map();
	if (raw) {
		const parsed = parseJsonObject(raw, "A2A_ANALYSIS_REPO_MAP_JSON");
		for (const [repo, path] of Object.entries(parsed)) {
			if (typeof path === "string" && path.trim()) map.set(repo, resolve(path));
		}
	}
	const defaultRoot = safeText(env.A2A_ANALYSIS_REPO_ROOT || env[`${prefix}_REPO_ROOT`], "");
	if (defaultRoot) map.set("__default__", resolve(defaultRoot));
	return map;
}

export function toArray(value) {
	if (Array.isArray(value)) return value;
	if (typeof value === "string" && value.trim()) return [value];
	return [];
}

function repoFromEvidenceRef(ref) {
	const text = safeText(ref, "");
	if (!text) return "";
	const explicit = /^repo:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/.exec(text);
	if (explicit) return explicit[1];
	const github = /github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:[\/#?]|$)/.exec(text);
	if (github) return github[1];
	const pathScoped = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+):[^\s]+/.exec(text);
	if (pathScoped) return pathScoped[1];
	return "";
}

export function collectRepos(payload) {
	const repos = [];
	for (const value of toArray(payload.repo)) repos.push({ name: value });
	for (const value of toArray(payload.repository)) repos.push({ name: value });
	for (const value of toArray(payload.repos)) {
		if (typeof value === "string") repos.push({ name: value });
		else if (value && typeof value === "object") repos.push({ name: safeText(value.repo || value.repository || value.name), spec: value });
	}
	for (const ref of toArray(payload.evidenceRefs)) {
		const repo = repoFromEvidenceRef(ref);
		if (repo) repos.push({ name: repo });
	}
	return repos.filter((item, index, arr) => item.name && arr.findIndex((other) => other.name === item.name) === index);
}

export function collectPathValues(source) {
	const keys = [
		"path", "paths", "file", "files", "sourcePath", "sourcePaths", "analysisPath", "analysisPaths",
		"targetPath", "targetPaths", "targetFile", "targetFiles", "evidencePath", "evidencePaths",
		"readOnlyPath", "readOnlyPaths", "codePath", "codePaths",
	];
	const paths = [];
	for (const key of keys) {
		for (const item of toArray(source?.[key])) {
			if (typeof item === "string") paths.push(item);
			else if (item && typeof item === "object") {
				const nested = safeText(item.path || item.file || item.name, "");
				if (nested) paths.push(nested);
			}
		}
	}
	return paths;
}

export function isSafeRelativePath(candidate) {
	if (!candidate || typeof candidate !== "string") return false;
	if (candidate.includes("\0")) return false;
	if (isAbsolute(candidate)) return false;
	const normalized = candidate.replace(/\\/g, "/");
	return !normalized.split("/").some((part) => part === "..") && normalized !== ".";
}

export function insideRoot(root, candidate) {
	const rel = relative(root, candidate);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function readTextFile(path, maxBytes) {
	const buffer = readFileSync(path);
	const truncated = buffer.length > maxBytes;
	const sliced = truncated ? sliceUtf8AtBoundary(buffer, maxBytes) : buffer;
	const content = sliced.toString("utf8");
	return { content, truncated, bytes: buffer.length };
}

export function walkTree(root, maxEntries) {
	const out = [];
	const ignored = new Set([".git", "node_modules", ".venv", "venv", "dist", "build", "__pycache__", ".pytest_cache"]);
	function walk(dir, prefix = "") {
		if (out.length >= maxEntries) return;
		let entries = [];
		try {
			entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		} catch {
			return;
		}
		for (const entry of entries) {
			if (out.length >= maxEntries) return;
			if (ignored.has(entry.name)) continue;
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			out.push(entry.isDirectory() ? `${rel}/` : rel);
			if (entry.isDirectory()) walk(join(dir, entry.name), rel);
		}
	}
	walk(root);
	return out;
}

export function resolveRepoRoot(repoName, repoMap) {
	if (repoMap.has(repoName)) return repoMap.get(repoName);
	if (repoMap.has(`github.com/${repoName}`)) return repoMap.get(`github.com/${repoName}`);
	if (repoMap.has("__default__")) return repoMap.get("__default__");
	const cwd = resolve(process.cwd());
	if (basename(cwd) === repoName.split("/").pop()) return cwd;
	return "";
}

export function defaultAnalysisPaths(payload) {
	const issues = toArray(payload.issues).map((issue) => String(issue));
	const assignment = safeText(payload.assignment, "");
	const evidenceRefs = toArray(payload.evidenceRefs).map((ref) => String(ref));
	const text = `${assignment}\n${issues.join("\n")}\n${evidenceRefs.join("\n")}`;
	const paths = ["package.json", "README.md"];
	// #1341 and A2AD evidence-comment tasks need the analysis bridge and GitHub
	// evidence formatting flow, not just generic src tree entries that may exhaust
	// the prompt budget before reaching the bridge files.
	if (/1341|evidence[_ -]?comment|analysis[_ -]?bridge|github/i.test(text)) {
		paths.push(
			"scripts/hermes-a2a-analysis-bridge.mjs",
			"scripts/hermes-a2a-analysis-bridge.test.mjs",
			"scripts/a2a-dispatch-helper.mjs",
			"scripts/team1-dispatch-wrapper.mjs",
			"src/github/terminal-brief-evidence.ts",
			"src/github/terminal-brief-evidence.test.ts",
			"src/github/types.ts",
		);
	}
	// #1351 terminal_brief_sidecar/orchestration consolidation tasks need the
	// script inventory tool and representative stage scripts before a worker can
	// make a safe no-delete consolidation recommendation.
	if (/1351|scripts[_ -]?inventory|terminal[_ -]?brief[_ -]?sidecar|orchestration[_ -]?intelligence/i.test(text)) {
		paths.push(
			"scripts/npm-scripts-inventory.mjs",
			"docs/npm-scripts-inventory.md",
			"scripts/terminal-brief-sidecar-integration-rehearsal.mjs",
			"scripts/terminal-brief-sidecar-dry-run-gate.mjs",
			"scripts/orchestration-intelligence-worker-subagent-spawn-authorization-bridge.mjs",
		);
	}
	// #1354 license tasks need the readiness document in addition to package/README.
	if (/1354|license|public\/stable|public-stable/i.test(text)) {
		paths.push("docs/public-stable-readiness.md", "LICENSE");
	}
	return [...new Set(paths)];
}

function collectEmbeddedSourceEvidence(payload) {
	const candidates = [];
	for (const item of toArray(payload.embeddedSourceEvidence)) candidates.push(item);
	const sourceBundle = payload.sourceBundle;
	if (sourceBundle && typeof sourceBundle === "object" && !Array.isArray(sourceBundle)) {
		for (const item of toArray(sourceBundle.files)) candidates.push(item);
	}
	for (const item of toArray(payload.sourceEvidence)) candidates.push(item);
	return candidates;
}

/**
 * #1891 / #1880: resolve a detached `contentRef` host-side. Fail-closed: a
 * declared contentRef that is non-absolute, missing, or escapes the payload
 * directory is a hard error, never a silent skip.
 */
function resolveDetachedContentRef(item, contentRefRoot) {
	const ref = item?.contentRef;
	if (!ref || typeof ref !== "object" || Array.isArray(ref)) return undefined;
	const refPath = safeText(ref.path, "");
	if (!refPath || refPath.includes("\0") || !isAbsolute(refPath)) {
		throw new Error(`contentRef path must be an absolute path: ${refPath || "<empty>"}`);
	}
	if (!contentRefRoot) {
		throw new Error(`contentRef ${refPath} requires the payload-file carrier (A2A_ANALYSIS_PAYLOAD_FILE)`);
	}
	let realRoot;
	let realRef;
	try {
		realRoot = realpathSync(contentRefRoot);
		realRef = realpathSync(refPath);
	} catch {
		throw new Error(`contentRef file is unreadable: ${refPath}`);
	}
	if (!insideRoot(realRoot, realRef)) {
		throw new Error(`contentRef path escapes the payload directory: ${refPath}`);
	}
	if (!statSync(realRef).isFile()) {
		throw new Error(`contentRef path is not a regular file: ${refPath}`);
	}
	return readFileSync(realRef, "utf8");
}

function normalizeEmbeddedSourceFile(item, fallbackRepo, maxFileBytes, remainingBytes, contentRefRoot = "") {
	if (!item || typeof item !== "object" || Array.isArray(item)) return { warning: "skipped malformed embedded source evidence" };
	const repo = safeText(item.repo || item.repository || fallbackRepo || "embedded", "embedded");
	const path = safeText(item.path || item.file || item.name, "");
	if (!isSafeRelativePath(path)) return { warning: `skipped unsafe embedded source path: ${path || "<empty>"}` };
	let rawContent = typeof item.content === "string" ? item.content : typeof item.text === "string" ? item.text : "";
	if (!rawContent) {
		const detached = resolveDetachedContentRef(item, contentRefRoot);
		if (detached !== undefined) rawContent = detached;
	}
	if (!rawContent) return { warning: `skipped empty embedded source file: ${repo}:${path}` };
	const maxBytes = Math.max(0, Math.min(maxFileBytes, remainingBytes));
	const buffer = Buffer.from(rawContent, "utf8");
	const truncated = buffer.length > maxBytes;
	// #2005: byte-capped cuts land on a UTF-8 character boundary.
	const content = sliceUtf8AtBoundary(buffer, maxBytes).toString("utf8");
	return { file: { repo, path, content, truncated, bytes: buffer.length } };
}

/**
 * Collect the read-only source bundle for one analysis task.
 *
 * `prefix` names the bridge-specific env family, e.g. "A2A_DANSO_ANALYSIS" reads
 * A2A_DANSO_ANALYSIS_MAX_FILES; each limit falls back to the matching
 * A2A_HERMES_ANALYSIS_* value and then to the default, exactly as the piri
 * bridge does for A2A_PIRI_ANALYSIS_*. The optional `source` names the bridge
 * in the limit env warnings (positiveIntegerEnv prefix, default
 * ENV_WARNING_DEFAULT_SOURCE), so a bridge reports all of its env warnings
 * under one prefix (#2535). `prefix` must match /^[A-Z][A-Z0-9_]*$/ so every
 * env name it builds stays in the warning-line name class (#2536).
 */
export function collectSourceBundle(payload, env, { prefix, source } = {}) {
	if (typeof prefix !== "string" || !ENV_PREFIX_RE.test(prefix)) {
		throw new Error("collectSourceBundle requires an env prefix matching /^[A-Z][A-Z0-9_]*$/");
	}
	const repoMap = parseRepoMap(env, prefix);
	const repos = collectRepos(payload);
	if (repos.length === 0 && repoMap.has("__default__")) repos.push({ name: "__default__" });

	// #2533 D2: warn under the name of the variable actually read (the first
	// non-empty of the bridge-prefixed and the A2A_HERMES_ANALYSIS_ name).
	const limit = (suffix, fallback) => {
		const prefixedName = `${prefix}_${suffix}`;
		const name = env[prefixedName] ? prefixedName : `A2A_HERMES_ANALYSIS_${suffix}`;
		return positiveIntegerEnv(env[name], fallback, name, { source });
	};
	const maxFiles = limit("MAX_FILES", DEFAULT_MAX_FILES);
	const maxFileBytes = limit("MAX_FILE_BYTES", DEFAULT_MAX_FILE_BYTES);
	const maxTotalBytes = limit("MAX_TOTAL_BYTES", DEFAULT_MAX_TOTAL_BYTES);
	const maxTreeEntries = limit("MAX_TREE_ENTRIES", DEFAULT_MAX_TREE_ENTRIES);

	const files = [];
	const warnings = [];
	let totalBytes = 0;

	const fallbackRepo = safeText(payload.repo || payload.repository || "embedded", "embedded");
	// #1891: contentRef detach files live under the payload file's directory.
	const payloadFilePath = safeText(env.A2A_ANALYSIS_PAYLOAD_FILE, "");
	const contentRefRoot = payloadFilePath ? dirname(resolve(payloadFilePath)) : "";
	for (const embedded of collectEmbeddedSourceEvidence(payload)) {
		if (files.length >= maxFiles || totalBytes >= maxTotalBytes) break;
		const remaining = Math.max(0, maxTotalBytes - totalBytes);
		const normalized = normalizeEmbeddedSourceFile(embedded, fallbackRepo, maxFileBytes, remaining, contentRefRoot);
		if (normalized.warning) {
			warnings.push(normalized.warning);
			continue;
		}
		if (normalized.file) {
			files.push(normalized.file);
			totalBytes += Math.min(normalized.file.bytes, maxFileBytes, remaining);
		}
	}

	for (const repo of repos) {
		const root = resolveRepoRoot(repo.name, repoMap);
		if (!root || !existsSync(root)) {
			warnings.push(`repo root unavailable for ${repo.name}`);
			continue;
		}
		const requested = [...collectPathValues(payload), ...collectPathValues(repo.spec || {})];
		const paths = requested.length > 0 ? requested : defaultAnalysisPaths(payload);
		for (const rawPath of paths) {
			if (files.length >= maxFiles || totalBytes >= maxTotalBytes) break;
			if (!isSafeRelativePath(rawPath)) {
				warnings.push(`skipped unsafe path: ${rawPath}`);
				continue;
			}
			const absolute = resolve(root, rawPath);
			if (!insideRoot(root, absolute)) {
				warnings.push(`skipped path outside repo: ${rawPath}`);
				continue;
			}
			if (!existsSync(absolute)) {
				warnings.push(`missing path: ${repo.name}:${rawPath}`);
				continue;
			}
			const stat = statSync(absolute);
			if (stat.isDirectory()) {
				const tree = walkTree(absolute, Math.min(maxTreeEntries, maxFiles - files.length));
				for (const child of tree) {
					if (files.length >= maxFiles || totalBytes >= maxTotalBytes) break;
					if (child.endsWith("/")) continue;
					const childRel = `${rawPath.replace(/\/$/, "")}/${child}`;
					const childAbs = resolve(root, childRel);
					if (!insideRoot(root, childAbs)) continue;
					let childStat;
					try { childStat = statSync(childAbs); } catch { continue; }
					if (!childStat.isFile()) continue;
					const remaining = Math.max(0, maxTotalBytes - totalBytes);
					if (remaining <= 0) break;
					const read = readTextFile(childAbs, Math.min(maxFileBytes, remaining));
					totalBytes += Math.min(read.bytes, maxFileBytes, remaining);
					files.push({ repo: repo.name, path: childRel, ...read });
				}
			} else if (stat.isFile()) {
				const remaining = Math.max(0, maxTotalBytes - totalBytes);
				if (remaining <= 0) break;
				const read = readTextFile(absolute, Math.min(maxFileBytes, remaining));
				totalBytes += Math.min(read.bytes, maxFileBytes, remaining);
				files.push({ repo: repo.name, path: rawPath, ...read });
			}
		}
	}

	return { files, warnings, limits: { maxFiles, maxFileBytes, maxTotalBytes, maxTreeEntries } };
}

// ---------------------------------------------------------------------------
// #2301: prompt-side payload view. The worker handler embeds the full payload
// JSON (source carriers included) in the task message, and bridges also print
// a "Task payload JSON" section, so a bundle's file content used to reach the
// model three times (payload section, worker message, source sections). The
// 2026-10-02 danso canary paid for that with a 32.6KB prompt for 8KB of source
// and a provider timeout. These helpers keep the structural payload but replace
// every source carrier's content with {repo, path, bytes, hasContent} so file
// content appears exactly once — in the bridge's read-only source sections.
// ---------------------------------------------------------------------------

const SOURCE_CARRIER_KEYS = ["sourceFiles", "sourceEvidence", "embeddedSourceEvidence"];
const CONTENT_OMITTED_NOTE = "source content omitted here; it is shown exactly once in the Read-only source bundle sections";
// #2303 item 2: the nested-carrier defense walks the whole payload; bound the
// walk so a pathological (never JSON-real) depth cannot turn into a hang.
const MAX_CARRIER_WALK_DEPTH = 24;

/** First non-empty string: #2303 item 3 — an empty `content` must not hide a populated `text`. */
function firstNonEmptyString(...values) {
	for (const value of values) {
		if (typeof value === "string" && value.length > 0) return value;
	}
	return "";
}

function carrierContent(item) {
	return firstNonEmptyString(item.content, item.text);
}

/**
 * A carrier-shaped item: an identifying field plus a string body it would
 * carry into a prompt. The nested defense only rewrites these shapes, so an
 * unrelated long string anywhere else in the payload survives untouched.
 */
function isCarrierShapedItem(item) {
	if (!item || typeof item !== "object" || Array.isArray(item)) return false;
	const identified = safeText(item.repo || item.repository || item.path || item.file || item.name, "") !== "";
	return identified && carrierContent(item) !== "";
}

/** Object-form carrier (`{ files: [...] }`) — the shape summarizeSourceCarriersForPrompt already accepts. */
function isFilesFormCarrier(value) {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value)
		&& !isCarrierShapedItem(value) && value.files !== undefined;
}

function summarizeSourceCarrierItem(item) {
	if (typeof item === "string") return { path: item, bytes: 0, hasContent: false };
	if (!item || typeof item !== "object" || Array.isArray(item)) return null;
	const repo = safeText(item.repo || item.repository, "");
	const path = safeText(item.path || item.file || item.name, "");
	const content = carrierContent(item);
	const rawRef = item.contentRef ?? item.contentPath;
	const contentRef = typeof rawRef === "object" && rawRef !== null ? safeText(rawRef.path || rawRef.file, "") : safeText(rawRef, "");
	// Idempotent on an already-summarized item (bytes/hasContent carried over),
	// so re-summarizing a summary never rewrites numbers toward zero.
	const bytes = content ? Buffer.byteLength(content, "utf8") : (Number.isInteger(item.bytes) && item.bytes >= 0 ? item.bytes : 0);
	const hasContent = content.length > 0 || item.hasContent === true;
	return {
		...(repo ? { repo } : {}),
		...(path ? { path } : {}),
		bytes,
		hasContent,
		...(contentRef ? { contentRef } : {}),
		...(item.truncated ? { truncated: true } : {}),
	};
}

/** `{ files, fileCount }` summary of a carrier array or `{ files: [...] }` object. */
export function summarizeSourceCarriersForPrompt(value) {
	const files = [];
	for (const item of toArray(value?.files ?? value)) {
		const summary = summarizeSourceCarrierItem(item);
		if (summary) files.push(summary);
	}
	return { files, fileCount: files.length };
}

/**
 * Rewrite one carrier-shaped value in place: arrays and single carrier objects
 * become summary arrays (with the adjacent `<key>ContentOmitted` note),
 * object-form carriers keep their shape with `files` replaced. Returns false
 * when the value is not a carrier, leaving it for the nested walk.
 */
function summarizeCarrierEntry(node, key) {
	const value = node[key];
	if (value === undefined || value === null) return false;
	// A single carrier object is a one-element carrier; toArray deliberately
	// refuses bare objects, so wrap it here (#2303 item 1).
	const files = isCarrierShapedItem(value)
		? [summarizeSourceCarrierItem(value)]
		: summarizeSourceCarriersForPrompt(value).files;
	if (Array.isArray(value) || isCarrierShapedItem(value)) {
		node[key] = files;
		if (node[`${key}ContentOmitted`] === undefined) node[`${key}ContentOmitted`] = CONTENT_OMITTED_NOTE;
	} else if (isFilesFormCarrier(value)) {
		node[key] = { ...value, files, contentOmitted: CONTENT_OMITTED_NOTE };
	} else {
		return false;
	}
	return true;
}

/**
 * #2303 item 2: carriers at unlisted positions (`payload.task.sourceFiles`, a
 * carrier object inside an array) used to pass straight through with their
 * content raw. One targeted walk — known carrier keys and carrier-shaped
 * items only — closes that gap; each position is visited exactly once, so an
 * already-rewritten value is never re-summarized.
 */
function normalizeNestedCarriers(node, depth) {
	if (!node || typeof node !== "object" || depth > MAX_CARRIER_WALK_DEPTH) return;
	if (Array.isArray(node)) {
		for (let index = 0; index < node.length; index += 1) {
			const item = node[index];
			if (isCarrierShapedItem(item)) node[index] = summarizeSourceCarrierItem(item);
			else normalizeNestedCarriers(item, depth + 1);
		}
		return;
	}
	for (const key of Object.keys(node)) {
		if (SOURCE_CARRIER_KEYS.includes(key) && summarizeCarrierEntry(node, key)) continue;
		const value = node[key];
		if (isCarrierShapedItem(value)) node[key] = summarizeSourceCarrierItem(value);
		else normalizeNestedCarriers(value, depth + 1);
	}
}

/** Deep copy of `payload` with every source carrier's content replaced by a summary. */
export function payloadForPrompt(payload) {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload ?? {};
	const copy = structuredClone(payload);
	if (copy.sourceBundle && typeof copy.sourceBundle === "object" && !Array.isArray(copy.sourceBundle)) {
		copy.sourceBundle = {
			...copy.sourceBundle,
			files: summarizeSourceCarriersForPrompt(copy.sourceBundle).files,
			contentOmitted: CONTENT_OMITTED_NOTE,
		};
	}
	normalizeNestedCarriers(copy, 1);
	return copy;
}

/**
 * The worker message with its embedded `Payload JSON …:` block rewritten
 * through `payloadForPrompt`. The block is located by the handler's marker and
 * a string-aware balanced-JSON scan; a truncated (unbalanced) excerpt or a
 * message without the marker is returned unchanged. When the embedded block
 * parses, its own content is summarized so the rewrite never invents fields;
 * otherwise `payload` (the bridge's resolved payload) is used.
 */
export function messageForPrompt(message, payload) {
	const text = String(message ?? "");
	const marker = /Payload JSON[^\n:]*:/i.exec(text);
	if (!marker) return text;
	const start = marker.index + marker[0].length;
	const jsonText = extractBalancedJson(text, start);
	if (!jsonText) return text;
	const jsonStart = text.indexOf(jsonText, start);
	let embedded = payload;
	try {
		embedded = JSON.parse(jsonText);
	} catch {
		// keep the resolved payload
	}
	const replacement = JSON.stringify(payloadForPrompt(embedded), null, 2);
	// #2303 item 4: the handler labels the block with the ORIGINAL payload
	// size; rewrite that label so the number describes the block actually
	// shown. The excerpt label carries no stale number and is kept as-is.
	const relabeled = /Payload JSON \(full; \d+ chars\):/i.test(marker[0])
		? `Payload JSON (summarized; ${replacement.length} chars):`
		: marker[0];
	return `${text.slice(0, marker.index)}${relabeled}\n${replacement}${text.slice(jsonStart + jsonText.length)}`;
}

// ---------------------------------------------------------------------------
// #2303 item 5: the prompt view is fail-open by design (marker misses,
// unbalanced excerpts, first-block-only rewrites keep the original text), so a
// regression would quietly put content back into the prompt. These content-free
// byte counters make that observable: prompt bytes vs. source bytes, attached
// to the bridge telemetry by both analysis bridges.
// ---------------------------------------------------------------------------

function measureCarrierBytes(node, depth) {
	if (!node || typeof node !== "object" || depth > MAX_CARRIER_WALK_DEPTH) return 0;
	if (isCarrierShapedItem(node)) return Buffer.byteLength(carrierContent(node), "utf8");
	if (Array.isArray(node)) {
		let total = 0;
		for (const item of node) total += measureCarrierBytes(item, depth + 1);
		return total;
	}
	let total = 0;
	for (const value of Object.values(node)) total += measureCarrierBytes(value, depth + 1);
	return total;
}

/** Total utf8 bytes of source content across every carrier shape in `payload`. */
export function sourceCarrierBytes(payload) {
	if (!payload || typeof payload !== "object") return 0;
	return measureCarrierBytes(payload, 0);
}

/** `{ promptBytes, sourceBytes }` for the bridge telemetry record. */
export function promptViewTelemetry(payload, prompt) {
	return {
		promptBytes: Buffer.byteLength(String(prompt ?? ""), "utf8"),
		sourceBytes: sourceCarrierBytes(payload),
	};
}

/**
 * Accept only a bounded non-negative-integer byte-count record — the handler
 * relays `promptView` from a bridge response into its persisted analysis
 * record, so anything else a bridge (or a tampered response) emits is dropped.
 */
export function normalizePromptViewTelemetry(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const entries = Object.entries(value).filter(([, count]) => Number.isInteger(count) && count >= 0);
	return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}
