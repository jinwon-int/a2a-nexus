#!/usr/bin/env node
/**
 * Source quality floor guard (a2a-nexus#1506).
 *
 * Package coverage reporters (packages/-star-/scripts/coverage-baseline-report.mjs)
 * classify source vs test/generated/archive and enforce bounded module floors.
 * This separate gate applies repository-wide source-quality ratchets: unsafe
 * TypeScript suppressions may only move downward, and production TypeScript
 * source may not discard a Promise without awaiting, handling, returning,
 * assigning, or explicitly marking reviewed fire-and-forget work with `void`.
 *
 * "Unsafe suppression" = a directive that silences a diagnostic without proof it
 * is still needed:
 *   - `@ts-ignore`            (suppresses whatever error, silently rots)
 *   - `@ts-nocheck`           (disables checking for the whole file)
 *   - bare `@ts-expect-error` (no inline explanation of what is expected/why)
 *   - `eslint-disable*`       (dead directive — the repo ships no ESLint config,
 *                              so any such comment suppresses nothing real)
 *
 * `@ts-expect-error` WITH an inline description is the *safe* form (it fails the
 * build when the suppression becomes unnecessary) and is intentionally allowed.
 *
 * Scope is the source bucket only (the src-bundle .ts/.mts/.cts files),
 * excluding test/generated/archive — identical bucket semantics to the coverage
 * baseline classifier. The floor is committed in
 * docs/ops/source-quality-floors.json and only ever ratchets down as
 * suppressions are removed.
 *
 * A third floor caps file length (#2619). The file-count budgets in
 * check-script-budget.mjs make a new module expensive and leave growth of an
 * existing one free, so features accrete in the largest files (core/broker.ts
 * went from 2,138 to 6,540 lines after #1289 split it). Production code files
 * under packages/<pkg>/src, packages/<pkg>/scripts and scripts/ may not exceed
 * `newFileMax` lines unless they carry a ceiling entry, and a file with a
 * ceiling may not grow past it. Shrinking is reported, not failed, so a fix
 * that removes lines needs no manifest edit; `--lower-file-ceilings` rewrites
 * the ceilings down to the measured counts and drops entries that are no
 * longer needed. It never raises a ceiling or adds an entry — that stays a
 * reviewed manual edit.
 *
 * Safety: read-only counting. No repo import, release, publish, visibility,
 * live dispatch, restart, credential, DB, or Terminal ACK action is performed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { analyzeProject, createCachedRealpath } from './lib/async-safety.mjs';
import { analyzeProjectsParallel } from './lib/async-safety-parallel.mjs';
import { createDocCheckContext } from './lib/doc-check.mjs';

export const FLOOR_MANIFEST_REL = 'docs/ops/source-quality-floors.json';
export const FLOOR_SCHEMA = 'a2a-nexus.source-quality-floor.v1';
export const ASYNC_SAFETY_PACKAGES = Object.freeze([
  'packages/attestation',
  'packages/broker',
  'packages/docker-runner',
  'packages/nclex-evaluation',
  'packages/policy-referee',
  'packages/review-lifecycle',
]);

/**
 * Pure bucket classifier — 'source' | 'test' | 'generated' | 'archive' | 'other'.
 * Kept identical in spirit to the coverage-baseline classifier so the two gates
 * agree on what "source" means.
 */
