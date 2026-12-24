// Helpers of the two Claude bridges (#2621 P5, P6).
//
// P5 moved the functions both bridges carried verbatim here. P6 added the two
// whose copies differed: spawnWithProcessGroupKill (one version, with the
// optional stdin `input` of #2314) and die (the fallback text is an argument).
// The analysis-JSON readers below (hasExplicitAnalysisJsonShape,
// findAnalysisJson, proseAnalysisFromClaudeText and the text checks they use)
// serve only the analysis bridge since P6 removed the patch bridge's analysis
// mode.
// buildClaudeChildEnv is identical but reads each bridge's own
// SAFE_CHILD_ENV_KEYS allowlist, and the two allowlists differ, so it stays in
// the bridges. redactSecrets is in ./secret-redaction.mjs (#2621 P3).

import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { redactSecrets } from "./secret-redaction.mjs";
import { normalizeAnalysisStatus } from "./source-carriers.mjs";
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

// How long a timed-out process group may take to end on SIGTERM.
const TIMEOUT_TERM_GRACE_MS = 2000;
const GROUP_POLL_MS = 50;

function processGroupExists(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM"; // exists, but is not ours to signal
  }
}

// SIGTERM the group, wait until it is gone, and SIGKILL whatever is left when
// the grace ends. An exited member that nobody reaps (a container without an
// init) still counts as present, which costs the full grace and nothing else.
async function endProcessGroup(pid) {
  killProcessGroup(pid, "SIGTERM");
  const deadline = performance.now() + TIMEOUT_TERM_GRACE_MS;
  while (processGroupExists(pid)) {
    if (performance.now() >= deadline) {
      killProcessGroup(pid, "SIGKILL");
      return;
    }
    await delay(GROUP_POLL_MS);
  }
}

// Spawn a child with its own process group (detached) and a hard timeout
// (#1129). When the timeout fires, the ENTIRE process group is ended before the
// promise settles: both bridges exit on the timeout error, so a SIGKILL that is
// still scheduled then would never be sent, and a grandchild that ignores
// SIGTERM would outlive them (#2679). That adds at most TIMEOUT_TERM_GRACE_MS;
// the task handler's watchdog allows the bridge 30 s past its own timeout.
// Returns the same shape as spawnSync: { status, signal, stdout, stderr,
// error }.
export function spawnWithProcessGroupKill(bin, args, opts) {
  const timeoutMs = opts.timeout;
  const { input, ...spawnOpts } = opts;
  const hasInput = typeof input === "string";
  // stdin is closed ("ignore") unless the caller supplies `input`: leaving it
  // open as a never-written pipe makes Claude Code CLI stall ~3 s waiting for
  // piped input and emit a "no stdin data received" warning on stderr that then
  // masks the real failure output in error excerpts (#1337 ENV1 residual).
  // With `input` (#2314: prompts too large for one argv string) the pipe is
  // written in full and closed immediately, so the CLI never waits on it.
  const child = spawn(bin, args, {
    ...spawnOpts,
    detached: true,
    timeout: undefined,
    stdio: [hasInput ? "pipe" : "ignore", "pipe", "pipe"],
  });
  if (hasInput && child.stdin) {
    // A child that exits before draining stdin raises EPIPE on the pipe; the
    // exit status/stderr already carry the real failure, so do not crash.
    child.stdin.on("error", () => {});
    child.stdin.end(input, "utf8");
  }

  let stdout = "";
  let stderr = "";
  let killedByTimeout = false;
  let timer = null;

  return new Promise((resolve) => {
    if (child.stdout) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        if (stdout.length < (opts.maxBuffer ?? 8 * 1024 * 1024)) stdout += chunk;
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        if (stderr.length < (opts.maxBuffer ?? 8 * 1024 * 1024)) stderr += chunk;
      });
    }

    function finish(status, signal, error) {
      if (timer) { clearTimeout(timer); timer = null; }
      // If the child process group might still have survivors, nuke it.
      if (child.pid && !killedByTimeout) {
        killProcessGroup(child.pid, "SIGKILL");
      }
      resolve({ status: status ?? null, signal, stdout, stderr, error: error ?? null });
    }

    child.on("error", (err) => finish(null, null, err));
    child.on("close", (code, sig) => {
      if (timer) { clearTimeout(timer); timer = null; }
      // The timeout handler settles this one once the group is gone.
      if (killedByTimeout) return;
      resolve({ status: code, signal: sig ?? null, stdout, stderr, error: null });
    });

    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(async () => {
        killedByTimeout = true;
        if (child.pid) await endProcessGroup(child.pid);
        // Settle here, not on close: a process outside the group can hold the pipes open.
        finish(null, "SIGKILL", new Error(`spawn timed out after ${timeoutMs} ms`));
      }, timeoutMs);
    }
  });
}

