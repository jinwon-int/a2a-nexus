import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  evaluateBudgets,
  countTopLevelMjs,
  collectCounts,
  listCoreModules,
  listPackageScriptModules,
  listScriptModules,
  isCeremonyModule,
  BUDGETS,
} from './check-script-budget.mjs';

// #2386: remove every temp dir this file creates.
const trackedTempDirs = [];
function trackTempDir(dir) {
  trackedTempDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of trackedTempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const BUDGET = { scriptsMjs: 10, rootNpmScripts: 5, brokerNpmScripts: 5 };

test('counts equal to their budgets pass', () => {
  const result = evaluateBudgets({ scriptsMjs: 10, rootNpmScripts: 5, brokerNpmScripts: 5 }, BUDGET);
  assert.equal(result.ok, true);
  assert.deepEqual(result.failures, []);
});

// --- the budget is a floor too (#2619 item 3) ---

test('a count below its budget fails and names the value to lower the budget to', () => {
  const result = evaluateBudgets({ scriptsMjs: 10, rootNpmScripts: 4, brokerNpmScripts: 5 }, BUDGET);
  assert.equal(result.ok, false);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0], /root package\.json scripts: 4 is below budget 5/);
  assert.match(result.failures[0], /Lower the budget to 4/);
  assert.match(result.failures[0], /a2a-nexus#2619/);
});

test('an absent source (null count) is skipped in both directions', () => {
  const result = evaluateBudgets(
    { scriptsMjs: 10, rootNpmScripts: null, brokerNpmScripts: null, brokerCoreModules: null },
    { ...BUDGET, brokerCoreModules: 5 },
  );
  assert.equal(result.ok, true, result.failures.join('\n'));
});

test('any count over budget fails with an actionable message', () => {
  const result = evaluateBudgets({ scriptsMjs: 11, rootNpmScripts: 5, brokerNpmScripts: 5 }, BUDGET);
  assert.equal(result.ok, false);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0], /scripts\/\*\.mjs: 11 exceeds budget 10/);
  assert.match(result.failures[0], /a2a-nexus#882/);
});

test('multiple overages are all reported', () => {
  const result = evaluateBudgets({ scriptsMjs: 99, rootNpmScripts: 99, brokerNpmScripts: 99 }, BUDGET);
  assert.equal(result.failures.length, 3);
});

test('countTopLevelMjs counts top-level .mjs and ignores subdirs and other extensions', () => {
  const dir = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'budget-')));
  fs.writeFileSync(path.join(dir, 'a.mjs'), '');
  fs.writeFileSync(path.join(dir, 'b.mjs'), '');
  fs.writeFileSync(path.join(dir, 'c.js'), '');
  fs.mkdirSync(path.join(dir, 'lib'));
  fs.writeFileSync(path.join(dir, 'lib', 'd.mjs'), '');
  assert.equal(countTopLevelMjs(dir), 2);
});

test('the live repo matches its declared budgets exactly', () => {
  const counts = collectCounts(process.cwd());
  for (const key of Object.keys(BUDGETS)) {
    assert.equal(typeof counts[key], 'number', `${key} is counted in the repo checkout`);
  }
  const result = evaluateBudgets(counts, BUDGETS);
  assert.ok(result.ok, `budget mismatch:\n${result.failures.join('\n')}`);
});

test('collectCounts skips the sources a checkout does not contain', () => {
  const root = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'budget-root-')));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.writeFileSync(path.join(root, 'scripts', 'a.mjs'), '');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { check: 'x' } }));
  const counts = collectCounts(root);
  assert.equal(counts.scriptsMjs, 1);
  assert.equal(counts.rootNpmScripts, 1);
  for (const key of ['brokerNpmScripts', 'brokerCoreModules', 'brokerCoreCeremonyModules', 'scriptsLibModules', 'packageScriptModules']) {
    assert.equal(counts[key], null, `${key} is skipped when its source is absent`);
  }
  assert.equal(evaluateBudgets(counts, { ...BUDGETS, scriptsMjs: 1, rootNpmScripts: 1 }).ok, true);
});

// --- broker core module budgets (#1601) ---

const CORE_BUDGET = { brokerCoreModules: 5, brokerCoreCeremonyModules: 2 };

test('a new core module over budget fails and is told to consolidate', () => {
  const result = evaluateBudgets({ brokerCoreModules: 6, brokerCoreCeremonyModules: 2 }, CORE_BUDGET);
  assert.equal(result.ok, false);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0], /broker core modules: 6 exceeds budget 5/);
  assert.match(result.failures[0], /cohesive existing core module/);
});

test('a new ceremony module is told to use the policy document, not a module', () => {
  const result = evaluateBudgets({ brokerCoreModules: 5, brokerCoreCeremonyModules: 3 }, CORE_BUDGET);
  assert.equal(result.ok, false);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0], /broker core ceremony modules: 3 exceeds budget 2/);
  assert.match(result.failures[0], /a2a\.broker\.policy\.v1/);
});

