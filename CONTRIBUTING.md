# Contributing

A2A Nexus is a public alpha reference implementation for a fleet-level, operator-gated A2A task/evidence control plane. Feedback and contributions are welcome, but public visibility does not imply stable release support, package publication, production deployment, live operations, external promotion, or relaxed safety boundaries. The contribution flow uses standard GitHub pull requests; see the [PR template](.github/pull_request_template.md) for expected content.

## Code of Conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md) v2.1. By participating, you agree to uphold its standards. Report unacceptable behavior to repository maintainers. If no private contact path is available, open a non-sensitive maintainer-contact request and do not include private details in public issues or PRs. For security vulnerabilities, follow SECURITY.md.

## License

Unless explicitly agreed otherwise, contributions to this repository are submitted under the same license as the repository: MIT.

By opening a pull request, issue patch, or other contribution, you confirm that you have the right to submit the contribution and that it may be distributed under the MIT License.

## Safety boundary

Do not include secrets, credentials, private endpoints, local operator paths, Telegram/provider IDs, production data, or real-looking token fixtures in issues, pull requests, examples, docs, tests, or artifacts.

Do not perform repository visibility changes, tag/release creation, npm/Docker publication, production deploys, Gateway/broker/worker restarts, database mutations, provider sends, terminal-outbox ACK/replay mutations, or secret/credential movement unless an operator explicitly approves that specific action.

## Keep agent usage current

Read [docs/agent-manual.md](docs/agent-manual.md) before changing Nexus usage.
A PR that changes commands, task fields, modes, authentication handling, defaults,
precedence or result/recovery semantics must update that manual and the affected
detailed reference in the same PR. Include the before/after behavior and
verification evidence. For an internal-only change, explain why no usage update
is needed in the PR template. Reviewers verify the instructions against code;
link checks alone cannot establish semantic freshness.

Use the [agent entry-point integration note](docs/agent-entrypoint.md) to link
environment-specific skills and runbooks to the manual. Keep only local
inventory or credential-location procedures in those environment instructions.
The runner currently rejects tracked root bootstrap files, including `AGENTS.md`;
do not add one to this repository to enable discovery.

## Validation entrypoints

Use [`docs/ops/script-surface-entrypoints.md`](docs/ops/script-surface-entrypoints.md) to choose the command level:

| Situation | Command path |
|---|---|
| Local quick check | focused package/doc command for touched files |
| PR check | `npm run check` |
| Public candidate check | `npm run scan:public-readiness`, `npm run scan:external-secrets`, and relevant package/readiness audits |

Focused checks are fast feedback. A public/release/package candidate still needs the explicit public-readiness and secret/history scans, and no validation command authorizes publication, deployment, provider sends, DB/outbox/ACK/replay mutation, or secret movement.

**File length.** The PR check includes a file line ceiling (#2619): production code under `packages/<pkg>/src`, `packages/<pkg>/scripts` and `scripts/` may not exceed 1,500 lines, and the files that already did are pinned at their size in `docs/ops/source-quality-floors.json`. Put new behavior in a new module instead of growing a pinned file. When a change shrinks a pinned file, `node scripts/check-source-quality-floors.mjs --lower-file-ceilings` lowers its ceiling. If an urgent fix cannot avoid growing a pinned file, raise that one ceiling in the same PR, say why in the PR body, and link a follow-up issue for the split; the checker does not stop a raise, so review does.

**Script and module counts.** The PR check also holds seven counts at a budget in `scripts/check-script-budget.mjs`: top-level `scripts/*.mjs`, root and broker `package.json` scripts, broker core modules and their ceremony-named subset, and the non-test JS modules under `scripts/lib/` and `packages/<pkg>/scripts/` (#2619). A count above its budget fails: fold the new code into an existing module, or raise that budget in the same PR with a one-line justification next to it. A count below its budget fails too: a PR that removes a script or module lowers the budget to the new count, so a later addition cannot use the slack without a justification.

## A2A Spec-First Change Protocol

Medium and large A2A changes must start from a lightweight spec-first workflow before implementation. This is a documentation and operating layer; it does not authorize production deploys, Gateway restarts, live canaries, DB/outbox mutations, manual Terminal Brief ACK/replay, releases, secret movement, or visibility changes.

Use `docs/a2a-constitution.md` to classify the change:

- **Small**: short, reversible, single-repo work with no approval-sensitive action may proceed directly.
- **Medium**: write a feature spec and implementation plan before implementation.
- **Large**: write a feature spec, implementation plan, task list, and use a detached execution lane such as TaskFlow or A2A evidence workers.

Templates live in `docs/spec-templates/`:

- `a2a-feature-spec.md`
- `a2a-plan.md`
- `a2a-tasks.md`
- `a2a-clarify.md`
- `a2a-analyze.md`
- `a2a-checklist.md`

Issues or PRs for medium/large changes should link the completed spec and plan. If the spec is unclear, add clarify notes before planning; before execution, run an analysis pass; before implementation and closeout, use the quality checklist. Closeout must include evidence and must name approval-sensitive actions that were not performed.

Use the **A2A spec-first change** issue template for Medium/Large work. Pull requests should fill the spec-first packet section in `.github/pull_request_template.md`; Small PRs may mark spec/plan fields as N/A only when the change is short, reversible, single-repo, and outside approval-sensitive boundaries.


## Public language policy

The default language for public-facing surfaces is English: README, docs intended for external readers, issue templates, PR templates, package metadata, and examples. A bilingual document is allowed when the document states that intent near the top, as in `docs/ecosystem-guide.md`. Operator runbooks and design specs may be written in Korean when they say so in their first lines (for example `> Language: Korean (operator runbook)`). `scripts/lib/check-public-language.mjs` runs in the release gate and ratchets the number of tracked Markdown files that contain Korean without such a declaration (`docs/readiness/public-language-baseline.json`): it may only go down, so new non-English docs must declare their language (#2258 C7).

Historical records may preserve non-English approval quotes only when they are necessary audit evidence and are kept in `docs/history/` or other explicitly historical fixtures. New public docs should summarize private approvals in role-based English and link the relevant issue/approval record instead of copying personal-channel text.

## Toolchain majors (runtime-major alignment)

`@types/node` stays pinned to the **deployed Node runtime major** (currently
Node 22, `node:22-alpine` across the broker image and fleet workers): types
for a newer runtime admit APIs that do not exist at runtime, which is a
silent correctness hazard rather than a build failure. TypeScript major
upgrades are deliberate migrations with a full release gate, not grouped
dependency bumps. Dependabot is configured to ignore major updates for both
packages — raising either major starts with a toolchain issue (see #1414 for
the policy origin), and a runtime-major move updates the images, the fleet,
and `@types/node` together.

Dockerfile base images are pinned as `tag@sha256` index digests
(`node:22-alpine@sha256:…`, `node:22-bookworm-slim@sha256:…`). Dependabot's
`docker` ecosystem proposes digest refreshes for the same tag and ignores Node
majors under the same policy; a runtime-major move changes the tag and the
digest together.
