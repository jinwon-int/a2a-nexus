#!/usr/bin/env node
/**
 * Regrowth guard for the development-orchestration surface (a2a-nexus#882 §3,
 * extended for broker core modules in #1601).
 *
 * The repo accumulated one-off scripts and per-round npm wrappers faster than
 * it consolidated them. This gate freezes five counts at a budget:
 *   - top-level scripts/*.mjs validators (excludes scripts/lib/)
 *   - root package.json "scripts"
 *   - packages/broker/package.json "scripts"
 *   - packages/broker/src/core non-test modules
 *   - the ceremony-named subset of those core modules
 *
 * Adding a new one-off fails the gate. The intended responses are, in order of
 * preference: (1) consolidate onto an existing engine/helper so the count stays
 * flat, or (2) deliberately raise the relevant budget below with a one-line
 * justification in the PR. The budget only ever ratchets — lower it as cleanup
 * lands so the surface cannot silently regrow.
 *
 * On the ceremony budget specifically (#1601): the broker accumulated ~45
 * modules — `*-approval-request`, `*-receipt-ingestor`, `*-preflight-*`,
 * `*-rehearsal`, `*-dry-run-start-*` — that are not features. They are the
 * steps of one operator approval procedure, each rendered as a separate
 * TypeScript module by a separate A2A round. The cost is not the lines; it is
 * that changing the procedure then requires a compile, a test, a review, and a
 * merge. Approval steps belong in the policy document the broker already
 * enforces (`a2a.broker.policy.v1`), as data. This budget does not forbid the
 * existing modules — it freezes them, so the next round has to consolidate
 * rather than append.
 *
 * Safety: read-only counting. No repo import, release, publish, visibility,
 * live dispatch, restart, credential, DB, or Terminal ACK action is performed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDocCheckContext } from './lib/doc-check.mjs';

// Budgets reflect the count after the release-gate tier inventory runner and
// its regression test were added. Raising any budget is allowed but must be
// deliberate — see a2a-nexus#882.
export const BUDGETS = {
  scriptsMjs: 160, // +1 from 159: scripts/retrieval-manifest-contract.test.mjs — broker↔dispatch shared contract test for the signed web-retrieval snapshot gateway (#2017, #2019). // -2 from 161: the split-repo-local-demo conformance checker and its test retire with the demo. The demo walked a three-package split-repo story; one of those packages (openclaw-plugin-a2a) is gone and the split repos are provenance mirrors, so the topology it described no longer exists.
  rootNpmScripts: 45, // -34 from 79: #2350 D retired 21 `node --test` wrapper aliases (their test files run from the release-gate step inventory), then the 2026-10-10 owner decision retired 13 operator entry-point aliases with zero repo/CI/Wiki-runbook references (scripts stay runnable via `node scripts/<file>`; pr-review:healthcheck kept — the Wiki runbook a2a-nexus-pr-review-guardrails invokes it by name). // -2 from 81: #2257 B6 drops check:team1-dispatch-guard and check:a2a-nexus-842-advisory-sidecar-closeout-readiness-matrix — both tests run from scripts/release-gate-manifest.json since #2263, so the aliases were redundant single-test wrappers (the second also embedded an issue number in its name). // -1 from 82: check:split-repo-local-demo goes with its checker. check:repo-protection-baseline:test also drops the split-repo test file it used to co-run.
  brokerNpmScripts: 56, // -1 from 57: #2453 step 4 retires test:operator-approval-request with its CLI-only core module. // +1 from 56: #1504 Phase 5 adds smoke:migration-rehearsal — the plan.md Phase 5 migration/rollback rehearsal entrypoint (scripts/migration-rehearsal-v1.mjs). It cannot fold into smoke:restart-recovery: a different stage of the same plan with its own exit gate (zero-divergence migration verification + boundary-crash rollback), and folding one plan stage into another's alias would hide which stage an operator ran. // +1 from 55: #2080 step 2 adds build:tests — the test-including compile (tsconfig.json) that the test manifest step-02 and coverage:baseline must run now that `build` is the runtime-only config (tsconfig.build.json). It cannot fold into `build`: production/Docker builds must not compile 291 test files. // +1 from 54: #1766 adds build:image, the verified image-build entrypoint (preflight -> docker compose build). Deliberate: it is a build entrypoint, not a per-round wrapper, and it cannot fold into `build` — `build` also runs inside the Docker build stage, where invoking docker again is impossible. -43 from 95: #1503 Wave 2 collapses the orchestration-intelligence (21) and rollout-preflight (24→22; rollout_guard and worker_signature_rollout_preflight stay direct as manifest-required gates) aliases into the orchestration/rollout dispatchers sharing scripts/lib/operator-dispatch.mjs; scan:public-readiness stays direct (CI parity requiredScript).
  brokerCoreModules: 181, // +1 from 180: #2620 step 6a adds core/broker-mutation-commit.ts (kernel) — the commitMutation(context, fn) hook wrapper that six extracted mutation modules (claim, completion, execution, policy-approval) each carried as an identical private copy; one shared definition replaces the six. No existing kernel module fits it (broker-transition-guards.ts holds side-effect-free precondition guards, value-guards.ts value checks). Owner choice 2026-12-14 under the #2619 item 4 decision. // +1 from 179: #2620 step 5b adds core/store/store-goal-budget-repository.ts — the #2499 goal, spend-ledger and budget row methods (goal insert/update/read/list/count, spend writes, late metering, missing-spend reads, spend totals and scope usage, top rows, budget upsert/read/list; 17 methods plus their 7 helpers, ~410 lines) leave the store.ts god-class; store.ts keeps one-line delegators for the BrokerStateStore surface and the spend-ledger metadata pair, which uses its metadata table and base-class runBatch. Owner choice 2026-12-14 under the #2619 item 4 decision. // +1 from 178: #2620 step 5 (design option A, owner decision 2026-12-14) adds core/budget/broker-goals.ts — the #2499 goal state and the eight goal methods (create/read/list, goal-link checks, snapshot goal validation/import; ~274 lines) leave the broker god-class; the budget goal transitions stay in BrokerBudgetControl and write the goal maps by reference. // +2 from 176: #2620 step 4 adds core/budget/broker-budget-records.ts and core/budget/broker-budget-control.ts — the #2499 budgets (records and writes, enforcement mode and evaluation, admission decisions, goal limits, late-metering restage, alerts; 1,315 lines plus 24 fields) leave the broker god-class for the budget domain. One module would have been ~1,470 lines, at the #2619 newFileMax of 1,500, so it is split in two (records 754 / control 886, the control class extends the records class). Owner approval 2026-12-14 under the #2619 item 4 decision. // +1 from 175: #2620 step 3 adds core/budget/broker-spend-ledger.ts — the #2499 spend ledger (record-only rows, late metering, coverage, startup sync and reconciliation, 355 lines) leaves the broker god-class as the first module of the new budget domain; the #2499 spec had folded it into broker.ts only because this budget was full (docs/specs/goal-budget/spec.md). Owner decision 2026-12-14 on #2619 item 4: an extraction PR may raise this budget with a justification. // -6 from 181: #2453 step 4 retires six CLI-only policy-approval modules (broker-rehearsal-manifest, complexity-orchestration-dry-run, operator-approval-request, source-public-approval-rehearsal, source-public-execution-orchestrator, terminal-brief-auto-closeout-dryrun-runner). // +1 from 180: #2078 C3 adds core/task-lineage-index.ts — the incremental lineage index whose structures mirror the pure builder's (createTaskLineageReadIndex) so one view function serves both; folding it into task-lineage-read.ts would put mutable write-path state inside the module documented as deliberately pure, and folding it into broker.ts would bury a 300-line domain beside the broker god-class. // +1 from 179: #B6 adds core/round-progress-tracker.js — the single shared round-progress counter for the two terminal surfaces (SSE task-event-stream and the operator-facing terminal-event-outbox). It exists precisely to delete a duplicated implementation whose two copies reported different `n/N` numerators for the same round; folding it into either surface would make one sibling surface import the other and re-couple the drift this change removes. Net core modules for the change are +1, not +2: the derived request schemas were folded into core/store-schemas.ts, their single source of truth. // +1 from 178: #1800 slice 5 adds core/wave-plan-dag-v2-mode.ts — a two-line rollout-mode resolver whose posture (off default, invalid env throws at startup) must match review-lineage-store's resolver one-for-one; folding it there would couple an independent contract's gate to another domain's module. // +1 from 177: #1863 C3 slice 1 adds core/broker-conversation-task-bridge.ts — the task-lifecycle bridge (result projection + input-required resume) is a distinct concern from the envelope domain and the cross-broker relay. // -38 from 213: #1665 retires the terminal-brief sidecar activation ceremony. Two weeks of instrumentation on both brokers recorded zero real invocations of the 37 sidecar routes, with a control probe re-established on each to prove the probe fires. terminal-brief-sidecar-integration-rehearsal stays — it is reached from the live finalizer workflow, not from the ceremony chain.
  brokerCoreCeremonyModules: 16, // -5 from 21: #2453 step 4 retires four ceremony-named CLI-only modules (count 20 -> 16) and drops the one-module slack. // -22 from 43: the same retirement. This budget was frozen and never raised on the argument that an approval step belongs in the broker policy document as data, not as a module. This is the first time it moves, and it moves down by half.
};

/**
 * Filename markers for modules that encode a step of an operator approval
 * procedure rather than a broker capability.
 *
 * Deliberately narrow: `gate` and `closeout` are excluded because they also
 * name genuine lifecycle behaviour (`terminal-brief-closeout-gate` decides
 * whether a round is complete). Every marker here names a stage of a
 * human-approval workflow, which is the thing that should be declared as
 * policy data instead of authored as code.
 */