test('isCeremonyModule matches approval-workflow stages', () => {
  for (const name of [
    'terminal-brief-sidecar-activation-approval.ts',
    'terminal-brief-sidecar-executor-invocation-rehearsal.ts',
    'terminal-brief-sidecar-dispatcher-preflight-seal.ts',
    'terminal-brief-sidecar-dry-run-start-approval-request.ts',
    'terminal-brief-approval-receipt-ingestor.ts',
    'terminal-brief-sidecar-preflight-evidence-collector.ts',
    'terminal-brief-sidecar-review-decision-ingestor.ts',
    'terminal-brief-sidecar-dry-run-start-canary-plan.ts',
    'terminal-brief-sidecar-approval-grant-proposal.ts',
  ]) {
    assert.equal(isCeremonyModule(name), true, `expected ceremony match: ${name}`);
  }
});

test('isCeremonyModule judges the filename only, not the domain directory (#2490)', () => {
  assert.equal(isCeremonyModule('policy-approval/orchestration-intelligence-validation-scorer.ts'), false);
  assert.equal(isCeremonyModule('policy-approval\\policy.ts'), false);
  assert.equal(isCeremonyModule('policy-approval/orchestration-intelligence-runtime-approval-request.ts'), true);
});

test('isCeremonyModule leaves genuine lifecycle behaviour alone', () => {
  // These name real broker capability, not a stage of a human approval
  // workflow. Catching them would make the budget unfalsifiable — every
  // lifecycle change would read as ceremony regrowth.
  for (const name of [
    'terminal-brief-closeout-gate.ts',
    'terminal-brief-metadata.ts',
    'terminal-brief-routing.ts',
    'cross-broker-terminal-brief.ts',
    'broker.ts',
    'store.ts',
  ]) {
    assert.equal(isCeremonyModule(name), false, `expected no ceremony match: ${name}`);
  }
});

test('listCoreModules walks subdirectories and excludes tests', () => {
  const dir = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'core-budget-')));
  fs.writeFileSync(path.join(dir, 'broker.ts'), '');
  fs.writeFileSync(path.join(dir, 'broker.test.ts'), '');
  fs.writeFileSync(path.join(dir, 'notes.md'), '');
  fs.mkdirSync(path.join(dir, 'sidecar-default-on'));
  fs.writeFileSync(path.join(dir, 'sidecar-default-on', 'approval-request.ts'), '');
  fs.writeFileSync(path.join(dir, 'sidecar-default-on', 'approval-request.test.ts'), '');

  const modules = listCoreModules(dir).sort();
  assert.deepEqual(modules, ['broker.ts', 'sidecar-default-on/approval-request.ts']);
  assert.equal(modules.filter(isCeremonyModule).length, 1);
});

test('listCoreModules returns empty for a missing directory rather than throwing', () => {
  assert.deepEqual(listCoreModules(path.join(os.tmpdir(), 'definitely-not-here-1601')), []);
});

// --- scripts/lib and packages/*/scripts modules (#2619 item 2) ---

test('listScriptModules counts non-test JS modules recursively', () => {
  const dir = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'lib-budget-')));
  fs.writeFileSync(path.join(dir, 'a.mjs'), '');
  fs.writeFileSync(path.join(dir, 'b.cjs'), '');
  fs.writeFileSync(path.join(dir, 'c.js'), '');
  fs.writeFileSync(path.join(dir, 'a.test.mjs'), '');
  fs.writeFileSync(path.join(dir, 'run.sh'), '');
  fs.writeFileSync(path.join(dir, 'data.json'), '');
  fs.mkdirSync(path.join(dir, 'nested'));
  fs.writeFileSync(path.join(dir, 'nested', 'd.mjs'), '');
  fs.writeFileSync(path.join(dir, 'nested', 'd.test.js'), '');
  assert.deepEqual(listScriptModules(dir).sort(), ['a.mjs', 'b.cjs', 'c.js', 'nested/d.mjs']);
  assert.equal(listScriptModules(path.join(dir, 'missing')), null);
});

test('listPackageScriptModules sums every packages/<name>/scripts directory', () => {
  const root = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-budget-')));
  fs.mkdirSync(path.join(root, 'one', 'scripts', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(root, 'one', 'scripts', 'a.mjs'), '');
  fs.writeFileSync(path.join(root, 'one', 'scripts', 'a.test.mjs'), '');
  fs.writeFileSync(path.join(root, 'one', 'scripts', 'lib', 'b.mjs'), '');
  fs.mkdirSync(path.join(root, 'two', 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'two', 'scripts', 'c.mjs'), '');
  fs.mkdirSync(path.join(root, 'three', 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'three', 'src', 'd.mjs'), '');
  assert.deepEqual(listPackageScriptModules(root).sort(), ['one/scripts/a.mjs', 'one/scripts/lib/b.mjs', 'two/scripts/c.mjs']);
  assert.equal(listPackageScriptModules(path.join(root, 'missing')), null);
});

test('a new scripts/lib or package script module over budget fails', () => {
  const result = evaluateBudgets(
    { scriptsLibModules: 40, packageScriptModules: 167 },
    { scriptsLibModules: 39, packageScriptModules: 166 },
  );
  assert.equal(result.failures.length, 2);
  assert.match(result.failures[0], /scripts\/lib modules: 40 exceeds budget 39/);
  assert.match(result.failures[1], /packages\/\*\/scripts modules: 167 exceeds budget 166/);
});
