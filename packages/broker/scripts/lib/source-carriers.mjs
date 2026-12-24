import { sliceUtf8AtBoundary, truncateUtf16Safe } from "./utf8-byte-budget.mjs";

/**
 * Text as most bridges, the task handler and this module read it (#2621 P6):
 * a non-blank string, trimmed. Anything else (a number, an object, a blank
 * string) is the fallback. The opposite rule is `stringText` in
 * claude-bridge-core.mjs: String(value) for everything but undefined/null,
 * never trimmed. The files P6 touched import one of the two as `safeText`,
 * others still define their own copy; never swap one rule for the other.
 */
export function trimmedText(value, fallback = "") {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function toArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string" && value.trim()) return [value];
  return [];
}

function carrierFiles(value) {
  return Array.isArray(value) ? value.filter((file) => file && typeof file === "object" && !Array.isArray(file)) : [];
}

export function collectSourceCarrierItems(payload) {
  const items = [];
  for (const item of carrierFiles(payload?.embeddedSourceEvidence)) items.push({ carrier: "embeddedSourceEvidence", item });
  const sourceBundle = payload?.sourceBundle;
  if (sourceBundle && typeof sourceBundle === "object" && !Array.isArray(sourceBundle)) {
    for (const item of carrierFiles(sourceBundle.files)) items.push({ carrier: "sourceBundle.files", item });
  }
  for (const item of carrierFiles(payload?.sourceFiles)) items.push({ carrier: "sourceFiles", item });
  for (const item of carrierFiles(payload?.sourceEvidence)) items.push({ carrier: "sourceEvidence", item });
  return items;
}

export function payloadSourceFiles(payload) {
  return collectSourceCarrierItems(payload).map((entry) => entry.item);
}

export function sourceCarrierPath(file) {
  return trimmedText(file?.path || file?.file || file?.name || file?.id, "<unnamed>");
}

export function sourceCarrierRepo(file, fallbackRepo = "sourceCarrier") {
  return trimmedText(file?.repo || file?.repository || file?.carrier || fallbackRepo, fallbackRepo);
}

export function sourceCarrierContent(file) {
  for (const field of ["content", "contentText", "text", "summary"]) {
    if (typeof file?.[field] === "string") return { content: file[field], field };
  }
  return { content: "", field: "" };
}

export function sourceCarrierBytes(file) {
  return Buffer.byteLength(sourceCarrierContent(file).content, "utf8");
}

export function isSafeRelativePath(candidate) {
  if (!candidate || typeof candidate !== "string") return false;
  if (candidate.includes("\0")) return false;
  if (candidate.startsWith("/") || /^[A-Za-z]:[\\/]/.test(candidate)) return false;
  const normalized = candidate.replace(/\\/g, "/");
  return !normalized.split("/").some((part) => part === "..") && normalized !== ".";
}

export function normalizeSourceCarrierFile(item, options = {}) {
  const fallbackRepo = trimmedText(options.fallbackRepo, "embedded");
  const maxFileBytes = Math.max(0, Number(options.maxFileBytes ?? Number.MAX_SAFE_INTEGER));
  const remainingBytes = Math.max(0, Number(options.remainingBytes ?? maxFileBytes));
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return { reason: "malformed", warning: "skipped malformed embedded source evidence" };
  }
  const repo = sourceCarrierRepo(item, fallbackRepo);
  const path = sourceCarrierPath(item);
  if (!isSafeRelativePath(path)) {
    return { reason: "unsafe_path", warning: `skipped unsafe embedded source path: ${path || "<empty>"}` };
  }
  const { content: rawContent, field: contentField } = sourceCarrierContent(item);
  if (!rawContent) {
    return { reason: "empty_content", warning: `skipped empty embedded source file: ${repo}:${path}` };
  }
  const maxBytes = Math.max(0, Math.min(maxFileBytes, remainingBytes));
  if (maxBytes <= 0) {
    return { reason: "total_budget_exhausted", warning: `dropped embedded source file: reason=total_budget_exhausted path=${repo}:${path}` };
  }
  const buffer = Buffer.from(rawContent, "utf8");
  const truncated = buffer.length > maxBytes;
  // #2528 B8: boundary-safe cut (raw byte offsets turned a split multi-byte
  // character into U+FFFD in the prompt, the #2005 class). The helper floors
  // the budget itself, so the reason/ok semantics above are unchanged.
  const content = sliceUtf8AtBoundary(buffer, maxBytes).toString("utf8");
  return {
    reason: "ok",
    file: { repo, path, content, contentField, truncated, bytes: buffer.length },
    ...(truncated ? { warning: `truncated embedded source file: reason=per_file_budget path=${repo}:${path} originalBytes=${buffer.length} keptBytes=${Buffer.byteLength(content, "utf8")}` } : {}),
  };
}

