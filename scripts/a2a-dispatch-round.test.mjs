import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync, spawn } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync, mkdtempSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  runDispatch,
  runJointDispatch,
  MAX_JOINT_ROUNDS,
  validateManifest,
  buildCreateTaskBody,
  deriveLaneId,
  CLASS_CREATED,
  CLASS_ACCEPTED_UNCONFIRMED,
  CLASS_ALREADY_EXISTS,
  CLASS_FAILED,
  CLASS_PREFLIGHT_EXCLUDED,
  A2A_REQUESTER_ROLES,
} from './a2a-dispatch-round.mjs';
import { A2A_REQUESTER_ROLES as BROKER_REQUESTER_ROLES } from '../packages/broker/src/core/transport/requester-role-contract.mjs';
import { RECORD_SCHEMA } from './lib/review-lineage-client.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(__dirname, 'a2a-dispatch-round.mjs');
const MOCK_BROKER = join(__dirname, 'a2a-dispatch-round.mock-broker.mjs');
const SECRET = 'edge-secret-do-not-leak-9f3a';

/**
 * Spawn the standalone mock broker as its own process (required for child-
 * process CLI tests — an in-process server would deadlock under spawnSync).
 */
function startBrokerProcess(mode) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MOCK_BROKER, mode], { stdio: ['ignore', 'pipe', 'inherit'] });
    let buf = '';
    const timer = setTimeout(() => reject(new Error('mock broker did not start')), 5000);
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timer);
        const { port } = JSON.parse(buf.slice(0, nl));
        resolve({ url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => { child.once('exit', r); child.kill(); }) });
      }
    });
    child.on('error', reject);
  });
}

// ─── Mock broker (node:http) ─────────────────────────────────────────────────

/**
 * Build a local mock broker.
 * @param {object} behavior
 *   behavior.post(req, body) => { status, json } controls POST /tasks per call.
 *   behavior.store is a Map of taskId -> task used to back GET /tasks/:id.
 */
function startMockBroker(behavior) {
  const store = behavior.store ?? new Map();
  let postCalls = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const send = (status, obj) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(obj == null ? '' : JSON.stringify(obj));
      };
      const url = req.url ?? '';
      if (req.method === 'POST' && url === '/tasks') {
        const body = raw ? JSON.parse(raw) : {};
        const result = behavior.post(body, { call: postCalls++ , store });
        return send(result.status, result.json);
      }
      if (req.method === 'GET' && url.startsWith('/tasks/')) {
        const id = decodeURIComponent(url.slice('/tasks/'.length));
        if (store.has(id)) return send(200, store.get(id));
        return send(404, { error: { code: 'not_found' } });
      }
      return send(404, { error: { code: 'not_found' } });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        store,
        getPostCalls: () => postCalls,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function makeManifest(brokerUrl, laneCount = 3) {
  return {
    roundId: 'pr-review-r2-20260612-195514',
    brokerUrl,
    requester: { id: 'libero', role: 'operator' },
    defaults: { intent: 'pr-review' },
    lanes: Array.from({ length: laneCount }, (_, i) => ({
      target: { id: `worker-${i + 1}`, role: 'analyst' },
      message: `Please review lane ${i + 1}`,
    })),
  };
}

// ─── validateManifest / deriveLaneId ─────────────────────────────────────────

test('deriveLaneId uses explicit id, else roundId:order', () => {
  assert.equal(deriveLaneId('r1', { id: 'explicit' }, 2), 'explicit');
  assert.equal(deriveLaneId('r1', {}, 2), 'r1:2');
});

test('validateManifest stamps parent-round metadata and derives ids', () => {
  const { errors, lanes } = validateManifest(makeManifest('http://x', 3));
  assert.equal(errors.length, 0);
  assert.equal(lanes.length, 3);
  assert.equal(lanes[0].id, 'pr-review-r2-20260612-195514:1');
  assert.equal(lanes[1].payload.parentRoundOrder, 2);
  assert.equal(lanes[1].payload.parentRoundTotal, 3);
  assert.equal(lanes[1].payload.parentRoundId, 'pr-review-r2-20260612-195514');
});

test('validateManifest honors explicit parentRoundOrder in lane payload', () => {
  const m = makeManifest('http://x', 2);
  m.lanes[0].payload = { parentRoundOrder: 9 };
  const { lanes } = validateManifest(m);
  assert.equal(lanes[0].payload.parentRoundOrder, 9);
  assert.equal(lanes[0].payload.parentRoundTotal, 2);
});

test('validateManifest stamps planDecidedAt identically on every lane when absent (#2207)', () => {
  const { errors, lanes } = validateManifest(makeManifest('http://x', 3));
  assert.deepEqual(errors, []);
  for (const lane of lanes) {
    assert.equal(typeof lane.payload.planDecidedAt, 'string');
    assert.ok(!Number.isNaN(Date.parse(lane.payload.planDecidedAt)), 'planDecidedAt must parse as an ISO timestamp');
    assert.equal(lane.payload.planDecidedAt, lanes[0].payload.planDecidedAt, 'every lane in a round shares one decision instant');
  }
  assert.ok(Date.parse(lanes[0].payload.planDecidedAt) <= Date.now() + 1000);
});

test('validateManifest never overwrites an explicit planDecidedAt (#2207)', () => {
  const m = makeManifest('http://x', 2);
  m.defaults.payload = { planDecidedAt: '2026-01-01T00:00:00.000Z' };
  m.lanes[1].payload = { planDecidedAt: '2026-02-02T00:00:00.000Z' };
  const { errors, lanes } = validateManifest(m);
  assert.deepEqual(errors, []);
  assert.equal(lanes[0].payload.planDecidedAt, '2026-01-01T00:00:00.000Z', 'defaults.payload stamp wins when lane does not set one');
  assert.equal(lanes[1].payload.planDecidedAt, '2026-02-02T00:00:00.000Z', 'lane payload stamp wins over defaults');
});

test('validateManifest: absent retrieval blocks stay absent and produce no errors (#2017)', () => {
  const { errors, lanes } = validateManifest(makeManifest('http://x', 2));
  assert.equal(errors.length, 0);
  assert.equal(lanes.every((lane) => lane.retrieval === undefined), true);
});

test('validateManifest: valid retrieval block resolves from defaults and carries to the lane (#2017)', () => {
  const m = makeManifest('http://x', 2);
  m.defaults.retrieval = { allowedHosts: ['docs.example.com'], maxRequests: 3, maxBytes: 50000, phases: ['thesis', 'antithesis'] };
  const { errors, lanes } = validateManifest(m);
  assert.deepEqual(errors, []);
  assert.deepEqual(lanes[0].retrieval, m.defaults.retrieval);
});

test('validateManifest: lane-level retrieval overrides defaults and is validated (#2017)', () => {
  const m = makeManifest('http://x', 1);
  m.defaults.retrieval = { allowedHosts: ['docs.example.com'] };
  m.lanes[0].retrieval = { allowedHosts: ['papers.example.org'], maxRequests: 2 };
  const { errors, lanes } = validateManifest(m);
  assert.deepEqual(errors, []);
  assert.deepEqual(lanes[0].retrieval, { allowedHosts: ['papers.example.org'], maxRequests: 2 });
});

test('validateManifest: invalid retrieval blocks fail closed with classified errors (#2017)', () => {
  const m = makeManifest('http://x', 1);
  m.defaults.retrieval = { allowedHosts: ['localhost'] };
  const defaulted = validateManifest(m);
  assert.match(defaulted.errors.join('\n'), /defaults\.retrieval\.allowedHosts\[0\].*denied/);

  const m2 = makeManifest('http://x', 1);
  m2.lanes[0].retrieval = { allowedHosts: ['https://docs.example.com'], maxRequests: -1 };
  const laneLevel = validateManifest(m2);
  const joined = laneLevel.errors.join('\n');
  assert.match(joined, /lanes\[0\]\.retrieval\.allowedHosts\[0\]/);
  assert.match(joined, /maxRequests/);
});

test('buildCreateTaskBody includes the resolved retrieval block when present (#2017)', () => {
  const m = makeManifest('http://x', 1);
  m.defaults.retrieval = { allowedHosts: ['docs.example.com'] };
  const { lanes } = validateManifest(m);
  const body = buildCreateTaskBody(m, lanes[0]);
  assert.deepEqual(body.retrieval, { allowedHosts: ['docs.example.com'] });

  const plain = makeManifest('http://x', 1);
  const { lanes: plainLanes } = validateManifest(plain);
  const plainBody = buildCreateTaskBody(plain, plainLanes[0]);
  assert.equal('retrieval' in plainBody, false);
});

// ─── runDispatch: dry-run ────────────────────────────────────────────────────

test('dispatcher consumes the broker requester-role contract without drift', () => {
  assert.strictEqual(A2A_REQUESTER_ROLES, BROKER_REQUESTER_ROLES);
  assert.deepEqual(A2A_REQUESTER_ROLES, [
    'hub',
    'live-trader',
    'researcher',
    'analyst',
    'operator',
    'publisher',
    'reviewer',
    'orchestrator',
  ]);
});

test('dry-run accepts every broker requester role for requester and target', async () => {
  for (const role of A2A_REQUESTER_ROLES) {
    const manifest = makeManifest('http://unused', 1);
    manifest.requester.role = role;
    manifest.lanes[0].target.role = role;

    const out = await runDispatch(manifest, { dryRun: true });
    assert.equal(out.exitCode, 0, `${role} should pass`);
  }
});

test('invalid requester role fails locally with the broker allowed set and no POST', async () => {
  const manifest = makeManifest('http://unused', 1);
  manifest.requester.role = 'stranger';
  const expectedErrors = [
    'requester.role must be one of: hub, live-trader, researcher, analyst, operator, publisher, reviewer, orchestrator',
  ];
  let fetchCalls = 0;

  const dryRunOut = await runDispatch(manifest, { dryRun: true });
  assert.equal(dryRunOut.exitCode, 1);
  assert.deepEqual(dryRunOut.errors, expectedErrors);

  const out = await runDispatch(manifest, {
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('validation must prevent network access');
    },
    secret: SECRET,
  });

  assert.equal(out.exitCode, 1);
  assert.deepEqual(out.errors, expectedErrors);
  assert.equal(fetchCalls, 0);
});

