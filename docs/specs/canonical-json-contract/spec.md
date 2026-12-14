# Feature Spec: canonical JSON contract (legacy freeze)

Issue: #2628 · Parent: #2627 · Related: #2618, #2047 / #2062

## Problem

Seventeen functions turn values into JSON text whose bytes feed a hash, an id,
or a signature. #2062 collapsed byte-identical `stableStringify` copies, but the
families that behave differently remain, and their output is already stored:
`stableId` evidence ids, `intentHash`, the `manifestSha256` in published GitHub
comment markers, idempotency fingerprints, execution proof digests and JWS
payloads. Without a pinned record, a refactor or a port to another language can
change these bytes silently.

Two consequences found while recording them:

- Outside the JCS families, `NaN` and `null` serialize to the same bytes, and
  two different `Date` values serialize to the same `{}`.
- The broker JCS (`packages/attestation`) and the broker-independent offline
  JCS (`scripts/lib/a2a-offline-verify.mjs`) produce the same bytes for every
  JSON-representable input but differ for in-memory values that `JSON.parse`
  never produces (`Date`, `Map`, an object with `toJSON`).

## Decision

**Legacy freeze** (owner, 2026-12-14, recorded on #2628):

1. Every existing family keeps its current bytes. They are recorded in
   `fixtures/canonical-json/freeze-v1.json` and checked by
   `test/conformance/check-canonical-json-freeze.mjs`.
2. A new signature or id use must call `canonicalizeJson` from
   `a2a-attestation` (`rfc8785-jcs-v1`), or the offline copy in
   `scripts/lib/a2a-offline-verify.mjs` (`rfc8785-jcs-v1-offline`) for a
   broker-independent `.mjs` verifier.
3. No stored id or hash is migrated. Changing a frozen family's bytes is a
   migration and needs its own spec and operator approval.

## Families

| Family | Members | New uses | Behavior worth knowing |
|---|---|---|---|
| `rfc8785-jcs-v1` | attestation `canonicalizeJson` | allowed | RFC 8785: UTF-16 code-unit key order, ES6 numbers; undefined members dropped, undefined elements → `null`; `toJSON` honored; `NaN`/`Infinity`/`Map` throw |
| `rfc8785-jcs-v1-offline` | offline-verify `canonicalizeJson` | allowed (`.mjs` verifiers) | Same bytes as above for JSON input; `Date`/`Map` → `{}`, `toJSON` object throws |
| `legacy-stable-v1` | broker `stableStringify` (`stableId`), review-lifecycle `canonicalize` (`intentHash`), scorecard, conformance lib (used by `review-lineage-client.mjs`), docker-runner source preflight, wave-plan record store | frozen | undefined member → bare `undefined` token and undefined element → empty slot (not valid JSON); `NaN` → `null`; `Date`/`Map` → `{}`; `toJSON` ignored |
| `legacy-drop-undefined-v1` | idempotency gate, migration rehearsal (copy), docker-runner execution proof | frozen | undefined members dropped; undefined elements and top-level undefined → `null`; `NaN` → `null`; `Date`/`Map` → `{}` |
| `legacy-sort-then-stringify-v1` | terminal-brief evidence (`manifestSha256`), task assignment spec digest | frozen | keys sorted into a copy, then `JSON.stringify`: holes → `null`, `toJSON` honored, `Date`/`Map` → `{}` |
| `legacy-routing-corpus-v1` | routing corpus keys | frozen | undefined members and elements → `null`; holes stay empty |
| `task-attempt-strict-v1` | task attempt records | frozen | ASCII strings and safe integers only; `null` throws |
| `wave-plan-dag-v2-digest-v1` | wave-plan DAG v2 manifest digest | frozen | printable ASCII and safe integers only; `null` throws |
| `unsorted-json-id-v1` | dialectic-lite finalizer idempotency key | frozen | plain `JSON.stringify` without sorting: key order changes the id |

Every text-producing family emits `"[1,,2]"` (not valid JSON) for an array
hole except `legacy-sort-then-stringify-v1`, which writes `null`; the two
domain-restricted families accept holes too. `unsorted-json-id-v1` hashes a
hole like an undefined element. Holes cannot come from `JSON.parse`; they are
recorded, not endorsed.

## Scope

### In scope

- `fixtures/canonical-json/freeze-v1.json`: 30 vectors (JSON with tagged
  non-JSON values: undefined, hole, NaN, ±Infinity, -0, Date, Map, `toJSON`,
  UTF-16 code units), 9 families with an outcome per vector (output bytes +
  sha256, a throw, or a non-string result), the 17 implementations with their
  family and use, and the 7 look-alike definitions that are not canonicalizers.
- `test/conformance/lib/canonical-json-freeze.mjs` (registry, loader, decoder)
  and `test/conformance/check-canonical-json-freeze.mjs` (outcomes + variant
  guard), registered in `run-conformance.mjs`.
- Aliased exports for six private functions so they can be loaded; no behavior
  change. The migration rehearsal script runs work on import, so its function
  is evaluated from source in an isolated `node:vm` context.

### Out of scope

- Changing any family's bytes, migrating ids, or adding fail-closed input
  checks to frozen paths.
- Aligning the offline JCS with the broker JCS for in-memory values (no wire
  input reaches the difference; a follow-up can decide).

## Success criteria

- The check passes on the current tree, fails when a frozen implementation's
  bytes change, and fails when an unclassified canonicalizer-like definition is
  added (RED evidence in the PR).
- The fixture parses with strict JSON parsers in other languages (no lone
  surrogate escapes).

## Safety and approval boundaries

### Secrets and private data

None. Vectors are synthetic.

### Human approval required for

Any byte change to a frozen family, any id migration.

### Broker foreground liveness

No runtime change.

## Verification design

`node test/conformance/check-canonical-json-freeze.mjs`; RED by changing one
frozen implementation and by adding an unclassified definition;
`npm run test:conformance`; `npm run check`.

## Evidence contract

PR body with RED/GREEN output and CI.

## Rollback / failure handling

Revert. The aliased exports are additive.

## Wiki/runbook follow-up

Not needed.
