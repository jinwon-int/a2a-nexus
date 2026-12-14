import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { buildRunTckArgs, normalizeSutUrl, parseHarnessArgs } from "./a2a-tck-harness-args.mjs";

test("parseHarnessArgs captures pytest passthrough after -- for promoted gates", () => {
  const parsed = parseHarnessArgs([
    "--level", "must",
    "--transport", "jsonrpc",
    "--",
    "tests/compatibility/agent_card",
    "-q",
  ]);

  assert.equal(parsed.level, "must");
  assert.equal(parsed.transport, "jsonrpc");
  assert.deepEqual(parsed.pytestArgs, ["tests/compatibility/agent_card", "-q"]);
});

test("parseHarnessArgs keeps official-runner verbosity separate from pytest passthrough", () => {
  const parsed = parseHarnessArgs([
    "--level", "must",
    "--transport", "jsonrpc",
    "--verbose",
  ]);

  assert.equal(parsed.verbose, true);
  assert.deepEqual(parsed.pytestArgs, []);
});

test("parseHarnessArgs defaults to the in-process broker and accepts a loopback --sut-url (#2629)", () => {
  assert.equal(parseHarnessArgs(["--self-check"]).sutUrl, undefined);
  assert.equal(parseHarnessArgs(["--self-check", "--sut-url", "http://127.0.0.1:18787"]).sutUrl, "http://127.0.0.1:18787");
  assert.equal(parseHarnessArgs(["--sut-url", "http://localhost:8080/", "--", "-q"]).sutUrl, "http://localhost:8080");
  assert.deepEqual(parseHarnessArgs(["--sut-url", "http://127.0.0.1:1", "--", "-q"]).pytestArgs, ["-q"]);
});

test("normalizeSutUrl rejects non-loopback, non-http, and path-bearing URLs (#2629)", () => {
  assert.equal(normalizeSutUrl("http://[::1]:9000"), "http://[::1]:9000");
  for (const bad of [undefined, "", "not a url", "ftp://127.0.0.1:21", "http://10.0.0.5:8787", "https://broker.example", "http://127.0.0.1:8787/a2a", "http://127.0.0.1:8787/?x=1"]) {
    assert.throws(() => normalizeSutUrl(bad), /--sut-url/, String(bad));
  }
});

test("buildRunTckArgs inserts -- before pytest passthrough", () => {
  assert.deepEqual(
    buildRunTckArgs({
      runTckPath: "/tmp/a2a-tck/run_tck.py",
      baseUrl: "http://127.0.0.1:1234",
      level: "must",
      transport: "jsonrpc",
      pytestArgs: ["tests/compatibility/agent_card"],
    }),
    [
      "/tmp/a2a-tck/run_tck.py",
      "--sut-host",
      "http://127.0.0.1:1234",
      "--transport",
      "jsonrpc",
      "--level",
      "must",
      "--",
      "tests/compatibility/agent_card",
    ],
  );
});

test("buildRunTckArgs passes --verbose to the pinned official runner before pytest args", () => {
  assert.deepEqual(
    buildRunTckArgs({
      runTckPath: "/tmp/a2a-tck/run_tck.py",
      baseUrl: "http://127.0.0.1:1234",
      level: "must",
      transport: "jsonrpc",
      verbose: true,
      pytestArgs: ["-x"],
    }),
    [
      "/tmp/a2a-tck/run_tck.py",
      "--sut-host",
      "http://127.0.0.1:1234",
      "--transport",
      "jsonrpc",
      "--level",
      "must",
      "--verbose",
      "--",
      "-x",
    ],
  );
});

test("scheduled measurement asks the pinned official runner for node-level verbosity", () => {
  const workflow = readFileSync(new URL("../../../.github/workflows/tck-measurement.yml", import.meta.url), "utf8");
  assert.match(
    workflow,
    /a2a-tck-harness\.mjs --level "\$TCK_LEVEL" --transport "\$TCK_TRANSPORT" --verbose 2>&1 \| tee \/tmp\/tck-run\.log/,
  );
});

test("scheduled measurement gives regression and history steps the same run identity", () => {
  const workflow = readFileSync(new URL("../../../.github/workflows/tck-measurement.yml", import.meta.url), "utf8");
  const identity = /--source "tck-measurement workflow run \$\{\{ github\.run_id \}\}"/g;
  assert.equal(workflow.match(identity)?.length, 2);
});