test('invalid target role fails locally with the broker allowed set and no POST', async () => {
  const manifest = makeManifest('http://unused', 1);
  manifest.lanes[0].target.role = 'stranger';
  const expectedErrors = [
    'lanes[0].target.role must be one of: hub, live-trader, researcher, analyst, operator, publisher, reviewer, orchestrator',
  ];
  let fetchCalls = 0;

  const dryRunOut = await runDispatch(manifest, { dryRun: true });
  assert.equal(dryRunOut.exitCode, 1);
  assert.deepEqual(dryRunOut.errors, expectedErrors);

  const out = await runDispatch(manifest, {
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('validation must prevent network access');
    },
    secret: SECRET,
  });

  assert.equal(out.exitCode, 1);
  assert.deepEqual(out.errors, expectedErrors);
  assert.equal(fetchCalls, 0);
});

test('dry-run validates and plans without network', async () => {
  const out = await runDispatch(makeManifest('http://unused', 2), { dryRun: true });
  assert.equal(out.exitCode, 0);
  assert.equal(out.mode, 'dry-run');
  assert.equal(out.lanes.length, 2);
});

test('dry-run plan exposes planDecidedAt in the planned payload (#2207)', async () => {
  const out = await runDispatch(makeManifest('http://unused', 2), { dryRun: true });
  assert.equal(out.exitCode, 0);
  assert.equal(out.lanes.length, 2);
  for (const planned of out.lanes) {
    assert.equal(typeof planned.payload.planDecidedAt, 'string');
    assert.equal(planned.payload.planDecidedAt, out.lanes[0].payload.planDecidedAt);
  }
});

test('dry-run rejects duplicate lane ids', async () => {
  const m = makeManifest('http://unused', 2);
  m.lanes[0].id = 'dup';
  m.lanes[1].id = 'dup';
  const out = await runDispatch(m, { dryRun: true });
  assert.equal(out.exitCode, 1);
  assert.ok(out.errors.some((e) => /duplicate lane id/.test(e)));
});

test('dry-run rejects empty message', async () => {
  const m = makeManifest('http://unused', 1);
  m.lanes[0].message = '   ';
  const out = await runDispatch(m, { dryRun: true });
  assert.equal(out.exitCode, 1);
  assert.ok(out.errors.some((e) => /message is required/.test(e)));
});

test('dry-run rejects source-only analysis lanes whose sourceBundle has no files array', async () => {
  const m = makeManifest('http://unused', 1);
  m.lanes[0].payload = {
    mode: 'analysis-only',
    sourceOnly: true,
    readOnlyValidation: true,
    sourceBundle: {
      roundId: 'r1',
      sourceSnippets: [{ path: 'packages/broker/src/server.ts', content: 'snippet only' }],
    },
  };
  const out = await runDispatch(m, { dryRun: true });
  assert.equal(out.exitCode, 1);
  assert.ok(out.errors.some((e) => /sourceBundle\.files must be a non-empty array/.test(e)));
});

test('dry-run accepts source-only analysis lanes with files carrying path and content', async () => {
  const m = makeManifest('http://unused', 1);
  m.lanes[0].payload = {
    mode: 'analysis-only',
    sourceOnly: true,
    readOnlyValidation: true,
    sourceBundle: {
      roundId: 'r1',
      files: [{ path: 'packages/broker/src/server.ts', content: 'export const ok = true;\n' }],
    },
  };
  const out = await runDispatch(m, { dryRun: true });
  assert.equal(out.exitCode, 0);
});

test('dry-run accepts source-only analysis file contentText as canonical content', async () => {
  const m = makeManifest('http://unused', 1);
  m.lanes[0].payload = {
    mode: 'analysis-only',
    sourceOnly: true,
    readOnlyValidation: true,
    sourceBundle: {
      roundId: 'r1',
      files: [{ path: 'packages/broker/src/server.ts', contentText: 'export const ok = true;\n' }],
    },
  };
  const out = await runDispatch(m, { dryRun: true });
  assert.equal(out.exitCode, 0);
});


test('dry-run accepts the #960 canonical sourceBundle projection contract fixture', async () => {
  const fixtureUrl = new URL('../fixtures/contract/source-bundle-projection-guard.json', import.meta.url);
  const fixture = JSON.parse(readFileSync(fixtureUrl, 'utf8'));
  const m = makeManifest('http://unused', fixture.lanes.length);
  m.roundId = fixture.roundId;
  m.defaults.intent = 'analyze';
  m.defaults.terminalBrief = { notificationOwnership: 'parent' };
  m.defaults.payload = {
    originBrokerId: 'brokerAlpha',
    brokerOfRecordId: 'brokerAlpha',
    operatorFacingOwner: 'parent',
  };
  m.lanes = fixture.lanes.map((lane) => ({
    id: lane.id,
    target: lane.target,
    intent: lane.intent,
    message: `Validate source bundle projection fixture lane ${lane.id}`,
    payload: lane.payload,
  }));

  const out = await runDispatch(m, { dryRun: true });
  assert.equal(out.exitCode, 0, out.errors.join('\n'));
  assert.equal(out.lanes.length, 2);
  assert.equal(out.lanes[0].payload.sourceBundle.files.length, 2);
  assert.equal(out.lanes[1].payload.supplementOf, 'a2a-960-sourcebundle-contract-fixture-2-blocked');
  assert.ok(out.lanes.every((lane) => lane.intent === 'analyze'));
  assert.ok(out.lanes.every((lane) => lane.payload.mode === 'analysis-only'));
  assert.ok(out.lanes.every((lane) => lane.payload.sourceOnly === true));
  assert.ok(out.lanes.every((lane) => lane.payload.noLive === true));
});

test('dry-run rejects source-only analysis files without path or content', async () => {
  const missingPath = makeManifest('http://unused', 1);
  missingPath.lanes[0].payload = {
    sourceBundle: { files: [{ content: 'const ok = true;\n' }] },
  };
  const missingPathOut = await runDispatch(missingPath, { dryRun: true });
  assert.equal(missingPathOut.exitCode, 1);
  assert.ok(missingPathOut.errors.some((e) => /sourceBundle\.files\[0\]\.path is required/.test(e)));

  const missingContent = makeManifest('http://unused', 1);
  missingContent.lanes[0].payload = {
    sourceBundle: { files: [{ path: 'packages/broker/src/server.ts' }] },
  };
  const missingContentOut = await runDispatch(missingContent, { dryRun: true });
  assert.equal(missingContentOut.exitCode, 1);
  assert.ok(missingContentOut.errors.some((e) => /sourceBundle\.files\[0\]\.content or .*contentText is required/.test(e)));
});

test('dry-run rejects legacy a2ad-review intent without explicit analysis bridge mode (#958)', async () => {
  const m = makeManifest('http://unused', 1);
  m.defaults.intent = 'a2ad-review';
  m.lanes[0].payload = {
    roundMode: 'a2ad',
    sourceOnly: true,
    noLive: true,
    sourceBundle: { files: [{ path: 'README.md', content: '# A2A Nexus\n' }] },
  };

  const out = await runDispatch(m, { dryRun: true });
  assert.equal(out.exitCode, 1);
  assert.ok(out.errors.some((e) => /intent=analyze.*payload\.mode=analysis-only/i.test(e)), out.errors.join('\n'));
});

function makeA2adAnalysisManifest(brokerUrl) {
  const m = makeManifest(brokerUrl, 1);
  m.defaults.intent = 'analyze';
  m.defaults.terminalBrief = { notificationOwnership: 'parent' };
  m.defaults.payload = {
    mode: 'analysis-only',
    roundMode: 'a2ad',
    sourceOnly: true,
    noLive: true,
    originBrokerId: 'brokerAlpha',
    brokerOfRecordId: 'brokerAlpha',
    operatorFacingOwner: 'parent',
    sourceBundle: { files: [{ path: 'README.md', content: '# A2A Nexus\n' }] },
  };
  return m;
}

test('dry-run accepts A2AD opinion lanes only as analyze + analysis-only (#958)', async () => {
  const m = makeA2adAnalysisManifest('http://unused');

  const out = await runDispatch(m, { dryRun: true });
  assert.equal(out.exitCode, 0, out.errors.join('\n'));
  assert.equal(out.lanes[0].intent, 'analyze');
  assert.equal(out.lanes[0].payload.mode, 'analysis-only');
});

test('dry-run rejects A2AD analysis lanes missing live broker Terminal Brief ownership metadata (#963)', async () => {
  const cases = [
    ['payload.originBrokerId', (m) => { delete m.defaults.payload.originBrokerId; }, /payload\.originBrokerId is required for A2AD analysis lanes/],
    ['payload.brokerOfRecordId', (m) => { delete m.defaults.payload.brokerOfRecordId; }, /payload\.brokerOfRecordId is required for A2AD analysis lanes/],
    ['payload.operatorFacingOwner', (m) => { delete m.defaults.payload.operatorFacingOwner; }, /payload\.operatorFacingOwner is required for A2AD analysis lanes/],
    ['terminalBrief.notificationOwnership', (m) => { delete m.defaults.terminalBrief.notificationOwnership; }, /terminalBrief\.notificationOwnership is required for A2AD analysis lanes/],
  ];

  for (const [name, mutate, pattern] of cases) {
    const m = makeA2adAnalysisManifest('http://unused');
    mutate(m);
    const out = await runDispatch(m, { dryRun: true });
    assert.equal(out.exitCode, 1, `${name} should fail dry-run`);
    assert.ok(out.errors.some((e) => pattern.test(e)), `${name} error not found in: ${out.errors.join('\n')}`);
  }
});

test('dry-run requires A2AD ownership metadata even when a source-only workModeDecision is present (#963)', async () => {
  const m = makeA2adAnalysisManifest('http://unused');
  m.defaults.payload.workModeDecision = {
    mode: 'team1',
    idempotencyKey: 'a2ad-analysis-r1',
    finalizerOwner: 'brokerAlpha',
    generatedAt: '2026-06-21T00:00:00Z',
    capacityState: 'healthy',
    capacitySnapshotSource: 'fixture',
    capacitySnapshotAt: '2026-06-21T00:00:00Z',
    sourceOnlyDecision: true,
    workerDispatchAllowedByThisPacket: false,
  };
  delete m.defaults.payload.originBrokerId;

  const out = await runDispatch(m, { dryRun: true });
  assert.equal(out.exitCode, 1);
  assert.ok(out.errors.some((e) => /payload\.originBrokerId is required for A2AD analysis lanes/.test(e)), out.errors.join('\n'));
});

test('dry-run rejects pure A2AD opinion lanes routed through GitHub evidence modes (#958)', async () => {
  const m = makeManifest('http://unused', 1);
  m.defaults.intent = 'analyze';
  m.lanes[0].payload = {
    mode: 'github-verify',
    roundMode: 'a2ad',
    sourceOnly: true,
    noLive: true,
    sourceBundle: { files: [{ path: 'README.md', content: '# A2A Nexus\n' }] },
  };

  const out = await runDispatch(m, { dryRun: true });
  assert.equal(out.exitCode, 1);
  assert.ok(out.errors.some((e) => /pure A2AD opinion.*analysis-only.*GitHub evidence/i.test(e)), out.errors.join('\n'));
});

