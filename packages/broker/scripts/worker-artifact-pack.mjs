#!/usr/bin/env node
// Worker artifact packer — assemble a deploy-ready worker artifact with its
// WORKSPACE dependencies baked in (a2a-nexus#2227 제안 1).
//
// Why: handler 0.2.20 imported the workspace package a2a-attestation, but the
// artifact is built by copying packages/broker/scripts files, so the package
// never shipped — the handler died on startup with ERR_MODULE_NOT_FOUND while
// every path/marker/policy guard passed. File-copy sync breaks again every
// time a workspace package is added. This tool closes that structurally:
// it scans the payload's import graph for bare specifiers, maps them to
// workspace packages, and copies each needed package (package.json + build
// output) into <artifact>/node_modules/<name>. The rollout guard's
// `handler-module-resolution` smoke (#2229) is the deploy-time gate that
// proves the result.
//
// Usage:
//   node scripts/worker-artifact-pack.mjs --out <artifact-root> [--verbose]
//   node scripts/worker-artifact-pack.mjs --out <artifact-root> --check   # plan only, no writes
//   A2A_PACK_REPO_ROOT=<repo> node scripts/worker-artifact-pack.mjs …    # override repo root (tests)
//
// What it writes under --out:
//   scripts/*.mjs, scripts/lib/*.mjs        payload copied from packages/broker/scripts (*.test.mjs excluded)
//   handlers/*.mjs, handlers/lib/*.mjs      byte-identical runtime compat copies (guard compareCompatFile contract)
//   dist/<runtime closure>                  compiled files the handler entry reaches via ../dist/… imports, PLUS
//                                           the worker daemon closure from dist/worker.js when it exists — so one
//                                           artifact carries BOTH runtime halves (#2227 제안 1 확장: 워커 코드도 artifact로),
//                                           PLUS dist/build-info.json always (#2423: overwrite 배포 시 구 revision 잔존 방지)
//   node_modules/<workspace-package>/        package.json + dist/ for every transitively needed workspace package
//   node_modules/<npm-package>/              vendored real packages from the repo root node_modules when the worker
//                                           closure needs them (e.g. zod) — workspace packages take precedence
//
// Exit codes: 0 ok · 1 packing failure (e.g. missing dist, or a packed file's
// relative import that does not resolve inside the artifact, #2653) · 2 usage error.
// The JSON summary on stdout lists packed workspaces and any EXTERNAL (npm)
// bare imports found — external deps are reported, never guessed: pre-seed
// them in the artifact's node_modules yourself if a payload file needs one.

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, dirname } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { cpSync } from 'node:fs';
import { checkArtifactPayloadImports, listArtifactPayloadFiles } from './lib/handler-compat-files.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const VERBOSE = process.argv.includes('--verbose');
const CHECK_ONLY = process.argv.includes('--check');

function outFlag() {
  const i = process.argv.indexOf('--out');
  if (i === -1 || !process.argv[i + 1]) return null;
  return resolve(process.argv[i + 1]);
}

// Repo root: this script lives at <repo>/packages/broker/scripts (three levels
// below the repo). Tests may relocate the whole layout and point at it via
// A2A_PACK_REPO_ROOT.
const repoRoot = process.env.A2A_PACK_REPO_ROOT
  ? resolve(process.env.A2A_PACK_REPO_ROOT)
  : resolve(scriptDir, '..', '..', '..');

const payloadSourceDir = join(repoRoot, 'packages', 'broker', 'scripts');

