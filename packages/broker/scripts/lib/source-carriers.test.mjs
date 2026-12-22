import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  ANALYSIS_LIST_ITEM_MAX_CHARS,
  CONTRACT_VIOLATIONS_MAX,
  collectSourceCarrierItems,
  normalizeAnalysisLists,
  normalizeAnalysisStatus,
  normalizePatchLists,
  normalizeSourceCarrierFile,
  pathListItems,
  rejectedValueLabel,
  sourceCarrierContent,
  sourceCarrierPath,
  sourceCarrierStatsFromEnv,
  trimmedText,
} from "./source-carriers.mjs";

test("source carrier helper normalizes all carriers and content fields including summary (#1272)", () => {
  const payload = {
    sourceBundle: { files: [{ repo: "r", path: "bundle.md", content: "bundle" }] },
    sourceFiles: [{ repository: "r", file: "source-files.md", contentText: "content text" }],
    sourceEvidence: [{ carrier: "sourceEvidence", name: "evidence.md", text: "text value" }],
    embeddedSourceEvidence: [{ path: "summary.md", summary: "SUMMARY_MARKER" }],
  };

  const items = collectSourceCarrierItems(payload);
  assert.deepEqual(items.map((item) => item.carrier), [
    "embeddedSourceEvidence",
    "sourceBundle.files",
    "sourceFiles",
    "sourceEvidence",
  ]);
  assert.deepEqual(items.map((item) => sourceCarrierPath(item.item)), [
    "summary.md",
    "bundle.md",
    "source-files.md",
    "evidence.md",
  ]);
  assert.deepEqual(items.map((item) => sourceCarrierContent(item.item).field), [
    "summary",
    "content",
    "contentText",
    "text",
  ]);
});

test("source carrier helper reports bounded drop reasons for unusable files (#1272)", () => {
  const unsafe = normalizeSourceCarrierFile({ path: "../secret.txt", content: "nope" }, { fallbackRepo: "r", maxFileBytes: 100, remainingBytes: 100 });
  assert.equal(unsafe.reason, "unsafe_path");
  assert.match(unsafe.warning, /skipped unsafe embedded source path/);

  const empty = normalizeSourceCarrierFile({ path: "empty.md", summary: "" }, { fallbackRepo: "r", maxFileBytes: 100, remainingBytes: 100 });
  assert.equal(empty.reason, "empty_content");
  assert.match(empty.warning, /skipped empty embedded source file/);

  const capped = normalizeSourceCarrierFile({ path: "large.md", summary: "x".repeat(20) }, { fallbackRepo: "r", maxFileBytes: 8, remainingBytes: 8 });
  assert.equal(capped.reason, "ok");
  assert.equal(capped.file.content, "xxxxxxxx");
  assert.equal(capped.file.contentField, "summary");
  assert.equal(capped.file.truncated, true);
});

test("source carrier conformance fixture covers all carrier/content-field parity paths (#1272)", () => {
  const fixture = JSON.parse(readFileSync(new URL("../../../../fixtures/conformance/source-carriers.json", import.meta.url), "utf8"));
  const items = collectSourceCarrierItems(fixture.payload);
  assert.equal(items.length, 12);
  assert.deepEqual(new Set(items.map((item) => item.carrier)), new Set(["sourceBundle.files", "sourceFiles", "sourceEvidence"]));
  assert.deepEqual(new Set(items.map((item) => sourceCarrierContent(item.item).field)), new Set(["content", "contentText", "text", "summary"]));
  for (const requiredPath of fixture.requiredPaths) {
    assert.ok(items.some((item) => sourceCarrierPath(item.item) === requiredPath), `missing required path ${requiredPath}`);
  }
});