function makeGitHubVerifyManifest(brokerUrl) {
  const manifest = makeManifest(brokerUrl, 1);
  manifest.roundId = 'a2a-github-verify-r1';
  manifest.requester = { id: 'brokerAlpha', role: 'operator' };
  manifest.defaults = {
    intent: 'verify',
    taskOrigin: 'github',
    workspace: { nodeId: 'workerGamma', workspaceId: 'workspace-workerGamma' },
    terminalBrief: { notificationOwnership: 'parent' },
    payload: {
      mode: 'github-verify',
      repo: 'jinwon-int/a2a-nexus',
      issue: '#869',
      readOnlyValidation: true,
      sourceOnly: true,
      noLive: true,
      originBrokerId: 'brokerAlpha',
      brokerOfRecordId: 'brokerAlpha',
      operatorFacingOwner: 'parent',
      workModeDecision: {
        mode: 'team1',
        idempotencyKey: 'a2a-github-verify-r1-workerGamma',
        finalizerOwner: 'brokerAlpha',
        generatedAt: '2026-06-17T00:00:00Z',
        capacityState: 'healthy',
        capacitySnapshotSource: 'fixture',
        capacitySnapshotAt: '2026-06-17T00:00:00Z',
        sourceOnlyDecision: true,
        workerDispatchAllowedByThisPacket: false,
      },
    },
  };
  manifest.lanes[0] = {
    target: { id: 'workerGamma', role: 'analyst' },
    assignedWorkerId: 'workerGamma',
    message: 'Validate issue #869 with a read-only GitHub verify lane',
  };
  return manifest;
}

test('dry-run rejects GitHub verify lanes missing broker-required schema fields (#869)', async () => {
  const missingTaskOrigin = makeGitHubVerifyManifest('http://unused');
  delete missingTaskOrigin.defaults.taskOrigin;
  const missingTaskOriginOut = await runDispatch(missingTaskOrigin, { dryRun: true });
  assert.equal(missingTaskOriginOut.exitCode, 1);
  assert.ok(missingTaskOriginOut.errors.some((e) => /taskOrigin.*github/.test(e)));

  const missingWorkspace = makeGitHubVerifyManifest('http://unused');
  delete missingWorkspace.defaults.workspace.workspaceId;
  const missingWorkspaceOut = await runDispatch(missingWorkspace, { dryRun: true });
  assert.equal(missingWorkspaceOut.exitCode, 1);
  assert.ok(missingWorkspaceOut.errors.some((e) => /workspace\.workspaceId/.test(e)));

  const missingWorkModeDecision = makeGitHubVerifyManifest('http://unused');
  delete missingWorkModeDecision.defaults.payload.workModeDecision;
  const missingWorkModeDecisionOut = await runDispatch(missingWorkModeDecision, { dryRun: true });
  assert.equal(missingWorkModeDecisionOut.exitCode, 1);
  assert.ok(missingWorkModeDecisionOut.errors.some((e) => /workModeDecision/.test(e)));
});

test('dry-run stamps GitHub verify parent-round and ownership metadata (#869)', async () => {
  const out = await runDispatch(makeGitHubVerifyManifest('http://unused'), { dryRun: true });
  assert.equal(out.exitCode, 0);
  const lane = out.lanes[0];
  assert.equal(lane.taskOrigin, 'github');
  assert.deepEqual(lane.workspace, { nodeId: 'workerGamma', workspaceId: 'workspace-workerGamma' });
  assert.equal(lane.parentRoundId, 'a2a-github-verify-r1');
  assert.equal(lane.parentRoundTotal, 1);
  assert.equal(lane.parentRoundOrder, 1);
  assert.equal(lane.payload.parentRoundId, 'a2a-github-verify-r1');
  assert.equal(lane.payload.parentRoundTotal, 1);
  assert.equal(lane.payload.parentRoundOrder, 1);
  assert.equal(lane.payload.operatorFacingOwner, 'parent');
  assert.deepEqual(lane.terminalBrief, { notificationOwnership: 'parent' });
});

// ─── runDispatch: live (mock broker) ─────────────────────────────────────────

function makeGitHubPatchManifest(brokerUrl) {
  const manifest = makeManifest(brokerUrl, 1);
  manifest.roundId = 'a2a-github-patch-r1';
  manifest.requester = { id: 'brokerAlpha', role: 'operator' };
  manifest.defaults = {
    intent: 'propose_patch',
    taskOrigin: 'github',
    workspace: { nodeId: 'brokerAlpha', workspaceId: 'workspace-shared' },
    terminalBrief: { notificationOwnership: 'parent' },
    payload: {
      mode: 'github-propose-patch',
      repo: 'jinwon-int/a2a-nexus',
      issue: '#884',
      issueNumber: 884,
      runId: 'a2a-github-patch-r1',
    },
  };
  manifest.lanes[0] = {
    target: { id: 'workerDelta', role: 'analyst' },
    assignedWorkerId: 'workerDelta',
    message: 'Propose a source-only patch for issue #884',
  };
  return manifest;
}

// Generic synthetic identity for tests only — never a real fleet provider or
// model. The minimal canonical profile shape proves lastVerifiedAt/evidenceId
// are optional for dispatcher proof (#1597).
const TEST_CANARY_PROFILE = {
  capable: true,
  runtime: 'claude-native',
  providerId: 'test-provider-a',
  modelTier: 'test-tier-a',
  availability: 'canary_passed',
};

function addPatchReadyWorker(manifest, workerId = 'workerDelta', options = {}) {
  // Explicit null/array/string profiles must reach the row verbatim, so the
  // presence check is 'in options' rather than a nullish-coalesce.
  const profile = 'implementationCapability' in options
    ? options.implementationCapability
    : (options.omitProfile ? undefined : TEST_CANARY_PROFILE);
  manifest.workerReadiness = {
    rows: [
      {
        node: workerId,
        ok: true,
        githubPatch: 'ok',
        canPatchWorkspace: true,
        canOpenPullRequest: true,
        runnerTrustedOperator: true,
        githubTokenFileReadable: true,
        patchCommandProfile: 'claude-code',
        bridgeMode: 'patch',
        violations: [],
        ...(profile === undefined ? {} : { implementationCapability: profile }),
        ...options.row,
      },
    ],
  };
  return manifest;
}

