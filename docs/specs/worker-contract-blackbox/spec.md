# Feature Spec: black-box worker contract check

Issue: #2629 · Parent: #2627

## Problem

Nothing in the repository can tell whether a broker implementation honours the
worker contract without importing the TypeScript broker:

- `packages/broker/scripts/a2a-tck-harness.mjs` imports `../dist/server.js` and
  boots the broker in its own process. It measures the public A2A surface (agent
  card, JSON-RPC) with relaxed settings and is "NOT a release gate".
- `contracts/compatibility/a2a-tck-and-v0-to-v1-compatibility-plan.md` mapped
  `task-lifecycle`, `worker-registration` and `cancellation-idempotency` (and
  four more categories) to `tck-gate` while their only command,
  `check-contract-fixtures.mjs`, is classified in the same document as a
  fixture-validator ("Not a runtime claim").
- Core unit tests are bound to internal structure (for example a private method
  mock noted on #2620), so they cannot judge another implementation.

## User / operator stories

- As a maintainer refactoring the broker (#2618, #2620), I get a regression net
  that only sees HTTP behavior.
- As someone evaluating another broker implementation, I can point the same
  scenarios at it on loopback.
- As a reader of the TCK plan, I can tell which categories have runtime evidence
  and which only have fixture evidence.

## Scope

### In scope

- `test/conformance/check-worker-contract-blackbox.mjs`: scenarios over `fetch`
  only, no broker import (enforced by the check reading its own source).
  - Default: starts the built TS broker (`packages/broker/dist/server.js`) as a
    **separate process** on an ephemeral loopback port with temporary state.
  - External: `A2A_CONTRACT_SUT_URL` (loopback origin only) and
    `A2A_CONTRACT_EDGE_SECRET` target a system that is already running.
- Scenarios: worker registration; task create; idempotent re-create of the same
  id; claim by the assigned worker; heartbeat; completion as `succeeded` and as
  `failed`; result readable by the requester; cancellation of a queued task; a
  `blocked` task is not terminal; stale-lease requeue.
- `a2a-tck-harness.mjs --sut-url <loopback origin>`: same probes and TCK run
  against an external system under test; the in-process mode stays the default.
- TCK plan: separate *gate type* from *evidence*, label the four fixture-only
  `tck-gate` categories, map the three lifecycle categories to the new check, and
  make `check-a2a-tck-plan.mjs` enforce the rule.
- Register the check in `test/conformance/run-conformance.mjs`.

### Out of scope

- Concurrency semantics for claim, idempotency and outbox ordering under
  multiple writers (#1504).
- Making the check a required CI gate for other implementations, or promoting
  any category beyond what this check proves.
- Any live broker, deploy, or restart.

## Success criteria

- The check passes against the built TS broker in a separate process, and fails
  when a scenario's expectation is broken (RED evidence in the PR).
- `check-a2a-tck-plan.mjs` fails on the base fixture (unlabelled fixture-only
  `tck-gate` categories) and passes after the change.
- `--sut-url` self-check passes against a separately started broker; invalid or
  non-loopback URLs are rejected.

## Safety and approval boundaries

### Secrets and private data

The check generates a throwaway edge secret for the broker it starts. In
external mode the secret comes from the environment and is never printed.

### Human approval required for

Nothing in this change. Pointing `A2A_CONTRACT_SUT_URL` at anything other than a
disposable loopback broker is refused by the check.

### Broker foreground liveness

The child broker is killed on every exit path; its state directory is removed.

## Verification design

- Run the check in default mode; run it again in external mode against a broker
  started by hand; run the TCK harness self-check in both modes.
- RED: run the scenarios with one deliberately wrong expectation, and run the
  updated `check-a2a-tck-plan.mjs` against the base fixture.

## Evidence contract

PR body carries RED and GREEN output, `npm run check`, and CI.

## Rollback / failure handling

Revert the PR. No data or runtime behavior changes.

## Wiki/runbook follow-up

Not needed.