test("V4 reproduction shape keeps two 8-item content carriers usable (#1272)", () => {
  const requiredPaths = ["ISSUE-1270.md", "V2-CANARY-EVIDENCE.md", "packages/broker/scripts/hermes-a2a-analysis-bridge.mjs"];
  const files = Array.from({ length: 8 }, (_, index) => ({
    repo: "jinwon-int/a2a-nexus",
    path: requiredPaths[index] || `v4-carrier-${index}.md`,
    content: `${index}:${"x".repeat(13000)}`,
  }));
  const payload = { sourceBundle: { files }, sourceFiles: files.map((file) => ({ ...file })) };
  const items = collectSourceCarrierItems(payload);
  assert.equal(items.length, 16);
  assert.equal(items.reduce((sum, item) => sum + sourceCarrierContent(item.item).content.length, 0) > 200000, true);
  for (const item of items) {
    const normalized = normalizeSourceCarrierFile(item.item, { fallbackRepo: "jinwon-int/a2a-nexus", maxFileBytes: 20000, remainingBytes: 20000 });
    assert.equal(normalized.reason, "ok");
    assert.equal(normalized.file.contentField, "content");
  }
  for (const requiredPath of requiredPaths) {
    assert.equal(items.some((item) => sourceCarrierPath(item.item) === requiredPath), true);
  }
});

test("sourceCarrierStatsFromEnv parses the handler-injected diagnostic stats (#1725)", () => {
  // Present and well-formed: the parsed object comes back as-is for bridges
  // to echo on failure records.
  const stats = { sourceFiles: 3, totalFiles: 3, totalBytes: 4096 };
  assert.deepEqual(
    sourceCarrierStatsFromEnv({ A2A_ANALYSIS_SOURCE_CARRIER_STATS: JSON.stringify(stats) }),
    stats,
  );
  // Absent / empty: no stats, never a failure.
  assert.equal(sourceCarrierStatsFromEnv({}), undefined);
  assert.equal(sourceCarrierStatsFromEnv({ A2A_ANALYSIS_SOURCE_CARRIER_STATS: "" }), undefined);
  // Malformed JSON or a non-object value: diagnostic-only, stays undefined.
  assert.equal(sourceCarrierStatsFromEnv({ A2A_ANALYSIS_SOURCE_CARRIER_STATS: "{not json" }), undefined);
  assert.equal(sourceCarrierStatsFromEnv({ A2A_ANALYSIS_SOURCE_CARRIER_STATS: "[1,2]" }), undefined);
});

// #2528 B8 audit: embedded payload source files (payload.sourceBundle.files,
// the main carrier for A2A review lanes) were cut at a raw byte offset, so a
// multi-byte character at the cut became U+FFFD in the prompt (#2005 class).
test("normalizeSourceCarrierFile cuts embedded source on a UTF-8 boundary (#2528)", () => {
  const content = `head ${"가".repeat(10)}`; // 5 + 30 bytes, boundaries at 5 + 3k
  for (const [maxFileBytes, kept] of [[6, "head "], [7, "head "], [8, "head 가"], [35, content], [7.9, "head "]]) {
    const result = normalizeSourceCarrierFile({ path: "k.md", content }, { fallbackRepo: "r", maxFileBytes, remainingBytes: 100 });
    assert.equal(result.reason, "ok");
    assert.ok(!result.file.content.includes("\uFFFD"), `maxFileBytes ${maxFileBytes}: no U+FFFD`);
    assert.equal(result.file.content, kept, `maxFileBytes ${maxFileBytes}: whole characters kept`);
    assert.equal(result.file.truncated, kept !== content);
    assert.equal(result.file.bytes, Buffer.byteLength(content, "utf8"));
  }
  // The remaining total budget cuts on a boundary too.
  const byRemaining = normalizeSourceCarrierFile({ path: "k.md", content }, { fallbackRepo: "r", maxFileBytes: 100, remainingBytes: 7 });
  assert.equal(byRemaining.file.content, "head ");
  assert.match(byRemaining.warning, /keptBytes=5\b/);
});

