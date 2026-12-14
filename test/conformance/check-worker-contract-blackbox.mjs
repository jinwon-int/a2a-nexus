#!/usr/bin/env node
/**
 * Conformance check: black-box worker contract (#2629).
 *
 * Drives the worker lifecycle over HTTP only — register, create, idempotent
 * re-create, claim, start, heartbeat, complete, fail, cancel, blocked-is-not-
 * terminal, stale-lease requeue — against a broker it does not import:
 *
 * - default: starts the built TS broker (packages/broker/dist/server.js) as a
 *   SEPARATE PROCESS on an ephemeral loopback port with throwaway state and a
 *   generated edge secret;
 * - external: A2A_CONTRACT_SUT_URL (loopback origin) plus
 *   A2A_CONTRACT_EDGE_SECRET target a system under test that is already
 *   running, so another implementation can be measured with the same scenarios.
 *
 * Runtime evidence for the task-lifecycle, worker-registration and
 * cancellation-idempotency TCK categories
 * (contracts/compatibility/a2a-tck-and-v0-to-v1-compatibility-plan.md).
 * Requester identity and the edge secret stay enforced, as in production.
 *
 * Safety: loopback only; no deploy, restart, live send, DB/outbox mutation on
 * a real broker, or Terminal Brief ACK/replay.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ensureBuilt } from './lib/ensure-built.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(THIS_FILE), '../..');

// ── Black-box guard: this file may import only node built-ins and the local
// build helper. Importing broker code would turn the check into a white-box
// test that cannot judge another implementation.
const ownSource = readFileSync(THIS_FILE, 'utf8');
for (const match of ownSource.matchAll(/^import\s[^'"]*['"]([^'"]+)['"]/gm)) {
  const specifier = match[1];
  assert(
    specifier.startsWith('node:') || specifier === './lib/ensure-built.mjs',
    `black-box guard: unexpected import ${specifier}`,
  );
}
assert(!/\bimport\s*\(/.test(ownSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')),
  'black-box guard: dynamic import is not allowed');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function loopbackOrigin(value, name) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a URL`);
  }
  assert(url.protocol === 'http:' || url.protocol === 'https:', `${name} must be http(s)`);
  assert(LOOPBACK_HOSTS.has(url.hostname), `${name} must be a loopback origin`);
  return url.origin;
}

async function freeLoopbackPort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function waitForLivez(baseUrl, child, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'not attempted';
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(`broker process exited early with code ${child.exitCode}`);
    }
    try {
      const res = await fetch(`${baseUrl}/livez`);
      if (res.status === 200) return;
      lastError = `HTTP ${res.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`broker did not become live within ${timeoutMs}ms (${lastError})`);
}

async function startSystemUnderTest() {
  if (process.env.A2A_CONTRACT_SUT_URL) {
    const baseUrl = loopbackOrigin(process.env.A2A_CONTRACT_SUT_URL, 'A2A_CONTRACT_SUT_URL');
    const edgeSecret = process.env.A2A_CONTRACT_EDGE_SECRET ?? '';
    await waitForLivez(baseUrl, undefined, 10_000);
    return { mode: 'external', baseUrl, edgeSecret, stop: async () => {} };
  }

  ensureBuilt(root, 'broker', ['packages/broker/dist/server.js']);
  const stateDir = mkdtempSync(path.join(tmpdir(), 'a2a-contract-sut-'));
  const port = await freeLoopbackPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const edgeSecret = randomBytes(24).toString('hex');
  // A minimal, explicit environment: nothing from the caller's shell (such as
  // NODE_ENV=production or a real state path) can leak into the child broker.
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: stateDir,
    HOST: '127.0.0.1',
    PORT: String(port),
    PUBLIC_BASE_URL: baseUrl,
    STATE_FILE: path.join(stateDir, 'state.json'),
    EDGE_SECRET: edgeSecret,
    STALE_REAPER_ENABLED: '0',
    RATE_LIMIT_MAX_REQUESTS: '100000',
    RATE_LIMIT_WINDOW_SEC: '1',
    WORKER_RATE_LIMIT_MAX_REQUESTS: '100000',
    WORKER_RATE_LIMIT_WINDOW_SEC: '1',
  };
  const child = spawn(process.execPath, [path.join(root, 'packages/broker/dist/server.js')], {
    cwd: stateDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const keep = (chunk) => {
    output = (output + chunk.toString()).slice(-8000);
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  const stop = async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([
        new Promise((resolve) => child.once('exit', resolve)),
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    rmSync(stateDir, { recursive: true, force: true });
  };
  try {
    await waitForLivez(baseUrl, child);
  } catch (error) {
    await stop();
    throw new Error(`${error.message}\n--- broker output (tail) ---\n${output.replaceAll(edgeSecret, '<edge-secret>')}`);
  }
  return { mode: 'separate-process', baseUrl, edgeSecret, stop };
}

function createClient(baseUrl, edgeSecret) {
  async function call(method, route, { as, body } = {}) {
    const headers = { 'content-type': 'application/json' };
    if (edgeSecret) headers['x-a2a-edge-secret'] = edgeSecret;
    if (as) {
      headers['x-a2a-requester-id'] = as.id;
      headers['x-a2a-requester-role'] = as.role;
    }
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text };
  }
  return {
    get: (route, opts) => call('GET', route, opts),
    post: (route, opts) => call('POST', route, opts),
  };
}

function expectStatus(res, expected, label) {
  assert.equal(res.status, expected, `${label}: expected HTTP ${expected}, got ${res.status} ${res.text.slice(0, 300)}`);
  return res.json;
}

const CAPABILITIES = {
  canAnalyze: true,
  canBackfill: false,
  canPatchWorkspace: false,
  canPromoteLive: false,
  workspaceIds: ['contract'],
  environments: ['research'],
};

async function runScenarios(client, runId) {
  const worker = { id: `${runId}-worker`, role: 'analyst' };
  const otherWorker = { id: `${runId}-other-worker`, role: 'analyst' };
  const requester = { id: `${runId}-requester`, role: 'analyst' };
  const operator = { id: `${runId}-operator`, role: 'operator' };
  const taskId = (name) => `${runId}-${name}`;
  const results = [];
  const scenario = async (name, fn) => {
    await fn();
    results.push(name);
  };

  const createTask = (id, intent = 'analyze') => client.post('/tasks', {
    as: requester,
    body: {
      id,
      intent,
      requester: { id: requester.id, kind: 'node', role: requester.role },
      target: { id: worker.id, kind: 'node', role: worker.role },
      assignedWorkerId: worker.id,
      message: `worker contract check ${id}`,
    },
  });
  const claim = (id, who = worker) => client.post(`/tasks/${id}/claim`, { as: who, body: { workerId: who.id } });
  const read = (id) => client.get(`/tasks/${id}`, { as: requester });

  await scenario('worker registration', async () => {
    for (const w of [worker, otherWorker]) {
      const view = expectStatus(await client.post('/workers/register', {
        as: w,
        body: { nodeId: w.id, role: w.role, capabilities: CAPABILITIES },
      }), 201, `register ${w.id}`);
      assert.equal(view.nodeId ?? view.id, w.id, 'registered worker view names the worker');
    }
    expectStatus(await client.post(`/workers/${worker.id}/heartbeat`, { as: worker, body: {} }), 200, 'worker heartbeat');
  });

  await scenario('create queues the task', async () => {
    const task = expectStatus(await createTask(taskId('happy')), 201, 'create');
    assert.equal(task.id, taskId('happy'));
    assert.equal(task.status, 'queued');
  });

  await scenario('re-create with the same id is idempotent', async () => {
    const again = expectStatus(await createTask(taskId('happy')), 200, 're-create');
    assert.equal(again.idempotentReturn, true, 'idempotent re-create is marked (#2010)');
    assert.equal(again.task?.id, taskId('happy'));
    assert.equal(again.task?.status, 'queued');
  });

  await scenario('only the assigned worker can claim, once', async () => {
    const denied = await claim(taskId('happy'), otherWorker);
    assert.equal(denied.status, 403, `claim by another worker: expected 403, got ${denied.status}`);
    const claimed = expectStatus(await claim(taskId('happy')), 200, 'claim');
    assert.equal(claimed.status, 'claimed');
    assert.equal(claimed.claimedBy, worker.id);
    const twice = await claim(taskId('happy'));
    assert.equal(twice.status, 409, `second claim: expected 409, got ${twice.status}`);
  });

  await scenario('start and heartbeat while running', async () => {
    const started = expectStatus(await client.post(`/tasks/${taskId('happy')}/start`, { as: worker, body: { workerId: worker.id } }), 200, 'start');
    assert.equal(started.status, 'running');
    expectStatus(await client.post(`/workers/${worker.id}/heartbeat`, {
      as: worker,
      body: { activeTaskId: taskId('happy'), activeTaskLastProgressAt: new Date().toISOString() },
    }), 200, 'worker heartbeat with active task');
  });

  await scenario('complete is terminal and readable by the requester', async () => {
    const done = expectStatus(await client.post(`/tasks/${taskId('happy')}/complete`, {
      as: worker,
      body: { workerId: worker.id, result: { summary: 'contract check result' } },
    }), 200, 'complete');
    assert.equal(done.status, 'succeeded');
    const repeat = expectStatus(await client.post(`/tasks/${taskId('happy')}/complete`, {
      as: worker,
      body: { workerId: worker.id, result: { summary: 'a different late result' } },
    }), 200, 'repeat complete');
    assert.equal(repeat.status, 'succeeded', 'a finished task is returned unchanged');
    const seen = expectStatus(await read(taskId('happy')), 200, 'read');
    assert.equal(seen.status, 'succeeded');
    assert.equal(seen.result?.summary, 'contract check result', 'the first result is kept');
  });

  await scenario('fail is terminal and carries the error code', async () => {
    expectStatus(await createTask(taskId('fail')), 201, 'create');
    expectStatus(await claim(taskId('fail')), 200, 'claim');
    const failed = expectStatus(await client.post(`/tasks/${taskId('fail')}/fail`, {
      as: worker,
      body: { workerId: worker.id, error: { code: 'contract_check_failure', message: 'expected failure' } },
    }), 200, 'fail');
    assert.equal(failed.status, 'failed');
    const seen = expectStatus(await read(taskId('fail')), 200, 'read');
    assert.equal(seen.status, 'failed');
    assert.equal(seen.error?.code, 'contract_check_failure');
  });

  await scenario('cancel is terminal and blocks a later claim', async () => {
    expectStatus(await createTask(taskId('cancel')), 201, 'create');
    const canceled = expectStatus(await client.post(`/tasks/${taskId('cancel')}/cancel`, {
      as: requester,
      body: { actor: { id: requester.id, kind: 'node', role: requester.role }, reason: 'contract check' },
    }), 200, 'cancel');
    assert.equal(canceled.status, 'canceled');
    const again = expectStatus(await client.post(`/tasks/${taskId('cancel')}/cancel`, {
      as: requester,
      body: { actor: { id: requester.id, kind: 'node', role: requester.role }, reason: 'again' },
    }), 200, 'repeat cancel');
    assert.equal(again.status, 'canceled', 'cancel is idempotent on a finished task');
    const late = await claim(taskId('cancel'));
    assert.equal(late.status, 409, `claim after cancel: expected 409, got ${late.status}`);
  });

  await scenario('blocked is not terminal', async () => {
    const blocked = expectStatus(await createTask(taskId('blocked'), 'promote_to_live'), 201, 'create live-impact');
    assert.equal(blocked.status, 'blocked');
    const denied = await claim(taskId('blocked'));
    assert.equal(denied.status, 403, `claim while blocked: expected 403, got ${denied.status}`);
    const approved = expectStatus(await client.post(`/tasks/${taskId('blocked')}/approve`, {
      as: operator,
      body: { actor: { id: operator.id, kind: 'node', role: operator.role }, approvalId: `${runId}-approval`, reason: 'contract check' },
    }), 200, 'approve');
    assert.equal(approved.status, 'queued', 'a blocked task can still move on, so it was not terminal');
    expectStatus(await client.post(`/tasks/${taskId('blocked')}/cancel`, {
      as: operator,
      body: { actor: { id: operator.id, kind: 'node', role: operator.role }, reason: 'cleanup' },
    }), 200, 'cleanup cancel');
  });

  await scenario('a stale claim is requeued', async () => {
    expectStatus(await createTask(taskId('stale')), 201, 'create');
    expectStatus(await claim(taskId('stale')), 200, 'claim');
    const sweep = expectStatus(await client.post('/tasks/requeue_stale?older_than_seconds=0', { as: operator, body: {} }), 200, 'requeue_stale');
    const item = (sweep.items ?? []).find((entry) => entry.id === taskId('stale'));
    assert(item, 'the stale task is in the requeue result');
    const seen = expectStatus(await read(taskId('stale')), 200, 'read');
    assert.equal(seen.status, 'queued');
    assert(!seen.claimedBy, 'claimedBy is cleared');
    assert.equal(seen.requeueCount, 1);
    expectStatus(await claim(taskId('stale')), 200, 'reclaim');
    expectStatus(await client.post(`/tasks/${taskId('stale')}/complete`, {
      as: worker,
      body: { workerId: worker.id, result: { summary: 'after requeue' } },
    }), 200, 'complete after requeue');
  });

  return results;
}

const sut = await startSystemUnderTest();
let exitCode = 0;
try {
  const runId = `contract-${randomBytes(4).toString('hex')}`;
  const passed = await runScenarios(createClient(sut.baseUrl, sut.edgeSecret), runId);
  console.log(`worker contract blackbox ok: ${passed.length} scenarios against ${sut.mode} broker (${passed.join('; ')})`);
} catch (error) {
  exitCode = 1;
  console.error(`worker contract blackbox FAILED: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  await sut.stop();
}
process.exit(exitCode);
