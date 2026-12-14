#!/usr/bin/env node
/**
 * Conformance check: canonical JSON freeze (#2628).
 *
 * Decision (owner, 2026-12-14): legacy freeze. Every function whose output can
 * feed a hash, an id, or a signature keeps the bytes recorded in
 * fixtures/canonical-json/freeze-v1.json; new signature or id uses must use
 * rfc8785-jcs-v1 (TS) or rfc8785-jcs-v1-offline (.mjs verifiers). See
 * docs/specs/canonical-json-contract/spec.md.
 *
 * 1. Every registered implementation reproduces its family's outcome (output
 *    bytes + sha256, a throw, or a non-string result) for every vector.
 * 2. Variant guard: every top-level definition matching DEFINITION_PATTERN in
 *    packages/, scripts/ and test/conformance/lib is either a registered
 *    implementation or a listed non-canonicalizer; listed entries must still
 *    exist. A new variant fails here until it is classified on purpose.
 *
 * The fixture is the record. Do not regenerate it to make this check pass: a
 * changed outcome means stored ids, hashes or signatures would change.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFINITION_PATTERN,
  DIST_FILES,
  FIXTURE_REL,
  IMPLEMENTATIONS,
  SCAN_ROOTS,
  decodeInput,
  loadImplementations,
  outcomeOf,
} from './lib/canonical-json-freeze.mjs';
import { ensureBuilt } from './lib/ensure-built.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

for (const [pkg, entries] of Object.entries(DIST_FILES)) {
  ensureBuilt(root, pkg, entries);
}

const fixture = JSON.parse(readFileSync(path.join(root, FIXTURE_REL), 'utf8'));
assert.equal(fixture.schema, 'a2a-nexus.canonical-json-freeze.v1', 'fixture schema');
assert.equal(fixture.issue, 2628, 'fixture issue');
assert(/legacy-freeze/.test(fixture.decision), 'fixture records the legacy-freeze decision');
assert(Array.isArray(fixture.vectors) && fixture.vectors.length >= 25, 'fixture vectors');
const vectorIds = new Set();
for (const vector of fixture.vectors) {
  assert(typeof vector.id === 'string' && !vectorIds.has(vector.id), `duplicate or missing vector id ${vector.id}`);
  vectorIds.add(vector.id);
}

const allowedFamilies = Object.entries(fixture.families).filter(([, family]) => family.newUses === 'allowed').map(([name]) => name);
assert.deepEqual(allowedFamilies.sort(), ['rfc8785-jcs-v1', 'rfc8785-jcs-v1-offline'], 'only the JCS families are open to new uses');
for (const [name, family] of Object.entries(fixture.families)) {
  assert(['allowed', 'forbidden'].includes(family.newUses), `family ${name} newUses`);
  assert.deepEqual(Object.keys(family.outcomes).sort(), [...vectorIds].sort(), `family ${name} has an outcome for every vector`);
}

// Registry and fixture describe the same implementations.
const fixtureById = new Map(fixture.implementations.map((entry) => [entry.id, entry]));
assert.deepEqual([...fixtureById.keys()].sort(), IMPLEMENTATIONS.map((entry) => entry.id).sort(), 'fixture implementations match the registry');
for (const entry of IMPLEMENTATIONS) {
  const recorded = fixtureById.get(entry.id);
  assert.equal(recorded.source, entry.source, `${entry.id}: source`);
  assert.equal(recorded.name, entry.name, `${entry.id}: name`);
  assert(fixture.families[recorded.family], `${entry.id}: unknown family ${recorded.family}`);
  assert(typeof recorded.use === 'string' && recorded.use.length > 0, `${entry.id}: use`);
}

// 1. Outcomes.
const implementations = await loadImplementations(root);
const mismatches = [];
let compared = 0;
for (const impl of implementations) {
  const family = fixture.families[fixtureById.get(impl.id).family];
  for (const vector of fixture.vectors) {
    const actual = outcomeOf(impl, decodeInput(vector.input));
    const expected = family.outcomes[vector.id];
    compared += 1;
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      mismatches.push(`${impl.id} × ${vector.id}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
  }
}
assert.equal(mismatches.length, 0, `frozen canonical JSON bytes changed:\n  ${mismatches.join('\n  ')}`);

// 2. Variant guard.
function scan(dir, found) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const rel = path.relative(root, full);
    if (/(^|\/)(node_modules|dist|\.git)(\/|$)/.test(rel)) continue;
    if (statSync(full).isDirectory()) {
      scan(full, found);
      continue;
    }
    if (!/\.(ts|mjs|js)$/.test(entry) || /\.test\.|\.d\.ts$/.test(entry)) continue;
    for (const match of readFileSync(full, 'utf8').matchAll(DEFINITION_PATTERN)) {
      found.add(`${rel}#${match[1]}`);
    }
  }
}
const found = new Set();
for (const scanRoot of SCAN_ROOTS) scan(path.join(root, scanRoot), found);
const classified = new Set([
  ...fixture.implementations.map((entry) => `${entry.source}#${entry.name}`),
  ...fixture.notCanonicalizers.map((entry) => `${entry.source}#${entry.name}`),
]);
for (const entry of fixture.notCanonicalizers) {
  assert(typeof entry.reason === 'string' && entry.reason.length > 0, `${entry.source}#${entry.name}: reason`);
}
const unclassified = [...found].filter((key) => !classified.has(key)).sort();
const stale = [...classified].filter((key) => !found.has(key)).sort();
assert.equal(unclassified.length, 0,
  `unclassified canonicalizer-like definitions (new signature/id uses must call the rfc8785-jcs-v1 implementation; otherwise classify the definition in ${FIXTURE_REL}):\n  ${unclassified.join('\n  ')}`);
assert.equal(stale.length, 0, `classified definitions no longer found (update ${FIXTURE_REL}):\n  ${stale.join('\n  ')}`);

console.log(
  `canonical json freeze ok: ${implementations.length} implementations in ${Object.keys(fixture.families).length} families, ` +
  `${compared} outcomes, ${found.size} definitions classified`,
);
