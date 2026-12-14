/**
 * Shared registry for the canonical JSON freeze (#2628,
 * docs/specs/canonical-json-contract/spec.md).
 *
 * Lists every function whose output can feed a hash, an id, or a signature,
 * loads each one, and runs vector inputs through it. The freeze check compares
 * the outcomes with fixtures/canonical-json/freeze-v1.json; nothing here
 * decides what the bytes should be.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

export const FIXTURE_REL = 'fixtures/canonical-json/freeze-v1.json';

/**
 * `module` + `exportName` load a built or plain ES module export. `extract`
 * evaluates the named top-level function from `source` in an isolated vm
 * context, for a script that runs its own work when imported.
 */
export const IMPLEMENTATIONS = [
  { id: 'attestation.canonicalizeJson', source: 'packages/attestation/src/agent-card-signing.ts', name: 'canonicalizeJson', module: 'packages/attestation/dist/agent-card-signing.js', exportName: 'canonicalizeJson' },
  { id: 'offline-verify.canonicalizeJson', source: 'scripts/lib/a2a-offline-verify.mjs', name: 'canonicalizeJson', module: 'scripts/lib/a2a-offline-verify.mjs', exportName: 'canonicalizeJson' },
  { id: 'broker.value-guards.stableStringify', source: 'packages/broker/src/core/value-guards.ts', name: 'stableStringify', module: 'packages/broker/dist/core/value-guards.js', exportName: 'stableStringify' },
  { id: 'review-lifecycle.canonicalize', source: 'packages/review-lifecycle/src/canonical-json.ts', name: 'canonicalize', module: 'packages/review-lifecycle/dist/canonical-json.js', exportName: 'canonicalize' },
  { id: 'review-lifecycle.scorecard.canonicalJson', source: 'packages/review-lifecycle/src/scorecard.ts', name: 'canonicalJson', module: 'packages/review-lifecycle/dist/scorecard.js', exportName: 'scorecardCanonicalJson' },
  { id: 'conformance-lib.canonicalize', source: 'test/conformance/lib/canonical-json.mjs', name: 'canonicalize', module: 'test/conformance/lib/canonical-json.mjs', exportName: 'canonicalize' },
  { id: 'docker-runner.source-public-preflight.stableStringify', source: 'packages/docker-runner/src/source-public-preflight.ts', name: 'stableStringify', module: 'packages/docker-runner/dist/source-public-preflight.js', exportName: 'sourcePublicPreflightStableStringify' },
  { id: 'broker.idempotency-gate.canonicalJsonString', source: 'packages/broker/src/shared-state-idempotency-gate-v1.ts', name: 'canonicalJsonString', module: 'packages/broker/dist/shared-state-idempotency-gate-v1.js', exportName: 'canonicalJsonString' },
  { id: 'broker-scripts.migration-rehearsal-v1.canonicalJsonString', source: 'packages/broker/scripts/migration-rehearsal-v1.mjs', name: 'canonicalJsonString', extract: true },
  { id: 'docker-runner.execution-proof.stableJsonStringify', source: 'packages/docker-runner/src/execution-proof.ts', name: 'stableJsonStringify', module: 'packages/docker-runner/dist/execution-proof.js', exportName: 'stableJsonStringify' },
  { id: 'broker.terminal-brief-evidence.stableStringify', source: 'packages/broker/src/github/terminal-brief-evidence.ts', name: 'stableStringify', module: 'packages/broker/dist/github/terminal-brief-evidence.js', exportName: 'terminalBriefManifestStableStringify' },
  { id: 'task-assign-entrypoint.stableJson', source: 'scripts/lib/task-assign-entrypoint.mjs', name: 'stableJson', module: 'scripts/lib/task-assign-entrypoint.mjs', exportName: 'stableJson' },
  { id: 'routing-corpus.canonicalJson', source: 'scripts/lib/a2a-routing-corpus.mjs', name: 'canonicalJson', module: 'scripts/lib/a2a-routing-corpus.mjs', exportName: 'routingCorpusCanonicalJson' },
  { id: 'broker.task-attempt.canonicalTaskAttemptJson', source: 'packages/broker/src/task-attempt/record.ts', name: 'canonicalTaskAttemptJson', module: 'packages/broker/dist/task-attempt/record.js', exportName: 'canonicalTaskAttemptJson' },
  { id: 'broker.wave-plan-dag-v2.digest', source: 'packages/broker/src/wave-plan-dag-v2/digest.ts', name: 'canonicalizeWavePlanDagV2Json', module: 'packages/broker/dist/wave-plan-dag-v2/digest.js', exportName: 'canonicalizeWavePlanDagV2Json' },
  { id: 'broker.wave-plan-dag-v2.record-store', source: 'packages/broker/src/wave-plan-dag-v2/record-store.ts', name: 'canonicalContentJson', module: 'packages/broker/dist/wave-plan-dag-v2/record-store.js', exportName: 'wavePlanRecordContentJson' },
  // Not a sorting canonicalizer: plain JSON.stringify (insertion order) hashed
  // into an id. Pinned through its id output with the fixed prefix "pin".
  { id: 'broker.dialectic-lite.stableId', source: 'packages/broker/src/core/completion/a2a-dialectic-lite-finalizer.ts', name: 'stableId', module: 'packages/broker/dist/core/completion/a2a-dialectic-lite-finalizer.js', exportName: 'dialecticLiteStableId', call: (fn, value) => fn('pin', value) },
];

