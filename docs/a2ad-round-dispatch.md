# A2AD Round Dispatch — canonical PR-review round workflow

`scripts/a2a-dispatch-round.mjs` is the first-class, manifest-driven round-dispatch
CLI. It replaces fragile shell/Python string-interpolation wrappers that built
broker requests with heredocs. Every prompt and message lives as a plain string
in a JSON manifest, so there is **zero shell interpolation** in the dispatch path.

> Canonical home: this monorepo (`a2a-nexus`) is the canonical source for the
> round-dispatch tooling. The archived split-repo mirrors are not canonical and
> must not be edited or relied on for dispatch.

## Why this exists

Two incidents motivated this tool:

1. **A failed round looked dispatched.** A review round
   (`pr-review-r2-20260612-195514`) was dispatched via a shell wrapper that built
   Python heredocs. Quoting broke (`SyntaxError: unterminated triple-quoted
   string literal`), the child processes failed, yet the wrapper still printed
   `ALL DISPATCHED`. A failed round was reported as successful.
2. **Ambiguous broker acks.** Broker task creation sometimes answered
   `{"error":{"code":"queue_drain_timeout"}}` even though the task **was** created
   in memory — only the durable-persistence ack timed out. The operator could not
   tell *rejected* from *accepted-but-unconfirmed* from *duplicate*.

This CLI is **fail-closed**: it never prints an all-clear when anything failed,
classifies each lane explicitly, and the forbidden banner string `ALL DISPATCHED`
appears nowhere in the tool.

## Manifest schema

```jsonc
{
  "roundId": "pr-review-r2-20260612-195514",   // required, non-empty
  "brokerUrl": "https://broker.example",        // required, non-empty
  "requester": { "id": "libero", "role": "orchestrator" }, // required
  "defaults": {                                 // optional
    "intent": "pr-review",                      // lane intent fallback
    "payload": { "...": "..." }                 // merged under each lane payload
  },
  "lanes": [                                    // required, non-empty
    {
      "id": "optional-explicit-id",             // optional; see lane ids below
      "target": { "id": "worker-1", "role": "reviewer" }, // required
      "assignedWorkerId": "worker-1",           // optional
      "intent": "pr-review",                    // optional if defaults.intent set
      "message": "Please review PR #123 ...",   // required, non-empty plain string
      "payload": { "...": "..." },              // optional, merged over defaults.payload
      "reviewLineageRecord": "lineage.json"     // optional (#2358); see review-lineage binding below
    }
  ]
}
```

- The edge secret is **never** part of the manifest or a CLI flag. It is read
  from the `A2A_EDGE_SECRET` environment variable only, and is never logged.
- Each lane's payload is auto-stamped with `parentRoundId` (= `roundId`),
  `parentRoundTotal` (= `lanes.length`), and `parentRoundOrder` (1-based) unless
  the manifest sets those fields explicitly.
- Each create-task body is also auto-stamped with top-level `parentRoundId`,
  `parentRoundTotal`, and `parentRoundOrder` so brokers that validate round
  metadata outside `payload` see the same values.

### Review-lineage binding (#2358)

