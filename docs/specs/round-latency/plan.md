# Plan: shorter A2A rounds

Spec: [spec.md](spec.md) · Tasks: [tasks.md](tasks.md)

## Order

1. **S1 compact answers.** Bridge prompt block, result marker, evidence rule in
   the finalizer gate (imported by the evidence classifier).
2. **S2 joint dispatch.** `scripts/a2a-dispatch-round.mjs` accepts several
   `--manifest` values, still posts one task at a time, and refuses two rounds on
   the same subject. The exit contract stays fail-closed.
3. **S3 two analysis tasks per worker.** `WORKER_MAX_CONCURRENT_ANALYSIS`, default
   1, maximum 2. The heartbeat gains `activeTaskIds` next to `activeTaskId`. The
   worker enables it only when the broker announces support. Patch work always
   runs alone.
4. **S4 one command.** `--wait` on the dispatcher: poll until the round is settled,
   store results, check gate readiness, print the stage table.

S1 does not depend on the others. S3 follows S2, because it has almost no effect
while rounds are sent one by one.

## S1 rollout

Activation means a dispatcher sends the field. It needs its own approval.

1. For the first 10 review rounds, one of the three lanes is compact. The lane
   type rotates. The other lanes keep the default format.
2. After each round, check whether the compact lane missed a blocking defect that
   another lane found and that belongs to the compact lane's scope. One miss
   reverts that lane type to the default format.
3. After at least 30 compact lanes, compare `outputTokens` and `elapsedMs` with
   earlier lanes of the same type. Continue only if the token median is at least
   35 % lower and the run-time median is at least 1.5x faster.

Record the start and the absolute end time (KST) on the issue when this begins.

## S2 rollout

The dispatcher runs from a checkout, so there is no worker or broker deployment.
Sessions that prepare review rounds have to collect ready manifests, add `subject`,
and pass them together. Measure five batches of three or more independent rounds:
the batch wall-clock must be at least 1.5x shorter than the sum of its rounds, and
the lane failure rate must not rise. If most rounds are not ready together, stop
here: S3 would not help either.

## S4 rollout

The dispatcher runs from a checkout, so nothing is deployed. Collect the stage tables
of at least 20 real rounds. If `before send` dominates the long waits, the fix is in
approvals and hand-offs, not in the broker or the workers. If `queue` does, look at
worker availability first and at S3 second.

## Rollback

S4: leave out `--wait`.

S2: pass one manifest per run.

S1: stop sending `answerStyle`. No stored data, wire field, or environment value has
to be reverted. Reverting the commit also removes the evidence rule, which only
applies to compact answers.

## Risks

- **Shallower review.** The model may check less when asked to write less. The
  mixed-format rounds above are the control.
- **Smaller gain than replayed.** Requested extra keys are not shortened. They were
  about 30 % of the sampled answers.
- **Marker missing.** Other analysis bridges ignore the field. Those lanes must be
  counted as default format.
