# Tasks: shorter A2A rounds

## S1 compact answers

- [x] Bridge: opt-in prompt block, byte-identical default prompt and result
- [x] Bridge and handler: `answerStyle` marker as a closed value
- [x] Finalizer gate and evidence classifier: compact answers need `evidenceRefs`
- [x] Tests for default, unknown values, limits, forged marker, quorum
- [x] Docs: analysis-only mode, round dispatch
- [ ] Rollout on review rounds (separate approval, see plan)

## S2 joint dispatch

- [x] Several manifests in one run, same-subject refusal, per-round failure report
- [x] One broker per run, read-only analysis only, stop on broker-level failure
- [x] Tests against the mock broker; single-manifest behaviour unchanged
- [ ] Dispatch procedure uses it when several rounds are ready together
- [ ] Five batches of three or more independent rounds at least 1.5x faster

## S3 two analysis tasks per worker

- [ ] Worker loop, heartbeat field, broker support flag, patch exclusivity
- [ ] One worker for 7 days: no false stale requeue, no duplicate completion, no
      increase in rate-limit failures

## S4 one command

- [x] `--wait` by polling (no event stream, see spec)
- [x] Stage table: before send, queue, work, model, detect
- [x] Gate readiness and owner-only task records for the gate
- [ ] Stage tables of 20 real rounds, and the cause of the long waits
- [ ] Five rounds with 30 s or less from the last lane to the gate result