function fail(message, detail = {}) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: message, ...detail }, null, 2)}\n`);
  process.exit(1);
}

if (!outFlag()) {
  process.stderr.write('usage: worker-artifact-pack.mjs --out <artifact-root> [--check] [--verbose]\n');
  process.exit(2);
}
const artifactRoot = outFlag();

if (!existsSync(join(payloadSourceDir, 'a2a-task-handler.mjs'))) {
  fail(`payload source not found: ${payloadSourceDir}`, { repoRoot });
}

// ---------------------------------------------------------------------------
// workspace package index
// ---------------------------------------------------------------------------

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Map workspace package name → package directory. */
function indexWorkspacePackages() {
  const map = new Map();
  const rootPkg = readJson(join(repoRoot, 'package.json')) ?? {};
  const globs = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : [];
  for (const glob of globs) {
    if (!glob.endsWith('/*')) {
      const dir = join(repoRoot, glob);
      const pkg = readJson(join(dir, 'package.json'));
      if (pkg?.name) map.set(pkg.name, dir);
      continue;
    }
    const parent = join(repoRoot, glob.slice(0, -1));
    if (!existsSync(parent)) continue;
    for (const entry of readdirSync(parent)) {
      const pkgPath = join(parent, entry, 'package.json');
      if (!existsSync(pkgPath)) continue;
      const pkg = readJson(pkgPath);
      if (pkg?.name && !map.has(pkg.name)) map.set(pkg.name, join(parent, entry));
    }
  }
  return map;
}

// ---------------------------------------------------------------------------
// import-graph scan
// ---------------------------------------------------------------------------

const IMPORT_PATTERNS = [
  /(?:^|\n)\s*(?:import|export)\s[^;]*?from\s*['"]([^'"\n]+)['"]/g,
  /(?:^|\n)\s*import\s*['"]([^'"\n]+)['"]/g,
  // 동적 import의 specifier는 한 줄 안의 문자열 리터럴만 본다 — 여러 줄에 걸쳐
  // 문자열 조립으로 import()를 만드는 코드(guard의 해소 프로브 등)는 정적 스캔이
  // 볼 수 있는 대상이 아니며, 줄을 건너 캡처하면 오탐만 남는다.
  /\bimport\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g,
];

/** Bare specifier → package name ('@a/b' keeps both segments; node:/relative excluded). */
function bareSpecifierName(spec) {
  if (spec.startsWith('node:') || spec.startsWith('.') || spec.startsWith('/')) return null;
  return spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
}

function scanBareImports(content) {
  const found = new Set();
  for (const pattern of IMPORT_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of content.matchAll(pattern)) {
      const name = bareSpecifierName(match[1]);
      if (name) found.add(name);
    }
  }
  return [...found];
}

function listJsFiles(dir, into = []) {
  if (!existsSync(dir)) return into;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) listJsFiles(full, into);
    else if (/\.(js|mjs|cjs)$/.test(entry)) into.push(full);
  }
  return into;
}

// ---------------------------------------------------------------------------
// packing
// ---------------------------------------------------------------------------

const writtenFiles = [];
const externalDeps = new Set();

function writeFile(src, dest) {
  if (CHECK_ONLY) return;
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
  writtenFiles.push(relative(artifactRoot, dest));
}

function packWorkspacePackage(name, workspaces, packed) {
  if (packed.has(name)) return;
  packed.add(name);

  const dir = workspaces.get(name);
  const distDir = join(dir, 'dist');
  if (!existsSync(distDir)) {
    fail(`workspace package "${name}" has no build output (dist/ missing)`, {
      packageDir: dir,
      hint: `run \`npm run build -w ${name}\` in the repo, then re-run the packer — a file-copy artifact cannot resolve this package without its dist (#2227)`,
    });
  }

  const pkgJson = join(dir, 'package.json');
  writeFile(pkgJson, join(artifactRoot, 'node_modules', name, 'package.json'));
  for (const file of listJsFiles(distDir)) {
    writeFile(file, join(artifactRoot, 'node_modules', name, 'dist', relative(distDir, file)));
  }
  if (VERBOSE) console.error(`[pack] workspace ${name} ← ${relative(repoRoot, dir)}`);

  // Transitive: what the packed package itself imports at runtime.
  const seen = new Set();
  for (const file of [pkgJson, ...listJsFiles(distDir)]) {
    const content = readFileSync(file, 'utf8');
    for (const spec of scanBareImports(content)) {
      if (workspaces.has(spec)) packWorkspacePackage(spec, workspaces, packed);
      else seen.add(spec);
    }
  }
  for (const spec of seen) externalDeps.add(`${name} → ${spec}`);
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

const workspaces = indexWorkspacePackages();

// 1. Payload: every non-test .mjs under packages/broker/scripts, recursively,
//    except the packer itself (selection in lib/handler-compat-files.mjs).
const payloadFiles = listArtifactPayloadFiles(payloadSourceDir).map((file) => join(payloadSourceDir, file));