/**
 * Diagnostic-only source-carrier stats the task handler injects via env
 * (A2A_ANALYSIS_SOURCE_CARRIER_STATS). Bridges echo them on failure records
 * so postmortems know how much source the lane actually saw (#1725). The
 * value is parsed as-is here; the task-handler trust boundary re-projects
 * it onto the bounded numeric key set before it reaches a task error.
 */
export function sourceCarrierStatsFromEnv(env = process.env) {
  const raw = trimmedText(env.A2A_ANALYSIS_SOURCE_CARRIER_STATS, "");
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    // fall through: stats are diagnostic only, never fail the failure path
  }
  return undefined;
}

export function sourceCarrierStats(payload) {
  const entries = collectSourceCarrierItems(payload);
  return {
    sourceBundleFiles: entries.filter((entry) => entry.carrier === "sourceBundle.files").length,
    sourceFiles: entries.filter((entry) => entry.carrier === "sourceFiles").length,
    sourceEvidence: entries.filter((entry) => entry.carrier === "sourceEvidence").length,
    embeddedSourceEvidence: entries.filter((entry) => entry.carrier === "embeddedSourceEvidence").length,
    totalFiles: entries.length,
    totalBytes: entries.reduce((sum, entry) => sum + sourceCarrierBytes(entry.item), 0),
  };
}

export function normalizeStringArray(value) {
  return Array.isArray(value) ? value.map((item) => trimmedText(item, "")).filter(Boolean) : [];
}

/** The analysis result lists whose items the bridge contract requires to be strings (#2617). */
export const ANALYSIS_LIST_FIELDS = Object.freeze(["findings", "risks", "recommendations", "evidenceRefs"]);
/**
 * Longest JSON text kept for one non-string item of a text list (#2617), in
 * UTF-16 units: room for a long structured finding (claim, evidence, quotes)
 * while one runaway item cannot dominate the lane output. The item count is
 * not capped here; the bridges' output budgets bound the whole result.
 */
export const ANALYSIS_LIST_ITEM_MAX_CHARS = 4000;
/** Most contract-violation entries one result carries (#2617). */
export const CONTRACT_VIOLATIONS_MAX = 100;

/**
 * The one status rule of every analysis bridge and the task handler (#2621
 * P6): `done`, `blocked`, and the two older spellings of `blocked`. Case and
 * surrounding blanks are ignored. Anything else, a missing or non-string
 * status included, is undefined, never `done`: a bridge then ends the lane as
 * a schema violation, and the handler reads it as `blocked`.
 */
export function normalizeAnalysisStatus(value) {
  const status = trimmedText(value).toLowerCase();
  if (status === "done") return "done";
  return ["blocked", "block", "source_blocked"].includes(status) ? "blocked" : undefined;
}

/**
 * A rejected value as a diagnostic label: a plain word or phrase of at most
 * 23 characters as it is, anything else only as its kind (`undefined`,
 * `object`, `string`, ...). So no long or odd model text reaches an error line
 * or a task record, and nothing as long as the 24-character runs that
 * redactSecrets reads as tokens.
 */
export function rejectedValueLabel(value) {
  const text = trimmedText(value);
  return /^[\p{L}\p{N}][\p{L}\p{N} _.|/-]{0,22}$/u.test(text) ? text : itemKind(value);
}

function itemKind(item) {
  if (item === null) return "null";
  return Array.isArray(item) ? "array" : typeof item;
}

function listItemText(item) {
  let text;
  try {
    text = JSON.stringify(item);
  } catch {
    text = undefined;
  }
  text = (typeof text === "string" ? text : String(item)).trim();
  // Surrogate-safe, like the other text caps (#2533).
  return text.length > ANALYSIS_LIST_ITEM_MAX_CHARS ? `${truncateUtf16Safe(text, ANALYSIS_LIST_ITEM_MAX_CHARS - 1)}…` : text;
}

/** The text an older bridge build left where an object item was (#2617). */
const LEGACY_OBJECT_TEXT = "[object Object]";
/**
 * One well-formed contract-violation entry, as the list readers below write
 * it. The handler's own `status: <value>` entry is left out on purpose: no
 * bridge reports one, so a `status:` entry that arrives is not taken.
 */
const CONTRACT_VIOLATION_PATTERN = /^(?:(?:findings|risks|recommendations|evidenceRefs|tests|filesChanged|subagentReport\.entries\[\d+\]\.writeSet)(?:\[\d+\])?: (?:object|array|number|boolean|bigint|symbol|function|null|undefined|string|object-text)|\.\.\. \d+ more)$/;