test('dry-run rejects github-propose-patch lanes without patch-readiness proof (#1034)', async () => {
  const manifest = makeGitHubPatchManifest('http://unused');

  const out = await runDispatch(manifest, { dryRun: true });

  assert.equal(out.exitCode, 1);
  assert.ok(out.errors.some((e) => /github-propose-patch.*workerReadiness.*#1034/.test(e)), out.errors.join('\n'));
});

test('dry-run accepts github-propose-patch lanes with proven PR capability (#1034)', async () => {
  const manifest = addPatchReadyWorker(makeGitHubPatchManifest('http://unused'));

  const out = await runDispatch(manifest, { dryRun: true });

  assert.equal(out.exitCode, 0, out.errors.join('\n'));
});

test('dry-run rejects github-propose-patch lanes whose readiness lacks PR capability (#1034)', async () => {
  const manifest = makeGitHubPatchManifest('http://unused');
  manifest.workerReadiness = {
    rows: [{ node: 'workerDelta', ok: true, githubPatch: 'ok', canPatchWorkspace: true, canOpenPullRequest: false }],
  };

  const out = await runDispatch(manifest, { dryRun: true });

  assert.equal(out.exitCode, 1);
  assert.ok(out.errors.some((e) => /#1034.*canOpenPullRequest/.test(e)), out.errors.join('\n'));
});

// ─── #1597: implementationCapability profile gate on github-propose-patch ────

function patchCapabilityRowWithoutProfile(workerId = 'workerDelta') {
  return {
    node: workerId,
    ok: true,
    githubPatch: 'ok',
    canPatchWorkspace: true,
    canOpenPullRequest: true,
    runnerTrustedOperator: true,
    githubTokenFileReadable: true,
    bridgeMode: 'patch',
    violations: [],
  };
}

test('dry-run rejects a patch-capable readiness row without an implementationCapability profile (#1597)', async () => {
  const manifest = makeGitHubPatchManifest('http://unused');
  manifest.workerReadiness = { rows: [patchCapabilityRowWithoutProfile()] };

  const out = await runDispatch(manifest, { dryRun: true });

  assert.equal(out.exitCode, 1);
  assert.ok(
    out.errors.some((e) => /#1597.*implementationCapability profile is missing or malformed/.test(e)),
    out.errors.join('\n'),
  );
});

test('missing profile fails closed with zero task-create calls (#1597)', async () => {
  const broker = await startMockBroker({
    post: (body, ctx) => {
      ctx.store.set(body.id, { id: body.id, status: 'queued' });
      return { status: 201, json: { task: { id: body.id, status: 'queued' } } };
    },
  });
  try {
    const manifest = makeGitHubPatchManifest(broker.url);
    manifest.workerReadiness = { rows: [patchCapabilityRowWithoutProfile()] };
    const out = await runDispatch(manifest, { fetchImpl: fetch, secret: SECRET });
    assert.equal(out.exitCode, 1);
    assert.equal(broker.getPostCalls(), 0, 'validation must reject before any POST /tasks');
    assert.ok(out.errors.some((e) => /#1597/.test(e)), out.errors.join('\n'));
  } finally {
    await broker.close();
  }
});

test('padded patch modes preserve readiness and no-write gates before task creation (#1597)', async () => {
  const broker = await startMockBroker({
    post: (body, ctx) => {
      ctx.store.set(body.id, { id: body.id, status: 'queued' });
      return { status: 201, json: { task: { id: body.id, status: 'queued' } } };
    },
  });
  try {
    for (const mode of [' github-propose-patch', 'github-propose-patch ', '\tgithub-propose-patch\n']) {
      const missing = addPatchReadyWorker(makeGitHubPatchManifest(broker.url), 'workerDelta', { omitProfile: true });
      missing.defaults.payload.mode = mode;
      const before = broker.getPostCalls();
      const dry = await runDispatch(missing, { dryRun: true });
      const rejected = await runDispatch(missing, { fetchImpl: fetch, secret: SECRET });
      assert.equal(dry.exitCode, 1);
      assert.equal(rejected.exitCode, 1);
      assert.ok(rejected.errors.some((error) => /#1597/.test(error)));
      assert.equal(broker.getPostCalls(), before, 'padded modes must not bypass profile validation');

      const valid = addPatchReadyWorker(makeGitHubPatchManifest(broker.url));
      valid.defaults.payload.mode = mode;
      assert.equal((await runDispatch(valid, { dryRun: true })).exitCode, 0);
      const accepted = await runDispatch(valid, { fetchImpl: fetch, secret: SECRET });
      assert.equal(accepted.exitCode, 0, accepted.errors.join('\n'));
      assert.equal(broker.getPostCalls(), before + 1, 'equivalent valid modes retain handler-compatible behavior');

      for (const flags of [
        { noGitHubWrites: true }, { readOnlyValidation: true }, { noMutation: true },
        { allowGitHubWrites: false }, { patchIntent: false }, { sourceOnly: true },
      ]) {
        const noWrite = addPatchReadyWorker(makeGitHubPatchManifest(broker.url));
        noWrite.allowUnverifiedPatchWorkers = true;
        Object.assign(noWrite.defaults.payload, { mode }, flags);
        const blocked = await runDispatch(noWrite, { fetchImpl: fetch, secret: SECRET });
        assert.equal(blocked.exitCode, 1, JSON.stringify(flags));
        assert.ok(blocked.errors.some((error) => /write-capable/.test(error)));
        assert.equal(broker.getPostCalls(), before + 1, 'readiness override cannot bypass no-write boundary');
      }
    }
  } finally {
    await broker.close();
  }
});

test('dry-run rejects missing, malformed, disabled, and configured profiles (#1597)', async () => {
  const base = { ...TEST_CANARY_PROFILE };
  const cases = [
    ['null profile', null, /implementationCapability profile is missing or malformed/],
    ['array profile', [], /implementationCapability profile is missing or malformed/],
    ['string profile', 'canary_passed', /implementationCapability profile is missing or malformed/],
    ['disabled profile', { ...base, capable: false }, /capable is not true/],
    ['string capable', { ...base, capable: 'true' }, /capable is not true/],
    ['unknown runtime', { ...base, runtime: 'unknown' }, /runtime is not a recognized implementation runtime/],
    ['unrecognized runtime', { ...base, runtime: 'mystery-runtime' }, /runtime is not a recognized implementation runtime/],
    ['absent runtime', { ...base, runtime: undefined }, /runtime is not a recognized implementation runtime/],
    ['blank provider', { ...base, providerId: '   ' }, /providerId is not recorded/],
    ['absent provider', { capable: true, runtime: 'claude-native', modelTier: base.modelTier, availability: 'canary_passed' }, /providerId is not recorded/],
    ['blank model tier', { ...base, modelTier: '' }, /modelTier is not recorded/],
    ['absent model tier', { capable: true, runtime: 'claude-native', providerId: base.providerId, availability: 'canary_passed' }, /modelTier is not recorded/],
    ['configured availability', { ...base, availability: 'configured' }, /availability is not canary_passed/],
    ['entitlement_failed availability', { ...base, availability: 'entitlement_failed' }, /availability is not canary_passed/],
    ['disabled availability', { ...base, availability: 'disabled' }, /availability is not canary_passed/],
    ['unrecognized availability', { ...base, availability: 'ok' }, /availability is not canary_passed/],
    ['absent availability', { capable: true, runtime: 'claude-native', providerId: base.providerId, modelTier: base.modelTier }, /availability is not canary_passed/],
  ];

  for (const [name, profile, pattern] of cases) {
    const manifest = addPatchReadyWorker(makeGitHubPatchManifest('http://unused'), 'workerDelta', { implementationCapability: profile });
    const out = await runDispatch(manifest, { dryRun: true });
    assert.equal(out.exitCode, 1, `${name} profile must fail dry-run`);
    assert.ok(out.errors.some((e) => pattern.test(e)), `${name}: expected ${pattern} in ${out.errors.join('\n')}`);
  }

  const absent = addPatchReadyWorker(makeGitHubPatchManifest('http://unused'), 'workerDelta', { omitProfile: true });
  const absentOut = await runDispatch(absent, { dryRun: true });
  assert.equal(absentOut.exitCode, 1, 'absent profile must fail dry-run');
  assert.ok(absentOut.errors.some((e) => /implementationCapability profile is missing or malformed/.test(e)), absentOut.errors.join('\n'));
});

test('dry-run accepts canonical canary_passed profiles for every supported runtime (#1597)', async () => {
  for (const runtime of ['claude-native', 'codex-native', 'provider-native']) {
    const manifest = addPatchReadyWorker(makeGitHubPatchManifest('http://unused'), 'workerDelta', {
      implementationCapability: { ...TEST_CANARY_PROFILE, runtime },
    });
    const out = await runDispatch(manifest, { dryRun: true });
    assert.equal(out.exitCode, 0, `${runtime} profile must pass: ${out.errors.join('\n')}`);
  }
});

test('canonical canary_passed profile dispatch proceeds to task creation (#1597)', async () => {
  const broker = await startMockBroker({
    post: (body, ctx) => {
      ctx.store.set(body.id, { id: body.id, status: 'queued' });
      return { status: 201, json: { task: { id: body.id, status: 'queued' } } };
    },
  });
  try {
    const manifest = addPatchReadyWorker(makeGitHubPatchManifest(broker.url));
    const out = await runDispatch(manifest, { fetchImpl: fetch, secret: SECRET, verify: true });
    assert.equal(out.exitCode, 0, out.errors.join('\n'));
    assert.equal(broker.getPostCalls(), 1);
  } finally {
    await broker.close();
  }
});

test("another worker's implementation profile cannot satisfy the selected worker (#1597)", async () => {
  const manifest = makeGitHubPatchManifest('http://unused');
  manifest.lanes = [
    { target: { id: 'workerA', role: 'analyst' }, assignedWorkerId: 'workerA', message: 'Patch lane A' },
    { target: { id: 'workerB', role: 'analyst' }, assignedWorkerId: 'workerB', message: 'Patch lane B' },
  ];
  manifest.workerReadiness = {
    rows: [
      patchCapabilityRowWithoutProfile('workerA'),
      { ...patchCapabilityRowWithoutProfile('workerB'), implementationCapability: { ...TEST_CANARY_PROFILE } },
    ],
  };

  const out = await runDispatch(manifest, { dryRun: true });

  assert.equal(out.exitCode, 1);
  assert.ok(out.errors.some((e) => /lanes\[0\].*#1597/.test(e)), out.errors.join('\n'));
  assert.ok(out.errors.every((e) => !/lanes\[1\]/.test(e)), `lane B must pass: ${out.errors.join('\n')}`);

  const onlyB = makeGitHubPatchManifest('http://unused');
  onlyB.lanes[0] = { target: { id: 'workerB', role: 'analyst' }, assignedWorkerId: 'workerB', message: 'Patch lane B' };
  onlyB.workerReadiness = manifest.workerReadiness;
  const passing = await runDispatch(onlyB, { dryRun: true });
  assert.equal(passing.exitCode, 0, `worker B's own profile must satisfy its lane: ${passing.errors.join('\n')}`);
});

test('valid implementation profile does not excuse invalid patch/PR evidence (#1597 x #1034)', async () => {
  const cases = [
    ['no PR capability', { canOpenPullRequest: false }, /#1034.*canOpenPullRequest/],
    ['no patch bridge', { bridgeMode: 'sidecar' }, /#1034.*bridgeMode=patch/],
    ['unreadable token', { githubTokenFileReadable: false }, /#1034.*githubTokenFileReadable/],
  ];
  for (const [name, rowOverrides, pattern] of cases) {
    const manifest = addPatchReadyWorker(makeGitHubPatchManifest('http://unused'), 'workerDelta', { row: rowOverrides });
    const out = await runDispatch(manifest, { dryRun: true });
    assert.equal(out.exitCode, 1, `${name} must still fail dry-run`);
    assert.ok(out.errors.some((e) => pattern.test(e)), `${name}: ${out.errors.join('\n')}`);
  }
});

test('allowUnverified overrides remain the broad documented exceptional bypass (#1597)', async () => {
  for (const key of ['allowUnverifiedPatchWorkers', 'allowUnverifiedGithubPatchWorkers']) {
    const manifest = makeGitHubPatchManifest('http://unused');
    manifest[key] = true;
    const out = await runDispatch(manifest, { dryRun: true });
    assert.equal(out.exitCode, 0, `${key} must keep skipping readiness proof entirely: ${out.errors.join('\n')}`);
  }
});

test('profile rejection messages name the failing field without echoing values (#1597)', async () => {
  const manifest = makeGitHubPatchManifest('http://unused');
  manifest.workerReadiness = {
    rows: [{
      ...patchCapabilityRowWithoutProfile(),
      implementationCapability: {
        capable: false,
        runtime: 'sk-leaky-runtime-marker',
        providerId: 'leaky-provider-marker',
        modelTier: 'leaky-tier-marker',
        availability: 'entitlement_failed',
      },
    }],
  };

  const out = await runDispatch(manifest, { dryRun: true });

  assert.equal(out.exitCode, 1);
  const joined = out.errors.join('\n');
  for (const marker of ['sk-leaky-runtime-marker', 'leaky-provider-marker', 'leaky-tier-marker', 'entitlement_failed']) {
    assert.ok(!joined.includes(marker), `error output must not echo profile value '${marker}': ${joined}`);
  }
  assert.ok(/#1597/.test(joined));
});

test('analysis and github-verify lanes are unaffected by the implementation profile gate (#1597)', async () => {
  const analysis = makeA2adAnalysisManifest('http://unused');
  analysis.workerReadiness = { rows: [patchCapabilityRowWithoutProfile('worker-1')] };
  const analysisOut = await runDispatch(analysis, { dryRun: true });
  assert.equal(analysisOut.exitCode, 0, analysisOut.errors.join('\n'));

  const verify = makeGitHubVerifyManifest('http://unused');
  verify.workerReadiness = { rows: [patchCapabilityRowWithoutProfile('workerGamma')] };
  const verifyOut = await runDispatch(verify, { dryRun: true });
  assert.equal(verifyOut.exitCode, 0, verifyOut.errors.join('\n'));
});

test('dry-run rejects github-propose-patch lanes declared read-only/no-write (#889)', async () => {
  const manifest = makeGitHubPatchManifest('http://unused');
  manifest.defaults.payload = {
    ...manifest.defaults.payload,
    sourceOnly: true,
    noLive: true,
    readOnlyValidation: true,
    noGitHubWrites: true,
  };

  const out = await runDispatch(manifest, { dryRun: true });

  assert.equal(out.exitCode, 1);
  assert.ok(out.errors.some((e) => /github-propose-patch.*write-capable.*#889/.test(e)));
});

test('dry-run rejects sourceOnly github-propose-patch even with explicit write flags (#1355)', async () => {
  const manifest = addPatchReadyWorker(makeGitHubPatchManifest('http://unused'));
  manifest.defaults.payload = {
    ...manifest.defaults.payload,
    sourceOnly: true,
    allowGitHubWrites: true,
    patchIntent: true,
  };

  const out = await runDispatch(manifest, { dryRun: true });

  assert.equal(out.exitCode, 1);
  assert.ok(out.errors.some((e) => /sourceOnly=true.*github-propose-patch.*#1355/.test(e)), out.errors.join('\n'));
});

test('dry-run derives GitHub workspace nodeId from target worker when defaults use orchestrator node (#884)', async () => {
  const manifest = makeGitHubVerifyManifest('http://unused');
  manifest.defaults.workspace = { nodeId: 'brokerAlpha', workspaceId: 'workspace-shared' };
  manifest.lanes[0].target = { id: 'workerDelta', role: 'analyst' };
  manifest.lanes[0].assignedWorkerId = 'workerDelta';

  const out = await runDispatch(manifest, { dryRun: true });

  assert.equal(out.exitCode, 0);
  assert.deepEqual(out.lanes[0].workspace, { nodeId: 'workerDelta', workspaceId: 'workspace-shared' });
});

test('GitHub propose-patch dispatch derives worker workspace before POST (#884)', async () => {
  const seenBodies = [];
  const broker = await startMockBroker({
    post: (body, ctx) => {
      seenBodies.push(body);
      ctx.store.set(body.id, { id: body.id, status: 'queued' });
      return { status: 201, json: { task: { id: body.id, status: 'queued' } } };
    },
  });
  try {
    const manifest = addPatchReadyWorker(makeGitHubPatchManifest(broker.url));
    const out = await runDispatch(manifest, { fetchImpl: fetch, secret: SECRET, verify: true });
    assert.equal(out.exitCode, 0);
    assert.equal(seenBodies.length, 1);
    const body = seenBodies[0];
    assert.equal(body.taskOrigin, 'github');
    assert.equal(body.intent, 'propose_patch');
    assert.deepEqual(body.workspace, { nodeId: 'workerDelta', workspaceId: 'workspace-shared' });
    assert.equal(body.assignedWorkerId, 'workerDelta');
    assert.equal(body.payload.mode, 'github-propose-patch');
    assert.equal(body.payload.parentRoundId, 'a2a-github-patch-r1');
    assert.equal(body.payload.parentRoundTotal, 1);
    assert.equal(body.payload.parentRoundOrder, 1);
  } finally {
    await broker.close();
  }
});

test('dry-run rejects explicit GitHub lane workspace node mismatch (#884)', async () => {
  const manifest = makeGitHubPatchManifest('http://unused');
  manifest.lanes[0].workspace = { nodeId: 'brokerAlpha', workspaceId: 'workspace-shared' };

  const out = await runDispatch(manifest, { dryRun: true });

  assert.equal(out.exitCode, 1);
  assert.ok(out.errors.some((e) => /workspace\.nodeId must match target\.id 'workerDelta'/.test(e)));
});

test('GitHub verify dispatch POST includes top-level schema/readback fields (#869)', async () => {
  const seenBodies = [];
  const broker = await startMockBroker({
    post: (body, ctx) => {
      seenBodies.push(body);
      ctx.store.set(body.id, { id: body.id, status: 'queued' });
      return { status: 201, json: { task: { id: body.id, status: 'queued' } } };
    },
  });
  try {
    const out = await runDispatch(makeGitHubVerifyManifest(broker.url), { fetchImpl: fetch, secret: SECRET, verify: true });
    assert.equal(out.exitCode, 0);
    assert.equal(seenBodies.length, 1);
    const body = seenBodies[0];
    assert.equal(body.taskOrigin, 'github');
    assert.deepEqual(body.workspace, { nodeId: 'workerGamma', workspaceId: 'workspace-workerGamma' });
    assert.equal(body.assignedWorkerId, 'workerGamma');
    assert.equal(body.parentRoundId, 'a2a-github-verify-r1');
    assert.equal(body.parentRoundTotal, 1);
    assert.equal(body.parentRoundOrder, 1);
    assert.deepEqual(body.terminalBrief, { notificationOwnership: 'parent' });
    assert.equal(body.payload.parentRoundId, 'a2a-github-verify-r1');
    assert.equal(out.verify.rows[0].state, 'queued');
  } finally {
    await broker.close();
  }
});

test('all lanes 201 -> exit 0, all created', async () => {
  const broker = await startMockBroker({
    post: (body) => ({ status: 201, json: { task: { id: body.id, status: 'queued' } } }),
  });
  try {
    const out = await runDispatch(makeManifest(broker.url, 3), { fetchImpl: fetch, secret: SECRET });
    assert.equal(out.exitCode, 0);
    assert.equal(out.ok, true);
    assert.equal(out.summary.counts[CLASS_CREATED], 3);
    assert.equal(broker.getPostCalls(), 3);
  } finally {
    await broker.close();
  }
});

test('one lane 500 -> exit 1, that lane failed, others still attempted', async () => {
  const broker = await startMockBroker({
    post: (body, ctx) => {
      if (ctx.call === 1) return { status: 500, json: { error: { code: 'internal' } } };
      return { status: 201, json: { task: { id: body.id, status: 'queued' } } };
    },
  });
  try {
    const out = await runDispatch(makeManifest(broker.url, 3), { fetchImpl: fetch, secret: SECRET });
    assert.equal(out.exitCode, 1);
    assert.equal(out.summary.counts[CLASS_FAILED], 1);
    assert.equal(out.summary.counts[CLASS_CREATED], 2);
    assert.equal(broker.getPostCalls(), 3, 'all lanes attempted despite the failure');
    const failed = out.results.find((r) => r.classification === CLASS_FAILED);
    assert.equal(failed.status, 500);
  } finally {
    await broker.close();
  }
});

test('broker 400 error.message is surfaced as a redacted bounded lane detail (#1593)', async () => {
  const broker = await startMockBroker({
    post: () => ({
      status: 400,
      json: {
        error: {
          code: 'bad_request',
          message: `x-a2a-requester-role must be one of:\n orchestrator, worker\t${SECRET}`,
        },
      },
    }),
  });
  try {
    const out = await runDispatch(makeManifest(broker.url, 1), { fetchImpl: fetch, secret: SECRET });
    assert.equal(out.exitCode, 1);
    assert.equal(out.results[0].errorCode, 'bad_request');
    assert.equal(
      out.results[0].detail,
      'x-a2a-requester-role must be one of: orchestrator, worker [REDACTED]',
    );
    assert.ok(!out.results[0].detail.includes(SECRET));
  } finally {
    await broker.close();
  }
});

test('broker error detail is capped before it reaches lane output (#1593)', async () => {
  const broker = await startMockBroker({
    post: () => ({
      status: 400,
      json: { error: { code: 'bad_request', message: `invalid request: ${'x'.repeat(600)}` } },
    }),
  });
  try {
    const out = await runDispatch(makeManifest(broker.url, 1), { fetchImpl: fetch, secret: SECRET });
    assert.equal(out.results[0].detail.length, 500);
    assert.match(out.results[0].detail, /\.\.\.$/);
  } finally {
    await broker.close();
  }
});

test('503 queue_drain_timeout + task found on GET -> accepted-unconfirmed, exit 0', async () => {
  const store = new Map();
  const broker = await startMockBroker({
    store,
    post: (body, ctx) => {
      // Task IS created in memory; durable ack timed out.
      ctx.store.set(body.id, { id: body.id, status: 'queued' });
      return { status: 503, json: { error: { code: 'queue_drain_timeout' } } };
    },
  });
  try {
    const out = await runDispatch(makeManifest(broker.url, 2), { fetchImpl: fetch, secret: SECRET });
    assert.equal(out.exitCode, 0);
    assert.equal(out.summary.counts[CLASS_ACCEPTED_UNCONFIRMED], 2);
    const r = out.results[0];
    assert.equal(r.classification, CLASS_ACCEPTED_UNCONFIRMED);
    assert.ok(r.verifyHint, 'includes a verify hint');
  } finally {
    await broker.close();
  }
});

test('503 + task NOT found on GET -> failed, exit 1', async () => {
  const broker = await startMockBroker({
    post: () => ({ status: 503, json: { error: { code: 'queue_drain_timeout' } } }),
  });
  try {
    const out = await runDispatch(makeManifest(broker.url, 2), { fetchImpl: fetch, secret: SECRET });
    assert.equal(out.exitCode, 1);
    assert.equal(out.summary.counts[CLASS_FAILED], 2);
    assert.equal(out.results[0].errorCode, 'queue_drain_timeout');
  } finally {
    await broker.close();
  }
});

test('202 {task,durable:false} shape -> accepted-unconfirmed', async () => {
  const broker = await startMockBroker({
    post: (body) => ({ status: 202, json: { task: { id: body.id, status: 'queued' }, durable: false, ackTimeout: true } }),
  });
  try {
    const out = await runDispatch(makeManifest(broker.url, 2), { fetchImpl: fetch, secret: SECRET });
    assert.equal(out.exitCode, 0);
    assert.equal(out.summary.counts[CLASS_ACCEPTED_UNCONFIRMED], 2);
    assert.ok(out.results[0].verifyHint);
  } finally {
    await broker.close();
  }
});

test('duplicate (POST 409, GET finds task) -> already-exists', async () => {
  const store = new Map();
  const broker = await startMockBroker({
    store,
    post: (body, ctx) => {
      ctx.store.set(body.id, { id: body.id, status: 'queued' });
      return { status: 409, json: { error: { code: 'duplicate_task' } } };
    },
  });
  try {
    const out = await runDispatch(makeManifest(broker.url, 2), { fetchImpl: fetch, secret: SECRET });
    assert.equal(out.exitCode, 0);
    assert.equal(out.summary.counts[CLASS_ALREADY_EXISTS], 2);
  } finally {
    await broker.close();
  }
});

test('preflight-excluded worker lanes are not POSTed and are reported separately (#659)', async () => {
  const broker = await startMockBroker({
    post: (body) => ({ status: 201, json: { task: { id: body.id, status: 'queued' } } }),
  });
  try {
    const manifest = makeManifest(broker.url, 2);
    manifest.workerReadiness = {
      rows: [
        { node: 'worker-1', ok: true, violations: [] },
        {
          node: 'worker-2',
          ok: false,
          violations: [
            {
              code: 'handler_missing',
              reason: 'required handler hermes-a2a-analysis-bridge.mjs is present but not executable (EACCES on spawn)',
            },
          ],
        },
      ],
    };

    const out = await runDispatch(manifest, { fetchImpl: fetch, secret: SECRET });

    assert.equal(out.exitCode, 0);
    assert.equal(out.ok, true);
    assert.equal(broker.getPostCalls(), 1, 'preflight-excluded lane must not create a broker task');
    assert.equal(out.summary.counts[CLASS_CREATED], 1);
    assert.equal(out.summary.counts[CLASS_PREFLIGHT_EXCLUDED], 1);
    const excluded = out.results.find((row) => row.classification === CLASS_PREFLIGHT_EXCLUDED);
    assert.equal(excluded.target, 'worker-2');
    assert.equal(excluded.errorCode, 'handler_missing');
    assert.match(excluded.detail, /EACCES/);
  } finally {
    await broker.close();
  }
});

test('--verify re-fetches each lane and counts states', async () => {
  const store = new Map();
  const broker = await startMockBroker({
    store,
    post: (body, ctx) => {
      ctx.store.set(body.id, { id: body.id, status: 'queued' });
      return { status: 201, json: { task: { id: body.id, status: 'queued' } } };
    },
  });
  try {
    const out = await runDispatch(makeManifest(broker.url, 2), { fetchImpl: fetch, secret: SECRET, verify: true });
    assert.equal(out.exitCode, 0);
    assert.ok(out.verify);
    assert.equal(out.verify.rows.length, 2);
    assert.equal(out.verify.counts.queued, 2);
  } finally {
    await broker.close();
  }
});

test('missing A2A_EDGE_SECRET refuses to dispatch', async () => {
  const out = await runDispatch(makeManifest('http://unused', 1), { fetchImpl: fetch, secret: '' });
  assert.equal(out.exitCode, 1);
  assert.ok(out.errors.some((e) => /A2A_EDGE_SECRET/.test(e)));
});

// ─── Secret never leaks (child process, full output capture) ─────────────────

test('CLI --worker-readiness excludes failed workers before POST /tasks', async () => {
  const broker = await startBrokerProcess('ok');
  const dir = mkdtempSync(join(tmpdir(), 'a2a-dispatch-round-'));
  const manifestPath = join(dir, 'manifest.json');
  const readinessPath = join(dir, 'worker-readiness.json');
  writeFileSync(manifestPath, JSON.stringify(makeManifest(broker.url, 2)));
  writeFileSync(readinessPath, JSON.stringify({
    rows: [
      { node: 'worker-1', ok: true, violations: [] },
      { node: 'worker-2', ok: false, violations: [{ code: 'handler_missing', reason: 'bridge EACCES' }] },
    ],
  }));
  try {
    const proc = spawnSync(process.execPath, [SCRIPT, '--manifest', manifestPath, '--worker-readiness', readinessPath, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, A2A_EDGE_SECRET: SECRET },
    });
    assert.equal(proc.status, 0, `${proc.stdout}\n${proc.stderr}`);
    const report = JSON.parse(proc.stdout);
    assert.equal(report.summary.counts[CLASS_CREATED], 1);
    assert.equal(report.summary.counts[CLASS_PREFLIGHT_EXCLUDED], 1);
    assert.equal(report.results.find((row) => row.classification === CLASS_PREFLIGHT_EXCLUDED).errorCode, 'handler_missing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await broker.close();
  }
});

test('secret never appears in CLI output', async () => {
  const broker = await startBrokerProcess('ok');
  const dir = mkdtempSync(join(tmpdir(), 'a2a-dispatch-round-'));
  const manifestPath = join(dir, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(makeManifest(broker.url, 2)));
  try {
    const proc = spawnSync(process.execPath, [SCRIPT, '--manifest', manifestPath, '--verify'], {
      encoding: 'utf8',
      env: { ...process.env, A2A_EDGE_SECRET: SECRET },
    });
    const combined = `${proc.stdout}\n${proc.stderr}`;
    assert.equal(proc.status, 0, combined);
    assert.ok(!combined.includes(SECRET), 'secret must not appear in output');
    assert.ok(!combined.includes('ALL DISPATCHED'), 'forbidden banner must not appear');
    assert.ok(/created=2/.test(combined));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await broker.close();
  }
});

test('CLI exits 1 when a lane fails and prints no all-clear', async () => {
  const broker = await startBrokerProcess('fail-first');
  const dir = mkdtempSync(join(tmpdir(), 'a2a-dispatch-round-'));
  const manifestPath = join(dir, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(makeManifest(broker.url, 2)));
  try {
    const proc = spawnSync(process.execPath, [SCRIPT, '--manifest', manifestPath], {
      encoding: 'utf8',
      env: { ...process.env, A2A_EDGE_SECRET: SECRET },
    });
    const combined = `${proc.stdout}\n${proc.stderr}`;
    assert.equal(proc.status, 1, combined);
    assert.ok(!combined.includes('ALL DISPATCHED'));
    assert.ok(/INCOMPLETE/.test(combined));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await broker.close();
  }
});

test('CLI failure output includes the broker bad_request message (#1593)', async () => {
  const broker = await startBrokerProcess('bad-request-first');
  const dir = mkdtempSync(join(tmpdir(), 'a2a-dispatch-round-'));
  const manifestPath = join(dir, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(makeManifest(broker.url, 1)));
  try {
    const proc = spawnSync(process.execPath, [SCRIPT, '--manifest', manifestPath], {
      encoding: 'utf8',
      env: { ...process.env, A2A_EDGE_SECRET: SECRET },
    });
    const combined = `${proc.stdout}\n${proc.stderr}`;
    assert.equal(proc.status, 1, combined);
    assert.match(combined, /code=bad_request/);
    assert.match(combined, /detail=x-a2a-requester-role must be one of: orchestrator, worker/);
    assert.ok(!combined.includes(SECRET), 'secret must not appear in failure detail');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await broker.close();
  }
});

// ─── #1518 (routed from #1725 finding 3): review lane dry-run contract ──────

test('dry-run rejects self-contained A2AD review lanes without review.authorWorkerId (#1518)', async () => {
  const m = makeA2adAnalysisManifest('http://unused');
  m.lanes[0].payload = {
    ...m.defaults.payload,
    review: { required: true, kind: 'antithesis', targetLaneId: 'thesis-1' },
  };

  const out = await runDispatch(m, { dryRun: true });
  assert.equal(out.exitCode, 1);
  assert.ok(
    out.errors.some((e) => /review\.authorWorkerId is required for self-contained A2AD review lanes/.test(e)),
    out.errors.join('\n'),
  );
});

test('dry-run rejects review lanes whose author equals the completing worker (#1518 review_author_conflict)', async () => {
  const m = makeA2adAnalysisManifest('http://unused');
  m.lanes[0].payload = {
    ...m.defaults.payload,
    review: { required: true, kind: 'antithesis', authorWorkerId: 'worker-1' },
  };

  const out = await runDispatch(m, { dryRun: true });
  assert.equal(out.exitCode, 1);
  assert.ok(out.errors.some((e) => /review_author_conflict/.test(e)), out.errors.join('\n'));
});

test('dry-run accepts a well-formed antithesis lane with a distinct declared author (#1518)', async () => {
  const m = makeA2adAnalysisManifest('http://unused');
  m.lanes[0].payload = {
    ...m.defaults.payload,
    review: { required: true, kind: 'antithesis', authorWorkerId: 'author-a', targetLaneId: 'thesis-1' },
  };

  const out = await runDispatch(m, { dryRun: true });
  assert.equal(out.exitCode, 0, out.errors.join('\n'));
});


test('CLI help routes agents to the checkout manual without requiring credentials', () => {
  const env = { ...process.env };
  delete env.A2A_EDGE_SECRET;
  const proc = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8', env });
  assert.equal(proc.status, 0, proc.stderr);
  assert.match(proc.stdout, /Read docs\/agent-manual\.md in this checkout before using A2A Nexus/);
});


test('repository README routes agents to an existing checkout manual', () => {
  const repoRoot = join(__dirname, '..');
  const pointer = readFileSync(join(repoRoot, 'README.md'), 'utf8');
  assert.match(pointer, /\[agent manual\]\(docs\/agent-manual\.md\)/);
  const manual = readFileSync(join(repoRoot, 'docs/agent-manual.md'), 'utf8');
  assert.ok(manual.trim().length > 0, 'the discovered manual must exist and contain guidance');
});

// ─── #2358: review-lineage binding for review lanes (#2351 / #2274) ─────────

const LINEAGE_BINDING = Object.freeze({
  lineageId: 'lineage-2358-a',
  intentHash: `sha256:${'a'.repeat(64)}`,
  headSha: 'b'.repeat(40),
  diffHash: `sha256:${'c'.repeat(64)}`,
});

function makeLineageReviewManifest(brokerUrl) {
  const m = makeA2adAnalysisManifest(brokerUrl);
  m.lanes = [m.lanes[0]];
  m.lanes[0].payload = {
    ...m.defaults.payload,
    review: { required: true, authorWorkerId: 'author-a' },
  };
  return m;
}

function writeLineageRecord(dir, brokerUrl, overrides = {}) {
  const record = {
    schema: RECORD_SCHEMA,
    brokerUrl,
    requesterId: 'operator:test',
    lineageId: LINEAGE_BINDING.lineageId,
    binding: {
      intentHash: LINEAGE_BINDING.intentHash,
      headSha: LINEAGE_BINDING.headSha,
      diffHash: LINEAGE_BINDING.diffHash,
    },
    ...overrides,
  };
  const path = join(dir, 'lineage.json');
  writeFileSync(path, JSON.stringify(record));
  return path;
}

test('dry-run accepts a lineage-bound review lane with a well-formed payload.reviewLineage (#2358)', async () => {
  const m = makeLineageReviewManifest('http://unused');
  m.lanes[0].payload.reviewLineage = { ...LINEAGE_BINDING };
  const out = await runDispatch(m, { dryRun: true });
  assert.equal(out.exitCode, 0, out.errors.join('\n'));
  assert.deepEqual(out.lanes[0].payload.reviewLineage, LINEAGE_BINDING);
});

test('dry-run rejects a payload.reviewLineage the worker producer would skip as binding_invalid (#2358)', async () => {
  const cases = [
    [{ ...LINEAGE_BINDING, headSha: 'abc' }, /reviewLineage\.headSha/],
    [{ ...LINEAGE_BINDING, intentHash: 'a'.repeat(64) }, /reviewLineage\.intentHash/],
    [{ ...LINEAGE_BINDING, diffHash: 'sha256:XYZ' }, /reviewLineage\.diffHash/],
    [{ ...LINEAGE_BINDING, lineageId: '-bad id' }, /reviewLineage\.lineageId/],
    [{ ...LINEAGE_BINDING, extra: 1 }, /exactly \{lineageId, intentHash, headSha, diffHash\}/],
    ['not-an-object', /exactly \{lineageId, intentHash, headSha, diffHash\}/],
  ];
  for (const [binding, pattern] of cases) {
    const m = makeLineageReviewManifest('http://unused');
    m.lanes[0].payload.reviewLineage = binding;
    const out = await runDispatch(m, { dryRun: true });
    assert.equal(out.exitCode, 1, JSON.stringify(binding));
    assert.ok(out.errors.some((e) => pattern.test(e)), `${JSON.stringify(binding)}:\n${out.errors.join('\n')}`);
  }
});

test('dry-run rejects payload.reviewLineage on a lane without payload.review.required (#2358)', async () => {
  const m = makeLineageReviewManifest('http://unused');
  m.lanes[0].payload.review = { required: false, authorWorkerId: 'author-a' };
  m.lanes[0].payload.reviewLineage = { ...LINEAGE_BINDING };
  const out = await runDispatch(m, { dryRun: true });
  assert.equal(out.exitCode, 1);
  assert.ok(out.errors.some((e) => /reviewLineage requires payload\.review\.required=true/.test(e)), out.errors.join('\n'));
});

test('reviewLineageRecord fills payload.reviewLineage from the record, relative to manifestDir (#2358)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-dispatch-lineage-'));
  try {
    writeLineageRecord(dir, 'http://broker.example/');
    const m = makeLineageReviewManifest('http://broker.example');
    m.lanes[0].reviewLineageRecord = 'lineage.json';
    const out = await runDispatch(m, { dryRun: true, manifestDir: dir });
    assert.equal(out.exitCode, 0, out.errors.join('\n'));
    assert.deepEqual(out.lanes[0].payload.reviewLineage, LINEAGE_BINDING);
    const body = buildCreateTaskBody(m, validateManifest(m, { manifestDir: dir }).lanes[0]);
    assert.deepEqual(body.payload.reviewLineage, LINEAGE_BINDING);
    assert.equal('reviewLineageRecord' in body, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reviewLineageRecord fails closed on a different broker, a conflicting binding, or a bad record (#2358)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-dispatch-lineage-'));
  try {
    writeLineageRecord(dir, 'http://other-broker.example');
    const wrongBroker = makeLineageReviewManifest('http://broker.example');
    wrongBroker.lanes[0].reviewLineageRecord = 'lineage.json';
    let out = await runDispatch(wrongBroker, { dryRun: true, manifestDir: dir });
    assert.equal(out.exitCode, 1);
    assert.ok(out.errors.some((e) => /record brokerUrl .* does not match manifest brokerUrl/.test(e)), out.errors.join('\n'));

    writeLineageRecord(dir, 'http://broker.example');
    const both = makeLineageReviewManifest('http://broker.example');
    both.lanes[0].reviewLineageRecord = 'lineage.json';
    both.lanes[0].payload.reviewLineage = { ...LINEAGE_BINDING };
    out = await runDispatch(both, { dryRun: true, manifestDir: dir });
    assert.equal(out.exitCode, 1);
    assert.ok(out.errors.some((e) => /set either .*reviewLineageRecord or payload\.reviewLineage/.test(e)), out.errors.join('\n'));

    const viaDefaults = makeLineageReviewManifest('http://broker.example');
    viaDefaults.defaults.payload = { ...viaDefaults.defaults.payload, reviewLineage: { ...LINEAGE_BINDING } };
    viaDefaults.lanes[0].reviewLineageRecord = 'lineage.json';
    out = await runDispatch(viaDefaults, { dryRun: true, manifestDir: dir });
    assert.equal(out.exitCode, 1);
    assert.ok(out.errors.some((e) => /set either .*reviewLineageRecord or payload\.reviewLineage/.test(e)), out.errors.join('\n'));

    writeLineageRecord(dir, 'http://broker.example', { schema: 'something-else' });
    const badSchema = makeLineageReviewManifest('http://broker.example');
    badSchema.lanes[0].reviewLineageRecord = 'lineage.json';
    out = await runDispatch(badSchema, { dryRun: true, manifestDir: dir });
    assert.equal(out.exitCode, 1);
    assert.ok(out.errors.some((e) => /reviewLineageRecord: record must be a a2a\.review-lineage-client-record\.v1/.test(e)), out.errors.join('\n'));

    const missing = makeLineageReviewManifest('http://broker.example');
    missing.lanes[0].reviewLineageRecord = 'nope.json';
    out = await runDispatch(missing, { dryRun: true, manifestDir: dir });
    assert.equal(out.exitCode, 1);
    assert.ok(out.errors.some((e) => /reviewLineageRecord: cannot read\/parse/.test(e)), out.errors.join('\n'));

    const empty = makeLineageReviewManifest('http://broker.example');
    empty.lanes[0].reviewLineageRecord = '';
    out = await runDispatch(empty, { dryRun: true, manifestDir: dir });
    assert.equal(out.exitCode, 1);
    assert.ok(out.errors.some((e) => /reviewLineageRecord must be a non-empty path/.test(e)), out.errors.join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI resolves reviewLineageRecord relative to the manifest file (#2358)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-dispatch-lineage-'));
  try {
    writeLineageRecord(dir, 'http://broker.example');
    const m = makeLineageReviewManifest('http://broker.example');
    m.lanes[0].reviewLineageRecord = 'lineage.json';
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(m));
    const env = { ...process.env };
    delete env.A2A_EDGE_SECRET;
    const proc = spawnSync(process.execPath, [SCRIPT, '--manifest', manifestPath, '--dry-run', '--json'], {
      encoding: 'utf8', env, cwd: tmpdir(),
    });
    assert.equal(proc.status, 0, `${proc.stdout}\n${proc.stderr}`);
    const outcome = JSON.parse(proc.stdout);
    assert.deepEqual(outcome.plannedLanes[0].payload.reviewLineage, LINEAGE_BINDING);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #2669 S2: several independent rounds in one run ────────────────────────

function makeJointInput(brokerUrl, n, overrides = {}) {
  const manifest = {
    roundId: `joint-r${n}`,
    subject: `owner/repo#${n}`,
    brokerUrl,
    requester: { id: 'libero', role: 'operator' },
    defaults: { intent: 'analyze', payload: { mode: 'analysis-only' } },
    lanes: [1, 2].map((i) => ({ target: { id: `worker-${i}`, role: 'analyst' }, message: `Review ${n}/${i}` })),
    ...overrides,
  };
  return { label: `manifest ${n}`, manifest };
}

const createdReply = (body, { store }) => {
  store.set(body.id, { id: body.id, status: 'queued' });
  return { status: 201, json: { task: { id: body.id, status: 'queued' } } };
};

test('joint run sends every round in order, one POST at a time, and reads back last (#2669)', async () => {
  const calls = [];
  const store = new Map();
  let inFlight = 0;
  const fetchImpl = async (url, init) => {
    inFlight += 1;
    assert.equal(inFlight, 1, 'requests must not overlap');
    await new Promise((resolve) => { setTimeout(resolve, 1); });
    inFlight -= 1;
    const reply = (status, json) => ({ status, headers: new Map(), text: async () => JSON.stringify(json) });
    if (init.method === 'GET') {
      const id = decodeURIComponent(url.split('/tasks/')[1]);
      calls.push(`GET ${id}`);
      return reply(200, store.get(id));
    }
    const body = JSON.parse(init.body);
    calls.push(`POST ${body.id}`);
    const { status, json } = createdReply(body, { store });
    return reply(status, json);
  };
  const out = await runJointDispatch([1, 2, 3].map((n) => makeJointInput('http://b', n)), { fetchImpl, secret: SECRET, verify: true });

  assert.equal(out.exitCode, 0, JSON.stringify(out.errors));
  const ids = [1, 2, 3].flatMap((n) => [`joint-r${n}:1`, `joint-r${n}:2`]);
  assert.deepEqual(calls, [...ids.map((id) => `POST ${id}`), ...ids.map((id) => `GET ${id}`)]);
  assert.deepEqual(out.rounds.map((r) => r.outcome.verify.counts), [{ queued: 2 }, { queued: 2 }, { queued: 2 }]);
  // Parent-round accounting stays per round.
  assert.ok(out.rounds.every((r) => r.outcome.lanes.every((l) => l.parentRoundId === r.roundId && l.parentRoundTotal === 2)));
  const instants = new Set(out.rounds.flatMap((r) => r.outcome.lanes.map((l) => l.payload.planDecidedAt)));
  assert.equal(instants.size, 1, 'all rounds share the planning instant');
});

test('joint run refuses related or unsafe rounds before any network call (#2669)', async () => {
  const lineage = { review: { required: true, authorWorkerId: 'author-a' }, reviewLineage: { ...LINEAGE_BINDING } };
  const lane = (extra) => ({ target: { id: 'worker-1', role: 'analyst' }, message: 'm', ...extra });
  const cases = [
    ['same subject, other spelling', { subject: ' Owner/Repo#1 ' }, /subject 'owner\/repo#1' is already used by manifest 1/],
    ['missing subject', { subject: undefined }, /subject is required/],
    ['non-string subject', { subject: 7 }, /subject is required/],
    ['same round id', { roundId: 'joint-r1' }, /roundId 'joint-r1' is already used/],
    ['same lane id', { lanes: [lane({ id: 'joint-r1:1' })] }, /lane id 'joint-r1:1' is already used/],
    ['other broker', { brokerUrl: 'http://other' }, /brokerUrl differs from manifest 1/],
    ['write intent', { lanes: [lane({ intent: 'propose_patch' })] }, /is not read-only analysis/],
    ['same review lineage', { lanes: [lane({ payload: lineage })] }, /review lineage 'lineage-2358-a' is already used/],
    ['invalid manifest', { lanes: [lane({ message: '' })] }, /manifest 2: lanes\[0\]\.message is required/],
  ];
  for (const [name, overrides, expected] of cases) {
    let calls = 0;
    const first = makeJointInput('http://b/', 1);
    if (name === 'same review lineage') first.manifest.lanes[0].payload = lineage;
    const out = await runJointDispatch([first, makeJointInput('http://b', 2, overrides)], { fetchImpl: async () => { calls += 1; }, secret: SECRET });
    assert.equal(out.exitCode, 1, name);
    assert.ok(out.errors.some((e) => expected.test(e)), `${name}: ${out.errors.join(' | ')}`);
    assert.deepEqual([calls, out.rounds.length], [0, 0], name);
  }
});

test('joint run is bounded and refuses a patch lane even under an analyze intent (#2669)', async () => {
  const many = Array.from({ length: MAX_JOINT_ROUNDS + 1 }, (_, i) => makeJointInput('http://b', i + 1));
  let out = await runJointDispatch(many, { dryRun: true });
  assert.ok(out.errors.some((e) => /at most 10 manifests per run \(got 11\)/.test(e)));
  assert.equal((await runJointDispatch(many.slice(1), { dryRun: true })).exitCode, 0);

  const patch = makeJointInput('http://b', 2, { ...addPatchReadyWorker(makeGitHubPatchManifest('http://b')), roundId: 'joint-r2', subject: 'owner/repo#2' });
  patch.manifest.defaults = { ...patch.manifest.defaults, intent: 'analyze' };
  for (const l of patch.manifest.lanes) delete l.intent;
  out = await runJointDispatch([makeJointInput('http://b', 1), patch], { dryRun: true });
  assert.equal(out.exitCode, 1);
  assert.ok(out.errors.some((e) => /is not read-only analysis/.test(e)), out.errors.join(' | '));
});

test('joint run: a rejected lane does not hold back the other rounds (#2669)', async () => {
  const broker = await startMockBroker({
    post: (body, ctx) => (body.id === 'joint-r1:1' ? { status: 400, json: { error: { code: 'bad_request' } } } : createdReply(body, ctx)),
  });
  try {
    const out = await runJointDispatch([1, 2].map((n) => makeJointInput(broker.url, n)), { fetchImpl: fetch, secret: SECRET });
    assert.equal(out.exitCode, 1);
    assert.deepEqual(out.rounds.map((r) => [r.started, r.outcome.ok]), [[true, false], [true, true]]);
    assert.equal(broker.getPostCalls(), 4);
  } finally {
    await broker.close();
  }
});

test('joint run stops before the next round on a broker-level failure (#2669)', async () => {
  for (const status of [401, 403, 429, 500, 503]) {
    const broker = await startMockBroker({ post: () => ({ status, json: { error: { code: 'x' } } }) });
    try {
      const out = await runJointDispatch([1, 2, 3].map((n) => makeJointInput(broker.url, n)), { fetchImpl: fetch, secret: SECRET, verify: true });
      assert.equal(out.exitCode, 1);
      assert.deepEqual(out.rounds.map((r) => r.started), [true, false, false], String(status));
      assert.equal(out.rounds[2].stoppedAfter, 'joint-r1');
      assert.equal(broker.getPostCalls(), 2, 'only the first round was tried');
    } finally {
      await broker.close();
    }
  }
  const offline = await runJointDispatch([1, 2].map((n) => makeJointInput('http://b', n)), { fetchImpl: async () => { throw new Error('offline'); }, secret: SECRET });
  assert.deepEqual(offline.rounds.map((r) => r.started), [true, false]);
});

test('joint run can be repeated and needs the secret (#2669)', async () => {
  const broker = await startMockBroker({
    post: (body, ctx) => (ctx.store.has(body.id) ? { status: 409, json: { error: { code: 'conflict' } } } : createdReply(body, ctx)),
  });
  try {
    const inputs = () => [1, 2].map((n) => makeJointInput(broker.url, n));
    assert.equal((await runJointDispatch(inputs(), { fetchImpl: fetch, secret: SECRET })).exitCode, 0);
    const again = await runJointDispatch(inputs(), { fetchImpl: fetch, secret: SECRET });
    assert.equal(again.exitCode, 0);
    assert.ok(again.rounds.every((r) => r.outcome.summary.counts[CLASS_ALREADY_EXISTS] === 2));

    const noSecret = await runJointDispatch(inputs(), { fetchImpl: fetch });
    assert.deepEqual([noSecret.exitCode, noSecret.errors], [1, ['A2A_EDGE_SECRET is not set; refusing to dispatch']]);
    assert.equal(broker.getPostCalls(), 8);
  } finally {
    await broker.close();
  }
});

test('CLI takes several manifests, reports each round, and never prints the secret (#2669)', async () => {
  const broker = await startBrokerProcess('fail-first');
  const dir = mkdtempSync(join(tmpdir(), 'a2a-dispatch-joint-'));
  const args = [1, 2].flatMap((n) => {
    const file = join(dir, `m${n}.json`);
    writeFileSync(file, JSON.stringify(makeJointInput(broker.url, n).manifest));
    return ['--manifest', file];
  });
  const run = (...extra) => spawnSync(process.execPath, [SCRIPT, ...args, ...extra], { encoding: 'utf8', env: { ...process.env, A2A_EDGE_SECRET: SECRET } });
  try {
    const plan = run('--dry-run', '--json');
    assert.equal(plan.status, 0, plan.stderr);
    assert.deepEqual(JSON.parse(plan.stdout).rounds.map((r) => [r.roundId, r.subject, r.plannedLanes.length]), [['joint-r1', 'owner/repo#1', 2], ['joint-r2', 'owner/repo#2', 2]]);

    const failed = run();
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /NOT STARTED: broker-level failure in round joint-r1/);
    assert.match(failed.stderr, /joint dispatch INCOMPLETE: joint-r1, joint-r2\. Exit 1\./);

    const done = run('--verify');
    const combined = `${plan.stdout}${failed.stdout}${failed.stderr}${done.stdout}${done.stderr}`;
    assert.equal(done.status, 0, combined);
    assert.match(done.stdout, /== round 2\/2: joint-r2 \(owner\/repo#2\)/);
    assert.match(done.stdout, /joint dispatch complete: 2 round\(s\)\./);
    assert.ok(!combined.includes(SECRET) && !combined.includes('ALL DISPATCHED'));

    writeFileSync(args[3], '{');
    const broken = run('--dry-run');
    assert.equal(broken.status, 1);
    assert.match(broken.stderr, /cannot read\/parse manifest 2 \(.*m2\.json\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await broker.close();
  }
});

// ─── #2669 S4: wait for the round and report stage times ────────────────────

async function withWaitCli(mode, count, body) {
  const broker = await startBrokerProcess(mode);
  const dir = mkdtempSync(join(tmpdir(), 'a2a-dispatch-wait-'));
  const args = Array.from({ length: count }, (_, i) => {
    const file = join(dir, `m${i + 1}.json`);
    writeFileSync(file, JSON.stringify(makeJointInput(broker.url, i + 1).manifest));
    utimesSync(file, new Date(), new Date(Date.now() - 90_000)); // prepared 90 s ago
    return ['--manifest', file];
  }).flat();
  const run = (...extra) => {
    const proc = spawnSync(process.execPath, [SCRIPT, ...args, ...extra], { encoding: 'utf8', env: { ...process.env, A2A_EDGE_SECRET: SECRET } });
    assert.ok(!`${proc.stdout}${proc.stderr}`.includes(SECRET));
    return proc;
  };
  try {
    await body(run, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await broker.close();
  }
}

test('--wait prints stage times, saves owner-only records, and names the gate command (#2669)', async () => {
  await withWaitCli('finished', 1, (run, dir) => {
    const tasksDir = join(dir, 'out');
    assert.equal(run('--wait', '--tasks-dir', tasksDir).status, 0);
    chmodSync(join(tasksDir, 'joint-r1.tasks.json'), 0o644); // an overwrite must tighten it again
    const proc = run('--wait', '--tasks-dir', tasksDir);
    assert.equal(proc.status, 0, proc.stderr);
    assert.match(proc.stdout, /lane id +target +status +before send +queue +work +model +detect/);
    assert.match(proc.stdout, /joint-r1:1 +worker-1 +succeeded +9\d\.\d +0\.0 +0\.0 +1\.5/);
    assert.match(proc.stdout, /ready for a finalizer draft: 2\/2 lanes count\. This is not a verdict\./);
    assert.doesNotMatch(proc.stdout, /FINAL\b|no blocking defect/);

    const file = join(tasksDir, 'joint-r1.tasks.json');
    assert.ok(proc.stdout.includes(`--tasks ${file} --round joint-r1`));
    assert.deepEqual([statSync(file).mode & 0o777, statSync(tasksDir).mode & 0o777], [0o600, 0o700]);
    const draft = join(dir, 'draft.md');
    writeFileSync(draft, 'Both lanes agree: joint-r1:1, joint-r1:2.');
    const gate = spawnSync(process.execPath, [join(__dirname, 'a2ad-finalizer-gate.mjs'), '--tasks', file, '--round', 'joint-r1', '--draft', draft, '--json'], { encoding: 'utf8' });
    assert.equal(JSON.parse(gate.stdout).verdict, 'FINAL', gate.stderr);
  });
});

test('--wait covers several rounds and exits 1 when one is not ready (#2669)', async () => {
  await withWaitCli('finished-one-failed', 2, (run) => {
    const proc = run('--wait', '--json');
    assert.equal(proc.status, 1);
    const { ok, wait } = JSON.parse(proc.stdout);
    assert.deepEqual([ok, wait.ready, wait.rounds.map((r) => [r.roundId, r.settled, r.ready])], [true, false, [['joint-r1', true, false], ['joint-r2', true, true]]]);
    assert.deepEqual(wait.rounds[0].missing.map((l) => l.taskId), ['joint-r1:1']);
    assert.ok(!proc.stdout.includes('no blocking defect'), 'the report carries no results');
  });
  await withWaitCli('finished-one-failed', 1, (run) => {
    const proc = run('--wait');
    assert.equal(proc.status, 1);
    assert.match(proc.stderr, /NOT READY: 1\/2 lanes count\.\n  joint-r1:1: failed/);
  });
});

test('--wait does not wait on an incomplete dispatch or a dry run, and checks its options (#2669)', async () => {
  await withWaitCli('fail-first', 1, (run) => {
    const incomplete = run('--wait');
    assert.equal(incomplete.status, 1);
    assert.match(incomplete.stderr, /not waiting: the dispatch is incomplete/);
    const plan = run('--wait', '--dry-run', '--json');
    assert.deepEqual([plan.status, JSON.parse(plan.stdout).wait], [0, undefined]);
    for (const [extra, message] of [
      [['--wait', '--wait-timeout-min', '0'], /whole number from 1 to 360/],
      [['--wait', '--wait-timeout-min', '1.5'], /whole number from 1 to 360/],
      [['--tasks-dir', 'x'], /--tasks-dir needs --wait/],
    ]) {
      const bad = run(...extra);
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, message);
    }
  });
});
