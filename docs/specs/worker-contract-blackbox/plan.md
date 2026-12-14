# Implementation Plan: black-box worker contract check

## Linked spec

[spec.md](spec.md) · Issue #2629 · Parent #2627

## Size classification

Medium: a new conformance check, a harness option, and a contract-document
reclassification with its checker. One PR.

## Affected repos/components

- `test/conformance/check-worker-contract-blackbox.mjs` (new) and
  `test/conformance/run-conformance.mjs` (registration; dist-dependent).
- `packages/broker/scripts/a2a-tck-harness.mjs`,
  `packages/broker/scripts/a2a-tck-harness-args.mjs` (+ test): `--sut-url`.
- `contracts/compatibility/a2a-tck-and-v0-to-v1-compatibility-plan.md`,
  `fixtures/compatibility/a2a-tck-and-v0-to-v1-compatibility-plan.json`,
  `test/conformance/check-a2a-tck-plan.mjs`.

## Broker / worker / finalizer roles

No round. The check plays both requester and worker against a disposable
broker.

## Execution lane

Local worktree, PR-first. No new top-level `scripts/*.mjs` (script budget
unchanged); conformance checks live under `test/conformance/`.

## Data/control flow

1. Start the SUT: spawn `node packages/broker/dist/server.js` with a loopback
   host, an ephemeral port, a temporary state path and a generated edge secret
   (or read `A2A_CONTRACT_SUT_URL` / `A2A_CONTRACT_EDGE_SECRET`).
2. Wait for `GET /livez`.
3. Run each scenario with `fetch` and the documented headers; assert status codes
   and the fields the contracts name.
4. Kill the child and remove its state on every exit path.

## Tests and validation

1. RED: updated `check-a2a-tck-plan.mjs` against the base fixture; the new check
   with one inverted expectation.
2. GREEN: the new check in default and external mode; harness self-check in both
   modes; harness argument tests; `npm run test:conformance`; `npm run check`.

## Rollout plan

Merge only. Required-check status is not changed by this PR.

## Rollback plan

Revert the merge commit.

## Closeout evidence

PR with RED/GREEN output, green required checks, independent review, merge
readback, and a #2629 comment.
