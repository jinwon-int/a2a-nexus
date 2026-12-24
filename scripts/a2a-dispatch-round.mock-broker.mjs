#!/usr/bin/env node
/**
 * Standalone mock broker for a2a-dispatch-round child-process tests.
 *
 * In-process mock servers deadlock with spawnSync (the parent event loop is
 * frozen while the child blocks on HTTP), so child-process CLI tests run the
 * broker as its own process. It prints `{"port":N}` on stdout once listening.
 *
 * Behavior is selected via argv[2]: "ok" (all 201), "fail-first" (first POST
 * returns 500), "bad-request-first" (first POST returns an actionable 400), or
 * "finished" / "finished-one-failed" (all 201, and GET returns settled lanes).
 * Test-only; never used in production.
 */
import http from 'node:http';

const mode = process.argv[2] ?? 'ok';
const store = new Map();
let postCalls = 0;

function finishedTask(body, call) {
  const at = (seconds) => new Date(Date.now() + seconds * 1000).toISOString();
  const base = { id: body.id, payload: body.payload, assignedWorkerId: body.target.id, createdAt: at(0), claimedAt: at(0), completedAt: at(0) };
  if (mode === 'finished-one-failed' && call === 0) return { ...base, status: 'failed', error: { code: 'handler_timeout' } };
  return {
    ...base,
    status: 'succeeded',
    result: { output: { analysisStatus: 'done', analysisSummary: `Lane ${call} found no blocking defect.`, findings: [`Lane ${call}: src/a.ts:${call + 1} handles the empty case.`], evidenceRefs: [`src/a.ts:${call + 1}`], executionTelemetry: { elapsedMs: 1500 } } },
  };
}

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
      const call = postCalls++;
      if (mode === 'fail-first' && call === 0) {
        return send(500, { error: { code: 'internal' } });
      }
      if (mode === 'bad-request-first' && call === 0) {
        return send(400, {
          error: {
            code: 'bad_request',
            message: 'x-a2a-requester-role must be one of: orchestrator, worker',
          },
        });
      }
      store.set(body.id, mode.startsWith('finished') ? finishedTask(body, call) : { id: body.id, status: 'queued' });
      return send(201, { task: { id: body.id, status: 'queued' } });
    }
    if (req.method === 'GET' && url.startsWith('/tasks/')) {
      const id = decodeURIComponent(url.slice('/tasks/'.length));
      if (store.has(id)) return send(200, store.get(id));
      return send(404, { error: { code: 'not_found' } });
    }
    return send(404, { error: { code: 'not_found' } });
  });
});

server.listen(0, '127.0.0.1', () => {
  process.stdout.write(`${JSON.stringify({ port: server.address().port })}\n`);
});