// Every relative import of a packed file must resolve inside the artifact, and
// no listed repo-only file may be in the handlers/ runtime closure (#2653):
// checked before anything is written, in --check too. The listed exceptions
// live in lib/handler-compat-files.mjs.
const importCheck = checkArtifactPayloadImports(payloadSourceDir);
if (importCheck.unresolved.length > 0 || importCheck.stale.length > 0 || importCheck.inRuntimeClosure.length > 0) {
  const describe = ({ file, specifier }) => `${file} → ${specifier}`;
  const problems = [
    ...importCheck.unresolved.map((entry) => `${describe(entry)} (artifact-relative target ${entry.resolvesTo})`),
    ...importCheck.stale.map((entry) => `${describe(entry)} (listed exception, no longer an unresolved import)`),
    ...importCheck.inRuntimeClosure.map((file) => `${file} (listed exception, now in the handlers/ runtime closure)`),
  ];
  fail(`packed payload has relative imports that do not resolve inside the artifact: ${problems.join('; ')}`, {
    unresolvedImports: importCheck.unresolved,
    staleExceptions: importCheck.stale,
    exceptionsInRuntimeClosure: importCheck.inRuntimeClosure,
    hint: 'files are relative to packages/broker/scripts. Import only packed payload files or ../dist/…, or add a reasoned entry to ARTIFACT_REPO_ONLY_IMPORTS in lib/handler-compat-files.mjs for a repo-only tool; delete a stale entry; keep a listed file, and every file that imports it, out of the worker entries\' import closure (#2653)',
  });
}

for (const src of payloadFiles) {
  const rel = relative(payloadSourceDir, src);
  writeFile(src, join(artifactRoot, 'scripts', rel));
  writeFile(src, join(artifactRoot, 'handlers', rel)); // runtime compat copy — byte-identical by construction
}

// 2. Workspace deps of the payload graph.
const packed = new Set();
const vendored = new Set();
for (const src of payloadFiles) {
  const content = readFileSync(src, 'utf8');
  for (const spec of scanBareImports(content)) {
    if (workspaces.has(spec)) packWorkspacePackage(spec, workspaces, packed);
    else externalDeps.add(`payload → ${spec}`);
  }
}

// 3. Compiled dist closure. The handler imports compiled broker code via
//    `../dist/…` (from scripts/) — the same path resolves to <artifact>/dist/…
//    from the handlers/ runtime copy. Ship exactly the reachable subset:
//    the whole dist tree is ~12 MB and drags in server-only npm deps the
//    worker never loads.
const brokerDistRoot = join(repoRoot, 'packages', 'broker', 'dist');
const distClosure = new Set();
const distExternal = new Set();

/** workspace → 팩, 저장소 node_modules의 실제 패키지 → 벤도링(+전이 추적), 둘 다 아니면 리포트. */
function resolveRuntimeDep(name, fromLabel) {
  if (workspaces.has(name)) {
    packWorkspacePackage(name, workspaces, packed);
    return;
  }
  const npmDir = join(repoRoot, 'node_modules', name);
  if (!existsSync(npmDir) || !statSync(npmDir).isDirectory()) {
    distExternal.add(`${fromLabel} → ${name}`);
    return;
  }
  if (vendored.has(name)) return;
  vendored.add(name);
  if (!CHECK_ONLY) {
    mkdirSync(dirname(join(artifactRoot, 'node_modules', name)), { recursive: true });
    cpSync(npmDir, join(artifactRoot, 'node_modules', name), { recursive: true });
  }
  if (VERBOSE) console.error(`[pack] npm ${name} ← ${relative(repoRoot, npmDir)}`);
  // 벤도링한 패키지 자신의 임포트도 전이 추적한다.
  for (const file of listJsFiles(npmDir)) {
    for (const spec of scanBareImports(readFileSync(file, 'utf8'))) {
      if (spec === name) continue;
      resolveRuntimeDep(spec, name);
    }
  }
}

function collectFromDistFile(file) {
  const content = readFileSync(file, 'utf8');
  for (const spec of scanBareImports(content)) {
    // dist 런타임이 실제 로드하는 코드의 의존성은 리포트가 아니라 해소한다:
    // 워크스페이스면 포장, 저장소 node_modules에 있는 실제 npm 패키지면
    // artifact로 벤도링한다(#2227 확장 — 워커 데몬을 artifact에서 구동).
    resolveRuntimeDep(spec, relative(brokerDistRoot, file));
  }
  // relative imports stay inside dist
  const relSpecs = content.match(/from\s*['"](\.[^'\n]+)['"]|import\s*\(\s*['"](\.[^'\n]+)['"]\s*\)/g) ?? [];
  for (const raw of relSpecs) {
    const spec = raw.match(/['"]([^'\n]+)['"]/)[1];
    const target = resolve(dirname(file), spec);
    if (!target.startsWith(brokerDistRoot) || !existsSync(target)) continue;
    if (!distClosure.has(target)) {
      distClosure.add(target);
      collectFromDistFile(target);
    }
  }
}

