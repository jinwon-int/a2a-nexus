import { sliceUtf8AtBoundary, truncateUtf16Safe } from "./utf8-byte-budget.mjs";

function safeText(value, fallback = "") {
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
  return safeText(file?.path || file?.file || file?.name || file?.id, "<unnamed>");
}

export function sourceCarrierRepo(file, fallbackRepo = "sourceCarrier") {
  return safeText(file?.repo || file?.repository || file?.carrier || fallbackRepo, fallbackRepo);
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
  const fallbackRepo = safeText(options.fallbackRepo, "embedded");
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
  const raw = safeText(env.A2A_ANALYSIS_SOURCE_CARRIER_STATS, "");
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
  return Array.isArray(value) ? value.map((item) => safeText(item, "")).filter(Boolean) : [];
}

/** The analysis result lists whose items the bridge contract requires to be strings (#2617). */
export const ANALYSIS_LIST_FIELDS = Object.freeze(["findings", "risks", "recommendations", "evidenceRefs"]);
/**
 * Longest JSON text kept for one non-string analysis list item (#2617), in
 * UTF-16 units: room for a long structured finding (claim, evidence, quotes)
 * while one runaway item cannot dominate the lane output. The item count is
 * not capped here; the bridges' output budgets bound the whole result.
 */
export const ANALYSIS_LIST_ITEM_MAX_CHARS = 4000;
/** Most contract-violation entries one analysis result carries (#2617). */
export const CONTRACT_VIOLATIONS_MAX = 100;

function analysisListItemText(item) {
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
/** One well-formed contract-violation entry, as normalizeAnalysisLists writes it. */
const CONTRACT_VIOLATION_PATTERN = /^(?:(?:findings|risks|recommendations|evidenceRefs)(?:\[\d+\])?: (?:object|array|number|boolean|bigint|symbol|function|null|undefined|string|object-text)|\.\.\. \d+ more)$/;

function analysisItemKind(item) {
  if (item === null) return "null";
  return Array.isArray(item) ? "array" : typeof item;
}

/**
 * The four analysis result lists of a bridge or handler response, normalized
 * in one place for every analysis bridge and the task handler (#2617).
 *
 * - A string item is trimmed and an empty one dropped, as before. A string
 *   that is exactly "[object Object]" (what an older bridge build left for
 *   an object) is kept and recorded as `<field>[<index>]: object-text`, so a
 *   lane from a not-yet-redeployed worker is visible.
 * - Any other item is kept as its JSON text (capped at
 *   ANALYSIS_LIST_ITEM_MAX_CHARS) instead of becoming "[object Object]" or
 *   being dropped, and is recorded as `<field>[<index>]: <kind>`. A null or
 *   undefined item has no text to keep and is only recorded.
 * - A present field that is not an array is kept as one item the same way
 *   and recorded as `<field>: <kind>`. (The Claude bridges reject a
 *   non-array list as schema_invalid before they get here.)
 *
 * The index is the position in the list the model returned, not in the
 * normalized list: empty strings and null items are dropped from the output.
 *
 * The violations come back as `contractViolations` (deduplicated, at most
 * CONTRACT_VIOLATIONS_MAX entries), and only when there are some. `upstream`
 * carries the violations a bridge already reported, so the task handler
 * forwards them; only well-formed entries (CONTRACT_VIOLATION_PATTERN) are
 * taken. A bridge passes none, because the model's own keys are never
 * trusted as diagnostics. The status is not changed here: whoever reads the
 * lane (the round finalizer, an operator) decides; the finalizer gate does
 * not read `contractViolations` yet.
 */
export function normalizeAnalysisLists(source, upstream = []) {
  const violations = Array.isArray(upstream)
    ? upstream.filter((entry) => typeof entry === "string" && CONTRACT_VIOLATION_PATTERN.test(entry.trim())).map((entry) => entry.trim())
    : [];
  const lists = {};
  for (const field of ANALYSIS_LIST_FIELDS) {
    const value = source && typeof source === "object" ? source[field] : undefined;
    const items = [];
    const keep = (item) => {
      if (typeof item === "string") {
        if (item.trim()) items.push(item.trim());
        return;
      }
      if (item === null || item === undefined) return;
      const text = analysisListItemText(item);
      if (text) items.push(text);
    };
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        if (typeof item !== "string") violations.push(`${field}[${index}]: ${analysisItemKind(item)}`);
        else if (item.trim() === LEGACY_OBJECT_TEXT) violations.push(`${field}[${index}]: object-text`);
        keep(item);
      });
    } else if (value !== undefined && value !== null) {
      violations.push(`${field}: ${analysisItemKind(value)}`);
      keep(value);
    }
    lists[field] = items;
  }
  const unique = [...new Set(violations)];
  if (unique.length > CONTRACT_VIOLATIONS_MAX) {
    unique.splice(CONTRACT_VIOLATIONS_MAX - 1, unique.length, `... ${unique.length - CONTRACT_VIOLATIONS_MAX + 1} more`);
  }
  return unique.length > 0 ? { ...lists, contractViolations: unique } : lists;
}