// Text as the Claude bridges read it: undefined or null gives the fallback,
// anything else String(value), never trimmed. The opposite rule is
// `trimmedText` in source-carriers.mjs (only non-blank strings, trimmed; a
// number or an object is the fallback). Both bridges import this one as
// `safeText`; never swap one for the other (#2621 P6).
export function stringText(value, fallback = "") {
  if (value === undefined || value === null) return fallback;
  return String(value);
}

// One redacted line on stderr, then exit 1. `fallback` is the text for an
// error that carries no message.
export function die(message, fallback = "Claude Code bridge failed") {
  process.stderr.write(`${redactSecrets(stringText(message, fallback))}\n`);
  process.exit(1);
}

// Failure excerpt that keeps BOTH streams. Using stderr-or-stdout loses the
// real failure detail whenever stderr carries only an informational warning
// (observed: Claude CLI "no stdin data received" warning masking the actual
// exit-1 cause across repeated environment-class failures on one worker class).
export function childOutputExcerpt(child, perStreamLimit = 2000) {
  const parts = [];
  const stderrText = stringText(child.stderr).trim();
  const stdoutText = stringText(child.stdout).trim();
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

// `status` is not part of the shape (#2621 P6): an answer with the summary and
// the four lists but no usable status must reach the bridge's status check and
// fail there, not fall through to the prose recovery below, which says `done`.
export function hasExplicitAnalysisJsonShape(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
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
  const trimmed = stringText(text).trim();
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
  const trimmed = stringText(value).trim();
  return trimmed.startsWith("{") || trimmed.startsWith("[") || /^```json\b/i.test(trimmed);
}

export function firstSentence(text, max = 240) {
  // #2533 review: a non-finite or < 1 max falls back to the default.
  const limit = Number.isFinite(max) && max >= 1 ? max : 240;
  const compact = stringText(text).replace(/\s+/g, " ").trim();
  if (compact.length <= limit) return compact;
  return `${truncateUtf16Safe(compact, limit - 1).trim()}…`;
}

export function isProbablyClaudeErrorText(text) {
  return /\b(error|failed|failure|auth|authentication|permission denied|unauthorized|cancelled|canceled|timeout|rate limit)\b/i.test(stringText(text));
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

const ANSWER_KEY_PATTERN = /"(status|summary|findings|risks|recommendations|evidenceRefs)"\s*:/g;
const ANSWER_STATUS_PATTERN = /"status"\s*:\s*"([^"]*)"/g;

// True when the text holds a JSON answer, incomplete or cut off, that does not
// say `done` (#2621 P6). Two answer keys make an answer; one alone can be
// quoted code. The last status counts, as it does for complete answers.
function holdsAnswerOtherThanDone(text) {
  const keys = new Set([...text.matchAll(ANSWER_KEY_PATTERN)].map((match) => match[1]));
  const status = [...text.matchAll(ANSWER_STATUS_PATTERN)].at(-1)?.[1];
  return keys.size > 1 && normalizeAnalysisStatus(status) !== "done";
}

// An answer in prose still counts, as `done`. That must not overrule a status
// the text itself states, so such a text is skipped and the bridge fails the
// lane.
export function proseAnalysisFromClaudeText(outer) {
  for (const { source, text } of collectClaudeTextPayloads(outer)) {
    const trimmed = text.trim();
    if (trimmed.length < 20) continue;
    if (looksJsonLikeText(trimmed)) continue;
    if (isProbablyClaudeErrorText(trimmed)) continue;
    if (holdsAnswerOtherThanDone(trimmed)) continue;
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
  return stringText(id).replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 64) || "default";
}
