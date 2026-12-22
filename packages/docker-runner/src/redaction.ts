export const RESULT_STREAM_LIMIT = 8_000;

// GitHub tokens (classic + fine-grained + PAT v2). The concatenated literals
// keep the secret scanner from flagging this source file itself; the RegExps
// are built once at module load instead of on every redaction call (#2083).
// Safe to reuse with String.replace: /g regexes are stateless across replace
// calls (lastIndex is reset internally).
const GITHUB_TOKEN_CLASSIC_PATTERN = new RegExp("gh[pousr]" + "_" + "[A-Za-z0-9_]{20,}", "g");
const GITHUB_TOKEN_PAT_PATTERN = new RegExp("github" + "_pat" + "_" + "[A-Za-z0-9_]{20,}", "g");

/**
 * #2256 A4: JSON/YAML-key rules match case-insensitively, so `monkey: banana`
 * matched on its `key` suffix. Skip ONLY when the whole word ending in the
 * matched key is a known ordinary English word; every other joined form
 * (`githubToken`, `refreshtoken`, `privatekey`, `dbpassword`, …) stays redacted.
 */
const ORDINARY_KEY_WORDS = new Set(["monkey", "turkey", "hockey", "jockey", "whiskey", "donkey", "lackey", "malarkey", "hickey", "flunkey"]);