/** Built package outputs the registry imports (the freeze check builds them when missing). */
export const DIST_FILES = {
  attestation: ['packages/attestation/dist/agent-card-signing.js'],
  'review-lifecycle': ['packages/review-lifecycle/dist/canonical-json.js', 'packages/review-lifecycle/dist/scorecard.js'],
  'docker-runner': ['packages/docker-runner/dist/source-public-preflight.js', 'packages/docker-runner/dist/execution-proof.js'],
  broker: [
    'packages/broker/dist/core/value-guards.js',
    'packages/broker/dist/shared-state-idempotency-gate-v1.js',
    'packages/broker/dist/github/terminal-brief-evidence.js',
    'packages/broker/dist/task-attempt/record.js',
    'packages/broker/dist/wave-plan-dag-v2/digest.js',
    'packages/broker/dist/wave-plan-dag-v2/record-store.js',
    'packages/broker/dist/core/completion/a2a-dialectic-lite-finalizer.js',
  ],
};

/** Top-level definitions the variant guard looks for. */
export const DEFINITION_PATTERN =
  /^(?:export\s+)?(?:async\s+)?(?:function\s+|const\s+)(stableStringify\w*|stableJson\w*|canonical\w*Json\w*|canonicalize\w*|canonicalJsonString|stableId)\b/gm;

/** Directories the variant guard scans (recursively; tests, dist and node_modules skipped). */
export const SCAN_ROOTS = ['packages', 'scripts', 'test/conformance/lib'];

function extractTopLevelFunction(sourceText, name, file) {
  const start = sourceText.search(new RegExp(`^function ${name}\\(`, 'm'));
  if (start < 0) throw new Error(`${file}: top-level function ${name} not found`);
  const end = sourceText.indexOf('\n}\n', start);
  if (end < 0) throw new Error(`${file}: end of function ${name} not found`);
  return sourceText.slice(start, end + 2);
}

/** Load every registered implementation as `{ ...entry, run(value) }`. */
export async function loadImplementations(root) {
  const loaded = [];
  for (const entry of IMPLEMENTATIONS) {
    let fn;
    if (entry.extract) {
      const file = path.join(root, entry.source);
      const code = extractTopLevelFunction(readFileSync(file, 'utf8'), entry.name, entry.source);
      const context = vm.createContext({});
      vm.runInContext(`${code}\nglobalThis.__extracted = ${entry.name};`, context, { filename: file });
      fn = context.__extracted;
    } else {
      const mod = await import(pathToFileURL(path.join(root, entry.module)).href);
      fn = mod[entry.exportName];
    }
    if (typeof fn !== 'function') throw new Error(`${entry.id}: ${entry.exportName ?? entry.name} is not a function`);
    const call = entry.call ?? ((f, value) => f(value));
    loaded.push({ ...entry, run: (value) => call(fn, value) });
  }
  return loaded;
}

/**
 * Vector inputs are JSON. Values JSON cannot carry are tagged objects whose
 * only keys are "$t" (and "v"): undefined, hole (array slot), nan, inf, -inf,
 * -0, date (v = ISO string), map (v = entries), tojson (object whose toJSON
 * returns v), utf16 (v = UTF-16 code units, for strings such as a lone
 * surrogate that strict JSON parsers in other languages reject).
 */
export function decodeInput(encoded) {
  if (Array.isArray(encoded)) {
    const out = new Array(encoded.length);
    encoded.forEach((item, index) => {
      if (isTag(item) && item.$t === 'hole') return;
      out[index] = decodeInput(item);
    });
    return out;
  }
  if (encoded !== null && typeof encoded === 'object') {
    if (isTag(encoded)) return decodeTag(encoded);
    const out = {};
    for (const [key, value] of Object.entries(encoded)) out[key] = decodeInput(value);
    return out;
  }
  return encoded;
}

function isTag(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.includes('$t') && keys.every((key) => key === '$t' || key === 'v');
}

function decodeTag(tag) {
  switch (tag.$t) {
    case 'undefined': return undefined;
    case 'nan': return Number.NaN;
    case 'inf': return Number.POSITIVE_INFINITY;
    case '-inf': return Number.NEGATIVE_INFINITY;
    case '-0': return -0;
    case 'date': return new Date(tag.v);
    case 'map': return new Map(tag.v);
    case 'tojson': return { toJSON: () => decodeInput(tag.v) };
    case 'utf16': return String.fromCharCode(...tag.v);
    default: throw new Error(`unknown vector tag ${tag.$t}`);
  }
}

/** Run one implementation on one decoded input: `{ out, sha256 }`, `{ throws: true }`, or `{ type }` for a non-string result. */
export function outcomeOf(impl, value) {
  let out;
  try {
    out = impl.run(value);
  } catch {
    return { throws: true };
  }
  if (typeof out !== 'string') return { type: typeof out };
  return { out, sha256: createHash('sha256').update(out, 'utf8').digest('hex') };
}