export const CEREMONY_MODULE_MARKERS = [
  'approval',
  'rehearsal',
  'preflight',
  'dry-run',
  'receipt-ingestor',
  'evidence-collector',
  'review-decision',
  'canary-plan',
  'grant-proposal',
];

const CEREMONY_MODULE_PATTERN = new RegExp(CEREMONY_MODULE_MARKERS.join('|'));

/**
 * True when a core module filename encodes an approval-ceremony stage.
 * Only the basename counts: a domain directory such as core/policy-approval/
 * (#2490) must not turn every module under it into a ceremony module.
 */
export function isCeremonyModule(relativePath) {
  const fileName = String(relativePath).replace(/\\/g, '/').split('/').pop();
  return CEREMONY_MODULE_PATTERN.test(fileName);
}

/** Count top-level *.mjs files in a directory (non-recursive; excludes subdirs like lib/). */
export function countTopLevelMjs(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.mjs')).length;
}

/**
 * List non-test *.ts files under a directory, recursively, as paths relative
 * to that directory. Returns [] when the directory is absent so the guard can
 * run from a checkout that does not contain the broker package.
 */
export function listCoreModules(dir) {
  const out = [];
  const walk = (current, prefix) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(path.join(current, entry.name), rel);
      } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
        out.push(rel);
      }
    }
  };
  walk(dir, '');
  return out;
}

