// worker-artifact-pack.mjs 시험 (#2227 제안 1).
//
// packer는 저장소 쪽 도구라 실제 저장소 레이아웃(package.json workspaces +
// packages/broker/scripts + packages/attestation)을 기준으로 동작한다. 시험은
// 같은 모양의 가짜 저장소를 tmpdir에 만들고 A2A_PACK_REPO_ROOT로 가리켜
// 실행한다 — 실제 저장소를 건드리지 않는다.
//
// 핵심 계약: payload의 import 그래프가 요구하는 워크스페이스 패키지는
// node_modules/<name>(package.json + dist)으로 반드시 함께 포장된다. #2227의
// "파일 복사 artifact에 워크스페이스 패키지가 없어 기동 실패"를 구조적으로
// 막는 것이 이 도구의 존재 이유다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ARTIFACT_REPO_ONLY_IMPORTS, checkArtifactPayloadImports, listArtifactPayloadFiles } from './lib/handler-compat-files.mjs';

const testDir = dirname(fileURLToPath(import.meta.url));
const packerPath = join(testDir, 'worker-artifact-pack.mjs');
const listedImports = ARTIFACT_REPO_ONLY_IMPORTS.map(({ file, specifier }) => `${file} → ${specifier}`).sort();
// 고정 입력의 dist import는 보간으로 만든다: scripts/check-dist-import-resolution.mjs가
// 이 시험 파일의 리터럴 import 지정자도 실제 import로 검사하기 때문이다.
const DIST = 'dist';

const HANDLER_SOURCE = [
  "import { resolveWorkerModelInputs } from './worker-model-policy.mjs';",
  "import { retrievalSnapshotToSourceCarrier } from 'a2a-attestation';",
  'export const BUILD_INFO = { name: "a2a-task-handler", version: "0.3.0" };',
  'export function handle() { return resolveWorkerModelInputs().model + retrievalSnapshotToSourceCarrier(""); }',
  '',
].join('\n');

const WORKER_MODEL_POLICY_SOURCE = 'export function resolveWorkerModelInputs() { return { model: "x" }; }\n';

const ATTESTATION_INDEX_SOURCE = [
  "import { coreHash } from 'a2a-attestation-core';",
  'export function retrievalSnapshotToSourceCarrier(value) { return coreHash(String(value)); }',
  '',
].join('\n');

