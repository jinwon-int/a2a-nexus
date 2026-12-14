# Implementation Plan: canonical JSON contract (legacy freeze)

## Linked spec

[spec.md](spec.md) · Issue #2628 · Parent #2627

## Size classification

Medium: a new conformance check with its fixture and registry, aliased exports
in six modules, conformance build prerequisites. One PR, no behavior change.

## Affected repos/components

- New: `fixtures/canonical-json/freeze-v1.json`,
  `test/conformance/lib/canonical-json-freeze.mjs`,
  `test/conformance/check-canonical-json-freeze.mjs`.
- Aliased exports: review-lifecycle `scorecard.ts`, docker-runner
  `source-public-preflight.ts`, broker `github/terminal-brief-evidence.ts`,
  `wave-plan-dag-v2/record-store.ts`,
  `core/completion/a2a-dialectic-lite-finalizer.ts`,
  `scripts/lib/a2a-routing-corpus.mjs`.
- Registration: `test/conformance/run-conformance.mjs`,
  `test/conformance/lib/ensure-built.mjs`,
  `scripts/check-dist-import-resolution.mjs` (declared core-path consumers).

## Broker / worker / finalizer roles

None.

## Execution lane

Local worktree, PR-first. No new top-level `scripts/*.mjs`.

## Data/control flow

Registry loads each implementation → decoder turns tagged vector JSON into
values → outcome per implementation per vector → compared with the family's
recorded outcome. Separately, a source scan compares canonicalizer-like
definitions with the fixture's classified list.

## Tests and validation

1. Record outcomes once from the current implementations (the freeze); review
   the families by hand.
2. RED: one frozen implementation changed; one unclassified definition added.
3. GREEN: the check; `npm run test:conformance`; dist import resolution check
   and tests; `npm run check`.

## Rollout plan

Merge only.

## Rollback plan

Revert the merge commit.

## Closeout evidence

PR with RED/GREEN output, green required checks, independent review, merge
readback, and a #2628 comment.
