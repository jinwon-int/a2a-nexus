# Feature Spec: strict RFC 3339 instants on trust-path time checks

Issue: #2630 · Parent: #2627

## Problem

Trust-path time checks parse timestamps with `Date.parse`. `Date.parse`
accepts forms that are not RFC 3339 (`"Jul 1 2026"`, `"2026/07/01 00:00"`) and
reads a date-time without an offset (`"2026-07-01T00:00:00"`) in the host time
zone. The same keyring and verdict can therefore pass a validity window on a
UTC host and fail it on a KST host, nine hours apart. Offline verification
stops being deterministic.

Affected checks:

- `packages/attestation/src/finalizer-verdict-signature.ts`: keyring
  `notBefore`/`expiresAt` validation at load, and the verdict `producedAt`
  window check in the broker accept-path verifier.
- `scripts/verify-finalizer-verdict.mjs` (the broker-independent offline
  verifier used by the merge gate): the same window check, plus the max-age
  freshness check. This CLI reads the keyring without a loader, so a
  `notBefore: "not-a-date"` bound produced `NaN`, compared false, and **passed**
  the window (fail-open).
- `packages/broker/src/core/value-guards.ts`: `approvedAtValid` and
  `approvalNotExpired`, used by the orchestration-intelligence approval
  evidence tools.

`contracts/a2a/finalizer-verdict.md` requires the broker verifier and the
offline verifier to apply identical revocation and window checks, so both must
change together.

## User / operator stories

- As an operator, a keyring or approval timestamp that the verifier cannot read
  unambiguously is rejected with a clear message instead of being read in the
  verifier host's time zone.
- As a third-party verifier, I get the same verdict decision on any host.

## Scope

### In scope

- One strict parser, `parseRfc3339Instant`, exported from `a2a-attestation`,
  with a behaviorally identical copy in `scripts/lib/a2a-offline-verify.mjs`
  (the offline verifier stays broker-independent).
- Accepted form: `YYYY-MM-DDTHH:MM:SS`, an optional `.fraction`, then `Z` or
  `±hh:mm`. Lower-case `t`/`z`
  allowed (RFC 3339 §5.6); `-00:00` read as UTC (§4.3); fraction digits past
  milliseconds truncated.
- Rejected: missing offset or seconds, out-of-range fields, leap second `:60`
  (not representable as a JavaScript epoch), space separator, surrounding
  whitespace, expanded years.
- Apply it to the three checks above. An unparseable or offset-less bound or
  instant fails closed.
- Shared vectors: `packages/attestation/fixtures/rfc3339-instant/vectors.json`,
  asserted by both copies.
- Contract text in `contracts/a2a/finalizer-verdict.md`.

### Out of scope

- The A2A HTTP Signature key registry (`core/transport/request-security.ts`
  `parseRegistryInstant`) was left out of the first PR: operator-held registries
  live outside this repository and had to be checked before tightening, because
  a load failure there fails broker startup. **Done in the follow-up PR**: both
  live registries were read (2026-12-14, read-only) and every lifecycle instant
  was already RFC 3339 with an offset; the loader now uses the strict parser and
  the per-request window check moved to `keyValidityWindowViolation` in
  `a2a-attestation`, which fails closed on an unreadable bound.
- Other `Date.parse` call sites (65 non-test files) that are not trust-path
  checks.

## Success criteria

- Every shared vector passes in both copies.
- New regression tests fail on the base tree and pass after the change (RED
  evidence in the PR).
- Existing finalizer-verdict, analysis-report, proof-bundle conformance and
  approval-evidence tests stay green.

## Safety and approval boundaries

### Secrets and private data

No keys, keyrings, or private data are read or added. Vectors are synthetic
timestamps.

### Human approval required for

Any deploy, broker restart, keyring replacement, or key rotation. This change
authorizes none of them.

### Broker foreground liveness

Neither live broker sets `A2A_FINALIZER_KEYRING_FILE` (read-only check,
2026-12-14), so the stricter load does not affect live broker startup. The
committed `docs/ops/finalizer-keyring.json` has no lifecycle timestamps.

## Verification design

- `packages/attestation`: parser vectors, loader rejection, `producedAt` and
  unparseable-bound fail-closed.
- `scripts/verify-finalizer-verdict.test.mjs`: parser vectors, keyring bound
  fail-open regression, offset-less `producedAt` and reference time.
- `packages/broker/src/core/value-guards.test.ts`: offset-less and non-RFC-3339
  approval timestamps.

## Evidence contract

PR body carries RED output from the base tree, GREEN output after the change,
`npm run check`, and CI.

## Rollback / failure handling

Revert the PR. No data, schema, or stored identifier changes.

## Wiki/runbook follow-up

Not needed: no operator procedure changes. Keyring authors already use the
`...Z` form in every committed fixture.
