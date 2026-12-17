# A2A Docker Runner

[![CI](https://github.com/jinwon-int/a2a-docker-runner/actions/workflows/ci.yml/badge.svg)](https://github.com/jinwon-int/a2a-docker-runner/actions/workflows/ci.yml)

Docker/Podman task runner for A2A workers.

## Repository role in the A2A layout

`a2a-docker-runner` is the isolated execution engine for A2A worker tasks.

It owns:

- one-container-per-task Docker/Podman execution
- GitHub repository checkout, patch command execution, commit/push/PR creation, and artifact collection
- generic coding-agent command injection through safe `commandScript` / `commandJson` paths
- artifact manifests plus PR/Block/Done evidence used by the broker contract
- read-only secret/config mounts for coding-agent credentials and GitHub auth

It does **not** own task routing, worker lifecycle, stale recovery, or agent gateway methods. Those live in [`jinwon-int/a2a-broker`](https://github.com/jinwon-int/a2a-broker) and [`jinwon-int/plugin-a2a`](https://github.com/jinwon-int/plugin-a2a).

Current production baseline as of 2026-04-30:

- deployed on `workerGamma`, `workerBeta`, `workerEpsilon`, `workerAlpha`
- all generic GitHub patch tasks route Docker-first via the broker worker handler
- the coding-agent command is configured externally by worker environment, not embedded in this repo
## Why

A2A workers currently execute delegated work in the host OpenClaw workspace. After many tasks, repos, build artifacts, logs, and session files can mix together and make local OpenClaw unhealthy. This runner keeps task execution isolated:

```text
A2A Broker → Host A2A Worker → A2A Docker Runner → one task container
```

The broker stays unchanged. The host worker still claims tasks and reports results over the existing HTTP broker endpoint and edge-secret contract. The broker may be hosted by Docker Compose, systemd, or another supervisor; this runner does not require or manage the broker process. The runner is only the execution engine used by the worker for file-heavy jobs.

## Agent profile guards

When `A2A_DOCKER_RUNNER_PATCH_COMMAND_PROFILE=openclaw` is used, the runner mounts the host OpenClaw config directory read-only and copies only the minimal auth/model files into the container. It also refuses dangerous session-store states before starting embedded OpenClaw:

- `sessions.json` parsed as `{}` is treated as damaged host continuity and blocks the run.
- `*.jsonl.bak-*` buildup is reported as `warning=openclaw_session_store_guard` when count/bytes exceed thresholds.
- Writable extra mounts that target or source host OpenClaw runtime paths are rejected; only scratch paths may be mounted read-write.
- The generated GitHub patch pipeline re-runs the ignored-file-aware bootstrap guard immediately before `git add`/push/PR creation and artifact evidence capture, so agent-created `AGENTS.md`, `SOUL.md`, `USER.md`, `TOOLS.md`, `HEARTBEAT.md`, `IDENTITY.md`, or `.openclaw/**` files fail closed before they can enter a branch or evidence bundle.

Tunables:

- `A2A_OPENCLAW_SESSION_BACKUP_WARN_COUNT` (default `50`)
- `A2A_OPENCLAW_SESSION_BACKUP_WARN_BYTES` (default `134217728`, 128 MiB)

The runner intentionally does **not** repair host sessions itself. A damaged session registry should be recovered by the operator/OpenClaw host guard first, then the A2A task can be retried.

When `A2A_DOCKER_RUNNER_PATCH_COMMAND_PROFILE=hermes` is used, the runner mounts
the host Hermes profile read-only and copies only the minimal files needed by the
disposable container (`config.yaml`, `.env`, `auth.json`, `honcho.json`, and
`skills/`). It does not copy Hermes sessions, logs, caches, or state databases.
The generated script runs `hermes chat --query ... --quiet --yolo` and blocks
runtime context leaks such as `.openclaw/`, `.hermes/`, `memory/`, or workspace
bootstrap files from entering PR branches or evidence.

### Contained subagent opt-in

The Codex patch profile defaults to **no subagent fanout**. This keeps the normal
worker path single-owner and avoids surprising context, output, or credential
spread. For broad or context-heavy A2A work, a trusted Codex worker host may opt
in to bounded helper use inside the same task container with the shared
contained-subagent controls (existing OpenClaw/Hermes behavior is unchanged):

```bash
export A2A_DOCKER_RUNNER_CONTAINED_SUBAGENTS_ENABLED=1
export A2A_DOCKER_RUNNER_CONTAINED_SUBAGENTS_MAX=2
export A2A_DOCKER_RUNNER_CONTAINED_SUBAGENTS_OUTPUT_BYTES=12000
export A2A_DOCKER_RUNNER_CONTAINED_SUBAGENTS_REASONS=context_heavy,broad_source_inspection,validation_split
export A2A_DOCKER_RUNNER_CONTAINED_SUBAGENTS_ROLES=explorer,implementer,verifier
```

Rules for this mode:

- only first-class profiles with a wired fanout path can enable contained
  subagents; the Codex path is explicit opt-in;
- helper work must stay inside the checked-out repo and disposable container
  workspace;
- helper output is evidence only, bounded by
  `A2A_DOCKER_RUNNER_CONTAINED_SUBAGENTS_OUTPUT_BYTES`, and must be redacted;
- one final worker answer still owns the PR/Done/Block evidence, while broker
  merge/closeout/runtime decisions stay with the finalizer;
- if the task needs more fanout than the cap or must cross the Docker boundary,
  produce Block evidence instead of unbounded subagent spawning.

Use contained subagents for broad source inspection, context-overflow retry, or
validation split work. Use model escalation instead when the work is still one
coherent lane and only needs stronger reasoning. The two mechanisms should not
be combined casually; explicit task metadata should justify the extra fanout.

For the Codex profile, the runner creates task-scoped custom agents under the
disposable `CODEX_HOME`: `a2a_explorer` and `a2a_researcher` use
`gpt-5.6-luna` with `max` reasoning, while `a2a_implementer` stays on
`gpt-5.6-sol`/`high` and `a2a_verifier` stays on
`gpt-5.6-sol`/`xhigh`. The parent/finalizer continues to use
`A2A_CODEX_MODEL` and `A2A_CODEX_REASONING_EFFORT`; enabling helpers never
changes the parent model. The role allowlist controls which custom profiles are
materialized, and disabling the flag simply installs no role profiles. The runner
passes no scalar `agents.*` override: codex 0.144.1 reads `agents` as a table of
role names, so `agents.enabled=<bool>` is rejected as an `AgentRoleToml` type error
and codex refuses to start.
The Codex thread setting caps concurrently open helpers; the broker/task budget
still governs total spawns. Read-only role declarations are defense in depth
inside the parent container permission boundary, not separate containers.

## MVP Scope

Phase 1 focuses on GitHub/PR-producing tasks:

- create one clean work directory per task
- start one container per task
- clone one or more target repos inside the container
- run bounded commands with CPU/RAM/timeout limits
- return structured stdout/stderr/artifacts/PR URL
- clean containers automatically; keep task artifacts for audit/TTL cleanup

## Credential and egress boundary

Public safe-default runner config treats task commands as untrusted:

- `A2A_DOCKER_RUNNER_NETWORK` defaults to `none` unless an operator selects a reviewed network.
- `A2A_DOCKER_RUNNER_GITHUB_TOKEN_FILE` is rejected unless `A2A_DOCKER_RUNNER_TRUSTED_OPERATOR=1`.
- Containers run with `--cap-drop ALL`, `--user 1000:1000`, and a read-only root filesystem by default in both modes (#2256). Public mode rejects relaxing any of them; trusted-operator mode may relax them with explicit env (see [trusted-operator hardening](docs/trusted-operator-hardening.md)).
- `buildRunArgs` defensively avoids mounting `/run/secrets/gh-hosts.yml` and filters `GH_TOKEN`/`GITHUB_TOKEN`-style credential env vars for untrusted task commands.

Trusted GitHub PR/comment/push lanes must opt into `A2A_DOCKER_RUNNER_TRUSTED_OPERATOR=1` and should use short-lived, repo/branch-scoped credentials where possible. Log redaction is still required, but it is not treated as an exfiltration control.

### Patch-lane egress control (#2395, opt-in)

Trusted patch lanes default to `--network bridge` (unrestricted outbound). Setting
`A2A_DOCKER_RUNNER_EGRESS_MODE` routes them through a runner-managed allowlist
CONNECT proxy instead (design: [egress-proxy-design](docs/egress-proxy-design.md)):

| Env | Default | Meaning |
| --- | --- | --- |
| `A2A_DOCKER_RUNNER_EGRESS_MODE` | `off` | `off` = unchanged; `observe` = all public hosts allowed and logged; `enforce` = allowlist only. Internal ranges (RFC 1918, link-local incl. `169.254.169.254`, loopback, ULA) are denied in both. Trusted-operator mode only; conflicts with an explicit `A2A_DOCKER_RUNNER_NETWORK`. |
| `A2A_DOCKER_RUNNER_EGRESS_PROXY_ALLOWLIST` | empty | Operator additions to the proxy allowlist (exact hostnames). Effective list = **profile base set ∪ this env**; the `claude-code` base set is `api.anthropic.com`, `github.com`, `api.github.com` plus the package registries `registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org` that the default `npm ci` / `pip install` verification needs (design §5.2), so `enforce` needs no env for that profile. Profiles without a measured base set (`codex`, `hermes`, `openclaw`, `piri`, `danso`) still require this env in `enforce`. Separate from `A2A_DOCKER_RUNNER_EGRESS_ALLOWLIST_HOSTS`, which is the K2 retrieval allowlist. |
| `A2A_DOCKER_RUNNER_EGRESS_NETWORK` | `a2a-egress-internal` | Managed `--internal` network the task containers join. |
| `A2A_DOCKER_RUNNER_EGRESS_PROXY_NAME` | `a2a-egress-proxy` | Proxy container name and its alias on that network. |
| `A2A_DOCKER_RUNNER_EGRESS_STATE_DIR` | `<root>-egress` | Proxy bundle, per-run credential digests, 0600 per-run env files, proxy logs. Kept outside the task root so `cleanup` never expires it. |

- `a2a-docker-runner install --egress [--dry-run]` creates the network, stages
  the proxy bundle, (re)creates the labelled proxy container (hardened, non-root,
  healthchecked) and waits for it to be healthy. Recreating drops open tunnels.
  The proxy runs `A2A_DOCKER_RUNNER_IMAGE` as it was at install time and is not
  recreated when that changes: a worker rollout reruns this step when idle (#2655,
  [rollout checklist](docs/release-rollout-checklist.md) step 11).
- With the mode on, `run` refuses to start a task (before any workDir or model
  call) unless the network is internal and the proxy is running, healthy, on
  that network, and in the same mode. `doctor` reports the same as `egressProxy`.
- Each run gets a random proxy token: its SHA-256 digest goes where the proxy
  reads it, the proxy URL goes into a 0600 `--env-file` (never argv), and both
  are removed when the run ends. Tools that ignore the proxy env get no route.
- The Claude patch bridge must carry the `egress-proxy-env` capability marker;
  the claude-code profile fails closed (`claude_egress_proxy_bridge_unsupported`)
  with an older image.

Phase 2 can add generic analyze/backfill task support.

## CLI

```bash
npm install
npm run build
node dist/cli.js doctor
node dist/cli.js install
node dist/cli.js cleanup --ttl 24h --dry-run
node dist/cli.js images            # stale runner image tags (dry-run)
node dist/cli.js images --current <new> --previous <old>   # rollout mode (#2655, dry-run)
node dist/cli.js run examples/task.canonical.json
node dist/cli.js run examples/task.github.json
node dist/cli.js run examples/task.github-evidence.json
node dist/cli.js run examples/task.github-propose-patch.json
node dist/cli.js run examples/task.openclaw-plugin-a2a.json
```

### Public quickstart safety

Public/demo setups should start from the least-privilege path:

- Use a GitHub token limited to the target repository and required PR/comment scopes; do not reuse an operator's broad personal token.
- Keep tokens and agent auth in environment variables or read-only secret mounts. Do not put token values in task payloads, examples, prompts, artifacts, or GitHub comments.
- Leave `A2A_DOCKER_RUNNER_TRUSTED_OPERATOR` unset for public/default workers. In this mode, pre-deploy validation rejects host networking, privilege-escalation opt-outs, added or retained Linux capabilities, a root container user, and a writable root filesystem before a task container starts.
- Treat `A2A_DOCKER_RUNNER_PATCH_COMMAND_PROFILE=openclaw` or `hermes`, host agent config mounts, and any host-network Docker/Podman mode as operator-only trusted-worker features. Internal workers that intentionally need those features must set `A2A_DOCKER_RUNNER_TRUSTED_OPERATOR=1` explicitly.
- Writable extra mounts that target/source protected OpenClaw or Hermes runtime/session paths remain blocked in both public-safe and trusted-operator modes.
- Use neutral placeholder paths in docs and fixtures, for example `/secure/operator/openclaw-config`, instead of real workstation or server home directories.

See [`docs/safe-default-threat-model.md`](docs/safe-default-threat-model.md) for the code-enforced public safe-default vs trusted-operator boundary.

## Canonical A2A Task Format

The full `github-propose-patch` mode task accepts:

```json
{
  "id": "canonical-github-propose-patch",
  "intent": "propose_patch",
  "mode": "github-propose-patch",
  "repo": "jinwon-int/a2a-docker-runner",
  "baseBranch": "main",
  "commands": ["..."],
  "issueUrl": "https://github.com/jinwon-int/a2a-docker-runner/issues/1",
  "reportLanguage": "ko",
  "requestedBy": "workerEpsilon",
  "timeoutMs": 300000
}
```

See `examples/task.canonical.json` for a complete example.

## PR-producing executor path (github-propose-patch)

When `mode` is `github-propose-patch` (or `propose_patch`) and no explicit
`commands` are provided, the runner generates a default PR-producing pipeline
that writes the `prompt` to `/work/artifacts/prompt.md` and executes a
configurable coding agent via the `A2A_PATCH_COMMAND` escape hatch.

Example task (see `examples/task.github-propose-patch.json`):

```json
{
  "id": "patch-readme-example",
  "intent": "propose_patch",
  "mode": "github-propose-patch",
  "repo": "jinwon-int/a2a-docker-runner",
  "baseBranch": "main",
  "prompt": "Add a section to README.md.",
  "issueUrl": "https://github.com/jinwon-int/a2a-docker-runner/issues/10",
  "reportLanguage": "ko",
  "requestedBy": "workerEpsilon",
  "timeoutMs": 600000
}
```

The runner will clone the repo, create a branch, run the coding agent,
commit changes, push, and open a PR. Result evidence includes
`github.prUrl`, `github.blockCommentUrl`, or `github.doneCommentUrl`
depending on the outcome.

## PR-less validation lanes (allowNoChanges / readOnlyValidation)

Some A2A tasks produce zero code changes and must still output clean
Done or Block evidence.  The runner supports two task-level flags for
this pattern, collectively referred to as **PR-less validation lanes**.

### allowNoChanges

When `allowNoChanges: true` is set, the default pipeline allows the
no-code-change outcome instead of failing closed.  The pipeline emits
`status=no_changes_allowed`, the runner sets `result.ok=true`, and
`collectGitHubEvidence` posts a Done comment on the issue — without
creating a PR.

Use this for:

- **Evidence-only readiness checks** that inspect a repository and
  confirm no patch is warranted.
- **Preflight validation** that must succeed (exit 0) regardless of
  whether code was changed.
- **Liveness / health lanes** that verify the runner and agent
  integration are reachable.

Example task:

```json
{
  "id": "readiness-validation",
  "intent": "propose_patch",
  "mode": "github-propose-patch",
  "repo": "jinwon-int/a2a-docker-runner",
  "allowNoChanges": true,
  "issueUrl": "https://github.com/jinwon-int/a2a-docker-runner/issues/237",
  "requestedBy": "workerAlpha",
  "timeoutMs": 600000
}
```

### readOnlyValidation

`readOnlyValidation` extends `allowNoChanges` with a hard guard: if the
coding agent produces any repository changes (staged or unstaged,
tracked or untracked), the pipeline exits 4 **before** commit, push,
or PR creation.  The runner posts a Block comment listing the offending
files.

Use this for:

- **Validation lanes** that must never create patches, only inspect and
  report.
- **Operator-protected stability rounds** where worker-initiated
  changes are not allowed.
- **Libero / read-only roles** that produce evidence without mutation.

When `readOnlyValidation` is set:

- `allowNoChanges` is implied and auto-set.
- The no-change path (no changes produced) emits
  `status=no_changes_allowed` and posts Done evidence — same as
  `allowNoChanges` alone.
- The change path (any file difference on the branch) exits 4 and
  posts Block evidence.
- No PR is ever created.

Example task:

```json
{
  "id": "read-only-stability-round",
  "intent": "propose_patch",
  "mode": "github-propose-patch",
  "repo": "jinwon-int/a2a-docker-runner",
  "readOnlyValidation": true,
  "issueUrl": "https://github.com/jinwon-int/a2a-docker-runner/issues/237",
  "requestedBy": "workerAlpha",
  "timeoutMs": 600000
}
```

### Evidence outcomes

The `github.outcome` in the runner result distinguishes no-change
outcomes from standard PR/Done/Block:

| Outcome | Condition |
|---|---|
| `succeeded_no_changes_with_done_evidence` | `allowNoChanges` + no changes + Done comment posted |
| `blocked_no_changes_with_evidence` | `allowNoChanges` + blocked + Block comment posted |
| `block` | `readOnlyValidation` + changes detected (exit 4) + Block comment posted |

Release-gate validation is skipped for
`succeeded_no_changes_with_done_evidence` and
`blocked_no_changes_with_evidence` outcomes — PR-level fields are not
required when the evidence lane terminated without producing a pull
request.

Dashboard/read-model consumers should preserve these PR-less outcomes
instead of flattening them into generic `done` / `block` states.  A
valid no-diff validation Done result is not a runner failure and should
carry an empty risk list, while a PR-less Block result should say that
validation was blocked and point operators at the Block evidence.  Missing
PR/Done/Block evidence remains a separate fail-closed condition.

## Multi-repo development jobs

The runner is stateless: every job declares the repos it needs and is cloned
fresh. There is no built-in preset — the `openclaw-plugin-a2a-dev` preset was
retired in #2048 together with the repo it hardcoded — so pass explicit repos
and commands:

```json
{
  "id": "plugin-core-integration",
  "intent": "propose_patch",
  "repos": [
    { "name": "plugin", "url": "jinwon-int/openclaw-plugin-a2a", "path": "plugin", "primary": true },
    { "name": "openclaw", "url": "jinwon-int/openclaw", "path": "openclaw" }
  ],
  "commands": [
    "cd /work/plugin && npm ci",
    "cd /work/plugin && npm test"
  ]
}
```

This keeps `a2a-docker-runner` as the disposable execution sandbox while `openclaw-plugin-a2a` remains the main development repo.

## Operator terminal evidence contract

The worker-facing integration returns a compact `terminalEvidence` object for broker
push/SSE/webhook delivery. Broker/workers must treat this as notification data
only; operator Telegram and main-session delivery stay owned by
brokerAlpha/OpenClaw `plugin-notifier`, not by this runner.

The event is intentionally small and secret-free:

- `eventId` / `dedupeKey`: stable idempotency keys for broker replay and plugin retry dedupe
- `status`: `succeeded`, `failed`, `cancelled`, or `blocked`
- `evidenceKind`: canonical receipt vocabulary: `PR`, `Done`, `Block`, `BudgetLimited`, `TimedOut`, or `MissingEvidence`
- `repo` and `issue`: repository plus canonical issue URL/reference
- `prUrl`, `doneUrl`, or `blockUrl`: the chosen completion evidence URL
- `alert.title`, `alert.body`, `alert.url`: compact preformatted notification text for adapters such as OpenClaw plugin-notifier
- `terminalBrief`: optional parent-round aggregation context for concise titles, including `parentRoundId`, `parentBroker`, `originBroker`, `brokerOfRecord`, `ownership: "parent-broker-only"`, and known `progress.sequence/total`; these fields preserve routing metadata without being appended to the operator title
- `testSummary.label`: one-line runner outcome with exit, timeout, artifact count
- `runnerBuild`: optional bounded build metadata (`version`, `source`, `revision`, `builtAt`, `image`)
- `reason`: short human-facing Done/Block/failure reason
- Budget-limited runs are never reported as Done. If `artifactManifest.status` or
  `resultSummary.status` is `budget_limited`, broker/plugin summaries must show a
  blocked/needs-continuation outcome and include a safe next action instead of
  auto-continuing.

It must not include raw stdout/stderr, host work directories, secrets, or oversized
command output. Detailed logs remain in runner artifacts and bounded
`runnerRaw` debugging fields. Adapters should use `dedupeKey` as the durable
notification id and may render `alert` directly without re-parsing logs.

For broker operator-task-report summaries, the integration exposes
`buildOperatorTaskReportEvidence(handlerResult)`. That projection keeps only the
canonical task id, worker, repo/issue, evidence kind, PR/Done/Block URL, tests,
risks, runner build metadata, and summary. It intentionally omits `runnerRaw`,
stdout/stderr excerpts, host paths, Telegram message ids, and any provider-send
receipt. Per-worker live Telegram/message delivery remains out of scope for this
repo; the runner produces compact evidence, while brokerAlpha/OpenClaw broker/plugin
surfaces decide if and when an operator-visible notification is sent and ACKed.

### Artifact budget/continuation contract

Modern artifacts may include sanitized budget, receipt trace, and continuation evidence in
`artifacts/manifest.json` and the bounded `resultSummary` copy:

```json
{
  "status": "done|blocked|failed|budget_limited",
  "budget": {
    "limitKind": "time|token|attempt|command|safety",
    "limit": "60m task timeout budget",
    "used": "60m",
    "reason": "Stopped before completing validation within the bounded task budget."
  },
  "receiptTrace": {
    "schemaVersion": "a2a.runner.receipt-trace.v1",
    "outboxId": "terminal-outbox-133",
    "dedupeKey": "task-133:succeeded",
    "channel": "telegram",
    "status": "stale",
    "attemptCount": 2,
    "reason": "terminal notification pending operator-visible receipt"
  },
  "continuation": {
    "recommended": true,
    "nextPrompt": "Continue from artifacts/summary.txt; finish validation after approval.",
    "requiresApproval": true
  }
}
```

Rules:

- `budget_limited` means constrained/unfinished, not success. It must not be
  mapped to Done even if older output also contains a `doneCommentUrl`.
- `continuation.requiresApproval` must be `true`; the runner and broker must not
  start unbounded or automatic continuation loops.
- `nextPrompt` is a recommendation only. Keep it bounded, artifact-referenced,
  and secret-free; never include tokens, private env values, raw host paths, or
  oversized logs.
- `receiptTrace` is additive and bounded. It may preserve safe correlation IDs,
  receipt status/evidence vocabulary, attempts, and a short redacted reason for
  pending/stale/failed/confirmed receipt-gap reports; it must never include raw
  prompts, raw command output, notifier message bodies, tokens, or private paths.
- Provider/send states such as `accepted` or `provider_sent` are not receipt
  confirmation. Broker/plugin closeout should only treat `operator_visible`,
  `operator_confirmed`, `provider_delivery_receipt`, or `receipt_confirmed` as
  confirmed receipt evidence.
- A safe next action is: review the artifacts and budget reason, then approve one
  bounded follow-up task if continuation is still appropriate.

A synthetic CI fixture for this shape lives at
[`examples/runner-budget-limited-fixture.json`](examples/runner-budget-limited-fixture.json).

A CI-safe Telegram receipt smoke is available for the terminal notification ACK
contract:

```bash
npm run smoke:telegram-terminal-ack
```

The smoke uses synthetic runner output and synthetic Telegram receipt metadata.
It first proves provider send success alone leaves the terminal cursor incomplete,
then confirms ACK only after an operator-visible Telegram receipt is present. It
performs no live Telegram, broker, or GitHub writes.

For all-worker rollout evidence, merge the per-worker receipt-smoke reports into
a sanitized JSON file and run the fail-closed guard against the merge commit:

```bash
npm run rollout:receipt-evidence -- \
  --input artifacts/rollout-receipt-evidence.json \
  --expected-commit 123df9b19e2c600e826273f5b16117039aa44b6f
```

The merged evidence must contain exactly the active workers being rolled out
(`workerGamma`, `workerEpsilon`, `workerBeta`, `workerAlpha`). For each worker the guard requires the
runner artifact version and revision, a passing focused test result, an
operator-visible terminal receipt smoke result, proof that provider-send-only ACK
would not advance the cursor, and proof that there is no stale terminal-receipt
backlog. Missing workers, mismatched commits, stale backlog, or provider-send-only
ACK evidence exit non-zero. Keep the input synthetic/sanitized: no tokens, private
host paths, raw logs, or live Telegram ACKs.

A compact no-live proof bundle fixture is available at
[`examples/rollout-receipt-evidence.no-live.json`](examples/rollout-receipt-evidence.no-live.json).
It is intentionally synthetic and exercises the guard without production deploys,
Gateway restarts, live Telegram sends, DB mutations, or real terminal-outbox ACKs.

For public-demo readiness, run the fixture safety audit:

```bash
npm run smoke:public-demo-safety
```

The audit validates the published no-live artifact/operator fixtures as JSON and
fails closed on secret-shaped values, private home paths, live Telegram targets,
production deploy flags, Gateway restart flags, DB mutation flags, or terminal
outbox ACK shortcuts. It is a local/synthetic smoke only; it does not call the
broker, GitHub, Telegram, OpenClaw Gateway, or Docker.

## Worker operations

`doctor` prints JSON status for worker readiness checks:

- `docker` and `podman` availability
- configured task-root access and permissions
- optional GitHub hosts secret readability and intended `:ro` container mount
- `secretMountReadability` preflight (#1809): under `--cap-drop ALL`, every
  profile secret-mount source (`/run/secrets/*-dir`, gh hosts file) and the
  direct children of mounted directories must be readable by the configured
  `A2A_DOCKER_RUNNER_USER`; owner mismatch without group/others read fails
  closed with ownership-alignment remediation (see
  [trusted-operator hardening](docs/trusted-operator-hardening.md)); a
  mounted directory is scanned breadth-first to depth 3, at most 64 children
  per directory and 512 entries in total (`truncated: true` past the cap)
- `containerHardening` (#2256): the effective `--cap-drop`/`--cap-add`,
  `--user`, read-only rootfs, no-new-privileges, and network the runner will
  pass to the engine, plus any trusted-operator `relaxations`; warns when
  `--cap-drop ALL` is not in effect. `detail.egress` (#2395) reports
  `mode: unrestricted` for `bridge`/`host` networking (listed as the
  `unrestricted_egress` relaxation), whether an allowlist is configured, and
  `proxyWired`. With `A2A_DOCKER_RUNNER_EGRESS_MODE` on it reports
  `proxy-observe`/`proxy-enforce` and `proxyWired: true` (`observe` is listed
  as the `egress_observe_allows_public_hosts` relaxation)
- `egressProxy` (#2395, only with the egress mode on): the readiness probe `run`
  uses — internal network, labelled proxy running and healthy on it, same mode;
  `fail` names the reason (`network_missing`, `proxy_unhealthy`, …)
- configured base-image presence or pull readiness
- `githubPatch` readiness for generic `github-propose-patch` execution; the
  OpenClaw profile path includes a no-secret container probe for the `openclaw`
  CLI, `/run/secrets/openclaw-dir` profile mount, and explicit compaction model
  provider readiness
- `runnerRevision` deployed-revision drift status for the runner checkout/package

`runnerRevision.detail.summary` is a compact operator line suitable for broker/plugin surfaces. It reports the deployed package version, local runner SHA, upstream GitHub `main` SHA when available, branch, and dirty-worktree state without echoing remotes, tokens, secret files, or host-specific paths. For exact revision proof, the JSON detail also includes full 40-character `localFullSha` and `upstreamMainFullSha` fields when they are inspectable. A clean current checkout returns `status: "ok"`; stale, dirty, non-main, or upstream-unavailable source checkouts return `status: "warn"` so rollout operators can review drift without blocking unrelated readiness checks.

Examples:

```text
PASS runner=v0.1.0 local=ff4c244a38a7 upstreamMain=ff4c244a38a7 branch=main dirty=no
WARN runner=v0.1.0 local=160bd95af6b4 upstreamMain=ff4c244a38a7 branch=main dirty=no
WARN runner=v0.1.0 local=ff4c244a38a7 upstreamMain=ff4c244a38a7 branch=feature/drift dirty=yes
```

To check the four deployed workers from an operator shell, run the doctor in each runner checkout and print only the compact line:

```bash
for host in workerGamma workerEpsilon workerBeta workerAlpha; do
  printf '%s ' "$host"
  ssh "$host" 'cd /opt/a2a-docker-runner && node dist/cli.js doctor | jq -r .runnerRevision.detail.summary'
done
```

`githubPatch.status` is `ok` when `commandScript` or valid `commandJson` is configured and `fail` when no patch command is configured or a legacy `commandTemplate` eval path is present. When `A2A_DOCKER_RUNNER_PATCH_COMMAND_PROFILE=openclaw` generates the command script, `doctor` first runs a bounded container probe against the configured image and read-only profile mount; the status is `ok` only when the container can resolve `openclaw`, print a version, see `/run/secrets/openclaw-dir`, and confirm that any explicit `agents.defaults.compaction.model` provider exists in the mounted `models.providers` map. A failed `githubPatch` check means Docker-first generic GitHub patch tasks are not ready and should produce Block evidence instead of Done/no-op success.

`install` (alias: `setup`) is safe to rerun. It creates the task root with private permissions when missing and validates the optional secret file without touching live services.

`smoke` runs a tiny operator-facing container fixture through the configured Docker/Podman boundary. It exercises stdout, stderr, artifact capture, `gh` bootstrap/version evidence, timeout wiring, and engine-side cleanup (`--rm`) without touching live worker services. The default smoke bound is capped at 120s so stock `node:22-bookworm-slim` images have enough room for GitHub CLI apt bootstrap without inheriting the full task timeout:

```bash
A2A_DOCKER_RUNNER_ENGINE=docker A2A_DOCKER_RUNNER_IMAGE=node:22-bookworm-slim node dist/cli.js smoke
A2A_DOCKER_RUNNER_ENGINE=podman A2A_DOCKER_RUNNER_IMAGE=node:22-bookworm-slim node dist/cli.js smoke
```

The command returns JSON. Missing engine, missing image, and permission/daemon failures are reported in `result.error` with actionable remediation text. Secret-like values in stdout/stderr diagnostics are redacted before they are returned.

`cleanup` removes task working directories older than a TTL. Always use `--dry-run` first on real workers:

```bash
A2A_DOCKER_RUNNER_ROOT=/var/lib/openclaw-a2a/tasks node dist/cli.js cleanup --ttl 2d --dry-run
A2A_DOCKER_RUNNER_ROOT=/var/lib/openclaw-a2a/tasks node dist/cli.js cleanup --ttl 2d
# or read the root from the live service env file / override it explicitly
node dist/cli.js cleanup --env-file /etc/default/a2a-hermes-worker --ttl 14d --dry-run
node dist/cli.js cleanup --root /var/lib/openclaw-a2a/tasks --ttl 14d --dry-run
```

`cleanup` only resolves the task root (`--root` > `A2A_DOCKER_RUNNER_ROOT` > default); it does **not** run the full
runner config validation, so a stale or profile-mismatched env file cannot block pruning (#2267).

### Runner image retention (#2547)

Every runner image rollout loads a new `a2a-docker-runner-*` tag and switches the worker's
`A2A_DOCKER_RUNNER_IMAGE`; nothing removed the previous tags, and a 48G worker node reached 100% disk on
2026-11-12. `images` lists which runner tags can go and why the others stay. It is a dry-run unless `--apply`:

```bash
node dist/cli.js images                       # dry-run: JSON plan, nothing is deleted
node dist/cli.js images --keep-rollback 1 --min-age 72h --deploy-record-dir /path/to/env-backups
node dist/cli.js images --apply               # only after reviewing the dry-run on that node
```

Only `a2a-docker-runner` / `a2a-docker-runner-<flavor>` repositories are planned (registry aliases such as
`docker.io/` and podman's `localhost/` are normalized); no other image is ever touched. Kept:

- **in use** — the `A2A_*IMAGE` value in a running process's environ (`/proc/<pid>/environ`), the systemd
  `EnvironmentFile=` of that process's unit, live env files under `--env-dir` (default `/etc/default`), an env
  file named with `--env-file` (repeatable) / `A2A_DOCKER_RUNNER_ENV_FILE`, and `--keep <image-ref>` (a reference
  matching several local images protects all of them);
- **any container's image**, running or stopped (e.g. an egress proxy still on an older tag);
- **rollback** — `--keep-rollback` (default 1) **per worker** (a live env file; a running process whose systemd
  unit loads none of them is its own worker), taken in this order until each worker has N, counting only images
  built before that worker's in-use image and not already kept as recent: its own newest backups
  (`<env>.bak-<tag>-<stamp>` and similar, also next to an env file outside `--env-dir`), deploy records without a
  known owner (`--deploy-record-dir` / colon-separated `A2A_DOCKER_RUNNER_DEPLOY_RECORD_DIRS`) **whose file name is
  that worker's env file name** (record directories keep the original name), then the newest image built before
  that worker's in-use image **not already kept for another reason** (every worker's own records are taken
  first, then the fallbacks; an image kept as another worker's or a moved worker's rollback, or as an
  unattributed record, never uses this worker's slot). Backups whose live file is gone are never used. An owner-less record that matches no worker, or
  whose file name several worker env files share (same name in different directories, any repository), never
  fills a slot; its image is kept and listed in `plan.recordsToReview`. Backups of a live env file that is no
  worker of this repository (e.g. its worker moved to another flavor) stay that file's rollback in the old
  repository (its N newest). A repository opted in with `--repository` but used by no worker keeps its N newest
  non-recent images in addition to those. **Record gaps (#2557):** when a worker's records took its slot, every unprotected non-recent image built
  after the newest of those record picks and before its in-use image is kept as well and listed per worker in
  `plan.recordGaps` — it may be the image the worker ran just before (a switch whose backup sits in a directory
  not passed with `--deploy-record-dir`, a record outranked by file mtime, or a loaded but never deployed build
  in between: they cannot be told apart). Each entry says which case applies (no record of the worker names it /
  its own record was outranked / another worker's record names it) and whether the image was already kept by a
  record or a fallback rollback. A worker's own fallback rollback is not a gap and gets no entry. Each worker
  counts the images of its own range, whichever worker is looked at first, so the entries and the refusal below
  do not depend on env file names; an image two workers keep is listed once in `plan.recordGapImages`. When a
  worker's records name only an image without a usable creation time, there is no floor: every ordered image
  built before its in-use image is in range (for every worker whose records name that image), and the refusal
  then points at that record instead of a missing `--deploy-record-dir`. With
  complete records the range is empty (also when the worker's newest record image is kept by another worker,
  e.g. workers switching together). On a node with several workers, images another worker ran after this
  worker's last recorded switch fall inside its range and are kept as well (reported as "a record of <worker>
  names it"); they never count toward the refusal below, since different rollout cadences are normal. A range
  grows by one image per rollout while a backup directory stays unscanned or an old owner backup keeps taking
  the slot, so for one worker more than 3 kept images that **no record names** refuse `--apply` (pass the
  missing `--deploy-record-dir`), and more than 3 kept images **its own records name** refuse it too (rotate
  its old env backups with `env-backups --prune`). `doctor` shows the extra images and the gap reports
  (`plan.recordGapImages`, `plan.recordGaps`). Pass **every** directory where deploy scripts keep env backups
  (repeat `--deploy-record-dir`), and read `plan.recordGaps` before `--apply`;
- tags whose name contains `rollback`, and images built **or loaded/tagged** within `--min-age` (default 72h;
  `docker load` keeps the build time, so docker's `LastTagTime` counts too);
- images **built at or after the in-use image** of its repository — most likely the next rollout, loaded but not
  switched to yet (this also covers podman, which has no load time): the newest `--keep-newer` (default 1) are
  kept; any more (failed rollouts, the image left after a rollback) are listed in `plan.newerToReview` and kept,
  and become candidates only with `--include-newer`. A repository opted in with `--repository` but used by no
  worker has no in-use image to measure from, so this protection does not apply there: only its N newest
  non-recent images and `--min-age` keep anything.

A runner repository that no running process or live env file uses is left alone (`plan.skippedRepositories`)
unless named with `--repository <repo>`; containers and `--keep` protect their images but do not open a
repository for pruning. Everything else in the planned repositories is a candidate; the report shows the evidence
behind each decision, an upper bound of the bytes freed (an image counts only when all its tags go, shared base
layers are counted per image; shared-id tags are untag-only),
and `df` for `/` and the engine root.

`--apply` is **refused (exit 2)** when an in-use or `--keep` reference does not resolve to a local image, when
`/proc` could not be read completely (run as root), when no process or env file names an image at all, or when
any in-use image of a worker has no usable creation time — unparseable, or docker's `0001-01-01` / an epoch-0 reproducible build (`1970-01-01`) — while build order matters (`--keep-rollback` or `--keep-newer` above 0, or without `--include-newer`: the newer-than-in-use line keeps `--keep-newer` staged rollouts even with `--include-newer` and lists the rest for review without it): its rollback and the staged rollout cannot be told apart, so that repository's remaining tags are reported as kept (`unverified-rollback`), not as candidates. A tag that is not in use but whose own creation time is such a value is kept as `unknown-build-order` under the same condition (it may be a previous deploy or a staged rollout); a worker's own deploy record still keeps it as that worker's rollback, without using a rollback slot (the slot and the record-gap floor stay with an ordered image). Such tags (kept as `unknown-build-order` or as such a record's rollback) are listed in `plan.unknownOrderToReview` and counted by `doctor`. When a worker's records name only order-unknown images, the record-gap pass keeps every ordered image built before its in-use image. It then
re-plans immediately before deleting (and stops if that re-check is refused), confirms each tag still points at
the planned image id, runs `image rm` without `-f` (the engine refuses an image a container still uses), and
records removed tags/ids and before/after disk. Arguments are parsed strictly: `--flag value` or `--flag=value`;
an unknown flag, a flag without a value, or `--dry-run` together with `--apply` is an error. `--builder-cache`
adds `docker builder prune -f --filter until=<min-age>` — the engine's whole build cache older than that, not
only runner builds (skipped on podman). Only `A2A_*IMAGE` keys are parsed out of env files and environs, and
engine inspect calls request only the fields used (never `Config.Env`). If the node builds runner images,
protect the base tag with `--keep`.

**Rollout mode (#2655).** A worker rollout knows both images, so `--current <new> --previous <old>` replaces the
rules above with an explicit one: in the repository of `--current`, keep `--current` and `--previous` (the
rollback) and list as candidates only tags built before both that no container (running or stopped), running
worker env, live env file or `--keep` uses. Env backups are not read, other repositories (other runner flavors
included) are never touched, and images built after the older of the two are kept (`not-older`). Nothing is a
candidate (`rule-blocked`, `--apply` exits 2) when `--previous` is missing or not a local image, is the same image
as `--current`, or either has no usable creation time; `--apply` is also refused when `/proc` could not be read
completely or an in-use reference does not resolve, re-plans before deleting, and uses `image rm` without `-f`.
`census` reports whether the egress-proxy container (`A2A_DOCKER_RUNNER_EGRESS_PROXY_NAME`) runs the `--current`
image (`yes` / `NO` / `n/a`). `--min-free <size>` (K/M/G/T = powers of 1024, dry-run only) is the rollout prep
disk check: below it on `/` or the engine root the command exits 3 and prints the cleanup candidates as
`tag · size · id` on stderr. The `--keep-rollback`, `--keep-newer`, `--include-newer`, `--min-age`,
`--repository`, `--deploy-record-dir` and `--builder-cache` flags cannot be combined with `--current`. The
rollout order is in [the rollout checklist](docs/release-rollout-checklist.md) step 11.

`doctor` reports `runnerImageDisk` (warn-only; it never fails doctor): `warn` below 10% or 5GiB free on `/` or
the engine root, with the stale tag count and reclaimable size; the inventory is bounded by a 10s timeout and is
marked `evidenceIncomplete` when doctor is not root.

### Service env file drift (#2267)

The CLI default env file is `/etc/default/openclaw-a2a-worker`, but runner nodes are deployed with
`EnvironmentFile=/etc/default/a2a-hermes-worker`. If the default is a stale leftover from an earlier install,
`doctor`/`cleanup` without `--env-file` silently read the stale copy. `doctor` now reports `serviceEnvFile`
(`warn` when the file it read is missing or older than another known env file) and `cleanup` prints the same
warning on stderr. Pass `--env-file <live file>` or set `A2A_DOCKER_RUNNER_ENV_FILE` on such nodes.

**`run` never reads the env file (#2398).** `run` and `smoke` load their config from the process env only —
on worker nodes that is the systemd `EnvironmentFile` the worker inherits — while `doctor`, `install` and
`cleanup` merge the CLI env file underneath it. A key present only in that file is therefore validated by
`doctor` but never applied to a task: a stale default file's `A2A_DOCKER_RUNNER_EXTRA_MOUNTS_JSON` made
`doctor` fail while tasks were unaffected, and its `A2A_DOCKER_RUNNER_MEMORY`/`CPUS` read as applied while
tasks ran on the `2g`/`2` defaults. `doctor` now reports `runEnvParity` (`warn` listing the env-file-only
`A2A_*` key names — never values; `skip` when the process env has no `A2A_DOCKER_RUNNER_*` keys, i.e. an
interactive shell that cannot be compared), and a `doctor` config error names those keys too. Run `doctor`
with the worker env to get a meaningful comparison.

Note: Node 22 pre-scans `--env-file <path>` even when it appears after the script path and aborts with
`node: <path>: not found` (exit 9) if the file is missing — so a typo in `--env-file` never reaches the CLI.
Use `A2A_DOCKER_RUNNER_ENV_FILE=<path>` if you need the CLI's own missing-file warning instead.

### Opt-in workDir retention (#2267 R2)

Nothing prunes task working directories unless you turn it on. Retention is opt-in per node:

1. Set `A2A_DOCKER_RUNNER_WORKDIR_TTL=14d` in the live service env file (`/etc/default/a2a-hermes-worker` on fleet
   runner nodes). `cleanup` then uses it as its default TTL (`--ttl` still wins; the legacy default without either is
   `24h`).
2. Write the timer units — this only writes `/etc/systemd/system/a2a-docker-runner-cleanup.{service,timer}`
   (content-compared, idempotent) and **does not** call `systemctl`:

   ```bash
   node dist/cli.js install --env-file /etc/default/a2a-hermes-worker --cleanup-timer          # TTL from env file
   node dist/cli.js install --env-file /etc/default/a2a-hermes-worker --cleanup-timer --ttl 7d # explicit TTL
   node dist/cli.js install --cleanup-timer --ttl 14d --unit-dir /tmp/units                    # non-root preview
   ```

   The service runs `node <dist/cli.js> cleanup --env-file <env file> --ttl <ttl>` once a day
   (`OnCalendar=daily`, `RandomizedDelaySec=1h`, `Persistent=true`).
3. Review a dry run, then enable the timer yourself (node mutation, operator step):

   ```bash
   node dist/cli.js cleanup --env-file /etc/default/a2a-hermes-worker --dry-run
   systemctl daemon-reload && systemctl enable --now a2a-docker-runner-cleanup.timer
   systemctl list-timers a2a-docker-runner-cleanup.timer
   ```

`doctor` reports `workdirRetention` (warn-only): TTL unset, TTL set but units missing, units present but timer not
active, or `ok` when the timer is active.

### Service env file backups (#2268)

Every deploy/rollback left a full copy of the secret-bearing env file next to it (`<env-file>.bak-*`,
`.rollback-*`, four naming schemes, 22–45 per node, never rotated). `doctor` now reports `serviceEnvBackups` for the
env file it read: **fail** when any copy is readable beyond the owner (group/other bits), **warn** when the rotation
below (`--keep 5 --max-age 30d`) would prune something, otherwise `ok`. The warning is judged by the same plan as
`env-backups`, so applying its hinted command always clears it; extra copies within 30 days, or old copies among the
newest 5, are retained by design and do not warn.

```bash
node dist/cli.js env-backups --env-file /etc/default/a2a-hermes-worker                          # inventory + plan (dry-run)
node dist/cli.js env-backups --env-file /etc/default/a2a-hermes-worker --keep 5 --max-age 30d --prune   # apply
node dist/cli.js env-backups --env-file /etc/default/a2a-hermes-worker --create deploy-<sha> --prune    # deploy helper
```

Rotation keeps the newest `--keep` copies and prunes the rest only when older than `--max-age` (`0` = everything
beyond `--keep`). `--create <tag>` is the helper deploy scripts should call instead of ad-hoc `cp`: it copies the live
file to `<env-file>.bak-<tag>-<UTC stamp>` with mode 0600, refuses to overwrite, then applies the rotation (dry-run
unless `--prune`). The live file is never modified. The first activation on a node with months of backlog removes everything
older than the TTL in one run — capture a dry-run manifest first if those directories are still wanted as evidence.

## Chaos E2E release gate

Run the CI-safe gate before release prep:

```bash
npm run chaos:e2e
```

It prints and writes machine-readable JSON evidence for broker restart, worker kill, stale requeue, duplicate-delivery tolerance, and network interruption/reconnect scenarios. For staging/live-like validation, run `scripts/chaos-e2e-gate.mjs --real` with the command hooks documented in `docs/release-rollout-checklist.md`.

## Release candidate approval gate

The `.github/workflows/release-gate.yml` workflow defaults to `dry_run=true`.
Dry-run mode runs validation and records release-candidate evidence without
creating a tag. Setting `dry_run=false` moves tag creation into a separate
`tag` job attached to the GitHub `release` environment, which must be configured
with required reviewers before the path is considered approved.

This workflow does not push tags, create GitHub Releases, publish npm packages
or images, deploy services, send provider messages, ACK terminal records, mutate
databases, change credentials, or rewrite history. Each of those actions remains
a separate explicit operator-approved operation.

## Environment

See `.env.example`.

Important defaults:

- task root: `/var/lib/openclaw-a2a/tasks`
- image: `node:22-bookworm-slim`
- engine: auto-detect `docker` then `podman`

GitHub patch containers need a `gh` version with `gh pr update-branch` support.
The runner checks that capability at container startup. If `gh` is missing or too
old, it installs/updates GitHub CLI from the official `cli.github.com` apt
repository instead of relying on the older Debian package. For faster cold starts,
operators may still set `A2A_DOCKER_RUNNER_IMAGE` to a prebuilt image that already
contains current `git`, `gh`, `curl`, `gnupg`, and `ca-certificates`.

Build metadata injection:

- `A2A_DOCKER_RUNNER_BUILD_VERSION`
- `A2A_DOCKER_RUNNER_BUILD_SOURCE`
- `A2A_DOCKER_RUNNER_BUILD_REVISION`
- `A2A_DOCKER_RUNNER_BUILD_BUILT_AT`
- `A2A_DOCKER_RUNNER_BUILD_IMAGE` (falls back to `A2A_DOCKER_RUNNER_IMAGE`)

These values are injected into task containers as `A2A_RUNNER_BUILD_*`, recorded in
`run.json` / `artifacts/summary.txt`, and propagated through `resultSummary.runnerBuild`,
GitHub Done/Block comments, and terminal evidence. Keep them public and compact: the
loader bounds values, collapses newlines, and drops obvious tokens or host-specific
absolute paths instead of forwarding them.

### Patch command config

For `github-propose-patch` / `propose_patch` mode tasks **without** explicit
`commands`, the runner generates a default PR-producing pipeline. The pipeline:

1. Writes `prompt` to `/work/artifacts/prompt.md`.
2. Creates a branch, invokes the coding agent, commits changes, pushes, and
   opens a PR via `gh pr create`.

Step 2 can be configured from host environment. Prefer the safe host-side
Hermes/OpenClaw/Codex paths for new rollouts. The legacy template eval path is blocked
for GitHub patch execution, and Claude-in-Docker references are rejected even if
an old opt-in variable is present. This keeps plugin patch tasks from
falling back to a blocked Claude-in-Docker command and falsely succeeding.

Precedence is `commandScript > commandJson > commandProfile > commandTemplate`:

| Host env | Runner config | Container path/variable | Notes |
|---|---|---|---|
| `A2A_DOCKER_RUNNER_PATCH_COMMAND_SCRIPT` | `commandScript` | `/work/patch-command.sh` | Recommended. Script content is written to a file and executed without `eval`. |
| `A2A_DOCKER_RUNNER_PATCH_COMMAND_JSON` | `commandJson` | `/work/patch-command.sh` | JSON `{ "argv": [...], "env": {...} }` is converted into a quoted argv script. |
| `A2A_DOCKER_RUNNER_PATCH_COMMAND_PROFILE=hermes` | generated `commandScript` | `/work/patch-command.sh` | Operator-only trusted-worker profile. Mounts `A2A_DOCKER_RUNNER_HERMES_CONFIG_DIR` (or `/root/.hermes`) read-only at `/run/secrets/hermes-dir`, then runs `hermes chat --query ... --quiet --yolo` in the checked-out repo. Explicit `A2A_HERMES_MODEL` / legacy `A2A_OPENCLAW_MODEL` overrides still win. When `A2A_DOCKER_RUNNER_MODEL_SOURCE=native`, the runner reads the copied Hermes profile `.env` / `config.yaml` for the model and fails closed if no safe model is found. |
| `A2A_DOCKER_RUNNER_PATCH_COMMAND_PROFILE=openclaw` | generated `commandScript` | `/work/patch-command.sh` | Legacy operator-only trusted-worker profile. Mounts `A2A_DOCKER_RUNNER_OPENCLAW_CONFIG_DIR` (or the profile default when unset) read-only at `/run/secrets/openclaw-dir`, then runs `openclaw agent` in the checked-out repo. Explicit `A2A_OPENCLAW_MODEL` overrides still win. Default legacy behavior remains `openai-codex/gpt-5.5` so OAuth-backed Codex auth is used instead of same-name OpenAI API-key models. When `A2A_DOCKER_RUNNER_MODEL_SOURCE=native`, the runner reads the copied OpenClaw profile agent/default model and fails closed if no safe model is found. Do not present this profile or host-network mode as a public sandbox default. |
| `A2A_DOCKER_RUNNER_PATCH_COMMAND_PROFILE=claude-code` (`cccb`) | generated `commandScript` | `/work/patch-command.sh` | Operator-only trusted-worker profile. Mounts `A2A_DOCKER_RUNNER_CLAUDE_CONFIG_DIR` (or `/root/.claude`) read-only at `/run/secrets/claude-dir` (plus, when set, `A2A_DOCKER_RUNNER_CLAUDE_CREDENTIALS_FILE` read-only at `/run/secrets/claude-credentials.json` and `A2A_DOCKER_RUNNER_CLAUDE_OAUTH_TOKEN_FILE` read-only at `/run/secrets/claude-oauth-token`), then runs the bundled `claude-a2a-patch-bridge.mjs` through the `claude` CLI. The normal non-fanout implementation mode is agentic; deterministic single-shot and fanout modes are explicit alternatives. Use the `a2a-docker-runner-cccb:<runner-sha>` image; credentials are mounted at runtime only and are not baked into image layers. |
| `A2A_DOCKER_RUNNER_PATCH_COMMAND_PROFILE=codex` | generated `commandScript` | `/work/patch-command.sh` | Operator-only trusted-worker profile. The host source at `A2A_DOCKER_RUNNER_CODEX_CONFIG_DIR` (default `/var/lib/a2a-runner/codex-dir`) is copied to a task-scoped host temp directory, and only that clone is mounted read-write at `/run/secrets/codex-dir`. After `codex exec --ephemeral --json`, the host runner validates that only refreshable token fields/`last_refresh` changed and atomically writes back `auth.json` with the original owner and mode. `config.toml` and generated custom-agent files are discarded. The parent uses `gpt-5.6-sol`, reasoning `high`, approval `never`, and `danger-full-access` inside the external container boundary. Optional contained fanout keeps the parent unchanged, routes explorer/researcher to `gpt-5.6-luna`/`max`, and keeps implementer/verifier on Sol. Use `a2a-docker-runner-codex:<runner-sha>`; credentials are never baked into image layers or runner artifacts. |
| `A2A_DOCKER_RUNNER_PATCH_COMMAND_PROFILE=danso` | generated `commandScript` | `/work/patch-command.sh` | Operator-only trusted-worker profile (#2315). Mounts `A2A_DOCKER_RUNNER_DANSO_CONFIG_DIR` (default `/var/lib/a2a-runner/danso-dir`) read-only at `/run/secrets/danso-dir`; that directory must hold `glm.env`. The script reads only `ZAI_API_KEY` and `DANSO_GLM_BASE_URL`/`DANSO_GLM_ENDPOINT`/`DANSO_GLM_THINKING` from it (never sourced, never printed) and runs `danso --provider glm --sandbox host` in the checkout. The assignment is passed as `--prompt-file /work/artifacts/prompt.md` and the lane rules as `--system-context-file`; a danso build without either flag (or `--tool-home`) fails closed with `danso_cli_upgrade_required` instead of falling back to argv. The git/gh lifecycle guard shims are placed on danso's rebuilt tool `PATH` via `--tool-home`. `A2A_DANSO_MODEL` (default `glm-5.3-flash`; `zai/` prefix and `[1m]` alias are stripped), `A2A_DANSO_EFFORT` (default `high`), `A2A_DANSO_PATCH_TIMEOUT_SEC` (default and maximum 3600, danso short mode), `A2A_DANSO_PATCH_MAX_TURNS` (default and maximum 128) and `A2A_DANSO_PROVIDER_TIMEOUT_SECONDS` (default and maximum 300). danso refuses prompts over 65,536 bytes however they are passed, so the script checks `prompt.md` first and fails with `danso_prompt_too_large` above `A2A_DANSO_MAX_PROMPT_BYTES` (default 65536). Liveness: danso runs with `--progress-jsonl --stream-requests`; only the body-free `danso_progress` (tool start/settle) and `danso_request` (provider request) frames are written to `artifacts/danso-progress.jsonl`, and that file's mtime is the broker's task staleness signal (`lastProgressAt`). The JSONL session transcript stays in a scratch file outside `/work/artifacts` and is removed; `summary.txt` records `danso_progress_frames=N`. Use `a2a-docker-runner-danso:<danso-version>-<runner-sha>` built from `docker/danso-runner.Dockerfile`. |
| `A2A_DOCKER_RUNNER_PATCH_COMMAND_TEMPLATE` | `commandTemplate` | `/work/patch-command.sh` | Legacy eval path; rejected for GitHub patch execution. |

Prompt size and argv (#2314): Linux caps one argv string at 131,072 bytes
(`MAX_ARG_STRLEN`), so a profile that passes the whole prompt as one argument
fails with `E2BIG` before the CLI starts. The `claude-code` profile writes the
assignment to `/tmp/claude-assignment.md` and passes `--message-file` when the
bridge baked into the image carries the `a2a-bridge-capability: message-file`
marker. The bridge then sends prompts over 96 KiB to `claude -p` on stdin.
Images built before #2314 keep the `--message` argv path. On those images an
assignment of 131,072 bytes or more fails before exec with
`claude_prompt_too_large`. `summary.txt` records `prompt_transport=file|argv
bytes=N`. The `hermes` and `openclaw` CLIs have no file input here, so their
profiles fail before exec with `hermes_prompt_too_large` or
`openclaw_prompt_too_large` at the same limit.

The danso credential directory is a host-side copy: `A2A_DOCKER_RUNNER_DANSO_CONFIG_DIR`
(default `/var/lib/a2a-runner/danso-dir`) is mounted read-only at `/run/secrets/danso-dir`
and must hold `glm.env`. When that file is a copy of a credential kept elsewhere on the
host, re-copy it there after every key rotation — the read-only mount never picks up a
rotated key on its own. The container user must be able to read it: directory `0700`,
file `0600`, owned by the uid in `A2A_DOCKER_RUNNER_USER` (with `--cap-drop ALL` an
ownership mismatch fails closed with `danso_config_mount_unreadable`). `node dist/cli.js doctor`
reports this under `extraMounts` / `secretMountReadability`.

#### Where the generated profile scripts live (`profiles/`)

The container scripts generated for the `codex`, `claude-code`, `hermes`,
`openclaw`, and `danso` profiles are checked in as real shell files under
`profiles/`, not as TypeScript template literals (a2a-nexus#2049; `danso` was
added directly as a profile file in #2315). Editing a runner script is a
script diff, and `npm run lint` runs `bash -n` over each one.

| Concern | Contract |
|---|---|
| Substitution | Each host-computed value is a `__A2A_PROFILE_<name>__` token — a valid bash word, so the template still parses. `src/profile-scripts.ts` does one left-to-right pass with a function replacer; values are never rescanned. |
| Fail-closed | A token with no supplied value, or a supplied value no token consumes, throws instead of shipping a script with a lost value. |
| Build/deploy | `npm run build` runs `tsc` **then** `scripts/sync-profiles.mjs`, which mirrors `profiles/` into `dist/profiles/`. `dist/` stays self-contained: the loader resolves the scripts next to its own compiled module, never `../` out of `dist/`. A missing mirror throws with the `npm run build` remedy rather than emitting a broken script. |
| Regression proof | `fixtures/patch-command-scripts/` holds goldens captured from the pre-extraction implementation. `src/patch-command-script-goldens.test.ts` replays that env matrix and compares bytes and SHA-256, so any escaping or whitespace drift fails closed. |

The `piri` profile script is deliberately **not** extracted: its template
interleaves conditional multi-line shell blocks (fanout/memory extension
opt-ins) that have no single static form, so a placeholder file would misrepresent
the script the container actually receives.

#### Claude turn-budget resolution and recovery

The Claude bridge is the canonical owner of max-turn defaults. The Docker
runner exports a turn-budget variable only when the operator supplied a valid
positive integer; it never writes a second default into the generated command.
`doctor.githubPatch.detail.turnBudgets` projects the active mode, all expected
effective values, whether each value is a canonical default or explicit
override, and fanout cap application before a task is claimed. It contains
variable names and numeric values only, never raw environment contents or
node-private paths.

That projection is computed from runner source. The bridge that actually runs
is the copy baked into the runner image, and an image built from older code
keeps older defaults (#2320: a `cf2c218` image ran `analysis` 10 and
`agentic-patch` 40 while the source said 80). The same in-image probe therefore
reads the baked bridge's `CLAUDE_TURN_BUDGET_DEFAULTS` and sha256 into
`doctor.githubPatch.detail.bridgeTurnBudgetDefaults` / `bridgeSha256`. The
claude-code-only `doctor.claudeBridgeDefaults` check is `ok` when the image
and runner defaults match. It is `warn` when they differ or cannot be read.
The message says whether explicit env overrides mask the difference. Compare
`bridgeSha256` with `git show <sha>:packages/broker/scripts/claude-a2a-patch-bridge.mjs | sha256sum`
to tell which code an image carries. A drift does not change
`githubPatch.status`. The fix is a runner image rebuilt from current main.

Mode selection is: fanout when
`A2A_DOCKER_RUNNER_CLAUDE_CODE_FANOUT_ENABLED=1`; otherwise an explicit
`A2A_DOCKER_RUNNER_CLAUDE_CODE_PATCH_MODE` or
`A2A_CLAUDE_CODE_PATCH_MODE` of `single-shot` selects the deterministic
diff/apply helper; absent an explicit alternative, the normal implementation
lane is agentic. The budget resolution order is mode-specific:

| Mode | Resolution order | Canonical default |
|---|---|---:|
| Analysis | `A2A_CLAUDE_CODE_ANALYSIS_MAX_TURNS`, legacy shared `A2A_CLAUDE_CODE_MAX_TURNS`, default | 80 |
| Agentic patch | `A2A_CLAUDE_CODE_MAX_TURNS`, default | 80 |
| Deterministic single-shot diff/apply | `A2A_CLAUDE_CODE_DETERMINISTIC_MAX_TURNS`, backward-compatible `A2A_CLAUDE_CODE_PATCH_MAX_TURNS`, default | 6 per Claude invocation |
| Fanout patch | `A2A_CLAUDE_CODE_FANOUT_MAX_TURNS`, default, hard cap | 40, capped at 200 |

Claude reasoning effort is opt-in. When `A2A_CLAUDE_EFFORT` is set to one of
`low`, `medium`, `high`, `xhigh` or `max` (trimmed, case-insensitive), the
claude-code profile script exports it into the container and the bundled bridge
passes `--effort <level>` to the `claude` CLI. Unset, blank or unrecognized
values export nothing, so the CLI keeps its own default. `CLAUDE_CODE_EFFORT_LEVEL`
is deliberately ignored: older Claude CLI builds reject an unknown `--effort`
flag, so emitting it must stay an explicit runner-side choice, matching the
bridge. `node dist/cli.js doctor` shows the result in the githubPatch check as
`claudeEffort: { configured, source }`, where `source` is `A2A_CLAUDE_EFFORT`,
`unset` or `invalid`.

Codex, Piri and Claude Code Docker patch commands default to 90 minutes. The
danso patch command defaults to 60 minutes, which is also danso's short-mode
maximum (`A2A_DANSO_PATCH_TIMEOUT_SEC` rejects larger values).
Runner task/container defaults are 100 minutes, with a 120-minute outer worker
handler budget. Explicit environment and per-task overrides retain their existing
precedence; upgrading source does not replace existing worker environment files.
The standalone Claude host analysis bridge also defaults to 80 turns, while its
separate analysis time limit is unchanged. See the [rollout budget and migration
guidance](../broker/docs/docker-runner-rollout-runbook.md#35-timeout--resource-cap).

Each completed Claude invocation writes secret-free
`artifacts/claude-turn-budget.json` telemetry with the mode, effective value,
source, and outcome. `turnsUsed` is present only when the Claude CLI result
envelope supplies a trustworthy non-negative integer; the bridge never derives
it from prose.

A max-turn stop remains a failed `budget_limited` task with
`terminalReason=max_turns`; it is never recovered as success from a partial PR
URL. When safe tracked changes exist, the bridge may retain the fixed
`artifacts/claude-max-turn-checkpoint.{json,diff,status}` set. The checkpoint
contains exact base/head metadata and tracked Git diff/status only. It excludes
untracked files, binary diffs, `.env` files, bootstrap/runtime context files,
unsafe paths, secret-shaped content, and oversized payloads. Its default total
bound is 512 KiB with a 1 MiB hard ceiling. Checkpoint creation performs no
stage, commit, push, PR, or evidence-gate action.

A retry must consume a checkpoint deliberately: locate the retained task run,
verify the manifest ID and exact base/head commits, inspect the changed-path
allowlist and passed secret scan, then run `git apply --check` against a fresh
checkout of that exact base before applying the diff. Do not feed checkpoints
automatically into a new task or treat their presence as PR/Done/Block evidence.

For the OpenClaw profile, prefer a runner image that already contains the
`openclaw` CLI, or an explicitly approved trusted read-only CLI/package mount.
The generated profile fails fast when the CLI is missing instead of relying on
per-task package-manager mutation. Missing CLI evidence records
`error=openclaw_cli_missing`, `openclaw_install_fallback=disabled`, and
`failure_category=openclaw_cli_unavailable`; operators should fix the runner
image or mount. `doctor.githubPatch` now reports this before task fan-out by
probing the configured container image/mount. A temporary compatibility escape hatch exists via
`A2A_OPENCLAW_ALLOW_NPM_INSTALL_FALLBACK=1`, which restores the old
`npm install -g openclaw` attempt and records `error=openclaw_install_failed`
if that explicit fallback fails; this escape hatch reports `githubPatch.status: "warn"`
until the CLI is provisioned in the image or mount.

For the Hermes profile, use a runner image that contains Hermes Agent and `gh`.
This repository provides a Dockerfile for the operator-built image:

```bash
docker build -f docker/hermes-runner.Dockerfile \
  -t a2a-docker-runner-hermes:<runner-sha> .
```

Then point worker env at the Hermes profile:

```bash
export A2A_DOCKER_RUNNER_PATCH_COMMAND_PROFILE=hermes
export A2A_DOCKER_RUNNER_EXPECTED_PATCH_COMMAND_PROFILE=hermes
export A2A_DOCKER_RUNNER_HERMES_CONFIG_DIR=/root/.hermes
export A2A_DOCKER_RUNNER_IMAGE=a2a-docker-runner-hermes:<runner-sha>
# Optional: follow the mounted native Hermes profile model instead of pinning here.
# export A2A_DOCKER_RUNNER_MODEL_SOURCE=native
export A2A_HERMES_MODEL=openai-codex/gpt-5.5
export A2A_HERMES_TIMEOUT_SEC=3600
# Optional: enable bounded same-container helper fanout for broad A2A tasks.
export A2A_DOCKER_RUNNER_CONTAINED_SUBAGENTS_ENABLED=1
export A2A_DOCKER_RUNNER_CONTAINED_SUBAGENTS_MAX=2
```

For the Claude Code cccb profile, use a runner image that contains the Claude
Code CLI, `gh`, `gitleaks`, and the A2A patch bridge:

```bash
docker build -f docker/claude-code-runner.Dockerfile \
  --build-arg A2A_NEXUS_REF=<runner-sha-or-tag> \
  -t a2a-docker-runner-cccb:<runner-sha> .
```

Then point worker env at a minimal Claude config directory. Do not bake Claude
OAuth/config files into the image:

```bash
export A2A_DOCKER_RUNNER_PATCH_COMMAND_PROFILE=cccb
export A2A_DOCKER_RUNNER_EXPECTED_PATCH_COMMAND_PROFILE=claude-code
export A2A_DOCKER_RUNNER_CLAUDE_CONFIG_DIR=/secure/operator/claude-config
export A2A_DOCKER_RUNNER_IMAGE=a2a-docker-runner-cccb:<runner-sha>
export A2A_CLAUDE_MODEL=sonnet
export A2A_CLAUDE_TIMEOUT_SEC=3600
# Recommended: mount the host credentials file instead of copying it.
export A2A_DOCKER_RUNNER_CLAUDE_CREDENTIALS_FILE=/root/.claude/.credentials.json
```

Host Claude Code sessions that share the same OAuth account refresh and rotate
the token, so a `.credentials.json` copied once into the config directory goes
stale and tasks then fail with "OAuth session expired and could not be
refreshed". Set `A2A_DOCKER_RUNNER_CLAUDE_CREDENTIALS_FILE` to an absolute path
of the host `.credentials.json` (regular, readable file) to mount it read-only
at `/run/secrets/claude-credentials.json`; the profile script copies the config
directory first (for `settings.json` etc.) and then installs that file as
`$CLAUDE_CONFIG_DIR/.credentials.json` with mode `0600`, so the freshest host
credential wins at every task start. Config validation (as the runner's own
user) rejects a relative, missing, non-regular or unreadable path and fails
closed — including for `doctor`/`cleanup` — so Docker never auto-creates a
directory at a missing host path. The runner also passes this file as
`--mount type=bind,source=<file>,target=/run/secrets/claude-credentials.json,readonly`
instead of `-v`, so a file that disappears after validation makes `docker run`
(or `podman run`) fail closed rather than creating a directory; the source path
must not contain a comma. Unset keeps the previous behavior.

The **container user** must be able to read the file. The host file is usually
owner-only (`0600`), so run the container as its owner (for a root-owned file,
`A2A_DOCKER_RUNNER_USER=root`, trusted-operator mode only); otherwise the task stops with
`error=claude_credentials_file_unreadable` before the model runs. Config
validation cannot detect this because it runs as the host runner user.

`node dist/cli.js doctor` reports a claude-code-only `claudeCredentialFreshness` check. It
reads only `claudeAiOauth.expiresAt` from the effective credential (the
credentials-file mount when configured, otherwise
`<claude-dir>/.credentials.json`) and warns when it is missing, unparseable,
already expired, or expires within the runner task timeout plus a 10-minute
refresh margin. A missing credentials *file* is reported by config validation instead. It also warns when the
config-dir copy and the credentials file both exist and differ. Only the
expiry timestamp and status are reported, never token values or digests.

**The container never refreshes the shared OAuth credential (#2234).** A
refresh inside the container would rotate the refresh token that host Claude
sessions also use, and the rotated token would be thrown away with the
container. So the claude-code profile deletes `claudeAiOauth.refreshToken` and
`refreshTokenExpiresAt` from its private tmpfs copy
(`claude_credentials_refresh=disabled` in `summary.txt`; a copy that is not
valid JSON stops the task with `failure_category=claude_credentials_unavailable`).
Before starting a claude-code task, the runner checks that the access token
outlives the task timeout plus the 10-minute margin. If it does not, the task
is not started: the result is `outcome: block` with
`failure_category=claude_credential_window` and `retryable=true`, and no
workDir or container is created. Retry after a host Claude session refreshes
the credential. The host credential file is only ever mounted read-only.

**Opt-in host-side refresh trigger (#2373).** The host Claude Code CLI only
rewrites `.credentials.json` lazily — when a host session runs and the token is
expired or inside the CLI's own refresh margin — so a host with no interactive
sessions keeps deferring every claude-code task until an operator runs
`claude -p` by hand. To let the gate nudge the host CLI itself, set:

| Variable | Default | Meaning |
| --- | --- | --- |
| `A2A_DOCKER_RUNNER_CLAUDE_HOST_REFRESH_ARGV` | unset (trigger off) | JSON array of strings: the command to run **on the host** when the gate would defer. Non-array, empty, non-string or multi-line elements are rejected by config validation. |
| `A2A_DOCKER_RUNNER_CLAUDE_HOST_REFRESH_TIMEOUT_MS` | `120000` (bounds `5000..600000`) | Hard timeout; the command is `SIGKILL`ed when it is exceeded. |
| `A2A_DOCKER_RUNNER_CLAUDE_HOST_REFRESH_MIN_INTERVAL_MS` | `600000` (bounds `60000..86400000`) | Minimum time between attempts, tracked in `<task root>/.claude-host-refresh-state.json` (mode `0600`). |

Example, in the worker's service env file:

```bash
A2A_DOCKER_RUNNER_CLAUDE_HOST_REFRESH_ARGV='["claude","-p","Reply with exactly: ok","--model","haiku","--max-turns","1"]'
```

The command runs on the host as the runner user, never inside a task
container, without a shell, with stdin closed and only `HOME` and `PATH`
inherited from the runner environment. Its stdout and stderr are discarded —
never logged or stored — because they can carry model text or credential error
bodies. It only runs when the gate would block, the credential source is the
`A2A_DOCKER_RUNNER_CLAUDE_CREDENTIALS_FILE` mount (the file the host CLI
rewrites), and the minimum interval has elapsed. Afterwards the runner re-reads
only `claudeAiOauth.expiresAt`: if the expiry moved and the task window now
fits, the task starts normally; otherwise it is deferred as before and the
block stderr gains one line, `host_refresh=skipped:<reason>` (`not_configured`,
`not_file_mount`, `rate_limited`) or
`host_refresh=attempted exit=<code> timed_out=<bool> refreshed=false`, which is
also appended to the block `error`. The trigger only helps when the host CLI
actually refreshes; an exit 0 that leaves the credential unchanged (the CLI
judged it still valid) is a normal outcome, not an error. `doctor` reports a
`claudeCredentialHostRefresh` check: `skip` when unset, `ok` with the command
name (argv[0] only), timeout, interval and the last attempt/exit/refresh from
the state file, or `warn` when it is configured but the credential source is
not the credentials-file mount (the trigger would never run). Unset keeps the
previous behavior.

**Opt-in long-lived OAuth token file (#2373 option 2).** The `/login`
credential's access token lives about 8 hours, so the gate above defers
claude-code tasks for long stretches on hosts without interactive sessions. An
operator can instead run `claude setup-token` once on the host. It is
interactive (it opens a browser login) and mints a **one-year** OAuth token for
a Claude subscription. Claude Code reads that token from
`CLAUDE_CODE_OAUTH_TOKEN`, and the token is valid for model requests only.
Store it in a file and point the runner at it:

| Variable | Default | Meaning |
| --- | --- | --- |
| `A2A_DOCKER_RUNNER_CLAUDE_OAUTH_TOKEN_FILE` | unset (feature off) | Absolute path of a regular, readable, non-empty file that holds the token on its first line. claude-code profile only. |

```bash
umask 077
claude setup-token            # interactive; copy the printed sk-ant-oat01-... token
install -m 0600 /dev/null /path/to/claude-oauth-token
$EDITOR /path/to/claude-oauth-token   # paste the token as the only line
cat > /path/to/claude-oauth-token.meta.json <<'JSON'
{"issuedAt": "2026-10-12T00:00:00Z", "expiresAt": "2027-10-12T00:00:00Z", "note": "claude setup-token"}
JSON
# service env file:
A2A_DOCKER_RUNNER_CLAUDE_OAUTH_TOKEN_FILE=/path/to/claude-oauth-token
```

Config validation rejects a relative, missing, non-regular, unreadable or empty
path, a path containing a comma, and a file whose mode grants group/other
**any** permission (`chmod 600` it). Errors report the path and mode, never the
content. The file is passed as
`--mount type=bind,source=<file>,target=/run/secrets/claude-oauth-token,readonly`,
never as `docker run -e`, so the token does not show up in `docker inspect`.
The container user must be able to read the file, so run the container as the
file's owner. Inside the container the profile reads the first line, trims
whitespace, and exports it as `CLAUDE_CODE_OAUTH_TOKEN`. It appends
`claude_credentials_source=oauth_token_file` to `summary.txt` and never echoes,
logs or writes the token anywhere else. An empty or unreadable file stops the
task with `error=claude_oauth_token_unreadable`
(`failure_category=claude_credentials_unavailable`). The patch bridge passes
only allowlisted env vars to the `claude` child, so the profile also requires
the bridge in the image to carry the `a2a-bridge-capability: oauth-token-env`
marker. A bridge without it stops the task with
`error=claude_oauth_token_bridge_unsupported` and the same failure category,
before the token is read.

**Precedence.** `CLAUDE_CODE_OAUTH_TOKEN` ranks above the `/login` credentials
in Claude Code's authentication order. When both this file and
`A2A_DOCKER_RUNNER_CLAUDE_CREDENTIALS_FILE` are set, the token wins. The
credentials-file install and refresh-token strip still run unchanged. With the
token file set, the runner skips the `claude_credential_window` gate and the
host refresh trigger, because the `/login` credential no longer matters. The
only start gate left is the token's own expiry: when the optional sibling
`<token file>.meta.json` (`{"issuedAt"?: ISO, "expiresAt": ISO, "note"?: string}`)
says the token expires before `now + task timeout + 10 minutes`, the task is
not started. The result is `outcome: block` with
`failure_category=claude_oauth_token_window` and `retryable=true`. Without a
meta file the expiry is unknown and never blocks. A malformed meta file is a
config error that names only the meta path.

`doctor` reports a `claudeOauthTokenFile` check. It is `skip` when unset.
Otherwise it checks that the file exists, is a regular file, has no group/other
mode bits, is owned by the container user's uid (when `A2A_DOCKER_RUNNER_USER`
is numeric, `root`, or unset), is non-empty and a single line, and that the
first line looks like an `sk-ant-oat01-` token. Any of these failing is a
`fail`. It reports only `mode`, `ownerUid`, `size` and the booleans `prefixOk`
and `singleLine`, never the token or any part of it. From the meta file it
reports `issuedAt`, `expiresAt` and `remainingDays`. An expired token is a
`fail`. A missing meta file is a `warn` ("expiry unknown — add
`<file>.meta.json` with expiresAt"), as is a token with under 30 days left.
`claudeCredentialFreshness` reports `skip` ("superseded by the claude oauth
token file") while the token file is set.

**Annual reissue.** Before `expiresAt` (doctor warns 30 days ahead), run
`claude setup-token` again on the host. Overwrite the token file in place,
keeping mode `0600` and the same owner, and update `issuedAt`/`expiresAt` in
the meta file. Each task reads the file fresh, so no restart is needed. Unset
`A2A_DOCKER_RUNNER_CLAUDE_OAUTH_TOKEN_FILE` to return to the `/login` credential.

For the Codex profile, build the pinned Codex CLI image and mount a minimal
node-local auth directory. Do not mount the whole host session/history tree:

```bash
docker build -f docker/codex-runner.Dockerfile \
  -t a2a-docker-runner-codex:<runner-sha> .

install -d -m 0700 /var/lib/a2a-runner/codex-dir
install -m 0600 /root/.codex/auth.json /var/lib/a2a-runner/codex-dir/auth.json
install -m 0600 /root/.codex/config.toml /var/lib/a2a-runner/codex-dir/config.toml

export A2A_DOCKER_RUNNER_PATCH_COMMAND_PROFILE=codex
export A2A_DOCKER_RUNNER_EXPECTED_PATCH_COMMAND_PROFILE=codex
export A2A_DOCKER_RUNNER_CODEX_CONFIG_DIR=/var/lib/a2a-runner/codex-dir
export A2A_DOCKER_RUNNER_IMAGE=a2a-docker-runner-codex:<runner-sha>
export A2A_DOCKER_RUNNER_USER=root
export A2A_DOCKER_RUNNER_CAP_DROP=ALL
export A2A_CODEX_MODEL=gpt-5.6-sol
export A2A_CODEX_REASONING_EFFORT=high
export A2A_CODEX_TIMEOUT_SEC=3600
# Optional bounded Codex custom-agent fanout; remains off when unset.
export A2A_DOCKER_RUNNER_CONTAINED_SUBAGENTS_ENABLED=1
export A2A_DOCKER_RUNNER_CONTAINED_SUBAGENTS_MAX=2
export A2A_DOCKER_RUNNER_CONTAINED_SUBAGENTS_ROLES=explorer,verifier
```

The persistent directory is never mounted directly into the task container.
The runner creates a private per-task clone, mounts that clone read-write for
Codex token rotation, validates the resulting credential schema, and
atomically replaces only the persistent `auth.json`. A changed account,
API-key/auth mode, token schema, or `config.toml` is rejected or discarded.
This preserves rotating refresh tokens without granting the coding agent a
write path to the host credential directory.

For fixed-role workers, set `A2A_DOCKER_RUNNER_EXPECTED_PATCH_COMMAND_PROFILE`
with the node's intended harness. For example, Hermes nodes should set it to
`hermes`; if the service env later drifts back to `openclaw` or unset, runner
config validation fails before task execution. Known runner image families are
also checked against the selected profile, so `a2a-docker-runner-hermes:*` cannot
be paired with the `openclaw` profile and `a2a-docker-runner-openclaw:*` cannot
be paired with the `hermes` profile; `a2a-docker-runner-cccb:*` and
`a2a-docker-runner-claude-code:*` must use the `claude-code` profile, and
`a2a-docker-runner-codex:*` must use the `codex` profile.

Examples:

```bash
export A2A_DOCKER_RUNNER_PATCH_COMMAND_SCRIPT='#!/usr/bin/env bash
codex exec --full-auto "$(cat /work/artifacts/prompt.md)"'

export A2A_DOCKER_RUNNER_PATCH_COMMAND_JSON='{"argv":["codex","exec","--full-auto","example prompt"],"env":{"SAFE":"value"}}'

# Trusted-worker/operator example when standardising A2A Docker patch execution on OpenClaw.
# Use a minimal read-only auth directory, not a full workstation OpenClaw home.
export A2A_DOCKER_RUNNER_PATCH_COMMAND_PROFILE=openclaw
export A2A_DOCKER_RUNNER_OPENCLAW_CONFIG_DIR=/secure/operator/openclaw-config
# Optional: follow the mounted native OpenClaw agent/default model instead of pinning here.
# export A2A_DOCKER_RUNNER_MODEL_SOURCE=native
export A2A_OPENCLAW_MODEL=openai-codex/gpt-5.5
export A2A_OPENCLAW_THINKING=medium
export A2A_OPENCLAW_TIMEOUT_SEC=3600
# Optional: enable bounded same-container helper fanout for broad A2A tasks.
export A2A_DOCKER_RUNNER_CONTAINED_SUBAGENTS_ENABLED=1
export A2A_DOCKER_RUNNER_CONTAINED_SUBAGENTS_MAX=2

# Legacy ad-hoc Claude-in-Docker commands are rejected for GitHub patch tasks.
# Use the first-class claude-code/cccb profile when Claude Code is intended.
```

When no patch command config is set, `doctor` reports `githubPatch.status: "fail"`. The generated patch pipeline now emits `error=no_patch_command_configured` and exits non-zero before any no-op PR flow can be reported as success. GitHub evidence collection treats the diagnostic as Block evidence rather than Done evidence.

After creating a PR, the default pipeline calls
`a2a-gh-pr-update-branch "$PR_URL" "$baseBranch"`. That helper first uses
`gh pr update-branch`; if GitHub CLI/API update fails, it falls back to
`git fetch origin <base>`, `git merge --no-edit origin/<base>`, and
`git push origin <head>`. Output is captured in
`/work/artifacts/pr-update-branch-output.txt`, and failures are recorded as a
warning instead of deleting or duplicating the newly created PR.

If a patch command or extra mount references Claude CLI, Claude credentials, or
Claude-specific artifacts outside the first-class `claude-code`/`cccb` profile,
config loading fails. This prevents accidental production fallback to
Claude-in-Docker while allowing the explicit trusted-worker cccb path.

A safe Docker-first worker rollout from plugin-only routing to all-GitHub routing should therefore be:

```bash
# 1. Configure one of the safe command paths on the trusted worker host.
# OpenClaw profile use is operator-only; mount a minimal read-only auth directory.
export A2A_DOCKER_RUNNER_PATCH_COMMAND_PROFILE=openclaw
export A2A_DOCKER_RUNNER_OPENCLAW_CONFIG_DIR=/secure/operator/openclaw-config
# Optional: follow the mounted native OpenClaw agent/default model instead of pinning here.
# export A2A_DOCKER_RUNNER_MODEL_SOURCE=native
export A2A_OPENCLAW_MODEL=openai-codex/gpt-5.5
export A2A_OPENCLAW_THINKING=medium
export A2A_OPENCLAW_TIMEOUT_SEC=3600

# 2. Verify readiness before enabling all GitHub tasks.
node dist/cli.js doctor | jq .githubPatch

# 3. Only after githubPatch.status is "ok", route all GitHub patch tasks via Docker.
export A2A_DOCKER_RUNNER_ALL_GITHUB=1
```

**Variables/files available inside the container:**

| Variable/File | Source |
|---|---|
| `/work/patch-command.sh` | `A2A_DOCKER_RUNNER_PATCH_COMMAND_SCRIPT` or generated from `A2A_DOCKER_RUNNER_PATCH_COMMAND_JSON` |
| `A2A_PATCH_COMMAND_JSON` | `A2A_DOCKER_RUNNER_PATCH_COMMAND_JSON` host env |
| `A2A_PATCH_COMMAND` | `A2A_DOCKER_RUNNER_PATCH_COMMAND_TEMPLATE` host env |
| `/usr/local/bin/a2a-gh-pr-update-branch` | Helper that wraps `gh pr update-branch` with a git merge/push fallback |
| `/work/artifacts/prompt.md` | Task `prompt` field |
| `/work/artifacts/task.json` | Public-safe normalised task payload with secret-like fields and token patterns redacted |
| `/work/artifacts/manifest.json` | Versioned A2A Artifact/Part manifest; see [`docs/artifact-manifest.md`](docs/artifact-manifest.md) |

**Explicit commands override**: when `commands` are provided in the task
payload they are used as-is; the default pipeline is not injected.

## Release checklist

Operator release and worker rollout notes live in [`docs/release-rollout-checklist.md`](docs/release-rollout-checklist.md). Keep feature tasks PR-only: do not tag, publish, restart services, or deploy workers from issue branches.

The checklist covers:

- GitHub Actions Node runtime deprecation guardrails
- package `bin` verification for `a2a-docker-runner`
- active rollout targets: `workerGamma`, `workerEpsilon`, `workerBeta`, `workerAlpha`
- explicit exclusion of legacy `workerDelta` / VPS2 workers
- one-target-at-a-time rollout and rollback steps

## Security model

Do not mount a full host OpenClaw home into task containers. Mount only the minimum required secrets, preferably read-only, and prefer per-task or least-privilege GitHub credentials. Public examples must use placeholders instead of real local auth-file paths and must never place token values in payloads.

## Integration target

Initial integration point:

```text
/opt/openclaw-a2a-worker/handlers/openclaw-a2a-task-handler.mjs
```

For `propose_patch` / `github-propose-patch` mode, the handler should call:

```bash
a2a-docker-runner run /path/to/task.json
```

and convert the runner result into the normal A2A worker completion payload.

## Related docs

- [LICENSE](LICENSE) — MIT
- [SECURITY.md](SECURITY.md) — vulnerability reporting and security model
- [CONTRIBUTING.md](CONTRIBUTING.md) — development, gates, branching, PR process
- [docs/design.md](docs/design.md) — component architecture and task lifecycle
- [docs/integration.md](docs/integration.md) — handler integration and rollout
- [docs/release-rollout-checklist.md](docs/release-rollout-checklist.md) — operator release and worker rollout
- [docs/artifact-manifest.md](docs/artifact-manifest.md) — artifact manifest contract and evidence parts

## Compatibility matrix

| Component | Min version / expected | Notes |
|---|---|---|
| Node.js | >= 22 | Required runtime; CI uses Node 22 |
| Docker Engine | 20.10+ | Primary container runtime (`--rm`, `--memory`, `--cpus`) |
| Podman | 4.0+ | Alternative container runtime; `--replace` for cleanup |
| GitHub CLI (`gh`) | 2.40+ | Required for `gh pr update-branch`; auto-installed from cli.github.com |
| TypeScript | 5.8+ | Build toolchain (dev dependency) |
| Ubuntu / Debian | 22.04+ (bookworm) | Base container image (`node:22-bookworm-slim`) |
| GitHub Actions | `ubuntu-latest` | CI runner |

## Known limitations

- **Single-repo PRIMARY PATCH**: The `github-propose-patch` mode operates on one
  primary repository per task. Multi-repo PR orchestration must be split into
  separate tasks or implemented explicitly via `repos` and `commands`.
- **No built-in coding agent**: The runner does not embed a coding agent. Patch
  command configuration (`commandScript`, `commandJson`, or `commandProfile`)
  must be provided by the operator.
- **Operator-only trusted-worker features**: The `openclaw` command profile,
  host-network Docker/Podman mode, and host OpenClaw config mounts are
  operator-only features and should not be presented as public/sandbox defaults.
- **Cleanup is TTL-based**: Container and work-directory cleanup is driven by a
  configurable TTL via `a2a-docker-runner cleanup`. There is no automatic per-task
  cleanup at task completion time; the operator should schedule cleanup or run it
  after task bursts.
- **No persistent worker state**: The runner is stateless between tasks. Task
  history and retry state live in the broker, not in the runner.
- **Budget-limited is not Done**: Tasks that hit CPU/RAM/time budgets are reported
  as `budget_limited` or `failed`, not `done`. Continuation requires explicit
  operator approval.
- **No live Telegram/notifier send**: The runner produces compact terminal evidence
  for the broker; actual notification delivery is owned by the broker/plugin-notifier,
  not by this runner.

### Uniform Codex helper models

Set `A2A_CODEX_SUBAGENTS_INHERIT_MODEL=1` to pin every installed Codex helper
(explorer, researcher, implementer, verifier) to `A2A_CODEX_MODEL` and
`A2A_CODEX_REASONING_EFFORT`. For example, `gpt-5.6-luna` with `max` applies to
all four profiles, their roster instructions, and model summaries. Omitting the
flag preserves the existing role-specific models. Role permissions and the
single-finalizer boundary remain unchanged. This flag configures contained
Docker helpers; configure host Codex subagent defaults separately.