export function classifyFile(relPath) {
  const p = String(relPath).replace(/\\/g, '/').replace(/^\.\//, '');
  if (/(^|\/)archive\//.test(p)) return 'archive';
  if (/\.test\.(ts|mts|cts|js|mjs|cjs)$/.test(p) || /(^|\/)tests?\//.test(p)) return 'test';
  if (/(^|\/)dist\//.test(p) || /\.tsbuildinfo$/.test(p) || /(^|\/)build-info\.json$/.test(p)) {
    return 'generated';
  }
  if (/(^|\/)src\/.*\.(ts|mts|cts)$/.test(p)) return 'source';
  return 'other';
}

/**
 * Count unsafe suppressions in a single file's text. Pure; separated from the
 * filesystem so it can be unit-tested with synthetic content.
 */
export function countUnsafeSuppressions(text) {
  let count = 0;
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, String(text));
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (token !== ts.SyntaxKind.SingleLineCommentTrivia && token !== ts.SyntaxKind.MultiLineCommentTrivia) {
      continue;
    }
    const tokenText = scanner.getTokenText();
    const commentBody = token === ts.SyntaxKind.SingleLineCommentTrivia
      ? tokenText.slice(2)
      : tokenText.slice(2, -2);
    // TypeScript recognizes CR, LF, CRLF, U+2028, and U+2029 as physical line
    // terminators. Scanning comment tokens first avoids false positives in
    // string/template literals that merely contain directive-looking text.
    for (const rawLine of commentBody.split(/\r\n|[\n\r\u2028\u2029]/u)) {
      const line = rawLine.replace(/^\s*\*\s?/, '');
      count += [...line.matchAll(/eslint-disable(?:-next-line|-line)?\b/g)].length;
      count += [...line.matchAll(/@ts-ignore\b/g)].length;
      count += [...line.matchAll(/@ts-nocheck\b/g)].length;
      for (const expect of line.matchAll(/@ts-expect-error\b([^\r\n\u2028\u2029]*)/gu)) {
        if (expect[1].replace(/[\s:—-]/gu, '').length === 0) count += 1;
      }
    }
  }
  return count;
}

export function listTrackedPaths(root) {
  try {
    return execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached'], { encoding: 'utf8' })
      .split('\0')
      .filter(Boolean);
  } catch (error) {
    throw new Error(`failed to enumerate tracked files: ${error.message}`);
  }
}

/**
 * Walk the tree, keep the source bucket, and total the unsafe suppressions.
 * Returns { measured, files } where files lists any offending source files with
 * their per-file counts (for actionable failure output).
 */
export function collectMeasured(root) {
  const rels = listTrackedPaths(root);
  const realRoot = fs.realpathSync(root);
  const resolveReal = createCachedRealpath();
  let measured = 0;
  const offenders = [];
  for (const rel of rels) {
    if (classifyFile(rel) !== 'source') continue;
    const sourcePath = path.join(root, rel);
    const realSource = resolveReal(sourcePath);
    const realRelative = path.relative(realRoot, realSource);
    if (realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) {
      throw new Error(`${rel}: tracked source symlink resolves outside the repository`);
    }
    const n = countUnsafeSuppressions(fs.readFileSync(sourcePath, 'utf8'));
    if (n > 0) {
      measured += n;
      offenders.push({ file: rel.replace(/\\/g, '/'), count: n });
    }
  }
  offenders.sort((a, b) => (b.count - a.count) || a.file.localeCompare(b.file));
  return { measured, offenders };
}

export const LOWER_FILE_CEILINGS_FLAG = '--lower-file-ceilings';

/**
 * Pure scope test for the file line-ceiling floor: production code files
 * (.ts/.mts/.cts/.mjs/.js/.cjs, no declarations) under packages/<pkg>/src,
 * packages/<pkg>/scripts or scripts/, minus the test/generated/archive buckets
 * of classifyFile.
 */
export function isLineCeilingScope(relPath) {
  const p = String(relPath).replace(/\\/g, '/').replace(/^\.\//, '');
  if (!/^(packages\/[^/]+\/(src|scripts)|scripts)\//.test(p)) return false;
  if (!/\.(ts|mts|cts|mjs|js|cjs)$/.test(p) || /\.d\.(ts|mts|cts)$/.test(p)) return false;
  const bucket = classifyFile(p);
  return bucket !== 'test' && bucket !== 'generated' && bucket !== 'archive';
}

/**
 * Line count with `wc -l` semantics plus an unterminated last line. CRLF counts
 * once and a lone CR counts as a line break too, so CR-only files cannot pass
 * as one long line (#2619 review). Pure.
 */
export function countLines(text) {
  const s = String(text);
  if (s.length === 0) return 0;
  const breaks = (s.match(/\r\n|\r|\n/g) ?? []).length;
  return /[\r\n]$/.test(s) ? breaks : breaks + 1;
}

/** Tracked in-scope files with their line counts, sorted by path. */
export function collectFileLineCounts(root) {
  const realRoot = fs.realpathSync(root);
  const resolveReal = createCachedRealpath();
  const counts = [];
  for (const rel of listTrackedPaths(root)) {
    if (!isLineCeilingScope(rel)) continue;
    const filePath = path.join(root, rel);
    if (!fs.existsSync(filePath)) continue; // deleted in the working tree
    const realRelative = path.relative(realRoot, resolveReal(filePath));
    if (realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) {
      throw new Error(`${rel}: tracked code symlink resolves outside the repository`);
    }
    counts.push({
      file: rel.replace(/\\/g, '/'),
      lines: countLines(fs.readFileSync(filePath, 'utf8')),
    });
  }
  return counts.sort((a, b) => a.file.localeCompare(b.file));
}

function packageProject(root, packageRel) {
  const packageRoot = path.join(root, packageRel);
  return { configPath: path.join(packageRoot, 'tsconfig.json'), packageRoot };
}

/**
 * Merge per-package findings (collected in packageRels order) into the single
 * deterministic finding list the floor evaluates: package-prefixed paths,
 * sorted by file/line/column.
 */
function mergePackageFindings(packageRels, perPackage) {
  const findings = [];
  packageRels.forEach((packageRel, index) => {
    for (const finding of perPackage[index]) {
      findings.push({
        ...finding,
        file: `${packageRel}/${finding.file}`,
      });
    }
  });
  return findings.sort(
    (left, right) =>
      left.file.localeCompare(right.file) ||
      left.line - right.line ||
      left.column - right.column,
  );
}

export function collectFloatingPromises(root, packageRels = ASYNC_SAFETY_PACKAGES) {
  return mergePackageFindings(
    packageRels,
    packageRels.map((packageRel) => analyzeProject(packageProject(root, packageRel))),
  );
}

/**
 * Same result as collectFloatingPromises, but the per-package ts.Program
 * analyses run across worker threads (bounded by CPUs). Each worker loads its
 * own TypeScript instance, so when there is no parallelism to exploit (a
 * single package in scope, or a single-CPU host) this degrades to the
 * in-process collector instead of paying worker startup for nothing.
 */
export async function collectFloatingPromisesParallel(root, packageRels = ASYNC_SAFETY_PACKAGES) {
  if (packageRels.length < 2 || os.cpus().length < 2) {
    return collectFloatingPromises(root, packageRels);
  }
  const perPackage = await analyzeProjectsParallel(
    packageRels.map((packageRel) => packageProject(root, packageRel)),
  );
  return mergePackageFindings(packageRels, perPackage);
}

export function parseAsyncSafetyScope(args) {
  if (args.length === 0) return [...ASYNC_SAFETY_PACKAGES];
  if (
    args.length === 2 &&
    args[0] === '--package' &&
    ASYNC_SAFETY_PACKAGES.includes(args[1])
  ) {
    return [args[1]];
  }
  throw new Error(
    `usage: check-source-quality-floors.mjs [--package <${ASYNC_SAFETY_PACKAGES.join('|')}>] ` +
      `[${LOWER_FILE_CEILINGS_FLAG}]`,
  );
}

/**
 * Pure floor evaluation. Fails closed on a malformed manifest so a corrupted or
 * absent floor can never silently pass the gate.
 */
export function evaluateFloor(measured, manifest) {
  const failures = [];
  if (!manifest || typeof manifest !== 'object') {
    return { ok: false, failures: ['floor manifest missing or not an object'] };
  }
  if (manifest.$schema !== FLOOR_SCHEMA) {
    failures.push(`floor manifest $schema must be ${FLOOR_SCHEMA}`);
  }
  const floor = manifest.floors && manifest.floors.unsafeSuppressions;
  if (!floor || typeof floor.max !== 'number' || !Number.isInteger(floor.max) || floor.max < 0) {
    failures.push('floors.unsafeSuppressions.max must be a non-negative integer');
    return { ok: false, failures };
  }
  if (measured > floor.max) {
    failures.push(
      `unsafe suppressions in source: ${measured} exceeds floor ${floor.max}. ` +
        'Remove the @ts-ignore/@ts-nocheck/bare @ts-expect-error/eslint-disable ' +
        '(prefer @ts-expect-error WITH an inline explanation), or — only if a new ' +
        'suppression is unavoidable — raise floors.unsafeSuppressions.max in ' +
        `${FLOOR_MANIFEST_REL} with justification (a2a-nexus#1506).`,
    );
  } else if (measured < floor.max) {
    failures.push(
      `unsafe suppressions dropped to ${measured}, below floor ${floor.max}. ` +
        `Ratchet the floor down: set floors.unsafeSuppressions.max to ${measured} ` +
        `in ${FLOOR_MANIFEST_REL} so the surface cannot silently regrow (a2a-nexus#1506).`,
    );
  }
  return { ok: failures.length === 0, failures };
}

export function evaluateFloatingPromiseFloor(measured, manifest) {
  const failures = [];
  const floor = manifest?.floors?.floatingPromises;
  if (!floor || typeof floor.max !== 'number' || !Number.isInteger(floor.max) || floor.max < 0) {
    return {
      ok: false,
      failures: ['floors.floatingPromises.max must be a non-negative integer'],
    };
  }
  if (
    !Array.isArray(floor.packages) ||
    JSON.stringify(floor.packages) !== JSON.stringify(ASYNC_SAFETY_PACKAGES)
  ) {
    failures.push(
      `floors.floatingPromises.packages must equal ${JSON.stringify(ASYNC_SAFETY_PACKAGES)}`,
    );
  }
  if (measured > floor.max) {
    failures.push(
      `floating Promises in production source: ${measured} exceeds floor ${floor.max}. ` +
        'Await, handle, return, or assign each Promise; use explicit void only for ' +
        'reviewed fire-and-forget work (a2a-nexus#1506).',
    );
  } else if (measured < floor.max) {
    failures.push(
      `floating Promises dropped to ${measured}, below floor ${floor.max}. ` +
        `Ratchet floors.floatingPromises.max down to ${measured} in ` +
        `${FLOOR_MANIFEST_REL} (a2a-nexus#1506).`,
    );
  }
  return { ok: failures.length === 0, failures };
}

function readLineCeilingFloor(manifest) {
  const floor = manifest?.floors?.fileLineCeilings;
  if (!floor || typeof floor !== 'object' || Array.isArray(floor)) {
    return { error: 'floors.fileLineCeilings must be an object' };
  }
  const { newFileMax, ceilings } = floor;
  if (!Number.isInteger(newFileMax) || newFileMax <= 0) {
    return { error: 'floors.fileLineCeilings.newFileMax must be a positive integer' };
  }
  if (!ceilings || typeof ceilings !== 'object' || Array.isArray(ceilings)) {
    return { error: 'floors.fileLineCeilings.ceilings must be an object of path -> line ceiling' };
  }
  return { newFileMax, ceilings };
}

/**
 * Pure evaluation of the file line-ceiling floor (#2619). `counts` is the
 * output of collectFileLineCounts. Growth past a ceiling, a new file over
 * newFileMax, or a stale entry fails; a file below its ceiling only yields a
 * note. Fails closed on a malformed manifest.
 */
export function evaluateFileLineCeilings(counts, manifest) {
  const parsed = readLineCeilingFloor(manifest);
  if (parsed.error) return { ok: false, failures: [parsed.error], notes: [] };
  const { newFileMax, ceilings } = parsed;
  const failures = [];
  const notes = [];
  for (const [file, ceiling] of Object.entries(ceilings)) {
    if (!Number.isInteger(ceiling) || ceiling <= newFileMax) {
      failures.push(
        `${file}: ceiling must be an integer above newFileMax ${newFileMax} (got ${JSON.stringify(ceiling)})`,
      );
    }
  }
  const measured = new Map(counts.map(({ file, lines }) => [file, lines]));
  for (const { file, lines } of counts) {
    if (!Object.hasOwn(ceilings, file)) {
      if (lines > newFileMax) {
        failures.push(
          `${file}: ${lines} lines exceeds newFileMax ${newFileMax}. Split it into smaller modules; ` +
            `a ceiling entry in ${FLOOR_MANIFEST_REL} is for files that predate the floor (a2a-nexus#2619).`,
        );
      }
      continue;
    }
    const ceiling = ceilings[file];
    if (!Number.isInteger(ceiling)) continue; // already reported above
    if (lines > ceiling) {
      failures.push(
        `${file}: ${lines} lines exceeds its ceiling ${ceiling} (+${lines - ceiling}). Move code out ` +
          'into a module instead of growing this file. Raise the ceiling in ' +
          `${FLOOR_MANIFEST_REL} only with a justification in the PR (a2a-nexus#2619).`,
      );
    } else if (lines <= newFileMax) {
      failures.push(
        `${file}: ${lines} lines is within newFileMax ${newFileMax}; drop its ceiling entry ` +
          `(node scripts/check-source-quality-floors.mjs ${LOWER_FILE_CEILINGS_FLAG}).`,
      );
    } else if (lines < ceiling) {
      notes.push(`${file}: ${lines}/${ceiling} lines, ${ceiling - lines} below its ceiling`);
    }
  }
  for (const file of Object.keys(ceilings)) {
    if (!measured.has(file)) {
      failures.push(
        `${file}: ceiling entry names a file that is not tracked in scope; remove the entry, ` +
          'or rename it when the file moved (a2a-nexus#2619).',
      );
    }
  }
  return { ok: failures.length === 0, failures, notes };
}

/**
 * Pure ratchet-down: every ceiling becomes min(ceiling, measured lines), and
 * entries for missing files or files now within newFileMax are dropped. It
 * never adds an entry or raises a ceiling. Returns the new ceilings (sorted by
 * path) and the list of changes, or throws on a malformed manifest.
 */
export function lowerFileLineCeilings(counts, manifest) {
  const parsed = readLineCeilingFloor(manifest);
  if (parsed.error) throw new Error(parsed.error);
  const { newFileMax, ceilings } = parsed;
  const measured = new Map(counts.map(({ file, lines }) => [file, lines]));
  const next = {};
  const changes = [];
  for (const file of Object.keys(ceilings).sort((a, b) => a.localeCompare(b))) {
    const ceiling = ceilings[file];
    const lines = measured.get(file);
    if (lines === undefined) {
      changes.push(`${file}: dropped (not tracked in scope)`);
    } else if (lines <= newFileMax) {
      changes.push(`${file}: dropped (${lines} lines is within newFileMax ${newFileMax})`);
    } else if (Number.isInteger(ceiling) && lines < ceiling) {
      next[file] = lines;
      changes.push(`${file}: ${ceiling} -> ${lines}`);
    } else {
      next[file] = ceiling;
    }
  }
  return { ceilings: next, changes };
}

async function main() {
  const { parseJson, fail, finish } = createDocCheckContext({ name: 'source quality floor guard' });
  const manifest = parseJson(FLOOR_MANIFEST_REL);
  const args = process.argv.slice(2);
  const lowerCeilings = args.includes(LOWER_FILE_CEILINGS_FLAG);
  // Validate the arguments before anything can write the manifest (#2619 review).
  let asyncSafetyScope = [];
  let scopeError = null;
  try {
    asyncSafetyScope = parseAsyncSafetyScope(args.filter((arg) => arg !== LOWER_FILE_CEILINGS_FLAG));
  } catch (error) {
    scopeError = error;
  }

  // null = counting failed. Then nothing is lowered or written and the ceilings
  // are not evaluated against an empty list: an empty count would drop every
  // entry, so the failure alone is reported (#2619 review).
  let lineCounts = null;
  try {
    lineCounts = collectFileLineCounts(process.cwd());
  } catch (error) {
    fail(`file line counting failed closed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (lowerCeilings && (scopeError || !manifest || lineCounts === null)) {
    fail(`${LOWER_FILE_CEILINGS_FLAG} wrote nothing: the arguments, the manifest or the line count is invalid`);
  } else if (lowerCeilings) {
    try {
      const { ceilings, changes } = lowerFileLineCeilings(lineCounts, manifest);
      if (changes.length > 0) {
        manifest.floors.fileLineCeilings.ceilings = ceilings;
        manifest.floors.fileLineCeilings.measuredAt = new Date().toISOString().slice(0, 10); // UTC date
        fs.writeFileSync(
          path.join(process.cwd(), FLOOR_MANIFEST_REL),
          `${JSON.stringify(manifest, null, 2)}\n`,
        );
      }
      console.log(`file line ceilings lowered: ${changes.length} change(s)`);
      for (const change of changes) console.log(`  ${change}`);
    } catch (error) {
      fail(`${LOWER_FILE_CEILINGS_FLAG} failed closed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (lineCounts !== null) {
    const lineEvaluation = evaluateFileLineCeilings(lineCounts, manifest);
    const lineFloor = manifest?.floors?.fileLineCeilings;
    console.log(
      `source quality floor: file-line-ceilings newFileMax=${lineFloor?.newFileMax ?? '?'} ` +
        `pinned=${Object.keys(lineFloor?.ceilings ?? {}).length} files=${lineCounts.length}`,
    );
    for (const message of lineEvaluation.failures) fail(message);
    for (const note of lineEvaluation.notes) console.log(`  ${note}`);
  }

  const { measured, offenders } = collectMeasured(process.cwd());
  const floorMax = manifest?.floors?.unsafeSuppressions?.max;
  console.log(
    `source quality floor: unsafe-suppressions=${measured}/${floorMax ?? '?'} ` +
      `(source bucket, test/generated/archive excluded)`,
  );
  const { failures } = evaluateFloor(measured, manifest);
  for (const message of failures) fail(message);
  for (const o of offenders) console.log(`  ${o.file}: ${o.count} unsafe suppression(s)`);

  let floatingPromises = [];
  try {
    if (scopeError) throw scopeError;
    floatingPromises = await collectFloatingPromisesParallel(process.cwd(), asyncSafetyScope);
  } catch (error) {
    fail(
      `floating-Promise analysis failed closed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const floatingFloor = manifest?.floors?.floatingPromises?.max;
  console.log(
    `source quality floor: floating-promises=${floatingPromises.length}/${floatingFloor ?? '?'} ` +
      `(${asyncSafetyScope.join(', ') || 'invalid scope'})`,
  );
  const floatingEvaluation = evaluateFloatingPromiseFloor(
    floatingPromises.length,
    manifest,
  );
  for (const message of floatingEvaluation.failures) fail(message);
  for (const finding of floatingPromises) {
    console.log(
      `  ${finding.file}:${finding.line}:${finding.column} ${finding.expression}`,
    );
  }
  finish('source quality floor ok');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
