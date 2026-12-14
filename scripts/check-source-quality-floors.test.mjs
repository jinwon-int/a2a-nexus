import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import {
  ASYNC_SAFETY_PACKAGES,
  FLOOR_SCHEMA,
  LOWER_FILE_CEILINGS_FLAG,
  classifyFile,
  collectFileLineCounts,
  collectFloatingPromises,
  collectMeasured,
  countLines,
  countUnsafeSuppressions,
  evaluateFileLineCeilings,
  evaluateFloatingPromiseFloor,
  evaluateFloor,
  isLineCeilingScope,
  lowerFileLineCeilings,
  parseAsyncSafetyScope,
} from './check-source-quality-floors.mjs';
import { analyzeProject, isProductionSource } from './lib/async-safety.mjs';
import { PACKAGE_CI_SURFACES } from './run-monorepo-package-ci-parity.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHECKER = path.join(HERE, 'check-source-quality-floors.mjs');

test('classifyFile buckets source vs test/generated/archive/other', () => {
  assert.equal(classifyFile('packages/broker/src/core/policy.ts'), 'source');
  assert.equal(classifyFile('packages/broker/src/core/policy.test.ts'), 'test');
  assert.equal(classifyFile('packages/broker/dist/core/policy.js'), 'generated');
  assert.equal(classifyFile('packages/broker/src/build-info.json'), 'generated');
  assert.equal(classifyFile('docs/history/archive/old.ts'), 'archive');
  assert.equal(classifyFile('scripts/check-source-quality-floors.mjs'), 'other');
  // Non-src .ts is not source (suppressions only enforced in the src bundle).
  assert.equal(classifyFile('packages/broker/tools/gen.ts'), 'other');
});

function asyncSafetyFixture(t, source, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'a2a-async-safety-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, 'src');
  fs.mkdirSync(src);
  fs.writeFileSync(
    path.join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        skipLibCheck: true,
      },
      include: ['src/**/*.ts'],
    }),
  );
  fs.writeFileSync(path.join(src, 'main.ts'), source);
  for (const [relative, contents] of Object.entries(extra)) {
    fs.writeFileSync(path.join(root, relative), contents);
  }
  return {
    packageRoot: root,
    configPath: path.join(root, 'tsconfig.json'),
  };
}

test('async-safety source bucket excludes tests, declarations, and non-source paths', () => {
  const root = '/tmp/example-package';
  assert.equal(isProductionSource(`${root}/src/main.ts`, root), true);
  assert.equal(isProductionSource(`${root}/src/main.mts`, root), true);
  assert.equal(isProductionSource(`${root}/src/main.cts`, root), true);
  assert.equal(isProductionSource(`${root}/src/main.test.ts`, root), false);
  assert.equal(isProductionSource(`${root}/src/types.d.ts`, root), false);
  assert.equal(isProductionSource(`${root}/src/types.d.mts`, root), false);
  assert.equal(isProductionSource(`${root}/scripts/check.ts`, root), false);
});

test('async-safety finds bare Promise calls, conditionals, and logical branches', (t) => {
  const project = asyncSafetyFixture(t, `
    declare function work(): Promise<void>;
    declare const enabled: boolean;
    work();
    enabled ? work() : Promise.resolve();
    enabled && work();
  `);
  const findings = analyzeProject(project);
  assert.equal(findings.length, 3);
  assert.deepEqual(findings.map((finding) => finding.line), [4, 5, 6]);
});

test('async-safety allows awaited, handled, assigned, returned, and explicit-void Promises', (t) => {
  const project = asyncSafetyFixture(t, `
    declare function work(): Promise<void>;
    declare function onError(error: unknown): void;
    async function safe(): Promise<void> {
      await work();
      void work();
      work().catch(onError);
      work().then(undefined, onError);
      const pending = work();
      await pending;
      return work();
    }
    void safe();
  `);
  assert.deepEqual(analyzeProject(project), []);
});

test('async-safety does not accept missing rejection handlers or finally as handled', (t) => {
  const project = asyncSafetyFixture(t, `
    declare function work(): Promise<void>;
    work().catch(undefined);
    work().then(() => {});
    work().catch(() => {}).finally(() => {});
  `);
  assert.equal(analyzeProject(project).length, 3);
});