function makeFakeRepo() {
  const repo = mkdtempSync(join(tmpdir(), 'artifact-pack-repo-'));
  const scripts = join(repo, 'packages', 'broker', 'scripts');
  const lib = join(scripts, 'lib');
  mkdirSync(lib, { recursive: true });
  mkdirSync(join(scripts, 'handlers'), { recursive: true }); // 실수로 생긴 중첩 디렉터리도 payload로 흡수되면 안 된다
  mkdirSync(join(scripts, 'handlers', 'lib'), { recursive: true });

  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'fake-monorepo', workspaces: ['packages/*'] }));
  writeFileSync(join(scripts, 'a2a-task-handler.mjs'), HANDLER_SOURCE);
  writeFileSync(join(scripts, 'worker-model-policy.mjs'), WORKER_MODEL_POLICY_SOURCE);
  writeFileSync(join(scripts, 'worker-artifact-rollout-guard.mjs'), '// guard ships with the payload\n');
  writeFileSync(join(scripts, 'worker-artifact-pack.test.mjs'), 'import test from "node:test";\n'); // 제외 대상
  writeFileSync(join(lib, 'source-carriers.mjs'), 'export const stats = () => 0;\n');
  // 저장소 전용 import 예외 목록(#2653)의 파일 — 목록의 항목이 가리키는 import가
  // 고정 입력에 없으면 그 항목이 낡은 것으로 판정돼 packer가 실패한다.
  const listedByFile = new Map();
  for (const { file, specifier } of ARTIFACT_REPO_ONLY_IMPORTS) {
    listedByFile.set(file, [...(listedByFile.get(file) ?? []), `import '${specifier}';`]);
  }
  for (const [file, lines] of listedByFile) {
    mkdirSync(dirname(join(scripts, file)), { recursive: true });
    writeFileSync(join(scripts, file), `${lines.join('\n')}\n`);
  }

  // workspace package 1: a2a-attestation (dist가 트랜지티브 워크스페이스 임포트를 가짐)
  const attestation = join(repo, 'packages', 'attestation');
  mkdirSync(join(attestation, 'dist'), { recursive: true });
  writeFileSync(join(attestation, 'package.json'), JSON.stringify({
    name: 'a2a-attestation', version: '0.1.0', type: 'module', exports: { '.': './dist/index.js' },
  }));
  writeFileSync(join(attestation, 'dist', 'index.js'), ATTESTATION_INDEX_SOURCE);

  // workspace package 2: a2a-attestation-core (트랜지티브로 포장돼야 한다)
  const core = join(repo, 'packages', 'attestation-core');
  mkdirSync(join(core, 'dist'), { recursive: true });
  writeFileSync(join(core, 'package.json'), JSON.stringify({
    name: 'a2a-attestation-core', version: '0.1.0', type: 'module', exports: { '.': './dist/index.js' },
  }));
  writeFileSync(join(core, 'dist', 'index.js'), 'export function coreHash(value) { return value; }\n');

  // 워커 데몬 빌드 산출물(dist/worker.js + 상대 임포트) — packer가 클로저로 포장한다
  const brokerDist = join(repo, 'packages', 'broker', 'dist');
  mkdirSync(join(brokerDist, 'workers'), { recursive: true });
  writeFileSync(join(brokerDist, 'worker.js'), [
    "import { bootWorker } from './workers/boot.js';",
    "import { coreHash } from 'a2a-attestation-core';",
    'export const ready = bootWorker() && coreHash(\"w\");',
    '',
  ].join('\n'));
  writeFileSync(join(brokerDist, 'workers', 'boot.js'), [
    "import { stringSchema } from 'zod-shim';",
    'export function bootWorker() { return !!stringSchema; }',
    '',
  ].join('\n'));
  // provenance — import 그래프와 무관하게 항상 포장돼야 한다 (#2423)
  writeFileSync(join(brokerDist, 'build-info.json'), JSON.stringify({
    revision: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    version: '0.1.0',
  }));

  // 저장소 루트 node_modules의 실제 npm 패키지 — 워커 클로저가 요구하면 벤도링된다
  const zod = join(repo, 'node_modules', 'zod-shim');
  mkdirSync(zod, { recursive: true });
  writeFileSync(join(zod, 'package.json'), JSON.stringify({ name: 'zod-shim', version: '1.0.0', type: 'module', main: 'index.js' }));
  writeFileSync(join(zod, 'index.js'), 'export const stringSchema = () => true;\n');

  return { repo, scripts };
}

function runPacker(repo, args = []) {
  return spawnSync(process.execPath, [packerPath, '--out', join(repo, 'artifact'), ...args], {
    env: { ...process.env, A2A_PACK_REPO_ROOT: repo },
    encoding: 'utf8',
  });
}

