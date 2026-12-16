// What the handlers/ compat path is made of (#2622, #2621).
//
// A worker runs the task handler from handlers/a2a-task-handler.mjs and the
// hermes analysis bridge from handlers/hermes-a2a-analysis-bridge.mjs, so every
// file in their relative ESM import closure must be deployed beside them, or the
// handler dies with ERR_MODULE_NOT_FOUND. worker-artifact-rollout-guard.mjs
// checks that closure. It used to be a hand-maintained list, which had missed
// lib/patch-pr-metadata.mjs since #2569; it is now derived from the import graph.
//
// Entry files (#2621). The fixed core below is what a worker runs from
// handlers/ directly; the hermes bridge is reached through a *_BIN variable
// that points at its handlers/ copy, so no scan of the handler can find it.
// On top of the core, a file in the closure that resolves a sibling script next
// to itself with `new URL('./<name>.mjs', import.meta.url)` makes that script a
// launched entry: run from handlers/, the sibling resolves to
// handlers/<name>.mjs and its own imports to handlers/, too. That is how the
// handler launches its in-repo default analysis bridge, so a lib module that
// bridge starts importing is now required without editing a list here.
// Launches are followed transitively. A launched file joins the support list
// only when something also imports it: the file itself is optional (the broker
// image ships only the hermes bridge, and the handler's preflight reports a
// missing default bridge), its imports are not.
//
// Not derived from every *-a2a-analysis-bridge.mjs / *-a2a-patch-bridge.mjs in
// the scripts root: a bridge selected by a *_BIN variable runs from wherever the
// variable points (scripts/ in a normal rollout; the guard checks that path
// separately), so its imports do not resolve against handlers/, and requiring
// them would make the image copy modules into handlers/ that nothing there loads.
// A bridge that is configured to run from handlers/ belongs in the core list.
//
// Limits of the sibling scan:
// - Not followed: other ways to resolve a sibling (join(dirname(...)), or a
//   template literal, a variable or a specifier without ./ passed to new URL),
//   and .js/.cjs siblings.
// - `import(new URL('./x.mjs', import.meta.url))` and
//   `new Worker(new URL('./x.mjs', import.meta.url))` match the same pattern and
//   are treated like a launch, so the file itself counts as optional although it
//   must exist at runtime. None exists in the repo today; a closure file that
//   adds one should import the file statically or add it to the core list.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

/** The fixed core of the entry files; launched entries are derived on top of it. */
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

// Relative .mjs specifiers resolved against the file's own URL with a string
// literal, `new URL('./x.mjs', import.meta.url)`. Same text-scan caveats as
// RELATIVE_IMPORT_RE.
const SIBLING_SCRIPT_URL_RE = /\bnew\s+URL\(\s*(['"])(\.{1,2}\/[^'"]+\.mjs)\1\s*,\s*import\.meta\.url\s*\)/g;

export function siblingScriptSpecifiers(source) {
  return [...String(source).matchAll(SIBLING_SCRIPT_URL_RE)].map((match) => match[2]);
}

function readText(filePath) {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function uniqueRoots(roots) {
  return new Set(roots.map((value) => resolve(value)));
}

// One root: the files reached by import and by sibling launch from the core
// entries, following both kinds of edge from every file reached.
function scanHandlerCompatClosure(root, coreEntries) {
  const imported = new Set();
  const launched = new Set();
  const queue = coreEntries.filter((filename) => existsSync(join(root, filename)));
  const seen = new Set(queue);
  while (queue.length > 0) {
    const current = queue.shift();
    const text = readText(join(root, current));
    if (text === undefined) continue;
    const edges = [[relativeImportSpecifiers(text), imported], [siblingScriptSpecifiers(text), launched]];
    for (const [specifiers, reached] of edges) {
      for (const specifier of specifiers) {
        const target = relative(root, resolve(root, dirname(current), specifier)).replace(/\\/g, '/');
        if (target === '..' || target.startsWith('../') || isAbsolute(target)) continue;
        reached.add(target);
        if (seen.has(target)) continue;
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return { imported, launched };
}

/**
 * The entry files, sorted: the fixed core plus every launched entry found in
 * any of the scripts roots. A launched file need not exist.
 */
export function deriveHandlerCompatEntryFilenames(roots, coreEntries = HANDLER_COMPAT_ENTRY_FILENAMES) {
  const entries = new Set(coreEntries);
  for (const root of uniqueRoots(roots)) {
    for (const filename of scanHandlerCompatClosure(root, coreEntries).launched) entries.add(filename);
  }
  return [...entries].sort();
}

/**
 * The transitive closure of relative imports of the entry files, per scripts
 * root, as sorted root-relative paths with the core entries left out.
 * `coreEntryFilenames` is only the fixed core: the launched entries are derived
 * on top of it in each root, and their imports are part of the closure.
 * Imports that leave the root (`../dist/...`) are skipped; the dist guards cover
 * them. A file that cannot be read stays in the result, so the caller reports it
 * as missing instead of losing it.
 */
export function deriveHandlerSupportFilenames(roots, coreEntryFilenames = HANDLER_COMPAT_ENTRY_FILENAMES) {
  const found = new Set();
  for (const root of uniqueRoots(roots)) {
    for (const filename of scanHandlerCompatClosure(root, coreEntryFilenames).imported) found.add(filename);
  }
  for (const entry of coreEntryFilenames) found.delete(entry);
  return [...found].sort();
}