test('async-safety fails closed when a TypeScript config cannot be read', () => {
  assert.throws(
    () => analyzeProject({ configPath: '/definitely/missing/tsconfig.json' }),
    /cannot read TypeScript config/,
  );
});

test('async-safety rejects source symlinks that resolve outside the package', (t) => {
  const project = asyncSafetyFixture(t, 'export const safe = true;\n');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'a2a-async-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'outside.ts'), 'Promise.resolve();\n');
  fs.symlinkSync(path.join(outside, 'outside.ts'), path.join(project.packageRoot, 'src', 'linked.ts'));
  assert.throws(
    () => analyzeProject(project),
    /source symlink resolves outside the package/,
  );
});

test('countUnsafeSuppressions counts @ts-ignore / @ts-nocheck / eslint-disable', () => {
  const text = [
    'const a = 1;',
    '// @ts-ignore because reasons',
    '/* @ts-nocheck */',
    'foo(); // eslint-disable-line no-console',
    '/* eslint-disable */',
    'bar();',
  ].join('\n');
  assert.equal(countUnsafeSuppressions(text), 4);
});

test('countUnsafeSuppressions flags bare @ts-expect-error but allows explained ones', () => {
  assert.equal(countUnsafeSuppressions('// @ts-expect-error'), 1);
  assert.equal(countUnsafeSuppressions('// @ts-expect-error   '), 1);
  assert.equal(countUnsafeSuppressions('// @ts-expect-error: '), 1);
  // Explained forms are the SAFE alternative and must not count.
  assert.equal(countUnsafeSuppressions('// @ts-expect-error upstream types are wrong'), 0);
  assert.equal(countUnsafeSuppressions('// @ts-expect-error: legacy API shape'), 0);
  assert.equal(countUnsafeSuppressions('/* @ts-expect-error */\nconst value: string = 1;'), 1);
});

test('countUnsafeSuppressions ignores directive-like text outside actual comments', () => {
  const text = [
    'const a = "// @ts-ignore";',
    'const b = `/* @ts-nocheck */`;',
    'const c = "// @ts-expect-error";',
  ].join('\n');
  assert.equal(countUnsafeSuppressions(text), 0);
});