function countPackageScripts(rel, readJson) {
  const pkg = readJson(rel);
  return pkg && pkg.scripts ? Object.keys(pkg.scripts).length : 0;
}

/**
 * Pure budget evaluation, separated from filesystem access so it can be tested
 * with synthetic inputs.
 */
export function evaluateBudgets(counts, budgets = BUDGETS) {
  const failures = [];
  const over = (label, actual, budget, hint) => {
    if (actual > budget) {
      failures.push(
        `${label}: ${actual} exceeds budget ${budget}. ${hint} ` +
          `or raise the budget in scripts/check-script-budget.mjs with justification (a2a-nexus#882).`,
      );
    }
  };
  over(
    'scripts/*.mjs',
    counts.scriptsMjs,
    budgets.scriptsMjs,
    'Consolidate onto a shared engine/helper (e.g. scripts/lib/doc-check.mjs)',
  );
  over(
    'root package.json scripts',
    counts.rootNpmScripts,
    budgets.rootNpmScripts,
    'Reuse an existing script or call the .mjs directly',
  );
  over(
    'broker package.json scripts',
    counts.brokerNpmScripts,
    budgets.brokerNpmScripts,
    'Reuse an existing script or call the .mjs directly',
  );
  over(
    'broker core modules',
    counts.brokerCoreModules,
    budgets.brokerCoreModules,
    'Fold the new behaviour into a cohesive existing core module',
  );
  over(
    'broker core ceremony modules',
    counts.brokerCoreCeremonyModules,
    budgets.brokerCoreCeremonyModules,
    'Declare the approval/rehearsal/preflight step in the broker policy document ' +
      '(a2a.broker.policy.v1) as data instead of adding a module',
  );
  return { ok: failures.length === 0, failures };
}

export function collectCounts(root) {
  const readJson = (rel) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
    } catch {
      return null;
    }
  };
  const coreModules = listCoreModules(path.join(root, 'packages/broker/src/core'));
  return {
    scriptsMjs: countTopLevelMjs(path.join(root, 'scripts')),
    rootNpmScripts: countPackageScripts('package.json', readJson),
    brokerNpmScripts: countPackageScripts('packages/broker/package.json', readJson),
    brokerCoreModules: coreModules.length,
    brokerCoreCeremonyModules: coreModules.filter(isCeremonyModule).length,
  };
}

function main() {
  const { fail, finish } = createDocCheckContext({ name: 'script budget guard' });
  const counts = collectCounts(process.cwd());
  console.log(
    `script budget: scripts/*.mjs=${counts.scriptsMjs}/${BUDGETS.scriptsMjs} ` +
      `root=${counts.rootNpmScripts}/${BUDGETS.rootNpmScripts} ` +
      `broker=${counts.brokerNpmScripts}/${BUDGETS.brokerNpmScripts} ` +
      `core=${counts.brokerCoreModules}/${BUDGETS.brokerCoreModules} ` +
      `core-ceremony=${counts.brokerCoreCeremonyModules}/${BUDGETS.brokerCoreCeremonyModules}`,
  );
  const { failures } = evaluateBudgets(counts);
  for (const message of failures) fail(message);
  finish('script budget ok');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
