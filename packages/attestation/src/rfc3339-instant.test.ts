// Strict RFC 3339 instant parser (#2630). The vectors are shared with the
// broker-independent offline verifier (scripts/lib/a2a-offline-verify.mjs), so
// both verifiers accept and reject exactly the same timestamps.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { keyValidityWindowViolation, parseRfc3339Instant } from "./rfc3339-instant.js";

interface InstantVector {
  input: string;
  epochMs: number | null;
  note: string;
}

const { vectors } = JSON.parse(readFileSync("fixtures/rfc3339-instant/vectors.json", "utf8")) as { vectors: InstantVector[] };

test("parseRfc3339Instant matches every shared vector (#2630)", () => {
  assert.ok(vectors.length >= 20, "vector file should not be truncated");
  for (const vector of vectors) {
    assert.equal(parseRfc3339Instant(vector.input) ?? null, vector.epochMs, `${JSON.stringify(vector.input)}: ${vector.note}`);
  }
});

test("parseRfc3339Instant returns undefined for non-string input (#2630)", () => {
  for (const value of [undefined, null, 0, 1797206400000, {}, [], new Date(0)]) {
    assert.equal(parseRfc3339Instant(value), undefined);
  }
});

test("keyValidityWindowViolation keeps epoch-second semantics and fails closed on unreadable bounds (#2630)", () => {
  const now = 1770861630; // 2026-02-12T02:00:30Z
  assert.equal(keyValidityWindowViolation(undefined, undefined, now), undefined);
  assert.equal(keyValidityWindowViolation("2026-02-12T02:00:30.999Z", undefined, now), undefined, "notBefore is floored to the second");
  assert.equal(keyValidityWindowViolation("2026-02-12T02:00:31Z", undefined, now), "is not yet valid");
  assert.equal(keyValidityWindowViolation(undefined, "2026-02-12T02:00:31Z", now), undefined);
  assert.equal(keyValidityWindowViolation(undefined, "2026-02-12T02:00:30.500Z", now), "has expired", "expiresAt is exclusive after flooring");
  assert.equal(keyValidityWindowViolation("2026-02-12T11:00:30+09:00", undefined, now), undefined, "explicit offset");
  for (const bad of ["not-a-date", "2026-02-12T00:00:00", "Feb 12 2026"]) {
    assert.equal(keyValidityWindowViolation(bad, undefined, now), "validity window is not an RFC 3339 instant with offset", bad);
    assert.equal(keyValidityWindowViolation(undefined, bad, now), "validity window is not an RFC 3339 instant with offset", bad);
  }
});
