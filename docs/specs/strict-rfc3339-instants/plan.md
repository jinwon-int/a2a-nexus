# Implementation Plan: strict RFC 3339 instants on trust-path time checks

## Linked spec

[spec.md](spec.md) · Issue #2630 · Parent #2627

## Size classification

Medium: behavior change across two packages and the offline verifier script,
plus a contract text update. One PR.

## Affected repos/components

- `packages/attestation`: new `rfc3339-instant.ts` (exported), window check and
  keyring loader in `finalizer-verdict-signature.ts`, shared vectors under
  `fixtures/rfc3339-instant/`.
- `scripts/lib/a2a-offline-verify.mjs`: parser copy.
- `scripts/verify-finalizer-verdict.mjs`: window and max-age checks.
- `packages/broker/src/core/value-guards.ts`: approval timestamp predicates.
- `contracts/a2a/finalizer-verdict.md`: timestamp format.

## Broker / worker / finalizer roles

No broker, worker, or round involvement. Source-only PR.

## Execution lane

Local worktree, PR-first. No new top-level script (script budget unchanged).

## Data/control flow

`parseRfc3339Instant(value) → epoch ms | undefined`. Callers treat `undefined`
as a fail-closed result: keyring load throws, verifiers return a violation,
approval predicates return `false`.

## Tests and validation

1. Add regression tests first; record RED on the base tree.
2. Implement; record GREEN for the attestation, offline verifier, analysis
   report, broker value-guards and approval-evidence suites, the proof-bundle
   conformance checks, and `check-broker-core-dependency-isolation`.
3. `npm run check`, then CI.

## Rollout plan

Merge only. Runtime picks it up with the next separately approved deploy.

## Rollback plan

Revert the merge commit.

## Closeout evidence

PR with RED/GREEN output, green required checks, independent review, merge
readback, and a #2630 comment listing the follow-up (HTTP Signature key
registry).