function diagnosticCodes(text) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'a2a-source-floor-ts-'));
  const file = path.join(root, 'probe.ts');
  fs.writeFileSync(file, text);
  try {
    const program = ts.createProgram([file], {
      noEmit: true,
      strict: true,
      skipLibCheck: true,
      target: ts.ScriptTarget.ES2022,
    });
    return ts.getPreEmitDiagnostics(program).map((diagnostic) => diagnostic.code);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('scanner covers every TypeScript physical line terminator recognized by the compiler', () => {
  for (const terminator of ['\r', '\n', '\r\n', '\u2028', '\u2029']) {
    const suppressed = `// @ts-expect-error${terminator}const value: string = 1;`;
    const unsuppressed = `// ordinary comment${terminator}const value: string = 1;`;
    assert.equal(diagnosticCodes(suppressed).includes(2322), false, `directive should suppress across ${JSON.stringify(terminator)}`);
    assert.equal(diagnosticCodes(unsuppressed).includes(2322), true, `control should fail across ${JSON.stringify(terminator)}`);
    assert.equal(countUnsafeSuppressions(suppressed), 1, `scanner should count across ${JSON.stringify(terminator)}`);
  }
});

const MANIFEST_AT_ZERO = {
  $schema: FLOOR_SCHEMA,
  floors: {
    unsafeSuppressions: { max: 0 },
    floatingPromises: { max: 0, packages: [...ASYNC_SAFETY_PACKAGES] },
  },
};

test('evaluateFloor passes when measured equals the floor', () => {
  assert.deepEqual(evaluateFloor(0, MANIFEST_AT_ZERO), { ok: true, failures: [] });
  assert.deepEqual(evaluateFloor(3, { $schema: FLOOR_SCHEMA, floors: { unsafeSuppressions: { max: 3 } } }), {
    ok: true,
    failures: [],
  });
});

test('evaluateFloor fails closed when measured exceeds the floor', () => {
  const result = evaluateFloor(1, MANIFEST_AT_ZERO);
  assert.equal(result.ok, false);
  assert.match(result.failures[0], /exceeds floor 0/);
});

test('evaluateFloor demands a ratchet-down when measured drops below the floor', () => {
  const result = evaluateFloor(1, { $schema: FLOOR_SCHEMA, floors: { unsafeSuppressions: { max: 3 } } });
  assert.equal(result.ok, false);
  assert.match(result.failures[0], /Ratchet the floor down/);
});

test('evaluateFloor fails closed on a malformed or wrong-schema manifest', () => {
  assert.equal(evaluateFloor(0, null).ok, false);
  assert.equal(evaluateFloor(0, {}).ok, false);
  assert.equal(evaluateFloor(0, { $schema: 'wrong', floors: { unsafeSuppressions: { max: 0 } } }).ok, false);
  assert.equal(evaluateFloor(0, { $schema: FLOOR_SCHEMA, floors: {} }).ok, false);
  assert.equal(
    evaluateFloor(0, { $schema: FLOOR_SCHEMA, floors: { unsafeSuppressions: { max: -1 } } }).ok,
    false,
  );
});

test('floating-Promise floor passes only at the exact measured zero ratchet', () => {
  assert.deepEqual(evaluateFloatingPromiseFloor(0, MANIFEST_AT_ZERO), {
    ok: true,
    failures: [],
  });
  assert.match(
    evaluateFloatingPromiseFloor(1, MANIFEST_AT_ZERO).failures[0],
    /exceeds floor 0/,
  );
  const stale = {
    ...MANIFEST_AT_ZERO,
    floors: {
      ...MANIFEST_AT_ZERO.floors,
      floatingPromises: {
        max: 1,
        packages: [...ASYNC_SAFETY_PACKAGES],
      },
    },
  };
  assert.match(evaluateFloatingPromiseFloor(0, stale).failures[0], /Ratchet/);
});

test('floating-Promise floor fails closed on package-scope drift', () => {
  const drifted = {
    ...MANIFEST_AT_ZERO,
    floors: {
      ...MANIFEST_AT_ZERO.floors,
      floatingPromises: { max: 0, packages: ['packages/broker'] },
    },
  };
  assert.match(
    evaluateFloatingPromiseFloor(0, drifted).failures[0],
    /packages must equal/,
  );
});

test('async-safety scope accepts the full gate or one canonical package only', () => {
  assert.deepEqual(parseAsyncSafetyScope([]), [...ASYNC_SAFETY_PACKAGES]);
  assert.deepEqual(
    parseAsyncSafetyScope(['--package', 'packages/broker']),
    ['packages/broker'],
  );
  assert.throws(
    () => parseAsyncSafetyScope(['--package', 'packages/unknown']),
    /usage:/,
  );
  assert.throws(() => parseAsyncSafetyScope(['--all']), /usage:/);
});

test('live production packages stay at the zero floating-Promise floor (opt-in)', { skip: process.env.A2A_SOURCE_FLOOR_LIVE === '1' ? false : 'full-workspace TypeScript analysis duplicates the release-gate source-quality-floors entry; set A2A_SOURCE_FLOOR_LIVE=1 to run it locally (#2085)' }, () => {
  assert.deepEqual(collectFloatingPromises(process.cwd()), []);
});

function runGit(root, args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

// Minimal workspace the CLI can run against: a tsconfig and one safe module per
// async-safety package, plus the floor manifest. Callers add their own files
// before `git add` makes them tracked.
function writeFloorFixtureWorkspace(root, floors) {
  fs.mkdirSync(path.join(root, 'docs/ops'), { recursive: true });
  for (const packageRel of ASYNC_SAFETY_PACKAGES) {
    const packageRoot = path.join(root, packageRel);
    const packageSource = path.join(packageRoot, 'src');
    fs.mkdirSync(packageSource, { recursive: true });
    fs.writeFileSync(
      path.join(packageRoot, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          skipLibCheck: true,
        },
        include: ['src/**/*.ts'],
      }),
    );
    const probe = path.join(packageSource, 'async-safety-probe.ts');
    if (!fs.existsSync(probe)) fs.writeFileSync(probe, 'export const safe = true;\n');
  }
  fs.writeFileSync(
    path.join(root, 'docs/ops/source-quality-floors.json'),
    JSON.stringify({ $schema: FLOOR_SCHEMA, floors }, null, 2),
  );
}

