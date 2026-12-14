#!/usr/bin/env node
/**
 * Official A2A TCK harness (opt-in measurement lane).
 *
 * Boots a local broker on an ephemeral loopback port and runs the official
 * A2A Technology Compatibility Kit (org fork jinwon-int/a2a-tck of
 * a2aproject/a2a-tck; see docs/a2a-tck-runbook.md for the pin policy)
 * against it, producing a compliance report.
 *
 * This is NOT a release gate: the broker's documented deviations from the
 * A2A 1.0 spec (see src/fixtures/a2a-protocol-compatibility.ts) mean some
 * mandatory TCK tests are expected to fail today. The harness exists so
 * compliance is *measured* against the official kit instead of asserted —
 * run it after protocol-surface changes and track the report deltas.
 *
 * Usage:
 *   node scripts/a2a-tck-harness.mjs --self-check
 *     Boot the broker, verify the agent card + JSON-RPC surface respond,
 *     and exit. No Python required; safe anywhere.
 *
 *   node scripts/a2a-tck-harness.mjs --self-check --sut-url http://127.0.0.1:18787
 *     Same probes (and, without --self-check, the same TCK run) against an
 *     already-running system under test on loopback, instead of booting the
 *     in-repo broker in this process (#2629). Any implementation that serves
 *     the A2A surface on that origin can be measured this way. The TCK sends
 *     no broker credentials, so the SUT must run with the same conformance
 *     settings the in-process mode uses: no edge secret, requester identity
 *     not enforced, default agent mode on (for the TS broker:
 *     ENFORCE_REQUESTER_IDENTITY=0 A2A_DEFAULT_AGENT_MODE=1, no EDGE_SECRET).
 *
 *   A2A_TCK_DIR=/path/to/a2a-tck node scripts/a2a-tck-harness.mjs [--level must] [--transport jsonrpc]
 *     Boot the broker and invoke the TCK from a local clone:
 *       git clone https://github.com/jinwon-int/a2a-tck
 *       cd a2a-tck && uv venv && . .venv/bin/activate && uv pip install -e .
 *     The TCK's run_tck.py is executed with --sut-host pointed at the local
 *     broker. Reports land in the TCK's report output directory.
 *
 * Safety: loopback only, ephemeral state, no live sends, no deploy, no ACK.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { buildRunTckArgs, parseHarnessArgs } from "./a2a-tck-harness-args.mjs";

const parsedArgs = parseHarnessArgs(process.argv.slice(2));
const { selfCheck, verbose, level, transport, pytestArgs, sutUrl } = parsedArgs;

async function reserveLoopbackPort() {
  const probe = createNetServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve) => probe.close(resolve));
  if (!port) {
    throw new Error("failed to reserve a loopback port for the TCK harness");
  }
  return port;
}

// In-process TS broker unless --sut-url names an external system under test
// (#2629): then nothing from ../dist is imported and nothing is booted here.
async function startInProcessBroker() {
  const { createBrokerServer } = await import("../dist/server.js");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  // Ephemeral state file so the run never touches real broker state.
  const stateDir = mkdtempSync(join(tmpdir(), "a2a-tck-state-"));
  const port = await reserveLoopbackPort();
  const url = `http://127.0.0.1:${port}`;
  const runtime = createBrokerServer({
    host: "127.0.0.1",
    port,
    stateFile: join(stateDir, "state.json"),
    publicBaseUrl: url,
    // TCK clients do not send broker requester-identity headers.
    enforceRequesterIdentity: false,
    staleReaperEnabled: false,
    // Single-agent conformance mode: a worker-less SendMessage must produce a
    // task the embedded default agent drives to terminal.
    defaultAgentMode: true,
    // The TCK drives many requests in a tight loop from one client. Rate
    // limiting is deployment policy, not a protocol-conformance concern, so
    // raise the caps far above the suite's burst to avoid false failures.
    rateLimitMaxRequests: 100000,
    rateLimitWindowSec: 1,
    workerRateLimitMaxRequests: 100000,
    workerRateLimitWindowSec: 1,
  });
  runtime.server.listen(port, "127.0.0.1");
  await once(runtime.server, "listening");
  console.log(`[tck-harness] broker listening at ${url} (loopback, ephemeral)`);
  return { url, runtime };
}

const inProcess = sutUrl ? undefined : await startInProcessBroker();
const baseUrl = sutUrl ?? inProcess.url;
if (sutUrl) {
  console.log(`[tck-harness] external system under test at ${baseUrl} (not booted by the harness)`);
}

async function shutdown(code) {
  if (inProcess) {
    inProcess.runtime.stopStaleReaper?.();
    inProcess.runtime.server.close();
    inProcess.runtime.server.closeAllConnections?.();
  }
  process.exit(code);
}

// Always do the self-check probes first — they catch a broken boot before
// the TCK produces confusing transport-level failures.
const cardRes = await fetch(`${baseUrl}/.well-known/agent-card.json`);
if (cardRes.status !== 200) {
  console.error(`[tck-harness] agent card probe failed: HTTP ${cardRes.status}`);
  await shutdown(1);
}
const card = await cardRes.json();
if (JSON.stringify(card).includes("127.0.0.1:0")) {
  console.error("[tck-harness] agent card contains unresolved port 0 URL");
  await shutdown(1);
}
console.log(`[tck-harness] agent card ok: ${card.name} (protocolVersion ${card.protocolVersion})`);

const rpcRes = await fetch(`${baseUrl}/a2a/jsonrpc`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: "tck-probe", method: "ListTasks", params: {} }),
});
const rpcBody = await rpcRes.json();
if (rpcRes.status !== 200 || rpcBody.error) {
  console.error(`[tck-harness] JSON-RPC probe failed: HTTP ${rpcRes.status} ${JSON.stringify(rpcBody.error ?? {})}`);
  await shutdown(1);
}
console.log("[tck-harness] JSON-RPC surface ok (ListTasks)");

if (selfCheck) {
  console.log("[tck-harness] self-check passed");
  await shutdown(0);
}

const tckDir = process.env.A2A_TCK_DIR;
if (!tckDir) {
  console.error(
    "[tck-harness] A2A_TCK_DIR is not set.\n" +
      "  git clone https://github.com/jinwon-int/a2a-tck\n" +
      "  cd a2a-tck && uv venv && . .venv/bin/activate && uv pip install -e .\n" +
      "  A2A_TCK_DIR=$(pwd) node scripts/a2a-tck-harness.mjs --level must --transport jsonrpc",
  );
  await shutdown(2);
}
const runTck = join(tckDir, "run_tck.py");
if (!existsSync(runTck)) {
  console.error(`[tck-harness] ${runTck} not found — is A2A_TCK_DIR a TCK checkout?`);
  await shutdown(2);
}

console.log(`[tck-harness] running TCK level "${level}" transport "${transport}" against ${baseUrl}`);
if (pytestArgs.length > 0) {
  console.log(`[tck-harness] pytest passthrough: ${pytestArgs.join(" ")}`);
}
const tck = spawn("python3", buildRunTckArgs({ runTckPath: runTck, baseUrl, level, transport, verbose, pytestArgs }), {
  cwd: tckDir,
  stdio: "inherit",
});
const [tckCode] = await once(tck, "exit");
console.log(`[tck-harness] TCK exited with code ${tckCode}`);
await shutdown(tckCode ?? 1);