test('packer ships payload, handlers mirror, and the transitive workspace package graph (#2227)', () => {
  const { repo } = makeFakeRepo();
  try {
    const result = runPacker(repo);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.ok, true);
    assert.deepEqual(summary.packedWorkspaces, ['a2a-attestation', 'a2a-attestation-core']);

    const artifact = join(repo, 'artifact');
    // payload: 핸들러·정책·가드·lib — .test.mjs와 packer 자신은 제외
    assert.equal(existsSync(join(artifact, 'scripts', 'a2a-task-handler.mjs')), true);
    assert.equal(existsSync(join(artifact, 'scripts', 'lib', 'source-carriers.mjs')), true);
    assert.equal(existsSync(join(artifact, 'scripts', 'worker-artifact-rollout-guard.mjs')), true);
    assert.equal(existsSync(join(artifact, 'scripts', 'worker-artifact-pack.test.mjs')), false);
    assert.equal(existsSync(join(artifact, 'scripts', 'worker-artifact-pack.mjs')), false);
    // handlers 미러는 바이트 동일
    assert.equal(
      readFileSync(join(artifact, 'handlers', 'a2a-task-handler.mjs'), 'utf8'),
      readFileSync(join(artifact, 'scripts', 'a2a-task-handler.mjs'), 'utf8'),
    );
    // 워크스페이스 패키지: package.json + dist 전체
    assert.equal(existsSync(join(artifact, 'node_modules', 'a2a-attestation', 'package.json')), true);
    assert.equal(existsSync(join(artifact, 'node_modules', 'a2a-attestation', 'dist', 'index.js')), true);
    // 트랜지티브 워크스페이스 임포트도 포장
    assert.equal(existsSync(join(artifact, 'node_modules', 'a2a-attestation-core', 'dist', 'index.js')), true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('packer reports payload-level unknown externals without vendoring them (#2227)', () => {
  const { repo } = makeFakeRepo();
  try {
    const lib = join(repo, 'packages', 'broker', 'scripts', 'lib');
    writeFileSync(join(lib, 'source-carriers.mjs'), 'import { x } from "left-pad";\nexport const stats = () => x;\n');
    const result = runPacker(repo);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const summary = JSON.parse(result.stdout);
    // payload의 미지 의존성은 리포트만 한다(임의 포장 금지) — 워커 클로저가 요구하는
    // zod-shim은 벤도링되지만 payload의 left-pad는 대상이 아니다.
    assert.equal(summary.externalDeps.some((d) => d.endsWith('→ left-pad')), true);
    assert.equal(existsSync(join(repo, 'artifact', 'node_modules', 'left-pad')), false);
    assert.equal(existsSync(join(repo, 'artifact', 'node_modules', 'zod-shim')), true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('packer fails closed when a needed workspace package has no build output (#2227)', () => {
  const { repo } = makeFakeRepo();
  try {
    rmSync(join(repo, 'packages', 'attestation', 'dist'), { recursive: true, force: true });
    const result = runPacker(repo);
    assert.equal(result.status, 1);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.ok, false);
    assert.match(summary.error, /no build output/);
    assert.match(summary.hint, /npm run build -w a2a-attestation/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('--check plans without writing (#2227)', () => {
  const { repo } = makeFakeRepo();
  try {
    const result = runPacker(repo, ['--check']);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.checkOnly, true);
    assert.deepEqual(summary.packedWorkspaces, ['a2a-attestation', 'a2a-attestation-core']);
    assert.equal(existsSync(join(repo, 'artifact')), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('packer ships the worker daemon closure and vendors its npm deps (#2227 확장)', () => {
  const { repo } = makeFakeRepo();
  try {
    const result = runPacker(repo);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.workerDaemon, true);
    const artifact = join(repo, 'artifact');
    // 워커 엔트리 + 상대 임포트 클로저
    assert.equal(existsSync(join(artifact, 'dist', 'worker.js')), true);
    assert.equal(existsSync(join(artifact, 'dist', 'workers', 'boot.js')), true);
    // 클로저의 npm 의존성은 저장소 node_modules에서 벤도링
    assert.deepEqual(summary.vendoredNpmDeps, ['zod-shim']);
    assert.equal(existsSync(join(artifact, 'node_modules', 'zod-shim', 'package.json')), true);
    assert.equal(existsSync(join(artifact, 'node_modules', 'zod-shim', 'index.js')), true);
    // 워크스페이스 패키지와 병존
    assert.equal(existsSync(join(artifact, 'node_modules', 'a2a-attestation', 'dist', 'index.js')), true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('packer always ships dist/build-info.json even when nothing imports it (#2423)', () => {
  const { repo } = makeFakeRepo();
  try {
    const result = runPacker(repo);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.ok, true);
    assert.deepEqual(summary.buildInfo, {
      revision: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      path: 'dist/build-info.json',
    });
    const artifactInfo = join(repo, 'artifact', 'dist', 'build-info.json');
    assert.equal(existsSync(artifactInfo), true);
    assert.equal(
      JSON.parse(readFileSync(artifactInfo, 'utf8')).revision,
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('packer fails closed when dist/build-info.json is missing (#2423)', () => {
  const { repo } = makeFakeRepo();
  try {
    rmSync(join(repo, 'packages', 'broker', 'dist', 'build-info.json'), { force: true });
    const result = runPacker(repo);
    assert.equal(result.status, 1);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.ok, false);
    assert.match(summary.error, /build-info\.json is missing/);
    assert.match(summary.hint, /generate-build-info|#2423/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('packer fails before writing when a packed file imports outside the artifact, in --check too (#2653)', () => {
  const { repo, scripts } = makeFakeRepo();
  try {
    writeFileSync(join(scripts, 'repo-tool.mjs'), "import { x } from '../../../scripts/x.mjs';\nexport const y = x;\n");
    // lib/에서 ../dist/는 scripts/dist/로 풀린다 — dist/ 트리가 아니다
    writeFileSync(join(scripts, 'lib', 'source-carriers.mjs'), `import { d } from '../${DIST}/d.js';\nexport const stats = () => d;\n`);
    for (const args of [[], ['--check']]) {
      const result = runPacker(repo, args);
      assert.equal(result.status, 1, result.stderr || result.stdout);
      const summary = JSON.parse(result.stdout);
      assert.equal(summary.ok, false);
      assert.match(summary.error, /do not resolve inside the artifact/);
      assert.match(summary.error, /repo-tool\.mjs → \.\.\/\.\.\/\.\.\/scripts\/x\.mjs/);
      assert.match(summary.error, /lib\/source-carriers\.mjs → \.\.\/dist\/d\.js/);
      assert.deepEqual(summary.unresolvedImports, [
        { file: 'lib/source-carriers.mjs', specifier: '../dist/d.js', resolvesTo: 'scripts/dist/d.js' },
        { file: 'repo-tool.mjs', specifier: '../../../scripts/x.mjs', resolvesTo: '../../scripts/x.mjs' },
      ]);
      assert.deepEqual(summary.staleExceptions, []);
      assert.match(summary.hint, /ARTIFACT_REPO_ONLY_IMPORTS/);
      assert.equal(existsSync(join(repo, 'artifact')), false);
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('packer accepts listed repo-only imports and dist/ imports, and still packs those files (#2653)', () => {
  const { repo, scripts } = makeFakeRepo();
  try {
    // 패커가 싣는 dist closure 밖의 컴파일 모듈도 dist/ 트리로 받아들인다
    writeFileSync(join(scripts, 'dist-user.mjs'), [
      `import { a } from '../${DIST}/core/not-in-closure.js';`,
      `import { ready } from '../${DIST}/worker.js';`,
      "import { stats } from './lib/source-carriers.mjs';",
      'export const v = a + stats() + ready;',
      '',
    ].join('\n'));
    writeFileSync(join(scripts, 'lib', 'helper.mjs'), [
      `import { b } from '../../${DIST}/core/other.js';`,
      "import { resolveWorkerModelInputs } from '../worker-model-policy.mjs';",
      "const later = () => import('./source-carriers.mjs');",
      'export const w = [b, resolveWorkerModelInputs, later];',
      '',
    ].join('\n'));
    for (const args of [[], ['--check']]) {
      const result = runPacker(repo, args);
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const summary = JSON.parse(result.stdout);
      assert.equal(summary.ok, true);
      assert.deepEqual([...summary.importCheck.repoOnlyExceptions].sort(), listedImports);
      assert.ok(summary.importCheck.checkedImports >= listedImports.length + 7);
      // 보고만 한다: 실린 dist closure(worker.js 포함) 밖을 가리키는 import 2건, 스크립트 2개
      assert.deepEqual(summary.importCheck.distOutsideClosure, { imports: 2, scripts: 2 });
      // packer와 import 검사는 같은 payload 선택을 쓴다
      assert.equal(summary.payloadFiles, listArtifactPayloadFiles(scripts).length);
    }
    const artifact = join(repo, 'artifact');
    for (const { file } of ARTIFACT_REPO_ONLY_IMPORTS) {
      assert.equal(existsSync(join(artifact, 'scripts', file)), true, file);
      assert.equal(existsSync(join(artifact, 'handlers', file)), true, file);
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('packer fails on a listed repo-only import that no longer exists (#2653)', () => {
  const { repo, scripts } = makeFakeRepo();
  try {
    const entry = ARTIFACT_REPO_ONLY_IMPORTS.find(({ file }) => file === 'run-test-manifest.mjs');
    writeFileSync(join(scripts, entry.file), 'export const moved = true;\n');
    const result = runPacker(repo, ['--check']);
    assert.equal(result.status, 1, result.stderr || result.stdout);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.ok, false);
    assert.deepEqual(summary.unresolvedImports, []);
    assert.deepEqual(summary.staleExceptions, [{ file: entry.file, specifier: entry.specifier }]);
    assert.match(summary.error, /listed exception, no longer an unresolved import/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('packer fails when a listed repo-only file enters the handlers/ runtime closure (#2653)', () => {
  const cases = [
    {
      // core entry → 목록에 없는 파일 → 목록의 파일 (전이)
      files: {
        'a2a-task-handler.mjs': `${HANDLER_SOURCE}import './round-closeout-report.mjs';\n`,
        'round-closeout-report.mjs': "import { classify } from './a2ad-evidence-classifier.mjs';\nexport const r = classify;\n",
      },
      expected: ['a2ad-evidence-classifier.mjs'],
    },
    {
      // core entry가 new URL로 띄우는 launched entry → 목록의 파일
      files: {
        'a2a-task-handler.mjs': `${HANDLER_SOURCE}export const bridge = new URL('./default-bridge.mjs', import.meta.url);\n`,
        'default-bridge.mjs': "import { run } from './run-test-manifest.mjs';\nexport const b = run;\n",
      },
      expected: ['run-test-manifest.mjs'],
    },
  ];
  for (const { files, expected } of cases) {
    const { repo, scripts } = makeFakeRepo();
    try {
      for (const [file, source] of Object.entries(files)) writeFileSync(join(scripts, file), source);
      for (const args of [[], ['--check']]) {
        const result = runPacker(repo, args);
        assert.equal(result.status, 1, result.stderr || result.stdout);
        const summary = JSON.parse(result.stdout);
        assert.equal(summary.ok, false);
        assert.deepEqual(summary.unresolvedImports, []);
        assert.deepEqual(summary.staleExceptions, []);
        assert.deepEqual(summary.exceptionsInRuntimeClosure, expected);
        assert.ok(
          summary.error.includes(`${expected[0]} (listed exception, now in the handlers/ runtime closure)`),
          summary.error,
        );
        assert.equal(existsSync(join(repo, 'artifact')), false);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }
});

test('the real payload tree resolves inside the artifact except exactly the listed repo-only imports (#2653)', () => {
  // packer와 같은 payload 선택(listArtifactPayloadFiles)으로 실제 트리를 검사한다
  const payloadCount = listArtifactPayloadFiles(testDir).length;
  assert.ok(payloadCount > 100, `payload files: ${payloadCount}`);
  const result = checkArtifactPayloadImports(testDir);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(result.stale, []);
  assert.deepEqual(result.inRuntimeClosure, []);
  assert.deepEqual(result.excepted.map(({ file, specifier }) => `${file} → ${specifier}`).sort(), listedImports);
  assert.deepEqual(
    [...new Set(ARTIFACT_REPO_ONLY_IMPORTS.map(({ file }) => file))].sort(),
    ['a2ad-evidence-classifier.mjs', 'export-attestation-bundle.mjs', 'release-gate.mjs', 'run-test-manifest.mjs'],
  );
  for (const entry of ARTIFACT_REPO_ONLY_IMPORTS) assert.ok(entry.reason.trim().length > 20, `${entry.file}: reason`);
});