const EMPTY_LINE_CEILINGS = Object.freeze({ newFileMax: 1500, ceilings: {} });

test('tracked src/tmp and symlinked source are counted and a matching nonzero floor passes the CLI', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'a2a-source-floor-e2e-'));
  try {
    const sourceDir = path.join(root, 'packages/docker-runner/src');
    fs.mkdirSync(path.join(sourceDir, 'tmp'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'tmp/probe.ts'), '// @ts-ignore\nconst first: string = 1;\n');
    fs.writeFileSync(path.join(sourceDir, 'hermes-symlink-target.txt'), '// @ts-ignore\nconst second: string = 2;\n');
    fs.symlinkSync('hermes-symlink-target.txt', path.join(sourceDir, 'hermes-symlink-probe.ts'));
    writeFloorFixtureWorkspace(root, {
      unsafeSuppressions: { max: 2 },
      floatingPromises: { max: 0, packages: [...ASYNC_SAFETY_PACKAGES] },
      fileLineCeilings: EMPTY_LINE_CEILINGS,
    });
    runGit(root, ['init', '-q']);
    runGit(root, ['add', '.']);

    const measured = collectMeasured(root);
    assert.equal(measured.measured, 2);
    assert.deepEqual(measured.offenders.map((entry) => entry.file), [
      'packages/docker-runner/src/hermes-symlink-probe.ts',
      'packages/docker-runner/src/tmp/probe.ts',
    ]);

    const cli = spawnSync(process.execPath, [CHECKER], { cwd: root, encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr || cli.stdout);
    assert.match(cli.stdout, /unsafe-suppressions=2\/2/);
    assert.match(cli.stdout, /hermes-symlink-probe\.ts: 1 unsafe suppression/);
    assert.match(cli.stdout, /source quality floor ok/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('no package CI parity route re-runs the workspace floor analysis (#2085)', () => {
  // The full-scope floor analysis runs exactly once per CI run (the always-on
  // check job via the release-gate `source-quality-floors` entry). Package
  // parity routes must not duplicate it with a --package-scoped re-run.
  for (const [surface, config] of Object.entries(PACKAGE_CI_SURFACES)) {
    const duplicates = config.commands.filter(
      ([command, args]) =>
        command === 'npm' &&
        args.includes('check:source-quality-floors'),
    );
    assert.deepEqual(
      duplicates,
      [],
      `${surface}: package CI parity must not duplicate the workspace floor analysis`,
    );
  }
});

// --- File line-ceiling floor (#2619) -----------------------------------------

function lineFloorManifest(newFileMax, ceilings) {
  return { $schema: FLOOR_SCHEMA, floors: { fileLineCeilings: { newFileMax, ceilings } } };
}

test('line-ceiling scope covers production code under src, package scripts and scripts/', () => {
  assert.equal(isLineCeilingScope('packages/broker/src/core/broker.ts'), true);
  assert.equal(isLineCeilingScope('packages/broker/src/retrieval/web-retrieval-contract.mjs'), true);
  assert.equal(isLineCeilingScope('packages/broker/scripts/a2a-task-handler.mjs'), true);
  assert.equal(isLineCeilingScope('packages/broker/scripts/lib/source-carriers.mjs'), true);
  assert.equal(isLineCeilingScope('scripts/release-gate.mjs'), true);
  assert.equal(isLineCeilingScope('scripts/lib/doc-check.mjs'), true);
  assert.equal(isLineCeilingScope('packages\\broker\\src\\core\\broker.ts'), true);
  assert.equal(isLineCeilingScope('.\\scripts\\release-gate.mjs'), true);
  // Tests, declarations, generated output, archives and non-code stay out.
  assert.equal(isLineCeilingScope('packages/broker/src/core/broker.test.ts'), false);
  assert.equal(isLineCeilingScope('packages/broker/scripts/a2a-task-handler.test.mjs'), false);
  assert.equal(isLineCeilingScope('packages/broker/src/test/helpers.ts'), false);
  assert.equal(isLineCeilingScope('packages/broker/src/types.d.ts'), false);
  assert.equal(isLineCeilingScope('packages/broker/dist/server.js'), false);
  assert.equal(isLineCeilingScope('scripts/archive/old-check.mjs'), false);
  assert.equal(isLineCeilingScope('scripts/release-gate-manifest.json'), false);
  assert.equal(isLineCeilingScope('docs/examples/demo.mjs'), false);
  assert.equal(isLineCeilingScope('packages/broker/fixtures/terminal-brief/case.mjs'), false);
});

test('countLines matches wc -l, counts an unterminated last line, and treats CRLF and lone CR as one break', () => {
  assert.equal(countLines(''), 0);
  assert.equal(countLines('a\n'), 1);
  assert.equal(countLines('a\nb\n'), 2);
  assert.equal(countLines('a\nb'), 2);
  assert.equal(countLines('\n\n'), 2);
  assert.equal(countLines('a\r\nb\r\n'), 2);
  assert.equal(countLines('a\rb\rc'), 3);
  assert.equal(countLines('a\rb\r'), 2);
});

test('line ceilings pass at or below the ceiling and only note the headroom', () => {
  const manifest = lineFloorManifest(10, { 'scripts/big.mjs': 20 });
  assert.deepEqual(
    evaluateFileLineCeilings([{ file: 'scripts/big.mjs', lines: 20 }, { file: 'scripts/small.mjs', lines: 10 }], manifest),
    { ok: true, failures: [], notes: [] },
  );
  const shrunk = evaluateFileLineCeilings([{ file: 'scripts/big.mjs', lines: 15 }], manifest);
  assert.equal(shrunk.ok, true);
  assert.deepEqual(shrunk.notes, ['scripts/big.mjs: 15/20 lines, 5 below its ceiling']);
});

test('line ceilings fail when a pinned file grows or a new file passes newFileMax', () => {
  const manifest = lineFloorManifest(10, { 'scripts/big.mjs': 20 });
  const grown = evaluateFileLineCeilings([{ file: 'scripts/big.mjs', lines: 21 }], manifest);
  assert.equal(grown.ok, false);
  assert.match(grown.failures[0], /scripts\/big\.mjs: 21 lines exceeds its ceiling 20 \(\+1\)/);
  const added = evaluateFileLineCeilings(
    [{ file: 'scripts/big.mjs', lines: 20 }, { file: 'scripts/new.mjs', lines: 11 }],
    manifest,
  );
  assert.equal(added.ok, false);
  assert.match(added.failures[0], /scripts\/new\.mjs: 11 lines exceeds newFileMax 10/);
});

test('line ceilings fail on stale entries: missing file, or file now within newFileMax', () => {
  const manifest = lineFloorManifest(10, { 'scripts/gone.mjs': 30, 'scripts/split.mjs': 40 });
  const result = evaluateFileLineCeilings([{ file: 'scripts/split.mjs', lines: 9 }], manifest);
  assert.equal(result.ok, false);
  assert.equal(result.failures.length, 2);
  assert.match(result.failures.join('\n'), /scripts\/split\.mjs: 9 lines is within newFileMax 10; drop its ceiling entry/);
  assert.match(result.failures.join('\n'), /scripts\/gone\.mjs: ceiling entry names a file that is not tracked in scope/);
});

test('line ceilings fail closed on a malformed floor', () => {
  const counts = [{ file: 'scripts/a.mjs', lines: 1 }];
  assert.equal(evaluateFileLineCeilings(counts, null).ok, false);
  assert.equal(evaluateFileLineCeilings(counts, { floors: {} }).ok, false);
  assert.equal(evaluateFileLineCeilings(counts, lineFloorManifest(0, {})).ok, false);
  assert.equal(evaluateFileLineCeilings(counts, lineFloorManifest(10, [])).ok, false);
  const notInteger = evaluateFileLineCeilings([{ file: 'scripts/b.mjs', lines: 12 }], lineFloorManifest(10, { 'scripts/b.mjs': '12' }));
  assert.equal(notInteger.ok, false);
  assert.match(notInteger.failures[0], /ceiling must be an integer above newFileMax 10/);
  const atMax = evaluateFileLineCeilings([{ file: 'scripts/b.mjs', lines: 10 }], lineFloorManifest(10, { 'scripts/b.mjs': 10 }));
  assert.equal(atMax.ok, false);
});

test('lowering ceilings only lowers or drops entries and never adds or raises one', () => {
  const manifest = lineFloorManifest(10, {
    'scripts/z-shrunk.mjs': 50,
    'scripts/a-grown.mjs': 20,
    'scripts/gone.mjs': 30,
    'scripts/split.mjs': 40,
  });
  const counts = [
    { file: 'scripts/a-grown.mjs', lines: 25 },
    { file: 'scripts/new-big.mjs', lines: 99 },
    { file: 'scripts/split.mjs', lines: 8 },
    { file: 'scripts/z-shrunk.mjs', lines: 31 },
  ];
  const { ceilings, changes } = lowerFileLineCeilings(counts, manifest);
  assert.deepEqual(ceilings, { 'scripts/a-grown.mjs': 20, 'scripts/z-shrunk.mjs': 31 });
  assert.deepEqual(Object.keys(ceilings), ['scripts/a-grown.mjs', 'scripts/z-shrunk.mjs']);
  assert.deepEqual(changes, [
    'scripts/gone.mjs: dropped (not tracked in scope)',
    'scripts/split.mjs: dropped (8 lines is within newFileMax 10)',
    'scripts/z-shrunk.mjs: 50 -> 31',
  ]);
  // The grown and the new big file still fail after lowering: lowering is not a bypass.
  const after = evaluateFileLineCeilings(counts, lineFloorManifest(10, ceilings));
  assert.equal(after.ok, false);
  assert.match(after.failures.join('\n'), /a-grown\.mjs: 25 lines exceeds its ceiling 20/);
  assert.match(after.failures.join('\n'), /new-big\.mjs: 99 lines exceeds newFileMax 10/);
  assert.throws(() => lowerFileLineCeilings(counts, { floors: {} }), /fileLineCeilings/);
});

test('the CLI enforces line ceilings and --lower-file-ceilings ratchets the manifest down', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'a2a-line-ceiling-e2e-'));
  try {
    const big = 'packages/broker/scripts/big-handler.mjs';
    fs.mkdirSync(path.join(root, 'packages/broker/scripts'), { recursive: true });
    fs.writeFileSync(path.join(root, big), 'export const a = 1;\n'.repeat(12));
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(root, 'scripts/small.mjs'), 'export const b = 2;\n');
    fs.writeFileSync(path.join(root, 'scripts/untracked-huge.mjs'), 'x\n'.repeat(99));
    writeFloorFixtureWorkspace(root, {
      unsafeSuppressions: { max: 0 },
      floatingPromises: { max: 0, packages: [...ASYNC_SAFETY_PACKAGES] },
      fileLineCeilings: { newFileMax: 10, measuredAt: '2000-01-01', ceilings: { [big]: 15 } },
    });
    runGit(root, ['init', '-q']);
    runGit(root, ['add', '.']);
    runGit(root, ['rm', '-q', '--cached', 'scripts/untracked-huge.mjs']);

    assert.deepEqual(
      collectFileLineCounts(root).filter(({ file }) => file.endsWith('.mjs')),
      [
        { file: big, lines: 12 },
        { file: 'scripts/small.mjs', lines: 1 },
      ],
    );

    const pass = spawnSync(process.execPath, [CHECKER], { cwd: root, encoding: 'utf8' });
    assert.equal(pass.status, 0, pass.stderr || pass.stdout);
    assert.match(pass.stdout, /file-line-ceilings newFileMax=10 pinned=1/);
    assert.match(pass.stdout, /big-handler\.mjs: 12\/15 lines, 3 below its ceiling/);

    const lowered = spawnSync(process.execPath, [CHECKER, LOWER_FILE_CEILINGS_FLAG], { cwd: root, encoding: 'utf8' });
    assert.equal(lowered.status, 0, lowered.stderr || lowered.stdout);
    assert.match(lowered.stdout, /file line ceilings lowered: 1 change/);
    const written = JSON.parse(fs.readFileSync(path.join(root, 'docs/ops/source-quality-floors.json'), 'utf8'));
    assert.deepEqual(written.floors.fileLineCeilings.ceilings, { [big]: 12 });
    assert.equal(written.floors.unsafeSuppressions.max, 0);
    assert.match(written.floors.fileLineCeilings.measuredAt, /^\d{4}-\d{2}-\d{2}$/);
    assert.notEqual(written.floors.fileLineCeilings.measuredAt, '2000-01-01');

    // A second lowering finds nothing to change and leaves the file, measuredAt included, untouched.
    const before = fs.readFileSync(path.join(root, 'docs/ops/source-quality-floors.json'), 'utf8');
    const again = spawnSync(process.execPath, [CHECKER, LOWER_FILE_CEILINGS_FLAG], { cwd: root, encoding: 'utf8' });
    assert.equal(again.status, 0, again.stderr || again.stdout);
    assert.match(again.stdout, /file line ceilings lowered: 0 change/);
    assert.equal(fs.readFileSync(path.join(root, 'docs/ops/source-quality-floors.json'), 'utf8'), before);

    fs.appendFileSync(path.join(root, big), 'export const grown = 3;\n');
    const grown = spawnSync(process.execPath, [CHECKER], { cwd: root, encoding: 'utf8' });
    assert.equal(grown.status, 1);
    assert.match(grown.stderr, /big-handler\.mjs: 13 lines exceeds its ceiling 12 \(\+1\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('--lower-file-ceilings writes nothing when line counting fails or the arguments are invalid (#2619 review)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'a2a-line-ceiling-nowrite-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'a2a-line-ceiling-outside-'));
  try {
    const big = 'scripts/big.mjs';
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(root, big), 'export const a = 1;\n'.repeat(12));
    writeFloorFixtureWorkspace(root, {
      unsafeSuppressions: { max: 0 },
      floatingPromises: { max: 0, packages: [...ASYNC_SAFETY_PACKAGES] },
      fileLineCeilings: { newFileMax: 10, measuredAt: '2000-01-01', ceilings: { [big]: 15 } },
    });
    runGit(root, ['init', '-q']);
    runGit(root, ['add', '.']);
    const manifestPath = path.join(root, 'docs/ops/source-quality-floors.json');
    const original = fs.readFileSync(manifestPath, 'utf8');

    // Invalid arguments: the usage error comes before any write.
    const badArgs = spawnSync(process.execPath, [CHECKER, '--package', 'packages/unknown', LOWER_FILE_CEILINGS_FLAG], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(badArgs.status, 1);
    assert.match(badArgs.stderr, /--lower-file-ceilings wrote nothing/);
    assert.equal(fs.readFileSync(manifestPath, 'utf8'), original);

    // Counting fails on a tracked symlink that leaves the repository; the
    // manifest keeps every ceiling instead of being rewritten with none.
    fs.writeFileSync(path.join(outside, 'escape.mjs'), 'export const e = 1;\n');
    fs.symlinkSync(path.join(outside, 'escape.mjs'), path.join(root, 'scripts/escape.mjs'));
    runGit(root, ['add', 'scripts/escape.mjs']);
    assert.throws(() => collectFileLineCounts(root), /tracked code symlink resolves outside the repository/);
    const failed = spawnSync(process.execPath, [CHECKER, LOWER_FILE_CEILINGS_FLAG], { cwd: root, encoding: 'utf8' });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /file line counting failed closed/);
    assert.match(failed.stderr, /--lower-file-ceilings wrote nothing/);
    assert.doesNotMatch(failed.stderr, /ceiling entry names a file that is not tracked/);
    assert.equal(fs.readFileSync(manifestPath, 'utf8'), original);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