/**
 * A list of text (#2617).
 *
 * - A string item is trimmed and an empty one dropped, as before. A string
 *   that is exactly "[object Object]" (what an older bridge build left for
 *   an object) is kept and recorded as `<label>[<index>]: object-text`, so a
 *   lane from a not-yet-redeployed worker is visible.
 * - Any other item is kept as its JSON text (capped at
 *   ANALYSIS_LIST_ITEM_MAX_CHARS) instead of becoming "[object Object]" or
 *   being dropped, and is recorded as `<label>[<index>]: <kind>`. A null or
 *   undefined item has no text to keep and is only recorded.
 * - A present field that is not an array is kept as one item the same way
 *   and recorded as `<label>: <kind>`.
 *
 * The index is the position in the list the model returned, not in the
 * normalized list: empty strings and null items are dropped from the output.
 */
function textListItems(value, label, violations) {
  const items = [];
  const keep = (item) => {
    if (item === null || item === undefined) return;
    const text = typeof item === "string" ? item.trim() : listItemText(item);
    if (text) items.push(text);
  };
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      if (typeof item !== "string") violations.push(`${label}[${index}]: ${itemKind(item)}`);
      else if (item.trim() === LEGACY_OBJECT_TEXT) violations.push(`${label}[${index}]: object-text`);
      keep(item);
    });
  } else if (value !== undefined && value !== null) {
    violations.push(`${label}: ${itemKind(value)}`);
    keep(value);
  }
  return items;
}

/**
 * A list of repository paths (#2621 P6): only the string items of an array.
 * Scope checks compare these with real files, so any other item, a field that
 * is not an array, and an older build's "[object Object]" text are left out,
 * never turned into text, and recorded in `violations` in the form
 * textListItems uses.
 */
export function pathListItems(value, label, violations) {
  if (!Array.isArray(value)) {
    if (value !== undefined && value !== null) violations.push(`${label}: ${itemKind(value)}`);
    return [];
  }
  const paths = [];
  value.forEach((item, index) => {
    const path = trimmedText(item);
    if (typeof item !== "string") violations.push(`${label}[${index}]: ${itemKind(item)}`);
    else if (path === LEGACY_OBJECT_TEXT) violations.push(`${label}[${index}]: object-text`);
    else if (path) paths.push(path);
  });
  return paths;
}

function wellFormedViolations(upstream) {
  return Array.isArray(upstream)
    ? upstream.filter((entry) => typeof entry === "string" && CONTRACT_VIOLATION_PATTERN.test(entry.trim())).map((entry) => entry.trim())
    : [];
}

function withContractViolations(lists, violations) {
  const unique = [...new Set(violations)];
  if (unique.length > CONTRACT_VIOLATIONS_MAX) {
    unique.splice(CONTRACT_VIOLATIONS_MAX - 1, unique.length, `... ${unique.length - CONTRACT_VIOLATIONS_MAX + 1} more`);
  }
  return unique.length > 0 ? { ...lists, contractViolations: unique } : lists;
}

/**
 * The four analysis result lists of a bridge or handler response, normalized
 * in one place for every analysis bridge and the task handler (#2617). See
 * textListItems for the item rule. (The Claude bridge rejects a non-array
 * list as schema_invalid before it gets here.)
 *
 * The violations come back as `contractViolations` (deduplicated, at most
 * CONTRACT_VIOLATIONS_MAX entries), and only when there are some. `upstream`
 * carries the violations a bridge already reported, so the task handler
 * forwards them; only well-formed entries (CONTRACT_VIOLATION_PATTERN) are
 * taken. A bridge passes none, because the model's own keys are never
 * trusted as diagnostics. `own` carries entries the caller recorded itself
 * (the handler's `status: <value>`, #2621 P6) and comes first, so the cap
 * cannot drop it. The status is not changed here: whoever reads the lane (the
 * round finalizer, an operator) decides; the finalizer gate does not read
 * `contractViolations` yet.
 */
export function normalizeAnalysisLists(source, upstream = [], own = []) {
  const violations = [...own, ...wellFormedViolations(upstream)];
  const lists = Object.fromEntries(ANALYSIS_LIST_FIELDS.map((field) => [field, textListItems(source?.[field], field, violations)]));
  return withContractViolations(lists, violations);
}

/**
 * The three patch result lists of a bridge or runner response (#2621 P6):
 * `tests` and `risks` follow the text rule above, `filesChanged` the path
 * rule. `contractViolations` and `upstream` work as in normalizeAnalysisLists;
 * a patch bridge passes the `subagentReport.entries[<i>].writeSet[<j>]`
 * entries it recorded itself as `upstream`.
 */
export function normalizePatchLists(source, upstream = []) {
  const violations = wellFormedViolations(upstream);
  // Paths before text, so the cap does not cut a path entry first.
  const filesChanged = pathListItems(source?.filesChanged, "filesChanged", violations);
  const tests = textListItems(source?.tests, "tests", violations);
  const risks = textListItems(source?.risks, "risks", violations);
  return withContractViolations({ tests, filesChanged, risks }, violations);
}