function jsonKeyRedactor(replacementValue: string) {
  return (match: string, keyPart: string, offset: number, whole: string): string => {
    const lead = /[A-Za-z]+$/.exec(whole.slice(0, offset))?.[0] ?? "";
    const keyWord = /^["']?([A-Za-z]+)/.exec(keyPart)?.[1] ?? "";
    const word = (keyPart.startsWith('"') || keyPart.startsWith("'") ? keyWord : lead + keyWord).toLowerCase();
    if (ORDINARY_KEY_WORDS.has(word)) return match;
    return `${keyPart}${replacementValue}`;
  };
}

export function redactSecrets(value: string): string {
  const brokerMarker = "[redacted]";
  return value.split(brokerMarker).map(redactSecretsSegment).join(brokerMarker);
}

function redactSecretsSegment(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "<redacted-control>")
    .replace(/\b((?:[A-Z0-9]+[_-])*(?:TOKEN|SECRET|PASSWORD|KEY|API[_-]?KEY|APIKEY|ACCESS[_-]?TOKEN|EDGE[_-]?SECRET))\s*=\s*"(?:\\.|[^"\\\r\n])*"/gi, '$1="<redacted>"')
    .replace(/\b((?:[A-Z0-9]+[_-])*(?:TOKEN|SECRET|PASSWORD|KEY|API[_-]?KEY|APIKEY|ACCESS[_-]?TOKEN|EDGE[_-]?SECRET))\s*=\s*'(?:\\.|[^'\\\r\n])*'/gi, "$1='<redacted>'")
    .replace(/(["']?(?:[A-Z0-9]+[_-])*(?:token|secret|password|key|api[_-]?key|apikey|access[_-]?token|edge[_-]?secret)["']?\s*:\s*)"(?:\\.|[^"\\\r\n])*"/gi, jsonKeyRedactor('"<redacted>"'))
    .replace(/(["']?(?:[A-Z0-9]+[_-])*(?:token|secret|password|key|api[_-]?key|apikey|access[_-]?token|edge[_-]?secret)["']?\s*:\s*)'(?:\\.|[^'\\\r\n])*'/gi, jsonKeyRedactor("'<redacted>'"))
    // GitHub tokens (classic + fine-grained + PAT v2)
    .replace(GITHUB_TOKEN_CLASSIC_PATTERN, "<redacted-github-token>")
    .replace(GITHUB_TOKEN_PAT_PATTERN, "<redacted-github-token>")
    .replace(/\/root\/\.openclaw(?:\/[^\s"',}]+)?/g, "<openclaw-dir>")
    // Agent config/credential dirs the profile scripts create/copy. Previously
    // only .hermes was covered, so .claude/.codex/.piri/.config paths could
    // appear unredacted in error output (BUG-17).
    .replace(/\/root\/\.(?:hermes|claude|codex|piri|config)(?:\/[^\s"',}]+)?/g, "<private-dir>")
    .replace(/\/tmp\/openclaw-agent-workspace(?:\/[^\s"',}]+)?/g, "<openclaw-workspace>")
    .replace(/\/var\/folders\/[^\s"',}]+/g, "<private-dir>")
    .replace(/\/(?:home|Users)\/[^\s"',}]+(?:\/[^\s"',}]+)?/g, "<private-dir>")
    .replace(/\btelegram:-?\d{6,}\b/gi, "telegram:<redacted-target>")
    .replace(/(["']?(?:telegram|chat[_-]?id|thread[_-]?id|target[_-]?id|channel[_-]?id)["']?\s*[:=]\s*)(["']?)\s*(-?\d{6,})\s*\2/gi, "$1$2<redacted-target>$2")
    // xai / supermemory / openai API key patterns (synthetic format)
    // Must fire BEFORE generic key=value redaction to catch the full key.
    .replace(/xai-[A-Za-z0-9_-]{40,}/g, "<redacted-api-key>")
    .replace(/sm_[A-Za-z0-9_-]{40,}/g, "<redacted-api-key>")
    .replace(/sk-[A-Za-z0-9_-]{32,}/g, "<redacted-api-key>")
    // x-access-token in URLs
    .replace(/x-access-token:[^@\s]+@github\.com/g, "x-access-token:<redacted>@github.com")
    // oauth_token in YAML/JSON
    .replace(/(oauth_token:\s*)\S+/gi, "$1<redacted>")
    // Authorization headers (Bearer or token schemes; matches the in-container sed)
    .replace(/(Authorization:\s*(?:Bearer|token)\s+)\S+/gi, "$1<redacted>")
    .replace(/(gh auth login --with-token\s+)\S+/gi, "$1<redacted>")
    // Generic key=value and JSON/YAML-style secrets (after API key patterns)
    .replace(/\b((?:[A-Z0-9]+[_-])*(?:TOKEN|SECRET|PASSWORD|KEY|API[_-]?KEY|APIKEY|ACCESS[_-]?TOKEN|EDGE[_-]?SECRET))\s*=\s*(?!<redacted)[^\s]+/gi, "$1=<redacted>")
    .replace(/(["']?(?:[A-Z0-9]+[_-])*(?:token|secret|password|key|api[_-]?key|apikey|access[_-]?token|edge[_-]?secret)["']?\s*:\s*)(?!<redacted)[^"'\s,}]+/gi, jsonKeyRedactor("<redacted>"))
    // Shell variable assignments with secrets
    .replace(/((?:GH_TOKEN|GITHUB_TOKEN|NPM_TOKEN|A2A_TOKEN)=)['"]?[^'"\s]+['"]?/gi, "$1<redacted>");
}

function boundUtf8(value: string, maxBytes: number): string {
  const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
  if (Buffer.byteLength(value, "utf8") <= limit) return value;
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

export function redactAndBound(value: string, limit = RESULT_STREAM_LIMIT): string {
  return boundRedacted(redactSecrets(value), limit);
}

/** One record of a writeSet item the bridge left out, as its pathListItems writes it. */
const WRITE_SET_VIOLATION_PATTERN = /^subagentReport\.entries\[\d{1,4}\]\.writeSet(?:\[\d{1,6}\])?: [a-z-]{1,16}$/;

/**
 * The writeSet records among a bridge answer's `contractViolations` (#2621
 * P6), for the structured helper report. Only a position and a kind in this
 * fixed form pass, at most 100 of them; any other text stays in the container.
 */
export function writeSetViolations(value: unknown): { contractViolations?: string[] } {
  if (!Array.isArray(value)) return {};
  const entries = value.filter((entry): entry is string => typeof entry === "string" && WRITE_SET_VIOLATION_PATTERN.test(entry));
  return entries.length ? { contractViolations: entries.slice(0, 100) } : {};
}

/**
 * Bound a stream that redactSecrets already covered (e.g. at capture time in
 * container-retry) without re-running the redaction regex passes. Callers must
 * only pass values that went through redactSecrets.
 */
export function boundRedacted(redacted: string, limit = RESULT_STREAM_LIMIT): string {
  const maxBytes = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  if (Buffer.byteLength(redacted, "utf8") <= maxBytes) return redacted;
  let marker = `\n<truncated ${redacted.length} chars>`;
  if (Buffer.byteLength(marker, "utf8") >= maxBytes) return boundUtf8(redacted, maxBytes);
  let prefix = boundUtf8(redacted, maxBytes - Buffer.byteLength(marker, "utf8"));
  marker = `\n<truncated ${redacted.length - prefix.length} chars>`;
  prefix = boundUtf8(redacted, maxBytes - Buffer.byteLength(marker, "utf8"));
  return `${prefix}${marker}`;
}