// #2532 review: the boundary-safe cut must not change the reason/ok
// semantics of odd budgets (a byteBudget wrapper re-labelled them
// total_budget_exhausted in round 1).
test("normalizeSourceCarrierFile keeps reason=ok for NaN and sub-1 budgets (#2528)", () => {
  for (const options of [{ maxFileBytes: Number.NaN, remainingBytes: 100 }, { maxFileBytes: 0.5, remainingBytes: 100 }, { maxFileBytes: 100, remainingBytes: 0.5 }]) {
    const result = normalizeSourceCarrierFile({ path: "k.md", content: "가나" }, { fallbackRepo: "r", ...options });
    assert.equal(result.reason, "ok", JSON.stringify(options));
    assert.equal(result.file.content, "", JSON.stringify(options));
  }
  const exhausted = normalizeSourceCarrierFile({ path: "k.md", content: "가나" }, { fallbackRepo: "r", maxFileBytes: 100, remainingBytes: 0 });
  assert.equal(exhausted.reason, "total_budget_exhausted");
});

// --- analysis result lists (#2617) ---

test("normalizeAnalysisLists keeps non-string items as JSON text and records each one (#2617)", () => {
  const result = normalizeAnalysisLists({
    findings: ["plain finding", { id: "F1", claim: "carrier drift", severity: "high" }],
    risks: [{ risk: "lost evidence", likelihood: "low" }],
    recommendations: ["  keep strings as they are  "],
    evidenceRefs: ["docs/a.md:1", 42],
    contractViolations: ["findings[7]: object"],
  });
  assert.deepEqual(result, {
    findings: ["plain finding", '{"id":"F1","claim":"carrier drift","severity":"high"}'],
    risks: ['{"risk":"lost evidence","likelihood":"low"}'],
    recommendations: ["keep strings as they are"],
    evidenceRefs: ["docs/a.md:1", "42"],
    contractViolations: ["findings[1]: object", "risks[0]: object", "evidenceRefs[1]: number"],
  });
  assert.equal(JSON.stringify(result).includes("[object Object]"), false);
});

test("normalizeAnalysisLists leaves a clean result without contractViolations (#2617)", () => {
  const result = normalizeAnalysisLists({ findings: [" a ", ""], risks: [], recommendations: ["b"], evidenceRefs: ["c"] });
  assert.deepEqual(result, { findings: ["a"], risks: [], recommendations: ["b"], evidenceRefs: ["c"] });
  assert.equal(Object.hasOwn(result, "contractViolations"), false);
  assert.deepEqual(normalizeAnalysisLists(undefined), { findings: [], risks: [], recommendations: [], evidenceRefs: [] });
});

test("normalizeAnalysisLists records null items and non-array fields instead of dropping them silently (#2617)", () => {
  const result = normalizeAnalysisLists({ findings: [null, undefined, true], risks: "one risk", recommendations: { action: "x" }, evidenceRefs: null });
  assert.deepEqual(result.findings, ["true"]);
  assert.deepEqual(result.risks, ["one risk"]);
  assert.deepEqual(result.recommendations, ['{"action":"x"}']);
  assert.deepEqual(result.evidenceRefs, []);
  assert.deepEqual(result.contractViolations, [
    "findings[0]: null",
    "findings[1]: undefined",
    "findings[2]: boolean",
    "risks: string",
    "recommendations: object",
  ]);
});

test("normalizeAnalysisLists caps one item's JSON text and the number of violations (#2617)", () => {
  const long = normalizeAnalysisLists({ findings: [{ text: "x".repeat(ANALYSIS_LIST_ITEM_MAX_CHARS * 2) }] });
  assert.equal(long.findings[0].length, ANALYSIS_LIST_ITEM_MAX_CHARS);
  assert.equal(long.findings[0].endsWith("…"), true);
  const many = normalizeAnalysisLists({ findings: Array.from({ length: CONTRACT_VIOLATIONS_MAX + 20 }, (_, index) => ({ index })) });
  assert.equal(many.findings.length, CONTRACT_VIOLATIONS_MAX + 20, "every item is still kept");
  assert.equal(many.contractViolations.length, CONTRACT_VIOLATIONS_MAX);
  assert.equal(many.contractViolations.at(-1), "... 21 more");
});

