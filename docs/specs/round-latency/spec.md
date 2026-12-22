# Feature Spec: shorter A2A rounds

Issue: #2669 · Predecessor: #1815, closed 2026-11-27 on the condition that a new
issue with measurements opens when latency matters again

Size: Large. Each slice below ships as its own PR. This packet does not approve
deployment, restarts, option activation, or extra provider calls.

## Problem

Operators see long A2A rounds. The time is not in the broker.

Measured on 522 accepted analysis results (2026-08-04 to 2026-11-22), using only
`provenance.claimedAt`, `brokerCountersig.verifiedAt` and `executionTelemetry`:

| Measure | Value |
|---|---|
| Share of claim-to-completion spent in the model run | median 98.6 % |
| Everything else per task | p50 2.8 s, p90 9.1 s |
| Model run, `claude-opus-5-5` / `high`, 130 tasks | p50 175 s, p90 298 s |
| Output tokens of those 130 tasks | p50 18,170 |
| Correlation of output tokens and run time | 0.98 |

A regression over the 130 tasks gives
`tokens = 756 + 1,166 per 1,000 answer characters + 421 per model call`
(R² 0.88). It is a correlation, so slice S1 has to confirm the effect.

Twenty batches of rounds on different subjects took 361 minutes when rounds were
sent one after another. Replaying the same task durations gives 215 minutes when
they are sent together, 155 with two analysis tasks per worker, and 143 with
three. With rounds still sent one by one, a second task per worker changes the
round p50 only from 267 s to 263 s.

### Limits of the data

- Only accepted results are in the sample. Failed and repeated tasks are not.
- "Different subjects" was inferred from round ids.
- The replay assumes that parallel tasks do not slow each other down.
- The wait between the round stamp and the claim has a p90 of about 700 s. Most
  of it is not explained by other visible tasks. S4 separates the causes.

## Slices

| Slice | Change | Replayed effect |
|---|---|---|
| S1 | Compact answers, opt-in per lane | 1.5x per task, 1.8x with fewer calls |
| S2 | Dispatch independent rounds together | 1.7x per batch |
| S3 | Up to two analysis tasks per worker | 2.3x per batch, with S2 |
| S4 | One command from dispatch to gate, with a stage table | removes manual waits |

Target for S1 to S3 together: independent batches finish 4x faster. If the
measured gain is below 2x, stop and decide again.

## S1 contract

- `payload.answerStyle: "compact"` is the only accepted value. Anything else
  keeps the default prompt and result byte-identical.
- The instruction shortens the answer, not the review. Blocking defects and
  requested extra keys are exempt from the limits.
- An answer over the limits is accepted whole. Losing defect evidence is worse
  than a long answer. Its length is visible in the stored result.
- The bridge stamps `answerStyle: "compact"`; a model-written copy is dropped.
- **Evidence rule.** Before this change, both classifiers counted a `done` answer
  as substantive when it had any non-generic summary, even with every list empty.
  With compact answers that would let an unsupported pass into quorum. A compact
  answer without `evidenceRefs` is therefore `empty_substantive_output`. The
  default format keeps its classification.

### Model calls

Part of the time comes from extra model calls. The handler embeds at most 16,000
characters of payload (8,000 with `strictJsonInstruction`). Larger payloads go to
a file, and oversized source files are detached into one file each, which the lane
reads one by one. Sending less source, or splitting it less, is a dispatcher
choice and is not part of the S1 code change.

## S2 contract

- Independence is declared with a `subject` per manifest. The tool never infers it
  from ids. It refuses rounds that share a subject, round id, lane id, or review
  lineage.
- All manifests are validated before the first task is created.
- One run talks to one broker, because it holds one edge secret.
- Only read-only analysis lanes. Patch rounds have side effects on repositories and
  keep their own run.
- Tasks are created one at a time, as before. The run stops before the next round
  on a broker-level failure, so a saturated broker does not receive the rest.
- The behaviour and output for a single manifest are unchanged.

The replayed 1.7x assumes that the rounds of a batch are ready at the same time.
In practice a round can wait for an earlier merge or a rebase. The tool removes the
wait between dispatches, not that dependency, so the gain has to be measured on real
batches.

## S4 contract

- `--wait` is opt-in. Without it, behaviour and output are unchanged.
- Waiting is read-only. It never cancels, retries, or acknowledges a task.
- **Polling, not the event stream.** A 5-second poll notices a finished lane 2.5
  seconds late on average. The target is 30 seconds, so a stream with a polling
  fallback would add code without a visible gain.
- The report separates the wait before the task exists (`before send`) from the wait
  in the worker's queue. This answers the open question about the 700-second p90.
- The tool reports readiness, never a verdict. It asks the finalizer gate with every
  lane cited, so only the draft is missing. A person or the finalizer writes the
  draft, and the gate decides.
- The stage report carries no prompts or results. Full task records are written only
  on request, readable by the owner only.

## Non-goals

- Fast mode, model or effort changes. Fast mode is billed separately and needs its
  own cost decision.
- Weaker reviewer count, independence, exact-head, or signature rules.
- Benchmark runs that exist only to measure (#2455 decision).
- Reuse of earlier results and replacing model checks with code. Revisit once the
  S4 stage tables show how often they would apply.
