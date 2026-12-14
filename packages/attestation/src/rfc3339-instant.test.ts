// Strict RFC 3339 instant parser (#2630). The vectors are shared with the
// broker-independent offline verifier (scripts/lib/a2a-offline-verify.mjs), so
// both verifiers accept and reject exactly the same timestamps.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { parseRfc3339Instant } from "./rfc3339-instant.js";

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
