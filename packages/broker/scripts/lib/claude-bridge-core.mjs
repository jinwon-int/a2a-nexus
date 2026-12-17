// Helpers shared by the two Claude bridges (#2621 P5).
//
// Moved verbatim from claude-a2a-analysis-bridge.mjs and
// claude-a2a-patch-bridge.mjs, which each carried a byte-identical copy (the
// 12-16 remeasure, item E). Only identical functions live here. These stay in
// the bridges because the two copies differ, until #2621 P6 converges them:
// - spawnWithProcessGroupKill: the patch bridge can write `input` to the
//   child's stdin (#2314).
// - die: different fallback message.
// - extractAnalysisJsonFromClaudeOutput: the analysis bridge classifies the
//   failure for telemetry (AnalysisBridgeFailure).
// - main.
// buildClaudeChildEnv is identical but reads each bridge's own
// SAFE_CHILD_ENV_KEYS allowlist, and the two allowlists differ, so it stays too.
// redactSecrets is in ./secret-redaction.mjs (#2621 P3).
//
// safeText here is the Claude bridges' variant: undefined or null gives the
// fallback, anything else String(value), no trim. Other bridges and libs carry
// a safeText that trims and keeps strings only, so a number or object becomes
// the fallback. Do not swap one for the other.

import { truncateUtf16Safe } from "./utf8-byte-budget.mjs";

// Kill an entire process group. On Linux, a negative pid sends the signal to
// every process in the process group whose PGID is |pid|. The child must have
// been spawned with { detached: true } for its own process group to exist.
export function killProcessGroup(pid, signal = "SIGKILL") {
  try {
    process.kill(-pid, signal);
  } catch {
    // Process group may already be gone; that's safe.
  }
}

export function safeText(value, fallback = "") {
  if (value === undefined || value === null) return fallback;
  return String(value);
}

// Failure excerpt that keeps BOTH streams. Using stderr-or-stdout loses the
// real failure detail whenever stderr carries only an informational warning
// (observed: Claude CLI "no stdin data received" warning masking the actual
// exit-1 cause across repeated environment-class failures on one worker class).
export function childOutputExcerpt(child, perStreamLimit = 2000) {
  const parts = [];
  const stderrText = safeText(child.stderr).trim();
  const stdoutText = safeText(child.stdout).trim();
  if (stderrText) parts.push(`stderr: ${truncateUtf16Safe(stderrText, perStreamLimit)}`);
  if (stdoutText) parts.push(`stdout: ${truncateUtf16Safe(stdoutText, perStreamLimit)}`);
  return parts.join("\n") || "no output captured";
}

export function parseArgs(argv) {
  const flags = { subcommand: argv[2] };
  for (let i = 3; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    if (key === "json" || key === "local") {
      flags[key] = true;
      continue;
    }
    flags[key] = argv[i + 1];
    i += 1;
  }
  return flags;
}

export function positiveInteger(value, fallback) {
  const n = Number(value);
  if (Number.isInteger(n) && n > 0) return n;
  return fallback;
}

export function hasExplicitAnalysisJsonShape(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      typeof value.status === "string" &&
      typeof value.summary === "string" &&
      Array.isArray(value.findings) &&
      Array.isArray(value.risks) &&
      Array.isArray(value.recommendations) &&
      Array.isArray(value.evidenceRefs),
  );
}

export function extractBalancedJsonObjects(text) {
  const candidates = [];
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
      continue;
    }
    if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        candidates.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return candidates;
}

export function parseJsonCandidate(text) {
  const trimmed = safeText(text).trim();
  if (!trimmed) throw new Error("empty JSON text");
  try {
    return JSON.parse(trimmed);
  } catch {
    const candidates = extractBalancedJsonObjects(trimmed);
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      try {
        return JSON.parse(candidates[i]);
      } catch {
        // try the previous candidate
      }
    }
    throw new Error("no parseable JSON object");
  }
}

export function looksJsonLikeText(value) {
  const trimmed = safeText(value).trim();
  return trimmed.startsWith("{") || trimmed.startsWith("[") || /^```json\b/i.test(trimmed);
}

export function firstSentence(text, max = 240) {
  // #2533 review: a non-finite or < 1 max falls back to the default.
  const limit = Number.isFinite(max) && max >= 1 ? max : 240;
  const compact = safeText(text).replace(/\s+/g, " ").trim();
  if (compact.length <= limit) return compact;
  return `${truncateUtf16Safe(compact, limit - 1).trim()}…`;
}

export function isProbablyClaudeErrorText(text) {
  return /\b(error|failed|failure|auth|authentication|permission denied|unauthorized|cancelled|canceled|timeout|rate limit)\b/i.test(safeText(text));
}

export function collectClaudeTextPayloads(value, source = "stdout", depth = 0) {
  if (depth > 8 || value === undefined || value === null) return [];
  if (typeof value === "string") {
    const text = value.trim();
    return text ? [{ source, text }] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry, index) => collectClaudeTextPayloads(entry, `${source}[${index}]`, depth + 1));
  }
  if (typeof value !== "object") return [];

  const prioritized = [
    ["result", value.result],
    ["text", value.text],
    ["content", value.content],
    ["message", value.message],
    ["response", value.response],
    ["output", value.output],
    ["value", value.value],
  ];
  return prioritized.flatMap(([key, child]) => collectClaudeTextPayloads(child, source === "stdout" ? key : `${source}.${key}`, depth + 1));
}

export function findAnalysisJson(value, depth = 0) {
  if (depth > 8 || value === undefined || value === null) return null;
  if (hasExplicitAnalysisJsonShape(value)) return value;
  if (typeof value === "string") {
    if (!value.trim()) return null;
    try {
      const parsed = parseJsonCandidate(value);
      return findAnalysisJson(parsed, depth + 1);
    } catch {
      return null;
    }
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findAnalysisJson(entry, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof value === "object") {
    for (const key of ["result", "content", "message", "text", "response", "output", "value", "payloads", "messages"]) {
      const found = findAnalysisJson(value[key], depth + 1);
      if (found) return found;
    }
  }
  return null;
}

export function proseAnalysisFromClaudeText(outer) {
  for (const { source, text } of collectClaudeTextPayloads(outer)) {
    const trimmed = text.trim();
    if (trimmed.length < 20) continue;
    if (looksJsonLikeText(trimmed)) continue;
    if (isProbablyClaudeErrorText(trimmed)) continue;
    return {
      status: "done",
      summary: firstSentence(trimmed),
      findings: [trimmed],
      risks: ["Claude Code CLI returned natural-language analysis instead of strict JSON; the bridge recovered it as prose so a substantive lane is not dropped."],
      recommendations: ["Tighten the Claude Code worker prompt/output contract so future lanes emit strict analysis JSON directly."],
      evidenceRefs: [`claude-code:${source.split(".")[0]}`],
      recoverySource: "claude_result_text",
    };
  }
  return null;
}

// Sanitize the session id into a safe directory segment.
export function sanitizeSessionSegment(id) {
  return safeText(id).replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 64) || "default";
}