test("normalizeAnalysisLists forwards upstream violations first, deduplicated, and ignores non-strings (#2617)", () => {
  const result = normalizeAnalysisLists(
    { findings: ["already text"], risks: [{ late: true }] },
    ["findings[1]: object", "findings[1]: object", 7, "  "],
  );
  assert.deepEqual(result.contractViolations, ["findings[1]: object", "risks[0]: object"]);
});

test("normalizeAnalysisLists records an older bridge's \"[object Object]\" text as object-text (#2617)", () => {
  const result = normalizeAnalysisLists({ findings: ["[object Object]", "real finding"], risks: ["  [object Object] "] });
  assert.deepEqual(result.findings, ["[object Object]", "real finding"], "the text is kept as it arrived");
  assert.deepEqual(result.contractViolations, ["findings[0]: object-text", "risks[0]: object-text"]);
});

test("normalizeAnalysisLists takes only well-formed upstream entries (#2617)", () => {
  const result = normalizeAnalysisLists({}, ["findings[2]: object", "... 4 more", "planted", "findings: drop table", "risks[0]: object; rm"]);
  assert.deepEqual(result.contractViolations, ["findings[2]: object", "... 4 more"]);
});

test("normalizeAnalysisLists never splits a surrogate pair at the item cap (#2617)", () => {
  const emoji = "\u{1F600}";
  // JSON text '{"t":"' is 6 units, so the emoji's high surrogate sits at the cut.
  const item = { t: `${"a".repeat(ANALYSIS_LIST_ITEM_MAX_CHARS - 8)}${emoji}tail` };
  assert.equal(JSON.stringify(item).indexOf(emoji), ANALYSIS_LIST_ITEM_MAX_CHARS - 2);
  const [text] = normalizeAnalysisLists({ findings: [item] }).findings;
  assert.equal(/[\ud800-\udbff]…$/.test(text), false, "no lone high surrogate before the ellipsis");
  assert.equal(text.endsWith("a…"), true);
});

// --- one status rule, patch lists (#2621 P6) ---

test("trimmedText takes only non-blank strings, trimmed (#2621 P6)", () => {
  assert.equal(trimmedText("  a b \n"), "a b");
  for (const value of ["", "   ", undefined, null, 0, 42, true, {}, ["x"]]) {
    assert.equal(trimmedText(value, "fallback"), "fallback", JSON.stringify(value) ?? "undefined");
  }
  assert.equal(trimmedText(undefined), "");
});