A review lane bound to a bounded review lineage (#2351) carries
`payload.reviewLineage = {lineageId, intentHash, headSha, diffHash}`; the worker
posts a reviewer-signed review report for it. Instead of pasting the output of
`review-lineage-client.mjs lane`, set `lane.reviewLineageRecord` to the record
file that `review-lineage-client.mjs create --out` wrote (relative paths resolve
against the manifest file's directory). The CLI fills `payload.reviewLineage`
from the record's current binding, so a binding advanced by `correct` is picked
up automatically. Dry-run fails closed when:

- the record cannot be read, is not an `a2a.review-lineage-client-record.v1`
  file, or its `brokerUrl` differs from the manifest `brokerUrl` (a lineage
  lives on the broker that created it);
- the lane sets both `reviewLineageRecord` and `payload.reviewLineage` (in the
  lane payload or `defaults.payload`);
- `payload.reviewLineage`, however supplied, is not exactly the four fields in
  the worker producer's formats, or the lane lacks `payload.review.required=true`
  (without a review verdict the worker reports nothing).

The CLI only reads the record; creating, correcting, and canceling a lineage stay
explicit operator commands (see `docs/operators.md`).

### GitHub verify / read-only validation lanes

For `payload.mode` equal to `github-verify`, `github-read-only-validation`, or
`read-only-analysis`, dry-run validates the broker-required GitHub task contract
before any `POST /tasks` call:

- `taskOrigin: "github"` at lane/defaults level;
- `workspace.workspaceId` at lane/defaults level, and `workspace.nodeId` matching the target worker node for each dispatched lane. If a GitHub lane inherits `defaults.workspace` and does not set `lane.workspace`, the CLI derives the lane workspace by preserving `workspaceId` and stamping `nodeId` from `lane.target.id`; an explicit lane workspace whose `nodeId` disagrees with the target fails closed before POST.
- `payload.workModeDecision` with `mode` of `team1` or `hybrid`, stable
  `idempotencyKey`, finalizer/capacity fields, `sourceOnlyDecision: true`, and
  `workerDispatchAllowedByThisPacket: false`;
- `payload.originBrokerId`, `payload.brokerOfRecordId`, and
  `payload.operatorFacingOwner`;
- `terminalBrief.notificationOwnership` at lane/defaults level.

The dispatch body passes those fields through at top level and `--verify`
re-fetches the created task by id, giving a deterministic readback gate without
printing secrets.

When the worker handler is run with the explicit analysis bridge enabled
(`A2A_OPENCLAW_ANALYSIS_ENABLED=1` and a configured OpenClaw/analysis binary),
these GitHub read-only validation modes route to the read-only analysis bridge
instead of the generic GitHub patch executor path (#884). If the bridge/executor
is not configured, the handler still fails closed rather than returning generic
wrapper-only success.

### Pure A2AD source-only/no-live analysis lanes

For `intent: "analyze"` + `payload.mode: "analysis-only"` lanes with
`payload.roundMode: "a2ad"`, `payload.sourceOnly: true`, and
`payload.noLive: true`, dry-run also validates the live-broker ownership packet
before any `POST /tasks` call (#963):

- `payload.originBrokerId` identifies the originating broker for the parent round;
- `payload.brokerOfRecordId` identifies the broker responsible for recording the lane;
- `payload.operatorFacingOwner` identifies who owns operator-visible closeout;
- `terminalBrief.notificationOwnership` lives at lane/defaults level and declares
  notification/finalizer ownership for Terminal Brief handling.

A valid source-only/no-live A2AD manifest should put shared values under
`defaults.payload` and `defaults.terminalBrief`, then let lane-specific payload
fields such as `focus` or `parentRoundOrder` override only the narrow per-lane
parts. Missing ownership metadata fails closed in `--dry-run`, so the live broker
is not the first place the operator sees the error. Prompts for substantive
analysis lanes should also require at least one task-specific `finding`, `risk`,
or `recommendation`; outputs that only confirm source-only/no-live/readiness
boundaries are classified as `readiness_only`, not quorum evidence.

#### Source-only local bridge disposition (#1427)

A worker class intentionally installed with a source-only local analysis bridge is
a readiness/health lane, not a substantive review lane. Its expected successful
output is metadata such as run id, source readability, no-live boundary, and
source-projection budget status. If three or more rounds show the same
`readiness_only` pattern and read-only inspection confirms the class has no
model/provider bridge configured, treat the class as **as-designed** rather than
as a broken worker.

Operational rule:

- exclude that class from substantive-required lenses by default;
- use it only for source-projection, routing, and no-live health coverage;
- do not count it toward A2AD quorum or `substantiveLaneCount`;
- reclassify it only after a separately approved provider/model bridge
  provisioning and worker restart/canary proves at least one task-specific
  finding.

This avoids repeatedly rediscovering the same readiness-only behavior while
preserving the class for deterministic source-only health checks.

#### Source projection policy for broad/finalizer lanes

For source-heavy lanes, especially broad finalizer reviewers, do not rely on a
large undifferentiated `sourceBundle.files[]`. Add a lane-specific
`payload.sourceProjectionPolicy` so the analysis bridge can prioritize source
sections and fail closed before the model call if required evidence would not be
worker-visible:

```jsonc
{
  "payload": {
    "mode": "analysis-only",
    "sourceOnly": true,
    "noLive": true,
    "sourceBundle": { "files": [/* canonical source packet */] },
    "sourceProjectionPolicy": {
      "requiredPaths": ["src/security_ledger/manifest.py", "tests/test_manifest.py"],
      "priorityPaths": ["src/security_ledger/cli.py", "src/security_ledger/report.py"],
      "minProjectedBytesPerRequiredFile": 2048,
      "failIfRequiredTruncatedBelowMin": true
    }
  }
}
```

The bridge emits `sourceProjection` telemetry (`canonicalFileCount`,
`projectedFileCount`, projected bytes, truncated files, missing required files,
`quality`, and `budgetReason`) in the worker result. Finalizers must treat
`quality=insufficient` or `quality=zero_files` as non-substantive source
projection evidence, even if the worker process itself exited successfully. For
new source-only analysis lanes, the broker readiness guard also records
`source_projection_empty` at dispatch when all equivalent source carriers are
empty (`sourceBundle.files[]`, `sourceFiles[]`, and `sourceEvidence[]`). The
source-only bridge consumes that same carrier set; a carrier that satisfies the
readiness guard must also be visible to projection (`sourceBundle.files[]`,
`sourceFiles[]`, and `sourceEvidence[]` are equivalent source carriers). In warn
mode this is a structured warning; in enforce mode it rejects the task with
`error.details.stage="dispatch"` and a bounded count-only `excerpt`. If the
analysis bridge reaches projection and still blocks with `quality=zero_files` or
`quality=insufficient`, the task fails with `source_projection_blocked` and
`error.details.stage="projection"` plus a machine-generated excerpt containing
only quality, budget reason, file counts, and byte counts. This keeps cases like
“broker payload had files but the worker saw 0 files / only a
README slice” from being counted as quorum evidence (#1145).

### Class-aware retry policy for implementation/analysis lanes (#1351)

`payload.retryPolicy` is an explicit opt-in contract for terminal `failed` tasks.
It is separate from the stale-task reaper: the reaper recovers stuck
`claimed`/`running` leases, while this policy handles terminal failures whose
structured error class is safe to try again.

```jsonc
{
  "payload": {
    "retryPolicy": {
      "maxRetries": 1,
      "retryOn": ["environment"],
      "backoffMs": 30000
    }
  }
}
```

Rules:

- `retryOn` is an allowlist; there is no “retry everything” mode.
- Allowed classes are `environment`, `worker_lost`, and `timeout`.
- Deterministic failures such as `source_projection_blocked`, `acceptance_*`,
  `spec_underspecified`, and `retry_policy_malformed` are hard-denied even if a
  caller attempts to include them in a policy.
- Malformed retry policies fail closed at the Definition-of-Ready/readiness gate
  with `retry_policy_malformed`.
- Retry budget is shared with stale requeue accounting through `requeueCount`, so
  a task cannot loop forever by alternating stale recovery and terminal retry.
- The failed task records `retriedBy`; the queued child records `retryOfTaskId`,
  `attempt`, `retryClass`, `retryAttempt`, and optional `retryNotBeforeAt`.
- Audit evidence uses `task.retry_scheduled` and must remain redacted/count-only.

For model-bridge ENV1 lanes, pair retry policy with bounded bridge prompts:
provide `payload.strictJsonInstruction` and keep full payloads in the analysis
bridge payload file instead of expanding the whole source bundle into the prompt.
The handler records `strictJsonInstructionApplied`, `promptPayloadLimit`, and
`bridgeInputMode: "payload_file"` in result output when this discipline is used.

### Short answers for analysis lanes (opt-in)

`payload.answerStyle: "compact"` on a lane asks for a short answer (#2669). It is
off by default and is set per lane, so one lane of a round can use it while the
others keep the default format. A compact lane must cite at least one
`evidenceRefs` entry, or the finalizer gate excludes it from quorum. See
[Compact Answers](../packages/broker/docs/a2a-analysis-only-mode.md#compact-answers-2669)
and the [round-latency spec](specs/round-latency/spec.md) before using it on
review rounds.

### GitHub patch lanes are write-capable

`payload.mode: "github-propose-patch"` is a PR/patch execution lane, not a
read-only evidence lane. It may create GitHub comments, branches, or pull
requests even if the free-text worker prompt says "proposal only" or "do not
mutate GitHub". Prompt text is not a safety boundary.

Dry-run therefore fails closed before `POST /tasks` when
`github-propose-patch` is paired with `payload.sourceOnly: true` or no-write /
read-only signals such as `payload.readOnlyValidation: true`,
`payload.noGitHubWrites: true`, `payload.noMutation: true`,
`payload.allowGitHubWrites: false`, or `payload.patchIntent: false` (#889,
#1355). Explicit write flags cannot override `sourceOnly: true`; remove the
source-only declaration for an intentional PR-first write lane. Use
`read-only-analysis` / `github-read-only-validation` for analysis-only evidence,
and reserve `github-propose-patch` for an explicit PR-first patch lane.

Patch lanes also require implementation readiness (#1597): the selected
worker's readiness row must carry a canonical `implementationCapability`
profile with `capable: true`, a recognized non-unknown runtime
(`claude-native`, `codex-native`, or `provider-native`), non-empty
`providerId`/`modelTier`, and `availability: "canary_passed"`. Missing,
malformed, disabled, or merely `configured` profiles fail dry-run before any
task is created. The dispatcher never synthesizes a profile from `ok: true`,
`githubPatch: ok`, or task success counts, and failure messages name the
failing field only — they do not echo profile values. The
`allowUnverifiedPatchWorkers` / `allowUnverifiedGithubPatchWorkers` overrides
remain broad exceptional bypasses: they skip this profile gate together with
all other readiness proof and are not evidence of implementation capability.
Runtime/provider/model-tier pin matching stays scheduler policy (clause 4 in
[implementation-lane-readiness](implementation-lane-readiness.md)) and is not
enforced by the dispatcher; analysis and GitHub read-only lanes are unaffected.

### Task focus delivery (#1601)

`payload.focus` is instruction detail, not a contract boundary. Handler
revisions that include the #1601 fix forward a nonempty string `focus` as a
labeled `Task focus:` section inside the docker-runner prompt for
`github-propose-patch` tasks only. The mode comparison trims surrounding
whitespace like the patch-mode readiness and no-write checks; the section is
omitted when focus is blank or identical to the effective message (`message`,
else `payload.prompt`) after whitespace trimming. Forwarded focus has outer
whitespace trimmed; internal multiline text and shell metacharacters stay
literal. Absent, blank, or non-string focus leaves the Docker runner prompt
unchanged, and non-patch modes in that path do not receive focus. The host
patch bridge has its own prompt construction. This is instruction delivery
only: it implies no readiness or
GitHub-write permission beyond what the lane already has.

Focus forwarding is a property of the **installed handler revision**, not of
this source tree: merging the source PR does not update installed workers, and
no readiness profile — including `implementationCapability` — implies that a
worker forwards focus. Keep the complete essential problem, scope, acceptance,
and repository test commands in lane `message`, which the Docker handler
uses as the prompt head, and put only additional detail in `focus` after
verifying the installed handler revision forwards it.

### Designated antithesis lanes (#1297)

Ordinary A2A rounds may use a weak dialectic without switching to a full
`decision-dialectic` flow. When the work is a design choice, safety gate, or
implementation plan, the dispatcher should give at least half the lanes (minimum
one lane) an explicit antithesis stance instead of sending every worker the same
prompt.

Use the independent review contract from [`docs/operators.md`](operators.md)
(#1237): the antithesis/review lane must be authored by a different node than the
thesis/implementation lane, and its result should surface a `kind: "review"`
validation or equivalent reviewer evidence when the lane is used for closeout.

Copyable lane block:

```jsonc
{
  "target": { "id": "review-lane-1", "role": "reviewer" },
  "intent": "analyze",
  "payload": {
    "mode": "analysis-only",
    "roundMode": "a2ad",
    "sourceOnly": true,
    "noLive": true,
    "review": {
      "required": true,
      "kind": "antithesis",
      "authorWorkerId": "thesis-or-implementation-author-worker-id",
      "targetLaneId": "thesis-or-implementation-lane-id"
    }
  },
  "message": "Antithesis stance: assume the referenced plan or implementation is wrong or risky. Name at least one concrete rebuttal point, cite at least one evidenceRef, prefer at least one evidenceRef not used by the thesis, and return a pass/fail recommendation. Do not mutate GitHub or live systems."
}
```

`kind: "antithesis"` lanes are a **dialectic critique contract**, separate from
merge/acceptance review (#1518): a `fail` verdict is successfully collected
counter-evidence — the task reaches terminal success and the negative verdict
is preserved in `result.validation` as finalizer input. Acceptance reviews
(the default when `kind` is absent) still require `pass`. `authorWorkerId` is
required on these self-contained lanes and is validated at dispatch dry-run
and broker admission: a lane whose declared author equals the completing
worker is rejected as `review_author_conflict` before any provider call.

A substantive antithesis response should include at least one rebuttal point and
at least one `evidenceRef`; a thesis-unused evidence reference is recommended and
keeps the lane aligned with the independent-evidence direction in #1293. If the
response merely agrees with the thesis or restates it without evidence, finalizers
record the antithesis as not performed.

Finalizers classify antithesis output with the existing
[`scripts/a2ad-finalizer-gate.mjs`](../scripts/a2ad-finalizer-gate.mjs) evidence
classes. `generic_ack`, `wrapper_only`, `empty_substantive_output`, projection
failures, and provider/model failures do not count as substantive antithesis and
should be excluded from `substantiveLaneCount` / `dispatchedLaneCount` health
metrics (#1296).

### Plan-round mini-cycle (#1297)

Use this mini-cycle when full A2AD would be too heavy but a single-pass plan
round is too weak for a consequential implementation direction or gate design:

1. **Collect.** Dispatch ordinary source-only analysis lanes and select the best
   candidate plan or implementation thesis. Prefer, in order: complete source
   projection, dense evidenceRefs, feasible dispatch/verification steps, and clear
   operator-visible boundaries.
2. **Antithesis pass.** Dispatch one or two designated antithesis lanes against
   that specific thesis using the block above. Use a distinct rebuttal round id
   (for example `<planRoundId>-rebuttal`) or otherwise unique lane ids so the
   follow-up pass cannot collide with the collection round's idempotency keys.
   Limit this to one rebuttal pass; do not start an unbounded debate loop.
3. **Synthesize.** The finalizer compares the original plan, antithesis evidence,
   source verification, and approval boundaries. If antithesis finds a material
   defect, revise the plan or run another bounded round before implementation.

**Blind candidate selection — shadow (#2396).** The selection in step 1 reads
lanes whose records name the worker, runtime, and model. During the shadow
period, when step 1 has two or more substantive candidates, make the pick twice.
`scripts/a2ad-finalizer-gate.mjs` flags such a round: its verdict carries a
report-only `blindShadow` hint (`eligible`, `candidates`, and the `build`
command; a `blind-shadow: eligible` stderr line in text mode). The gate cannot
tell a plan round from other rounds, so the hint means "would qualify"; the
verdict and exit code are unchanged.

1. Record the usual pick (the lane id you would select today).
2. Build a blind view from full task records (`GET /tasks/:id` or
   `?detail=full`, as for the gate):
   `node scripts/lib/a2ad-blind-view.mjs build --tasks <records.json> --round <planRoundId> --out <dir>`.
   It drops failed, `completion.marked=false`, and empty lanes before
   anonymising (reasons in the output), strips worker/runtime/model fields,
   masks node and `worker-*` tokens and the lanes' own ids in the text, and gives
   seed-stable ids (`sha1(target|round)`). Judge `<dir>/blind-bundle.md` only;
   do not open `<dir>/id-map.json` first. Masking is deliberately broad (any
   `node-*` token is masked), and links stay readable.
3. Answer with one fenced ` ```pick ` block (`id`, `criterion`, `runnerUp`,
   `runnerUpLoss`), then
   `node scripts/lib/a2ad-blind-view.mjs resolve --out <dir> --verdict <file> --named-pick <laneId> --shadow-ledger docs/ops/finalizer-blind-shadow.jsonl`.
   A malformed pick exits 1 with a named `fallbackReason`; there is no default.
4. **Publish the record.** `resolve --named-pick` also writes
   `<dir>/blind-shadow.md`, a fenced ` ```blind-shadow ` block holding the same
   anonymous record as the ledger line (path in the `shadowMarkdown` output
   field). Paste it into the round closeout comment on the issue or PR. The
   ledger file is a local append in whichever checkout ran `resolve`; it is not
   committed, so the posted block is the durable record that the owner's
   decision reads. Count records with a GitHub search for `blind-shadow`.

The step-1 decision stays the usual pick: dialectic-lite and the gate keep their
worker attribution, and `resolve` maps the blind id back to lane and worker. The
shadow record holds counts and agreement only (no lane, worker, or model ids).
Whether the blind pick should become the default is an owner decision after the
shadow period. The period restarted on 2026-10-23 (owner decision on #2396):
it runs 14 days from the merge of the change that added step 4, because no
eligible round and no record occurred in the first window (10-20 to 10-23).

The mini-cycle is optional for mechanical changes such as pure formatting,
renames, or one-file documentation edits. If a planning round skips the mini-cycle
after considering it, record a one-line reason in the PR or issue disposition so
future scorecard reviews can distinguish deliberate omission from forgotten
review.

### Per-lane readback in PR bodies (#1296 closeout requirement)

A PR that lands A2A-implemented work should list, for every dispatched lane in
its evidence rounds, **one line of substance per lane**: what the lane concluded
or objected to, or the failure class it exited with. A bare `succeeded` is not
classifiable — the finalizer must then conservatively exclude the lane from
`substantiveLaneCount`, which understates round health (observed: a 19/20 round
followed by 7/11 and then no counters at all, purely from readback terseness).

Good: `worker-a: succeeded; PASS; confirmed heartbeat/persist order is preserved.`
Not classifiable: `worker-a: succeeded.`

Failed lanes stay in the list with their failure class (for example
`handler_exit_nonzero, excluded from quorum, retried in r3`) so the dispatched
denominator and the taxonomy classification stay auditable. Counts and role
labels only — no private prompts or raw session output.

### Deterministic lane ids (idempotency)

If a lane omits `id`, the CLI derives `${roundId}:${order}` (1-based order). This
makes re-running the same manifest **idempotent**: a re-dispatch that the broker
rejects as a duplicate is confirmed via `GET /tasks/:id` and classified as
`already-exists` rather than `failed`.

`POST /tasks` idempotency is observable (#2010): when the requested id already
exists, the broker returns the stored record unchanged, marks the response with
`idempotentReturn: true` (HTTP 200, versus 201 for a fresh create), and records
a `task.create_idempotent_hit` audit event. Dispatchers must count a marked
response as `already-exists`, never as `created=1`.

Patch-mode readiness and no-write checks trim surrounding mode whitespace,
matching the worker handler; padding `github-propose-patch` does not bypass
either boundary.

## Broker request contract

For each lane the CLI issues a sequential `POST /tasks` (one at a time, to avoid
the queue-drain stampede) with:

- Body (`CreateTaskRequest`): `{ id, intent, requester:{id,kind,role},
  target:{id,kind,role}, assignedWorkerId?, message, payload,
  parentRoundId, parentRoundTotal, parentRoundOrder, taskOrigin?, workspace?,
  terminalBrief? }`.
- Headers: `x-a2a-edge-secret`, `x-a2a-requester-id`, `x-a2a-requester-role`.

Confirmation reads use `GET /tasks/:id` with the same auth headers.

The returned full `TaskRecord` may include broker-owned
`laneAssignment: { version:"fast-lane.v1", mode:"shadow",
decision:"fast"|"full", reasonCodes:[...] }`. It is not a
`CreateTaskRequest` authority: requester top-level or payload lane/shadow fields
cannot force fast. Round-dispatch metadata itself makes the shadow decision
full, and shadow recording changes no dispatch or lifecycle behavior. See
[`specs/fast-lane.md`](./specs/fast-lane.md).

### Pre-dispatch risk hints (#1300 M2-b/c — recommended, not enforced)

Before dispatching a round, look up the accumulated memory for the round's
task class and note a one-line hint summary in the round manifest:

```
node scripts/dispatch-risk-hints.mjs --task-class <intent>
node scripts/lane-reliability-report.mjs        # full reputation table
```

- Hints combine the M1 lane-reliability ledger (low substantive-yield combos
  at sufficient sample size, counts-only) and the scorecard failure taxonomy
  (categories whose cumulative count crossed the threshold — the class of
  signal that would have short-circuited the seven-round zero_files
  rediscovery). Taxonomy hints are global signals: scorecard entries carry no
  task-class axis.
- **Informational only.** Hints never block a dispatch or exclude a lane.
  Ignoring a hint carries no recording duty — the subsequent round's scorecard
  entry is the measurement.
- Missing ledger/scorecard produces an explicit `no_data` output, never a
  silent success. Small samples (< 5) are never rendered as rates.

### Reputation-weighted routing preconditions (#1300 M2-d — specification only)

Automating lane selection from the reputation ledger is OUT of M2 scope. If it
is ever proposed, all of the following must hold first, and the flip itself is
a separate operator approval (the #1263 warn→enforce pattern):

1. **Minimum evidence**: every (adapterClass × taskClass) cell consulted for a
   routing decision has ≥ 3 ledger windows and ≥ 15 dispatched samples —
   below that, routing must treat the cell as unknown, not bad.
2. **Anonymous axes only**: routing keys stay on the ledger's anonymous class
   axes; any proposal keyed on worker/node identity is rejected outright.
3. **Escape hatch**: a routing exclusion must be overridable per round by the
   operator, and every automated exclusion is logged with the ledger evidence
   that produced it.
4. **Measured benefit**: a warn-mode observation window (recommendations
   logged, not applied) shows the recommendations would have improved
   substantive yield before any enforce flip.

### Injected knowledge contract (#1373 K1)

When a lane's payload sets `injectKnowledge: true` **and** the broker is
configured with `A2A_INJECTED_KNOWLEDGE_FILE`, the broker (never the dispatch
client) injects anonymous, counts-only hints into the created task:

```jsonc
"policyContext": {
  "injectedKnowledge": {
    "source": "reliability-ledger+taxonomy",
    "asOf": "2026-07-07",
    "hints": [
      "adapterClass=hermes-analysis taskClass=analyze: substantive 4/10 last window",
      "failureClass environment recurred 3 consecutive rounds"
    ]
  }
}
```

Rules:

- **Counts/sentence summaries only.** Worker names, node ids, URLs, secrets,
  and private paths are rejected fail-closed: the full anonymity gate runs in
  `scripts/build-injected-knowledge.mjs` at snapshot build time (reusing the M1
  ledger gate's identifier rejection), and the broker re-runs a structural gate
  when loading the snapshot — a violating snapshot fails broker startup.
- **Deterministic.** The snapshot is pinned by `asOf`; replaying the same round
  against the same snapshot yields the same hints (max 8, snapshot order,
  matched by hint `taskClass` = the lane's declared class plus classless hints).
- **Matching key: `payload.taskClass`, falling back to the task intent.** The
  snapshot `taskClass` axis is the M1 ledger LANE classification, not the task
  intent — substantive review lanes dispatch as intent `analyze` (the worker
  analysis-bridge routing key). Declare the lane class explicitly:
  `payload: { "injectKnowledge": true, "taskClass": "review" }` with intent
  `analyze`. Matching on intent alone made "hints match" and "worker runs the
  analysis bridge" mutually exclusive for review lanes (discovered by the
  2026-07-07 K1-d wave: injection confirmed live, 0/4 substantive output).
- **Opt-in and fail-open.** No `injectKnowledge: true` (or no snapshot
  configured) means the payload is byte-identical to today. A failed injection
  never blocks the task — it proceeds hint-less and the skip is logged.
- **K3 boundary (#1372).** Injected knowledge is worker-GENERATION input only.
  Finalizer/verdict inputs never include it — the finalizer still verifies
  independently from the repo. Do not cite injected hints as verdict evidence.
- Sources today: M1 lane-reliability ledger + scorecard failure taxonomy. The
  M2 risk-hint CLI (#1300) is a documented future source.
- Measurement (#1373 K1-d): scorecard entries may carry
  `knowledgeInjection: "on" | "off"` so injection waves cross-reference the H3
  fields; injection-by-default requires measured improvement first.

## Lane classification

| Classification         | When |
|------------------------|------|
| `created`              | `201`/`200`/`202` returning a task body |
| `accepted-unconfirmed` | `202 {durable:false}` / `202 {ackTimeout:true}`, **or** `503 queue_drain_timeout` / `queue_saturated` where a follow-up `GET /tasks/:id` finds the task. Includes a verify hint. |
| `already-exists`       | `409` conflict where `GET /tasks/:id` finds the task (idempotent re-run) |
| `failed`               | anything else, including `503` where the task is **not** found. Records HTTP status + error code. |

The CLI handles **both** broker response shapes for the durable-ack-timeout case:

- legacy: HTTP `503` with `{ error: { code: "queue_drain_timeout" } }`, and
- new: HTTP `202` with `{ task, durable:false, ackTimeout:true }`.

### queue_drain_timeout semantics

`queue_drain_timeout` (and `queue_saturated`) does **not** mean the task was
rejected. The task may already exist in broker memory while the durable-persistence
ack timed out. The CLI therefore does a confirming `GET /tasks/:id`:

- task found → `accepted-unconfirmed` (counts toward a clean round) plus a verify
  hint telling the operator to re-check durability later;
- task not found → `failed`.

Run with `--verify` to re-fetch every lane after dispatch and print a round status
table with per-state counts.

## Fail-closed exit contract

```
exit 0  ONLY when every lane is created / already-exists / accepted-unconfirmed
        AND (created + already-exists + accepted-unconfirmed) == lanes.length
exit 1  if ANY lane is failed (or the manifest is invalid)
```

No all-clear banner is printed when anything failed. The literal string
`ALL DISPATCHED` is never emitted.

Failed lane records preserve the broker's structured HTTP status and
`error.code`. When the broker also returns `error.message`, the CLI exposes it
as a bounded `detail` in both human failure output and `--json` results so
schema/role/ownership errors remain actionable. Detail text is normalized and
the edge secret is redacted before output.

## Usage

```bash
# Validate the manifest and print the would-create table; no network.
npm run dispatch:round -- --manifest round.json --dry-run

# Dispatch the round (secret from env), human-readable summary table.
A2A_EDGE_SECRET=... npm run dispatch:round -- --manifest round.json

# Dispatch and then re-fetch each lane to print a round status table.
A2A_EDGE_SECRET=... npm run dispatch:round -- --manifest round.json --verify

# Machine-readable output.
A2A_EDGE_SECRET=... npm run dispatch:round -- --manifest round.json --json
```

`--dry-run` validates schema, unique lane ids/orders, and non-empty messages,
then prints the planned table without any network call.

### Several independent rounds in one run

Repeat `--manifest` to send rounds that are ready at the same time, instead of
waiting for one round before sending the next (#2669):

```bash
A2A_EDGE_SECRET=... npm run dispatch:round -- \
  --manifest pr-101.json --manifest pr-102.json --manifest pr-103.json --verify
```

This helps only when the rounds really are independent and ready. It does not make
a round ready, and it does not make workers run more than one task at a time.

Each manifest needs a top-level `subject` that names what the round is about, for
example `"owner/repo#101"`. It is compared without regard to case or spacing, and
it is not sent to the broker. The run is refused, with nothing sent, when:

- any manifest is invalid, or `subject` is missing;
- two manifests share a subject, a round id, a lane id, or a review lineage. A
  re-review after a fix depends on the earlier round, so send it on its own;
- the manifests name different brokers. One run holds one edge secret, and it must
  not reach a second broker;
- a lane is not read-only analysis (`intent: "analyze"`, not a patch mode);
- there are more than 10 manifests.

Tasks are still created one `POST` at a time, and quorum and parent-round fields
stay per round. A lane that the broker rejects does not hold back the other
rounds. A broker-level failure (no response, `401`, `403`, `429`, or `5xx` without
a confirmed task) stops the run before the next round, which is then reported as
not started. Any failed lane or unstarted round exits 1. Repeating the same
command is safe: existing lanes are reported as `already-exists`.

With `--json`, the output has a `rounds` array. Each entry carries `roundId`,
`subject`, `started`, and the fields a single run prints. The output for one
manifest is unchanged.

### Wait for the round and see where the time went

`--wait` keeps the command running until every dispatched lane is settled, then
prints the seconds spent per stage (#2669). It works with one or several manifests.

```bash
A2A_EDGE_SECRET=... npm run dispatch:round -- --manifest round.json \
  --wait --tasks-dir ./private/round-out
```

| Column | From | To |
|---|---|---|
| before send | `defaults.payload.planDecidedAt` if set, else the manifest file's last write | task created |
| queue | task created | claimed by the worker |
| work | claimed | completed |
| model | the model run inside `work`, as reported by the lane | |
| detect | completed | seen by this command |

`before send` covers everything between finishing the manifest and sending it, such
as waiting for an approval. Copying the manifest without its timestamp resets it. A
dash means the value is unknown, for example when two clocks disagree or a lane
finished before the wait began.

- It polls `GET /tasks/:id` every 5 seconds and changes nothing on the broker.
- `blocked` counts as settled, because it waits for an operator. A lane that stays
  unreadable for 5 minutes, or reports a status outside the known vocabulary three
  times in a row, ends the wait for that lane.
- `--wait-timeout-min` sets the limit (default 60, maximum 360). It only stops the
  wait. The tasks keep running, and repeating the command resumes the wait.
- It does not start waiting when the dispatch is incomplete.
- At the end it says whether the round is **ready for a finalizer draft**: whether
  `a2ad-finalizer-gate.mjs` would accept it once a draft cites the evidence. That is
  not a verdict. Exit 0 needs every round to be ready.
- `--tasks-dir` saves the full task records for the gate, readable by the owner
  only. They contain prompts and results, so keep them private. The stage report
  itself carries only ids, statuses, and durations.

A round can take longer than one agent turn. Run the command detached and read its
output, instead of holding the turn open.

## Safety

This command creates broker tasks (the dispatch itself). It never deploys,
restarts Gateway/brokers/workers, mutates DB/outbox state beyond task creation,
ACKs/replays Terminal Brief records, releases or tags, or moves secrets. The edge
secret is never written to stdout or stderr.

## Tests

`scripts/a2a-dispatch-round.test.mjs` (node:test) exercises the full contract
against a local `node:http` mock broker, including: all-201 → exit 0; one-500 →
exit 1 with the other lanes still attempted; actionable broker `400 bad_request`
detail propagation with secret redaction; `503 queue_drain_timeout` with and
without a confirming `GET`; the `202 {durable:false}` shape; duplicate →
`already-exists`; dry-run rejection of duplicate lane ids, empty messages, invalid
source bundles, and incomplete GitHub verify manifests; POST passthrough of
GitHub verify top-level schema fields; and a child-process assertion that the
secret and the forbidden banner never appear in output.

```bash
npm run dispatch:round:test
```

## Durable wave plan (#1357 G3)

The manual wave rhythm — dispatch → readback → quorum/gate → implement → review
→ merge → next stage — is objectified as a broker-side **wave plan** so a
multi-stage campaign survives broker restarts and advances by gate decision
instead of operator memory. v1 is linear stages only (no DAG/branching/cron).

State machine (`packages/broker/src/core/dispatch/wave-plan.ts`, explicit transition
table, illegal transitions fail closed):

```
draft --start--> running --gate met--> stage_ready --advance--> running(next) | completed
                    |                                    ^
                    | gate not met (onGateFail)          |
                    +--> halted   (halt, or retry-once budget spent)
                    +--> running  (retry-once, one more attempt)
any non-terminal --abort--> aborted
```

Per-stage `gate`:

- `quorum` (`minSubstantive`): met when the stage's substantive lane count is at
  or above the threshold. Substantive classification is the finalizer-gate
  evidence-class criterion (single source; the broker computes the count and
  feeds it to the pure evaluator).
- `approval`: routed through the existing `approval_required` path.
- `manual`: operator-recorded pass only.

**Load-bearing contract — `stage_ready` is a signal, not an action.** When a
gate is met the broker records readiness and emits a `wave.stage_ready`
event/audit; it does NOT dispatch the next stage. The next-stage dispatch is a
privileged action taken only by an explicit operator/hub `advance` call. A
plan holds stage ids + dispatch manifest refs + gate specs — never worker
names or prompt text.

### Persistence + resume (G3-c)

`WavePlanStore` holds each plan and drives the pure transitions. Because the
state machine is timestamp-free, a saved plan reloads byte-identically — a
running wave, its stage cursor, and its consumed retry-once budget all survive
a broker restart through the ordinary snapshot path (`wavePlans` in
`BrokerSnapshot`, canonical-blob persistence, no hot table). Resume is
deterministic: re-evaluating a stage gate on the same evidence after a restart
yields the same decision and next state.

Because wave plans have no hot table, both persistence paths special-case them
(G3-d canary fix): on the sqlite `hot-tables` load source the runtime snapshot
carries `wavePlans` from the canonical blob (like the push-notification-config
sidecar), and every wave mutation persists with a forced **full** canonical
save — the hot-entities fast path would otherwise ACK the mutation while
leaving it out of the blob, losing it on a restart inside the throttle window.
The same snapshot-only rule covers cross-broker Terminal Brief projections
(#1446): the hot-tables load carries `crossBrokerTerminalBriefs` from the blob,
projection ingest forces the full save, and a hint-carrying full save never
skips rewriting the blob while it holds wave plans or projections.

The store stamps a broker-clock `updatedAt` on every transition (outside the
pure plan) for the **stale-wave reaper**: `sweepStalledWavePlans(staleAfterMs)`
flags live (`running`/`stage_ready`) plans idle past the threshold and emits one
`wave.stalled` warning audit event per stall (`targetType: "wave-plan"`),
deduped until the plan next makes progress. The reaper **only warns** — it never
auto-aborts; advancing or aborting a stalled wave stays the operator's call.
In production the sweep rides the existing stale-task reaper interval
(`STALE_REAPER_INTERVAL_SEC`), gated by `WAVE_STALE_AFTER_SEC` (default 21600 =
6h; 0 disables the wave sweep). The threshold is visible at
`/health` → `staleReaper.waveStaleAfterSec`, and each flagged wave logs one
greppable `[a2a-broker] wave reaper flagged ...` line.

### HTTP surface (G3-c)

The lifecycle is drivable over HTTP:

| Method + path | Action | Roles |
| --- | --- | --- |
| `POST /wave-plans` | create a draft from a spec | hub/operator |
| `POST /wave-plans/{id}/start` | draft → running | hub/operator |
| `POST /wave-plans/{id}/evidence` | report current-stage evidence + apply gate | hub/operator |
| `POST /wave-plans/{id}/advance` | stage_ready → next / completed (**privileged**) | hub/operator |
| `POST /wave-plans/{id}/abort` | non-terminal → aborted | hub/operator |
| `GET /wave-plans` | list plans | hub/operator/analyst/researcher/live-trader/publisher/reviewer/orchestrator |
| `GET /wave-plans/{id}` | one plan (status) | hub/operator/analyst/researcher/live-trader/publisher/reviewer/orchestrator |

`advance` is the privileged next-stage step — the HTTP handler enforces the same
hub/operator scope as the other mutations, and the state machine rejects an
advance before the gate is met (`409 invalid_transition`). A malformed spec is
`400 bad_request`; an unknown plan id is `404`; a duplicate create is `409`.

### Substantive classifier single source (G3-c)

The quorum gate's `substantiveCount` is broker-derived, not caller-asserted.
`POST /wave-plans/{id}/evidence` accepts a `lanes` array of
`{ evidenceClass }` records; the broker counts them through the canonical
predicate in `wave-evidence.ts` — exactly the `substantive` class counts,
identical to the offline finalizer gate (`scripts/a2ad-finalizer-gate.mjs`).
Unknown evidence classes fail closed (`400`), and sending `lanes` together with
an explicit `substantiveCount` is rejected as ambiguous (`400`). The raw
`substantiveCount` field remains for callers that pre-aggregate.

The finalizer gate stays deliberately broker-independent (it is the offline
publication guard and must run without a broker build), so the single-source
contract is enforced in reverse: a conformance test in
`scripts/a2ad-finalizer-gate.test.mjs` pins the broker taxonomy
(`WAVE_LANE_EVIDENCE_CLASSES`) to the gate's `EVIDENCE_CLASSES` exactly and
asserts both sides count exactly `substantive` toward quorum — any drift fails
CI.

The round closeout report (`packages/broker/scripts/round-closeout-report.mjs`)
classifies lanes with `packages/broker/scripts/a2ad-evidence-classifier.mjs`.
Since #2651 that classifier imports the gate's field selection and patterns for
the bridge-failure families (`analysis_bridge_invalid_json`, and
`handler_artifact_failure` for the gate's `evidence_contract_failure`):
model-written output fields never trigger them, the task intent/message is
matched only against the gate's patterns, and the `analysis_json_parsed`
completion marker exempts it as in the gate. A parity test in
`a2ad-evidence-classifier.test.mjs` feeds the same records to both tools. The
compact-answer evidence rule (#2669) is imported the same way.
Other classifier heuristics still differ from the gate: the #982
explicit-recovery pre-judgment (an output with a summary and string findings
counts before any text scan), source-projection words matched in the whole
text, the provider/model regexes, and the `thin` word/marker count. The two
bridge-failure pattern lists also differ slightly in bridge-written fields
(the classifier adds `missing_evidence`-style entries; the gate also matches a
bare `PR/Done/Block evidence`). The test file's `KNOWN_DIFFERENCES` table pins
these cases, except the provider/model regexes.

### Completion marker, harness fingerprint and output diversity (#2393 / #2394)

These are report-only additions; the quorum verdict and its reasons do not
change (the only tightening: a `succeeded` lane whose own marker says
`completion.marked=false` never counts).

- **Completion marker.** The Claude analysis bridge stamps
  `completion: { marked, at, reason }` on its result: `marked=true` only for a
  parsed, `status=done` result (`analysis_json_parsed` / `prose_recovered`);
  `analysis_blocked` is `marked=false`. The worker handler stamps
  `error.details.completion.marked=false` (reason = error code) on every
  analysis-bridge failure, including timeouts and preflight refusals (the
  worker then nests it under `error.details.nestedError` when it wraps the
  nonzero exit as `handler_exit_nonzero`; a worker-level `handler_timeout` is
  unmarked by definition). Feed the gate full task records (`?detail=full` or
  `GET /tasks/:id`) — list reads drop `error.details`. The
  finalizer gate (`completion` block) and `a2ad-evidence-classifier`
  (`completion` summary, `unmarked_completion` class) list unmarked lanes in
  their own column, drop them from `scoredDenominator` (never a zero score),
  and name `redispatchCandidates` — lanes with only unmarked results and no
  superseding supplement. Redispatch itself stays behind the normal approval
  gate. Records without a marker are `legacy` and behave as before.
- **Harness fingerprint.** The Claude bridge also stamps
  `harness: { fingerprintVersion, bridge, bridgeFileSha256, runtime, model,
  skillsTreeSha256, skillCount, settingSources, strictMcpConfig, laneSkill,
  harnessFingerprint }`. `bridgeFileSha256` is
  the sha256 of the bridge file that ran; `bridge` is the declared
  `A2A_BRIDGE_REVISION` (metadata only); `skillsTreeSha256` digests the
  per-skill `tree_sha256` entries of the registry at `A2A_SKILLS_REGISTRY_PATH`.
  `fingerprintVersion` is `a2a.harness-fingerprint.v2` (#2426): the digest also
  covers the lane isolation mode the bridge passed to the CLI —
  `settingSources` (the resolved `--setting-sources` value, e.g. `project`),
  `strictMcpConfig` and `laneSkill` (`materialized` / `host` / `dropped` /
  `none`, #2390 lane skill origin) — so a lane that ran with the host
  account's hooks and CLAUDE.md visible never shares a fingerprint with an
  isolated one. Non-Claude bridges report these three as `null`. v1 and v2
  fingerprints of the same bridge differ; compare only within one version.
  Codex/Hermes/Danso/Piri bridges report `harness: null` until they fingerprint.
- **Claim preflight.** Before spawning a script bridge, the worker handler
  checks the optional pins `A2A_BRIDGE_PIN_SHA256` (bridge file sha256) and
  `A2A_SKILLS_TREE_SHA256_PIN` (registry digest). Any mismatch returns
  `analysis_bridge_harness_preflight_failed` with every failing check and a
  one-line remedy, and the bridge — so the model — is never invoked. Unset pins
  are skipped. Auth and model-reachability probes are not part of this
  preflight (they cost a live call).
- **Which bridge a worker runs (#2493).** Worker metadata
  `analysisBridgeSha256` is the sha256 of the script bridge the worker loaded
  at start, published whether the pin preflight passes or fails. Compare it
  with `git show <rev>:packages/broker/scripts/<bridge>.mjs | sha256sum` to
  name the bridge revision. `analysisBuildSha` is the worker's **dist build**
  revision (`A2A_WORKER_BUILD_SHA`, else the generated build-info), not the
  bridge: a script-only bridge sync leaves it unchanged. A bridge swapped
  without a worker restart shows the old digest until the next start.
- **Contract violations in the lists (#2617).** `findings`, `risks`,
  `recommendations` and `evidenceRefs` are string arrays; ask for them as
  strings in the lane message. When a lane's model still returns non-string
  items (objects, arrays, numbers), every analysis bridge and the task handler
  keep each item as its JSON text (capped at 4,000 characters; null items
  have none) instead of `"[object Object]"` or dropping it, and the lane
  output carries `contractViolations`, for example
  `["findings[1]: object", "evidenceRefs[3]: number"]`. The index is the
  position in the list the model returned. A list that is not an array at all
  fails the Claude analysis bridge's schema check
  (`invalid Claude analysis JSON schema`, the lane fails); the Hermes, danso
  and piri bridges keep it as one item and record `risks: string`. A lane
  from a worker still on an older bridge build carries `"[object Object]"`
  text; the handler records it as `findings[i]: object-text`. The lane status
  is not changed and the finalizer gate does not read `contractViolations`
  yet: read the violations, check whether the lane message asked for objects,
  and decide whether the lane counts.
- **Lane status (#2621).** An analysis answer says `"status": "done"` or
  `"blocked"`; `block` and `source_blocked` are read as `blocked`, in any
  letter case. With any other value (`failed`, `complete`, ...) or none, every
  analysis bridge ends the lane as a schema violation
  (`status must be done|blocked, got <value>`). If such a value still reaches
  the task handler (the OpenClaw CLI hands over the model's answer unchecked),
  the lane is `blocked` and `contractViolations` carries `status: <value>`. It
  is never read as `done`.
- **Patch result lists (#2621).** `tests` and `risks` of a patch result follow
  the list rule above. `filesChanged` and a helper's `writeSet` are path lists:
  an item that is not a string is left out, never turned into text, and
  recorded, for example `filesChanged[0]: object` or
  `subagentReport.entries[0].writeSet[1]: object`. Such an item can name a file
  outside the lane's scope, so a lane whose scope is checked fails: a
  `hybrid-subagent` lane with `hybrid_declared_scope_violation` (reason
  `unreadable_path_entries`), an authorized fanout lane with
  `subagent_report_write_set_unreadable`.
- **Analysis needs an analysis bridge (#2621).** The Claude patch bridge no
  longer answers analysis tasks. An analysis call of the task handler, or a
  message without patch intent, fails with `patch_bridge_wrong_intent`. The
  piri patch bridge checks only the message. A worker whose
  analysis command resolves to a patch bridge (`OPENCLAW_BIN` is the last slot
  the handler tries) reports `analysisReadyReason: handler_is_patch_bridge` and
  does not advertise `canAnalyze`; set `A2A_OPENCLAW_ANALYSIS_BIN` or another
  `*_ANALYSIS_BIN`.
- **Diversity.** The gate's `diversity` block measures pairwise line Jaccard
  over `findings ∪ risks ∪ recommendations` (whitespace-normalized sets) of the
  lanes that counted toward quorum: `n`, `n_distinct`, `mean_line_jaccard`,
  `pairs`, and `byRelation` split into `same_runtime` / `cross_runtime` /
  `unknown_runtime`. `independence` is `low` when any pair reaches the 0.9
  draft threshold. Agreement is support, not independent proof; collapsing
  similar votes is a separate owner decision.

### Independent review author binding (#1518 / #1548)

For a self-contained independent-review lane, declare the trusted author in the
task payload:

```json
{
  "review": {
    "required": true,
    "authorWorkerId": "author-worker-id"
  }
}
```

The dispatcher owns this value. It must identify the author of the reviewed
change and must not equal the assigned reviewer. The completion validator binds
review independence to this declared author. If it is omitted, compatibility
fallback uses the task's assigned/claiming worker; a self-contained review task
can then reject itself as `review_not_independent`.

Keep review and smoke acceptance as separate evidence contracts. An
analysis-only review lane should omit `payload.acceptance.command` unless its
handler actually executes the command and returns matching acceptance
evidence. Adding an unexecuted command activates the acceptance requirement and
fails completion as `acceptance_evidence_missing`, even when the independent
review itself is valid.

### Bounded review-lineage evidence (#1518 Phase 6)

The offline finalizer gate optionally accepts `--lineage <file>`. The file is a
strict, versioned envelope around the full durable `ReviewLineageRecord`:

```jsonc
{
  "kind": "a2a.finalizer-lineage-evidence.v1",
  "parentRoundId": "the-same-value-passed-to---round",
  "record": {
    "kind": "a2a.review-lineage.v1",
    // full durable record: frozen contract, budget, finding/appeal ledgers,
    // counters, exact current subject, timestamps, state, and terminal reason
  }
}
```

This input is additive:

- omitting `--lineage` preserves the existing CLI and verdict result shape;
- valid `off` / `record` evidence is reported but cannot change the verdict;
- `enforce` permits finality only for a consistent `passed` record with an exact
  current diff hash and no open blocking findings or unresolved signatures;
- an active, exhausted, conflicted, canceled, round-mismatched, malformed, or
  internally inconsistent lineage fails closed;
- lineage evidence can add a blocking reason but can never erase a quorum,
  dispatch-completeness, substantive-evidence, or draft-citation failure.

The envelope is bounded to 1 MiB and outputs only stable state/reason codes and
counts. It does not carry private prompts or runtime configuration. The
independent signed-verdict path (`check-finalizer-verdict.mjs` /
`verify-finalizer-verdict.mjs`) remains separate and unchanged: lineage evidence
never substitutes for a signature, exact-HEAD binding, reviewer independence,
CodeQL, or operator approval.

Phase 6 is source-only here. It does not enable broker runtime `enforce`, wire
task completion/retry hooks, apply fixer candidates, mutate the #1499 GitHub
ruleset, deploy, restart, send provider messages, mutate DB/outbox/ACK state, or
publish a release.
