// What the handlers/ compat path is made of (#2622).
//
// A worker runs the task handler from handlers/a2a-task-handler.mjs and the
// hermes analysis bridge from handlers/hermes-a2a-analysis-bridge.mjs, so every
// file in their relative ESM import closure must be deployed beside them, or the
// handler dies with ERR_MODULE_NOT_FOUND. worker-artifact-rollout-guard.mjs
// checks that closure. It used to be a hand-maintained list, which had missed
// lib/patch-pr-metadata.mjs since #2569; it is now derived from the import graph.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const HANDLER_COMPAT_ENTRY_FILENAMES = Object.freeze([
  'a2a-task-handler.mjs',
  'hermes-a2a-analysis-bridge.mjs',
]);

// Regex source for the scripts directory as the Dockerfile names it. The
// monorepo build context is the repository root, so the Dockerfile copies
// packages/broker/scripts/...; the bare scripts/... form of a package-root
// context stays accepted.
export const DOCKER_SCRIPTS_PREFIX = '(?:packages/broker/)?scripts/';

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Dockerfile text without comment lines, so a commented-out COPY or cp never counts. */
export function stripDockerfileComments(text) {
  return String(text).split(/\r?\n/).filter((line) => !/^\s*#/.test(line)).join('\n');
}

/**
 * Support modules that the Dockerfile does not copy into the image's handlers/
 * compat path. A module counts only when one COPY or cp instruction names it
 * as the source (packages/broker/scripts/<file> or scripts/<file>) and names
 * handlers/<file>, or the handlers/ directory that holds it, as the
 * destination. A copy to the scripts path alone does not count: that is what
 * let a missing handlers/ copy of a root-level module pass (#2622 review).
 * Returns null for an empty support list so the caller fails closed instead of
 * passing vacuously.
 */
export function missingHandlerSupportCopies(dockerfileText, supportFiles) {
  if (!Array.isArray(supportFiles) || supportFiles.length === 0) return null;
  const text = stripDockerfileComments(dockerfileText);
  return supportFiles.filter((filename) => {
    const file = escapeRegExp(filename);
    const dir = escapeRegExp(filename.slice(0, filename.lastIndexOf('/') + 1));
    const copy = new RegExp(
      `(?:^|[\\s&;])(?:COPY(?:\\s+--\\S+)*|cp(?:\\s+-\\S+)*)\\s+${DOCKER_SCRIPTS_PREFIX}${file}\\s+` +
        `(?:\\./|/app/)?handlers/(?:${file}|${dir})(?=\\s|$)`,
      'm',
    );
    return !copy.test(text);
  });
}

// Relative specifiers of static imports and re-exports, side-effect imports and
// string-literal dynamic import() calls. Bare package specifiers are ignored.
// This is a text scan, not a parser: an import-shaped line inside a comment or
// string adds a requirement (the guard then fails loudly), and a dynamic
// import() of a template literal or variable is not followed.
const RELATIVE_IMPORT_RE =
  /\b(?:import|export)\s+(?:[^'";]*?\sfrom\s*)?['"](\.{1,2}\/[^'"]+)['"]|\bimport\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g;

export function relativeImportSpecifiers(source) {
  return [...String(source).matchAll(RELATIVE_IMPORT_RE)].map((match) => match[1] ?? match[2]);
}

function readText(filePath) {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * The transitive closure of relative imports of the entry files, per scripts
 * root, as sorted root-relative paths with the entry files themselves left out.
 * Imports that leave the root (`../dist/...`) are skipped; the dist guards cover
 * them. A file that cannot be read stays in the result, so the caller reports it
 * as missing instead of losing it.
 */
export function deriveHandlerSupportFilenames(roots, entryFilenames = HANDLER_COMPAT_ENTRY_FILENAMES) {
  const found = new Set();
  for (const root of new Set(roots.map((value) => resolve(value)))) {
    const queue = entryFilenames.filter((filename) => existsSync(join(root, filename)));
    const seen = new Set(queue);
    while (queue.length > 0) {
      const current = queue.shift();
      const text = readText(join(root, current));
      if (text === undefined) continue;
      for (const specifier of relativeImportSpecifiers(text)) {
        const target = relative(root, resolve(root, dirname(current), specifier)).replace(/\\/g, '/');
        if (target === '..' || target.startsWith('../') || isAbsolute(target) || seen.has(target)) continue;
        seen.add(target);
        found.add(target);
        queue.push(target);
      }
    }
  }
  for (const entry of entryFilenames) found.delete(entry);
  return [...found].sort();
}