const handlerEntryContent = readFileSync(join(payloadSourceDir, 'a2a-task-handler.mjs'), 'utf8');
const distSeeds = [];
for (const raw of handlerEntryContent.matchAll(/['"](\.\.\/dist\/[^'\n]+)['"]/g)) {
  distSeeds.push(resolve(payloadSourceDir, raw[1]));
}
for (const seed of distSeeds) {
  if (!existsSync(seed)) {
    fail(`handler imports compiled dist file that does not exist: ${seed}`, {
      hint: 'run `npm run build` in packages/broker, then re-run the packer (#2227)',
    });
  }
  if (!distClosure.has(seed)) {
    distClosure.add(seed);
    collectFromDistFile(seed);
  }
}

// Worker daemon closure — one artifact carries BOTH runtime halves. The
// supervisor harness derives `node <A2A_WORKER_ROOT>/dist/worker.js`, so a
// worker rooted at the artifact needs this file + its relative-import graph
// (and their npm deps, vendored above via resolveRuntimeDep).
const workerEntry = join(brokerDistRoot, 'worker.js');
const workerDaemonShipped = existsSync(workerEntry);
if (workerDaemonShipped && !distClosure.has(workerEntry)) {
  distClosure.add(workerEntry);
  collectFromDistFile(workerEntry);
}
for (const file of distClosure) {
  writeFile(file, join(artifactRoot, 'dist', relative(brokerDistRoot, file)));
}
for (const spec of distExternal) externalDeps.add(spec);

// 4. Provenance metadata — always ship dist/build-info.json even though nothing
//    in the import graph references it. Overwrite deploys leave a stale
//    revision on the node when this file is omitted (#2423 / RB-416).
const buildInfoSrc = join(brokerDistRoot, 'build-info.json');
if (!existsSync(buildInfoSrc)) {
  fail('dist/build-info.json is missing from the broker build output', {
    path: buildInfoSrc,
    hint: 'run `npm run build -w packages/broker` (or `node packages/broker/scripts/generate-build-info.mjs`), then re-run the packer (#2423)',
  });
}
let buildInfoRevision;
try {
  const parsed = JSON.parse(readFileSync(buildInfoSrc, 'utf8'));
  buildInfoRevision = typeof parsed?.revision === 'string' ? parsed.revision : undefined;
} catch (error) {
  fail('dist/build-info.json is unreadable or invalid JSON', {
    path: buildInfoSrc,
    error: error instanceof Error ? error.message : String(error),
  });
}
if (!distClosure.has(buildInfoSrc)) {
  distClosure.add(buildInfoSrc);
  writeFile(buildInfoSrc, join(artifactRoot, 'dist', 'build-info.json'));
}

// Report only (#2653): payload imports of compiled modules that the shipped dist
// closure (with build-info.json) leaves out. The import check accepts dist/ as a
// tree, so these pass, but such a script cannot run from the artifact.
const distOutsideClosure = importCheck.distImports
  .filter(({ target }) => !distClosure.has(join(brokerDistRoot, target.slice('dist/'.length))));

const summary = {
  ok: true,
  checkOnly: CHECK_ONLY,
  artifactRoot,
  payloadFiles: payloadFiles.length,
  handlersMirror: CHECK_ONLY ? 0 : payloadFiles.length,
  writtenFiles: CHECK_ONLY ? undefined : writtenFiles.length,
  distClosureFiles: distClosure.size,
  workerDaemon: workerDaemonShipped,
  buildInfo: {
    revision: buildInfoRevision,
    path: 'dist/build-info.json',
  },
  packedWorkspaces: [...packed].sort(),
  vendoredNpmDeps: [...vendored].sort(),
  externalDeps: [...externalDeps].sort(),
  importCheck: {
    checkedImports: importCheck.checked,
    repoOnlyExceptions: importCheck.excepted.map(({ file, specifier }) => `${file} → ${specifier}`),
    distOutsideClosure: {
      imports: distOutsideClosure.length,
      scripts: new Set(distOutsideClosure.map(({ file }) => file)).size,
    },
  },
  verify: `A2A_WORKER_ROOT=${artifactRoot} node ${join(payloadSourceDir, 'worker-artifact-rollout-guard.mjs')} --deployed`,
};
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