test("the handler and the other bridges read text with trimmedText, never with the Claude bridges' stringText (#2621 P6)", () => {
  for (const file of ["../a2a-task-handler.mjs", "../hermes-a2a-analysis-bridge.mjs", "../danso-a2a-analysis-bridge.mjs", "../piri-a2a-analysis-bridge.mjs", "./analysis-source-bundle.mjs"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.equal(source.split("trimmedText as safeText").length, 2, `${file}: one import of the shared reader`);
    assert.doesNotMatch(source, /\bstringText\b|\b(?:function|const|let|var)\s+safeText\b/, `${file}: no second meaning of safeText`);
  }
});

test("normalizeAnalysisStatus knows done, blocked and the two old spellings, and nothing else (#2621 P6)", () => {
  for (const [raw, expected] of [
    ["done", "done"], ["DONE", "done"], [" Done\n", "done"],
    ["blocked", "blocked"], ["Blocked", "blocked"], ["block", "blocked"], ["BLOCK", "blocked"],
    ["source_blocked", "blocked"], ["Source_Blocked", "blocked"],
  ]) {
    assert.equal(normalizeAnalysisStatus(raw), expected, raw);
  }
  // Never `done`: neither a word that reads like it, nor a missing, blank or
  // non-string status, nor the schema line echoed back.
  for (const raw of ["complete", "completed", "success", "ok", "partial", "failed", "source-blocked", "done|blocked", "done.", "", "  ", undefined, null, true, 1, {}, ["done"], "constructor", "__proto__"]) {
    assert.equal(normalizeAnalysisStatus(raw), undefined, JSON.stringify(raw) ?? "undefined");
  }
});

test("rejectedValueLabel shows a short plain value and otherwise only the kind (#2621 P6)", () => {
  for (const [raw, expected] of [
    ["complete", "complete"], [" In_Progress ", "In_Progress"], ["done|blocked", "done|blocked"], ["부분 완료", "부분 완료"],
    [undefined, "undefined"], [null, "null"], [3, "number"], [false, "boolean"], [{ a: 1 }, "object"], [["done"], "array"],
    ["", "string"], ["   ", "string"], ["line\nbreak", "string"], ["findings[0]: object", "string"], ["<script>", "string"],
    ["a".repeat(23), "a".repeat(23)], ["a".repeat(24), "string"],
  ]) {
    assert.equal(rejectedValueLabel(raw), expected, JSON.stringify(raw) ?? "undefined");
  }
});

test("normalizePatchLists keeps tests and risks as text and filesChanged as paths only (#2621 P6)", () => {
  const result = normalizePatchLists({
    tests: [" npm test ", { cmd: "npm run lint", passed: true }, null, ""],
    filesChanged: ["  src/a.ts ", { path: "src/b.ts" }, ["src/c.ts"], 7, null, "", "[object Object]", "src/d.ts"],
    risks: [{ risk: "flaky" }],
    contractViolations: ["tests[9]: object"],
  });
  assert.deepEqual(result, {
    tests: ["npm test", '{"cmd":"npm run lint","passed":true}'],
    filesChanged: ["src/a.ts", "src/d.ts"],
    risks: ['{"risk":"flaky"}'],
    contractViolations: [
      "filesChanged[1]: object",
      "filesChanged[2]: array",
      "filesChanged[3]: number",
      "filesChanged[4]: null",
      "filesChanged[6]: object-text",
      "tests[1]: object",
      "tests[2]: null",
      "risks[0]: object",
    ],
  });
});

test("normalizePatchLists: a field that is not an array is text for tests and risks, never a path (#2621 P6)", () => {
  assert.deepEqual(normalizePatchLists({ tests: "npm test", filesChanged: "src/a.ts", risks: { risk: "x" } }), {
    tests: ["npm test"],
    filesChanged: [],
    risks: ['{"risk":"x"}'],
    contractViolations: ["filesChanged: string", "tests: string", "risks: object"],
  });
  for (const empty of [undefined, null, {}, { tests: null, filesChanged: undefined }]) {
    assert.deepEqual(normalizePatchLists(empty), { tests: [], filesChanged: [], risks: [] });
  }
});

test("pathListItems records under the given label and takes no writable text from odd items (#2621 P6)", () => {
  const violations = [];
  assert.deepEqual(pathListItems(["docs/a.md", { path: "docs/b.md" }], "subagentReport.entries[2].writeSet", violations), ["docs/a.md"]);
  assert.deepEqual(pathListItems({ 0: "docs/a.md" }, "subagentReport.entries[3].writeSet", violations), []);
  assert.deepEqual(violations, ["subagentReport.entries[2].writeSet[1]: object", "subagentReport.entries[3].writeSet: object"]);
  // The entries a patch bridge records this way pass the handler's filter.
  assert.deepEqual(normalizePatchLists({}, violations).contractViolations, violations);
});

test("upstream entries never carry a status; the caller's own entries come first and survive the cap (#2621 P6)", () => {
  assert.equal(Object.hasOwn(normalizeAnalysisLists({}, ["status: done", "status: anything"]), "contractViolations"), false);
  assert.equal(Object.hasOwn(normalizePatchLists({}, ["status: done", "subagentReport.entries[x].writeSet[0]: object", "writeSet[0]: object"]), "contractViolations"), false);
  const many = Array.from({ length: CONTRACT_VIOLATIONS_MAX + 5 }, (_, index) => `findings[${index}]: object`);
  const { contractViolations } = normalizeAnalysisLists({}, many, ["status: complete"]);
  assert.equal(contractViolations.length, CONTRACT_VIOLATIONS_MAX);
  assert.equal(contractViolations[0], "status: complete");
  assert.equal(contractViolations.at(-1), "... 7 more");
});
