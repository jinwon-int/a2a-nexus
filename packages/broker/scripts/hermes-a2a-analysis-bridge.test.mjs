import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
// Namespace view: a lib export that does not exist yet fails only the test that needs it.
import * as sourceBundleModule from "./lib/analysis-source-bundle.mjs";

const bridgePath = new URL("./hermes-a2a-analysis-bridge.mjs", import.meta.url).pathname;

function openClawArgs(message) {
  return [
    bridgePath,
    "agent",
    "--local",
    "--agent", "main",
    "--session-id", "a2a-worker-task-analysis",
    "--message", message,
    "--model", "deepseek/deepseek-v4-flash",
    "--thinking", "low",
    "--timeout", "60",
    "--json",
  ];
}

function sha256Prefix(text) {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

function signedSnapshotFixture(overrides = {}) {
  const content = overrides.content ?? "# signed Hermes bridge source\nexport const snapshotGrounding = true;\n";
  return {
    schemaVersion: "a2a.retrieval.snapshot.v1",
    canonicalization: "rfc8785-jcs-v1",
    source: "github",
    repo: "jinwon-int/a2a-nexus",
    requestedRef: "838e58a7587d0f352cc1d19e6a0c5edae9903251",
    resolvedRef: "838e58a7587d0f352cc1d19e6a0c5edae9903251",
    path: "packages/broker/README.md",
    fetchedAt: "2026-07-06T00:00:00.000Z",
    byteLen: Buffer.byteLength(content, "utf8"),
    contentHash: sha256Prefix(content),
    content,
    signature: { protected: "signed-header", signature: "signed-body" },
    ...overrides,
  };
}

test("Hermes A2A analysis bridge exists and is executable JavaScript", () => {
  assert.equal(existsSync(bridgePath), true, "bridge script should exist");
  const check = spawnSync(process.execPath, ["--check", bridgePath], { encoding: "utf8" });
  assert.equal(check.status, 0, check.stderr);
});

test("Hermes A2A analysis bridge reads requested source files and returns OpenClaw envelope", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-test-"));
  const repoDir = join(tempDir, "seo-web-bridge");
  const appDir = join(repoDir, "runtime", "app-src");
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  const promptPath = join(tempDir, "prompt.txt");

  try {
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(appDir, "app_chat.py"), [
      "def render_conversation():",
      "    st.columns([7, 3])  # central chat currently controls files panel",
      "    render_files_panel()",
      "",
    ].join("\n"));

    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "import { writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "const queryIndex = args.indexOf('-q');",
      "if (queryIndex < 0) throw new Error('expected hermes chat -q prompt');",
      "const prompt = args[queryIndex + 1];",
      "writeFileSync(process.env.CAPTURE_PROMPT_PATH, prompt);",
      "if (!args.includes('-Q')) throw new Error('expected Hermes quiet mode');",
      "if (args[args.indexOf('--provider') + 1] !== 'deepseek') throw new Error('provider prefix was not forwarded');",
      "if (args[args.indexOf('--model') + 1] !== 'deepseek-v4-flash') throw new Error('model provider prefix was not stripped after provider forwarding');",
      "if (args[args.indexOf('--toolsets') + 1] !== 'safe') throw new Error('finalizer toolset policy must ignore env override');",
      "if (!prompt.includes('runtime/app-src/app_chat.py')) throw new Error('source path missing from prompt');",
      "if (!prompt.includes('st.columns([7, 3])')) throw new Error('source content missing from prompt');",
      "console.log(JSON.stringify({",
      "  status: 'done',",
      "  summary: '우측 파일 패널이 중앙 채팅 column에 종속되어 있다',",
      "  findings: ['render_conversation 안의 st.columns([7, 3])가 중앙 채팅과 우측 패널을 묶는다'],",
      "  risks: ['중앙 채팅 레이아웃 변경 시 파일 패널 위치가 같이 흔들린다'],",
      "  recommendations: ['별도 fixed right rail container로 분리한다'],",
      "  evidenceRefs: ['runtime/app-src/app_chat.py']",
      "}));",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);

    const message = [
      "You are A2A worker workerbeta. Complete this read-only A2A analysis task.",
      "Task message:\nseo-web-bridge 우측 사이드바를 좌측 sidebar처럼 고정 rail로 바꿀지 판단해줘.",
      "Payload JSON:\n" + JSON.stringify({
        mode: "analysis-only",
        noLive: true,
        sourceOnly: true,
        repo: "jinwon-int/seo-web-bridge",
        path: "runtime/app-src/app_chat.py",
      }),
    ].join("\n\n");

    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: {
        ...process.env,
        HERMES_BIN: fakeHermesPath,
        HERMES_PROVIDER: "openai-codex",
        CAPTURE_PROMPT_PATH: promptPath,
        A2A_ANALYSIS_REPO_MAP_JSON: JSON.stringify({ "jinwon-int/seo-web-bridge": repoDir }),
        A2A_HERMES_ANALYSIS_TOOLSETS: "web,terminal,file",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    assert.ok(Array.isArray(envelope.payloads));
    const text = envelope.payloads[0]?.text;
    const payload = JSON.parse(text);
    assert.equal(payload.status, "done");
    // #2403: hermes fingerprints its own harness and marks completion.
    assert.equal(payload.harness.fingerprintVersion, "a2a.harness-fingerprint.v2");
    assert.equal(payload.harness.runtime, "hermes");
    assert.match(payload.harness.bridgeFileSha256, /^[0-9a-f]{64}$/);
    assert.equal(payload.completion.marked, true);
    assert.equal(payload.summary, "우측 파일 패널이 중앙 채팅 column에 종속되어 있다");
    assert.deepEqual(payload.recommendations, ["별도 fixed right rail container로 분리한다"]);

    const prompt = readFileSync(promptPath, "utf8");
    assert.match(prompt, /Read-only source bundle/);
    assert.match(prompt, /runtime\/app-src\/app_chat\.py/);
    assert.match(prompt, /st\.columns\(\[7, 3\]\)/);
    assert.doesNotMatch(prompt, /secret-value-should-not-appear/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});


test("Hermes A2A analysis bridge wraps signed retrieval snapshots into the read-only prompt (#1378 K2 wave2)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-snapshot-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  const payloadPath = join(tempDir, "payload.json");
  const promptPath = join(tempDir, "prompt.txt");
  const snapshot = signedSnapshotFixture();

  try {
    writeFileSync(payloadPath, JSON.stringify({
      mode: "readonly-analysis",
      noLive: true,
      sourceOnly: true,
      sourceBundle: { files: [] },
      sourceProjectionPolicy: { requiredPaths: ["packages/broker/README.md"] },
      retrievalSnapshots: [snapshot],
    }));
    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "import { writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "const prompt = args[args.indexOf('-q') + 1];",
      "writeFileSync(process.env.CAPTURE_PROMPT_PATH, prompt);",
      "if (!prompt.includes('<untrusted_external_data ')) throw new Error('untrusted snapshot wrapper missing from prompt');",
      "if (!prompt.includes('packages/broker/README.md')) throw new Error('snapshot path missing from prompt');",
      "if (!prompt.includes('snapshotGrounding')) throw new Error('snapshot content missing from prompt');",
      "console.log(JSON.stringify({status:'done',summary:'signed snapshot source projected',findings:['snapshot source consumed'],risks:[],recommendations:[],evidenceRefs:['jinwon-int/a2a-nexus:packages/broker/README.md']}));",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);

    const result = spawnSync(process.execPath, openClawArgs("Payload JSON:\n" + JSON.stringify({ mode: "readonly-analysis", sourceBundle: { files: [] } })), {
      encoding: "utf8",
      env: {
        ...process.env,
        HERMES_BIN: fakeHermesPath,
        A2A_ANALYSIS_PAYLOAD_FILE: payloadPath,
        A2A_HERMES_ANALYSIS_TOOLSETS: "web,terminal,file",
        CAPTURE_PROMPT_PATH: promptPath,
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    const payload = JSON.parse(envelope.payloads[0]?.text);
    assert.equal(payload.status, "done");
    assert.equal(payload.sourceProjection.canonicalFileCount, 1);
    assert.equal(payload.sourceProjection.quality, "complete");
    assert.match(readFileSync(promptPath, "utf8"), /<untrusted_external_data /);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});


test("Hermes A2A analysis bridge prefers structured payload file over truncated prompt payload (#1272)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-payload-file-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  const payloadPath = join(tempDir, "payload.json");

  try {
    writeFileSync(payloadPath, JSON.stringify({
      mode: "readonly-analysis",
      noLive: true,
      sourceOnly: true,
      sourceBundle: {
        repo: "jinwon-int/a2a-nexus",
        files: [{ path: "fixtures/large-canary.ts", content: "export const largeCanary = 'from-payload-file';" }],
      },
    }));
    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "const args = process.argv.slice(2);",
      "const prompt = args[args.indexOf('-q') + 1];",
      "if (!prompt.includes('fixtures/large-canary.ts')) throw new Error('payload-file source path missing from prompt');",
      "if (!prompt.includes('from-payload-file')) throw new Error('payload-file source content missing from prompt');",
      "console.log(JSON.stringify({status:'done',summary:'payload file source projected',findings:[],risks:[],recommendations:[],evidenceRefs:['fixtures/large-canary.ts']}));",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);

    const message = [
      "You are A2A worker bangtong. Complete this read-only A2A analysis task.",
      "Payload JSON:\n" + JSON.stringify({ mode: "readonly-analysis", noLive: true, sourceOnly: true, sourceBundle: { files: [] } }),
    ].join("\n\n");

    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: {
        ...process.env,
        HERMES_BIN: fakeHermesPath,
        A2A_ANALYSIS_PAYLOAD_FILE: payloadPath,
        A2A_HERMES_ANALYSIS_TOOLSETS: "safe",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    const payload = JSON.parse(envelope.payloads[0]?.text);
    assert.equal(payload.status, "done");
    assert.equal(payload.sourceProjection.canonicalFileCount, 1);
    assert.equal(payload.sourceProjection.projectedFileCount, 1);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes A2A analysis bridge treats local source projection telemetry as authoritative (#1272)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-authoritative-projection-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");

  try {
    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "console.log(JSON.stringify({",
      "  status: 'blocked',",
      "  summary: 'model claimed zero files despite prompt telemetry',",
      "  findings: [], risks: [], recommendations: [], evidenceRefs: [],",
      "  sourceProjection: { quality: 'zero_files' }",
      "}));",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);

    const message = [
      "You are A2A worker bangtong. Complete this read-only A2A analysis task.",
      "Payload JSON:\n" + JSON.stringify({
        mode: "readonly-analysis",
        noLive: true,
        sourceOnly: true,
        sourceBundle: {
          repo: "jinwon-int/a2a-nexus",
          files: [{ path: "fixtures/canary.ts", content: "export const canary = true;" }],
        },
      }),
    ].join("\n\n");

    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: {
        ...process.env,
        HERMES_BIN: fakeHermesPath,
        A2A_HERMES_ANALYSIS_TOOLSETS: "safe",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    const payload = JSON.parse(envelope.payloads[0]?.text);
    assert.equal(payload.status, "blocked");
    assert.equal(payload.bridgeReportedSourceProjection.quality, "zero_files");
    assert.notEqual(payload.sourceProjection.quality, "zero_files");
    assert.equal(payload.sourceProjection.canonicalFileCount, 1);
    assert.equal(payload.sourceProjection.projectedFileCount, 1);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes A2A analysis bridge honors explicit analysis provider/model env (#766)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-model-policy-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");

  try {
    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "const args = process.argv.slice(2);",
      "if (args[args.indexOf('--provider') + 1] !== 'xai') throw new Error('analysis provider env was not honored');",
      "if (args[args.indexOf('--model') + 1] !== 'grok-4.20') throw new Error('analysis model env was not honored');",
      "console.log(JSON.stringify({status:'done',summary:'model policy ok',findings:[],risks:[],recommendations:[],evidenceRefs:[]}));",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);

    const message = [
      "You are A2A worker workerepsilon. Complete this read-only A2A analysis task.",
      "Payload JSON:\n" + JSON.stringify({ mode: "analysis-only", noLive: true, sourceOnly: true }),
    ].join("\n\n");

    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: {
        ...process.env,
        HERMES_BIN: fakeHermesPath,
        A2A_HERMES_ANALYSIS_PROVIDER: "xai",
        A2A_HERMES_ANALYSIS_MODEL: "grok-4.20",
        A2A_HERMES_ANALYSIS_TOOLSETS: "safe",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    const payload = JSON.parse(envelope.payloads[0]?.text);
    assert.equal(payload.status, "done");
    assert.equal(payload.summary, "model policy ok");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes A2A analysis bridge caps Hermes query argv below the configured prompt budget", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-prompt-budget-"));
  const repoDir = join(tempDir, "a2a-broker");
  const sourceDir = join(repoDir, "src", "core");
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  const promptPath = join(tempDir, "prompt.txt");

  try {
    mkdirSync(sourceDir, { recursive: true });
    const largeSource = [
      "export const importantMarker = 'analysis bridge prompt budget regression';",
      "//" + "x".repeat(180_000),
    ].join("\n");
    writeFileSync(join(sourceDir, "large.ts"), largeSource);

    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "import { writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "const queryIndex = args.indexOf('-q');",
      "if (queryIndex < 0) throw new Error('expected hermes chat -q prompt');",
      "const prompt = args[queryIndex + 1];",
      "writeFileSync(process.env.CAPTURE_PROMPT_PATH, prompt);",
      "const maxBytes = Number(process.env.EXPECT_MAX_PROMPT_BYTES);",
      "if (Buffer.byteLength(prompt, 'utf8') > maxBytes) {",
      "  throw new Error(`prompt exceeded argv-safe budget: ${Buffer.byteLength(prompt, 'utf8')} > ${maxBytes}`);",
      "}",
      "if (!prompt.includes('analysis bridge prompt budget regression')) throw new Error('source marker missing from prompt');",
      "if (!prompt.includes('prompt budget')) throw new Error('prompt budget warning missing');",
      "console.log(JSON.stringify({",
      "  status: 'done',",
      "  summary: 'argv-safe prompt budget was enforced',",
      "  findings: ['Hermes query stayed under the configured byte budget'],",
      "  risks: [],",
      "  recommendations: [],",
      "  evidenceRefs: ['jinwon-int/a2a-broker:src/core/large.ts']",
      "}));",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);

    const message = [
      "A2AD read-only analysis for a2a-broker.",
      "Payload JSON:\n" + JSON.stringify({
        mode: "analysis-only",
        noLive: true,
        sourceOnly: true,
        repo: "jinwon-int/a2a-broker",
        path: "src/core/large.ts",
      }),
    ].join("\n\n");

    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: {
        ...process.env,
        HERMES_BIN: fakeHermesPath,
        CAPTURE_PROMPT_PATH: promptPath,
        EXPECT_MAX_PROMPT_BYTES: "20000",
        A2A_HERMES_ANALYSIS_MAX_PROMPT_BYTES: "20000",
        A2A_ANALYSIS_REPO_MAP_JSON: JSON.stringify({ "jinwon-int/a2a-broker": repoDir }),
        A2A_HERMES_ANALYSIS_MAX_TOTAL_BYTES: "200000",
        A2A_HERMES_ANALYSIS_MAX_FILE_BYTES: "200000",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const prompt = readFileSync(promptPath, "utf8");
    assert.ok(Buffer.byteLength(prompt, "utf8") <= 20000);
    assert.match(prompt, /prompt budget/i);
    const envelope = JSON.parse(result.stdout);
    const payload = JSON.parse(envelope.payloads[0]?.text);
    assert.equal(payload.summary, "argv-safe prompt budget was enforced");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});


test("Hermes A2A analysis bridge emits source projection telemetry and prioritizes required paths (#1145)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-source-projection-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  const promptPath = join(tempDir, "prompt.txt");

  try {
    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "import { writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "const prompt = args[args.indexOf('-q') + 1];",
      "writeFileSync(process.env.CAPTURE_PROMPT_PATH, prompt);",
      "if (!prompt.includes('Source projection telemetry')) throw new Error('source projection telemetry missing');",
      "if (!prompt.includes('src/security_ledger/manifest.py')) throw new Error('required source path missing');",
      "if (!prompt.includes('MANIFEST_REQUIRED_MARKER')) throw new Error('required source content missing');",
      "if (!prompt.includes('original worker message truncated by source projection guard')) throw new Error('duplicate worker message was not compacted');",
      "console.log(JSON.stringify({status:'done',summary:'projection telemetry ok',findings:[],risks:[],recommendations:[],evidenceRefs:['src/security_ledger/manifest.py']}));",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);

    const sourceBundle = {
      files: [
        { path: "README.md", contentText: "# readme\n" + "r".repeat(50000) },
        { path: "src/security_ledger/manifest.py", contentText: "MANIFEST_REQUIRED_MARKER\n" + "m".repeat(1000) },
        { path: "tests/test_manifest.py", content: "TEST_REQUIRED_MARKER\n" + "t".repeat(1000) },
      ],
    };
    const payload = {
      mode: "analysis-only",
      noLive: true,
      sourceOnly: true,
      repo: "jinwon-int/seoyoon-security-ledger",
      sourceBundle,
      sourceProjectionPolicy: {
        requiredPaths: ["src/security_ledger/manifest.py", "tests/test_manifest.py"],
        priorityPaths: ["README.md"],
        minProjectedBytesPerRequiredFile: 256,
        failIfRequiredTruncatedBelowMin: true,
      },
    };
    const message = [
      "Analyze Security Ledger source projection quality.",
      "Payload JSON:\n" + JSON.stringify(payload),
      "DUPLICATE_BULK_START " + "z".repeat(50000),
    ].join("\n\n");

    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: {
        ...process.env,
        HERMES_BIN: fakeHermesPath,
        CAPTURE_PROMPT_PATH: promptPath,
        A2A_HERMES_ANALYSIS_MAX_PROMPT_BYTES: "32000",
        A2A_HERMES_ANALYSIS_TOOLSETS: "safe",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    const payloadOut = JSON.parse(envelope.payloads[0]?.text);
    assert.equal(payloadOut.status, "done");
    assert.equal(payloadOut.sourceProjection.canonicalFileCount, 3);
    assert.equal(payloadOut.sourceProjection.projectedFileCount, 3);
    assert.equal(payloadOut.sourceProjection.requiredFilesMissing.length, 0);
    assert.deepEqual(payloadOut.sourceProjection.requiredPaths, ["src/security_ledger/manifest.py", "tests/test_manifest.py"]);
    assert.match(["complete", "partial"].join("|"), new RegExp(payloadOut.sourceProjection.quality));

    const prompt = readFileSync(promptPath, "utf8");
    assert.match(prompt, /MANIFEST_REQUIRED_MARKER/);
    assert.match(prompt, /TEST_REQUIRED_MARKER/);
    assert.doesNotMatch(prompt, /DUPLICATE_BULK_START z{1000}/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes A2A analysis bridge consumes sourceFiles as equivalent embedded evidence (#1270)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-sourcefiles-carrier-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  const promptPath = join(tempDir, "prompt.txt");

  try {
    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "import { writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "const prompt = args[args.indexOf('-q') + 1];",
      "writeFileSync(process.env.CAPTURE_PROMPT_PATH, prompt);",
      "if (!prompt.includes('CANARY_SOURCEFILES_MARKER')) throw new Error('sourceFiles marker missing from prompt');",
      "console.log(JSON.stringify({status:'done',summary:'sourceFiles carrier ok',findings:[],risks:[],recommendations:[],evidenceRefs:['CANARY-SOURCEFILES-ONLY.md']}));",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);

    const payload = {
      mode: "analysis-only",
      noLive: true,
      sourceOnly: true,
      repo: "jinwon-int/a2a-nexus",
      sourceFiles: [{ path: "CANARY-SOURCEFILES-ONLY.md", content: "CANARY_SOURCEFILES_MARKER\n" + "v".repeat(80) }],
      sourceProjectionPolicy: {
        requiredPaths: ["CANARY-SOURCEFILES-ONLY.md"],
        minProjectedBytesPerRequiredFile: 40,
      },
    };
    const message = [
      "V2 rollout sourceFiles-only carrier canary.",
      "Payload JSON:\n" + JSON.stringify(payload),
    ].join("\n\n");

    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: {
        ...process.env,
        HERMES_BIN: fakeHermesPath,
        CAPTURE_PROMPT_PATH: promptPath,
        A2A_HERMES_ANALYSIS_TOOLSETS: "safe",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    const payloadOut = JSON.parse(envelope.payloads[0]?.text);
    assert.equal(payloadOut.status, "done");
    assert.equal(payloadOut.sourceProjection.quality, "complete");
    assert.equal(payloadOut.sourceProjection.canonicalFileCount, 1);
    assert.equal(payloadOut.sourceProjection.requiredFilesMissing.length, 0);
    // #2303 item 5: the bridge relays content-free prompt/source byte counters.
    assert.ok(payloadOut.promptView.promptBytes > 0);
    assert.equal(payloadOut.promptView.sourceBytes, Buffer.byteLength("CANARY_SOURCEFILES_MARKER\n" + "v".repeat(80)));
    assert.match(readFileSync(promptPath, "utf8"), /CANARY_SOURCEFILES_MARKER/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes A2A analysis bridge consumes summary as a first-class content field (#1272)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-summary-carrier-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  const promptPath = join(tempDir, "prompt.txt");

  try {
    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "import { writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "const prompt = args[args.indexOf('-q') + 1];",
      "writeFileSync(process.env.CAPTURE_PROMPT_PATH, prompt);",
      "if (!prompt.includes('SUMMARY_CONTENT_MARKER')) throw new Error('summary content marker missing from prompt');",
      "console.log(JSON.stringify({status:'done',summary:'summary carrier ok',findings:[],risks:[],recommendations:[],evidenceRefs:['SUMMARY-ONLY.md']}));",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);

    const payload = {
      mode: "analysis-only",
      noLive: true,
      sourceOnly: true,
      repo: "jinwon-int/a2a-nexus",
      sourceFiles: [{ path: "SUMMARY-ONLY.md", summary: "SUMMARY_CONTENT_MARKER\n" + "s".repeat(80) }],
      sourceProjectionPolicy: {
        requiredPaths: ["SUMMARY-ONLY.md"],
        minProjectedBytesPerRequiredFile: 40,
      },
    };
    const message = [
      "V5 summary-only carrier regression.",
      "Payload JSON:\n" + JSON.stringify(payload),
    ].join("\n\n");

    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: {
        ...process.env,
        HERMES_BIN: fakeHermesPath,
        CAPTURE_PROMPT_PATH: promptPath,
        A2A_HERMES_ANALYSIS_TOOLSETS: "safe",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    const payloadOut = JSON.parse(envelope.payloads[0]?.text);
    assert.equal(payloadOut.status, "done");
    assert.equal(payloadOut.sourceProjection.quality, "complete");
    assert.equal(payloadOut.sourceProjection.canonicalFileCount, 1);
    assert.match(readFileSync(promptPath, "utf8"), /SUMMARY_CONTENT_MARKER/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes A2A analysis bridge fails closed before model call when required source projection is missing (#1145)", () => {
  const payload = {
    mode: "analysis-only",
    noLive: true,
    sourceOnly: true,
    repo: "jinwon-int/seoyoon-security-ledger",
    sourceBundle: {
      files: [{ path: "README.md", contentText: "# readme only\n" }],
    },
    sourceProjectionPolicy: {
      requiredPaths: ["src/security_ledger/manifest.py"],
      minProjectedBytesPerRequiredFile: 128,
    },
  };
  const message = [
    "Analyze Security Ledger source projection quality.",
    "Payload JSON:\n" + JSON.stringify(payload),
  ].join("\n\n");

  const result = spawnSync(process.execPath, openClawArgs(message), {
    encoding: "utf8",
    env: {
      ...process.env,
      HERMES_BIN: "/definitely/not/invoked/hermes",
      A2A_HERMES_ANALYSIS_TOOLSETS: "safe",
    },
  });

  assert.equal(result.status, 0, result.stderr);
  const envelope = JSON.parse(result.stdout);
  const payloadOut = JSON.parse(envelope.payloads[0]?.text);
  assert.equal(payloadOut.status, "blocked");
  assert.match(payloadOut.summary, /source projection failed: required_missing/);
  assert.equal(payloadOut.sourceProjection.quality, "insufficient");
  assert.deepEqual(payloadOut.sourceProjection.requiredFilesMissing, ["src/security_ledger/manifest.py"]);
});

test("Hermes A2A analysis bridge derives repo and issue defaults from evidenceRefs", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-evidence-refs-"));
  const repoDir = join(tempDir, "a2a-broker");
  const scriptsDir = join(repoDir, "scripts");
  const srcGithubDir = join(repoDir, "src", "github");
  const docsDir = join(repoDir, "docs");
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  const promptPath = join(tempDir, "prompt.txt");

  try {
    mkdirSync(scriptsDir, { recursive: true });
    mkdirSync(srcGithubDir, { recursive: true });
    mkdirSync(docsDir, { recursive: true });
    writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "a2a-broker" }) + "\n");
    writeFileSync(join(repoDir, "README.md"), "# a2a-broker\n");
    writeFileSync(join(scriptsDir, "hermes-a2a-analysis-bridge.mjs"), "// bridge marker\n");
    writeFileSync(join(scriptsDir, "hermes-a2a-analysis-bridge.test.mjs"), "// bridge test marker\n");
    writeFileSync(join(scriptsDir, "npm-scripts-inventory.mjs"), "// inventory marker\n");
    writeFileSync(join(srcGithubDir, "terminal-brief-evidence.ts"), "// github evidence marker\n");
    writeFileSync(join(srcGithubDir, "terminal-brief-evidence.test.ts"), "// github evidence test marker\n");
    writeFileSync(join(docsDir, "npm-scripts-inventory.md"), "# inventory docs\n");

    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "import { writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "const queryIndex = args.indexOf('-q');",
      "const prompt = args[queryIndex + 1];",
      "writeFileSync(process.env.CAPTURE_PROMPT_PATH, prompt);",
      "console.log(JSON.stringify({",
      "  status: 'done',",
      "  summary: 'evidenceRefs promoted to source bundle inputs',",
      "  findings: ['repo and issue defaults reached Hermes'],",
      "  risks: [],",
      "  recommendations: [],",
      "  evidenceRefs: ['jinwon-int/a2a-broker:scripts/hermes-a2a-analysis-bridge.mjs']",
      "}));",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);

    const message = [
      "A2A closeout task that only carries evidenceRefs.",
      "Payload JSON:\n" + JSON.stringify({
        mode: "analysis-only",
        noLive: true,
        sourceOnly: true,
        evidenceRefs: [
          "repo:jinwon-int/a2a-broker",
          "issues:#1341,#1351",
          "https://github.com/jinwon-int/a2a-broker/issues/1350",
        ],
      }),
    ].join("\n\n");

    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: {
        ...process.env,
        HERMES_BIN: fakeHermesPath,
        CAPTURE_PROMPT_PATH: promptPath,
        A2A_ANALYSIS_REPO_MAP_JSON: JSON.stringify({ "jinwon-int/a2a-broker": repoDir }),
        A2A_HERMES_ANALYSIS_MAX_FILES: "20",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const prompt = readFileSync(promptPath, "utf8");
    assert.match(prompt, /scripts\/hermes-a2a-analysis-bridge\.mjs/);
    assert.match(prompt, /scripts\/npm-scripts-inventory\.mjs/);
    assert.match(prompt, /src\/github\/terminal-brief-evidence\.ts/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes A2A analysis bridge includes issue-specific default source files for evidence tasks", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-default-paths-"));
  const repoDir = join(tempDir, "a2a-broker");
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  const promptPath = join(tempDir, "prompt.txt");

  try {
    for (const dir of ["scripts", "docs", join("src", "github")]) {
      mkdirSync(join(repoDir, dir), { recursive: true });
    }
    writeFileSync(join(repoDir, "package.json"), "{\"name\":\"a2a-broker\"}\n");
    writeFileSync(join(repoDir, "README.md"), "# a2a-broker\n");
    writeFileSync(join(repoDir, "LICENSE"), "MIT License\n");
    writeFileSync(join(repoDir, "scripts", "hermes-a2a-analysis-bridge.mjs"), "// bridge marker\n");
    writeFileSync(join(repoDir, "scripts", "hermes-a2a-analysis-bridge.test.mjs"), "// bridge test marker\n");
    writeFileSync(join(repoDir, "scripts", "a2a-dispatch-helper.mjs"), "// dispatch helper marker\n");
    writeFileSync(join(repoDir, "scripts", "team1-dispatch-wrapper.mjs"), "// team1 wrapper marker\n");
    writeFileSync(join(repoDir, "scripts", "npm-scripts-inventory.mjs"), "// inventory marker\n");
    writeFileSync(join(repoDir, "scripts", "terminal-brief-sidecar-integration-rehearsal.mjs"), "// sidecar rehearsal marker\n");
    writeFileSync(join(repoDir, "scripts", "terminal-brief-sidecar-dry-run-gate.mjs"), "// sidecar gate marker\n");
    writeFileSync(join(repoDir, "scripts", "orchestration-intelligence-worker-subagent-spawn-authorization-bridge.mjs"), "// orchestration marker\n");
    writeFileSync(join(repoDir, "docs", "npm-scripts-inventory.md"), "# inventory doc marker\n");
    writeFileSync(join(repoDir, "docs", "public-stable-readiness.md"), "# readiness marker\n");
    writeFileSync(join(repoDir, "src", "github", "terminal-brief-evidence.ts"), "// terminal evidence marker\n");
    writeFileSync(join(repoDir, "src", "github", "terminal-brief-evidence.test.ts"), "// terminal evidence test marker\n");
    writeFileSync(join(repoDir, "src", "github", "types.ts"), "// github types marker\n");

    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "import { writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "const prompt = args[args.indexOf('-q') + 1];",
      "writeFileSync(process.env.CAPTURE_PROMPT_PATH, prompt);",
      "for (const marker of ['bridge marker', 'inventory marker', 'terminal evidence marker', 'readiness marker']) {",
      "  if (!prompt.includes(marker)) throw new Error(`missing ${marker}`);",
      "}",
      "console.log(JSON.stringify({",
      "  status: 'done',",
      "  summary: 'issue-specific default files included',",
      "  findings: ['bridge, inventory, github evidence, and readiness files reached Hermes'],",
      "  risks: [],",
      "  recommendations: [],",
      "  evidenceRefs: ['jinwon-int/a2a-broker:scripts/hermes-a2a-analysis-bridge.mjs']",
      "}));",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);

    const message = [
      "A2A source-only task for #1341 #1351 #1354.",
      "Payload JSON:\n" + JSON.stringify({
        mode: "analysis-only",
        noLive: true,
        sourceOnly: true,
        repo: "jinwon-int/a2a-broker",
        issues: [1341, 1351, 1354],
        assignment: "inspect analysis bridge github evidence comments and scripts_inventory terminal_brief_sidecar license gate",
      }),
    ].join("\n\n");

    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: {
        ...process.env,
        HERMES_BIN: fakeHermesPath,
        CAPTURE_PROMPT_PATH: promptPath,
        A2A_ANALYSIS_REPO_MAP_JSON: JSON.stringify({ "jinwon-int/a2a-broker": repoDir }),
        A2A_HERMES_ANALYSIS_MAX_FILES: "20",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const prompt = readFileSync(promptPath, "utf8");
    assert.match(prompt, /scripts\/hermes-a2a-analysis-bridge\.mjs/);
    assert.match(prompt, /scripts\/npm-scripts-inventory\.mjs/);
    assert.match(prompt, /src\/github\/terminal-brief-evidence\.ts/);
    assert.match(prompt, /docs\/public-stable-readiness\.md/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes A2A analysis bridge accepts embedded source evidence without repo-map access", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-embedded-source-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  const promptPath = join(tempDir, "prompt.txt");

  try {
    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "import { writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "const prompt = args[args.indexOf('-q') + 1];",
      "writeFileSync(process.env.CAPTURE_PROMPT_PATH, prompt);",
      "if (!prompt.includes('packages/broker/src/core/dispatch/a2a-round-policy.ts')) throw new Error('embedded source path missing');",
      "if (!prompt.includes('embedded source marker for PR2')) throw new Error('embedded source content missing');",
      "console.log(JSON.stringify({",
      "  status: 'done',",
      "  summary: 'embedded source evidence reached Hermes without repo map',",
      "  findings: ['embeddedSourceEvidence was included in the read-only source bundle'],",
      "  risks: [],",
      "  recommendations: [],",
      "  evidenceRefs: ['jinwon-int/a2a-nexus:packages/broker/src/core/dispatch/a2a-round-policy.ts']",
      "}));",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);

    const message = [
      "A2AD source-only task with embedded source evidence.",
      "Payload JSON:\n" + JSON.stringify({
        mode: "analysis-only",
        noLive: true,
        sourceOnly: true,
        repo: "jinwon-int/a2a-nexus",
        embeddedSourceEvidence: [
          {
            repo: "jinwon-int/a2a-nexus",
            path: "packages/broker/src/core/dispatch/a2a-round-policy.ts",
            content: "export const embedded = 'embedded source marker for PR2';\n",
          },
        ],
      }),
    ].join("\n\n");

    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: {
        ...process.env,
        HERMES_BIN: fakeHermesPath,
        CAPTURE_PROMPT_PATH: promptPath,
        A2A_ANALYSIS_REPO_MAP_JSON: "{}",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const prompt = readFileSync(promptPath, "utf8");
    assert.match(prompt, /Read-only source bundle \([1-9]\d* files\)/);
    assert.match(prompt, /packages\/broker\/src\/core\/dispatch\/a2a-round-policy\.ts/);
    assert.match(prompt, /embedded source marker for PR2/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});


test("Hermes A2A analysis bridge preserves sourceBundle files under the prompt budget", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-source-budget-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  const promptPath = join(tempDir, "prompt.txt");

  try {
    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "import { writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "const prompt = args[args.indexOf('-q') + 1];",
      "writeFileSync(process.env.CAPTURE_PROMPT_PATH, prompt);",
      "if (!prompt.includes('Read-only source bundle (3 files):')) throw new Error('source bundle header missing');",
      "if (!prompt.includes('virtual/issue-inventory.json')) throw new Error('issue inventory missing');",
      "if (!prompt.includes('packages/broker/src/server.ts')) throw new Error('server source path missing');",
      "if (!prompt.includes('packages/broker/src/core/broker.ts')) throw new Error('broker source path missing');",
      "if (!prompt.includes('server marker survived prompt budget')) throw new Error('server source content missing');",
      "if (!prompt.includes('broker marker survived prompt budget')) throw new Error('broker source content missing');",
      "if (prompt.includes('issue inventory filler should not crowd out source sections')) throw new Error('bulky payload sourceBundle content should be summarized before Hermes');",
      "console.log(JSON.stringify({",
      "  status: 'done',",
      "  summary: 'source bundle files survived prompt budget',",
      "  findings: ['all embedded sourceBundle.files reached Hermes as source sections'],",
      "  risks: [],",
      "  recommendations: [],",
      "  evidenceRefs: ['jinwon-int/a2a-nexus:packages/broker/src/server.ts']",
      "}));",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);

    const bulkyIssueInventory = "issue inventory filler should not crowd out source sections\n".repeat(1000);
    const message = [
      "A2A source-only task with canonical sourceBundle.files.",
      "Payload JSON:\n" + JSON.stringify({
        mode: "analysis-only",
        noLive: true,
        sourceOnly: true,
        repo: "jinwon-int/a2a-nexus",
        sourceBundle: {
          files: [
            { path: "virtual/issue-inventory.json", content: bulkyIssueInventory },
            { path: "packages/broker/src/server.ts", content: "export const serverMarker = 'server marker survived prompt budget';\n" },
            { path: "packages/broker/src/core/broker.ts", contentText: "export const brokerMarker = 'broker marker survived prompt budget';\n" },
          ],
        },
      }),
    ].join("\n\n");

    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: {
        ...process.env,
        HERMES_BIN: fakeHermesPath,
        CAPTURE_PROMPT_PATH: promptPath,
        A2A_ANALYSIS_REPO_MAP_JSON: "{}",
        A2A_HERMES_ANALYSIS_MAX_FILES: "10",
        A2A_HERMES_ANALYSIS_MAX_TOTAL_BYTES: "200000",
        A2A_HERMES_ANALYSIS_MAX_FILE_BYTES: "160000",
        A2A_HERMES_ANALYSIS_MAX_PROMPT_BYTES: "60000",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const prompt = readFileSync(promptPath, "utf8");
    assert.ok(Buffer.byteLength(prompt, "utf8") <= 60000);
    assert.match(prompt, /Read-only source bundle \(3 files\):/);
    assert.match(prompt, /packages\/broker\/src\/server\.ts/);
    assert.match(prompt, /packages\/broker\/src\/core\/broker\.ts/);
    assert.match(prompt, /server marker survived prompt budget/);
    assert.match(prompt, /broker marker survived prompt budget/);
    assert.doesNotMatch(prompt, /issue inventory filler should not crowd out source sections/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});


test("Hermes A2A analysis bridge does not leak raw payload tails in summarized messages", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-message-summary-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  const promptPath = join(tempDir, "prompt.txt");

  try {
    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "import { writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "const prompt = args[args.indexOf('-q') + 1];",
      "writeFileSync(process.env.CAPTURE_PROMPT_PATH, prompt);",
      "const markerCount = prompt.split('SECRET_TAIL_MARKER_XYZ').length - 1;",
      "if (markerCount !== 1) throw new Error(`expected marker exactly once in source section, got ${markerCount}`);",
      "const originalMessageSection = prompt.split('Original worker message (source content summarized):')[1] || '';",
      "if (originalMessageSection.includes('SECRET_TAIL_MARKER_XYZ')) throw new Error('raw source leaked in summarized original message');",
      "if (/}ecret\s*=/.test(originalMessageSection)) throw new Error('summarized original message retained raw payload tail');",
      "console.log(JSON.stringify({",
      "  status: 'done',",
      "  summary: 'raw payload tails were omitted from summarized message',",
      "  findings: ['source marker appeared only in the source section'],",
      "  risks: [],",
      "  recommendations: [],",
      "  evidenceRefs: ['jinwon-int/a2a-nexus:packages/broker/src/server.ts']",
      "}));",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);

    const message = [
      "A2A source-only task with whitespace before payload JSON.",
      "Payload JSON:     \n\n" + JSON.stringify({
        mode: "analysis-only",
        noLive: true,
        sourceOnly: true,
        repo: "jinwon-int/a2a-nexus",
        sourceBundle: {
          files: [
            { path: "packages/broker/src/server.ts", content: "export const secret = 'SECRET_TAIL_MARKER_XYZ';\n" },
          ],
        },
      }),
      "Trailing instruction after payload JSON should remain.",
    ].join("\n\n");

    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: {
        ...process.env,
        HERMES_BIN: fakeHermesPath,
        CAPTURE_PROMPT_PATH: promptPath,
        A2A_ANALYSIS_REPO_MAP_JSON: "{}",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const prompt = readFileSync(promptPath, "utf8");
    assert.equal(prompt.split("SECRET_TAIL_MARKER_XYZ").length - 1, 1);
    const originalMessageSection = prompt.split("Original worker message (source content summarized):")[1] || "";
    assert.doesNotMatch(originalMessageSection, /SECRET_TAIL_MARKER_XYZ/);
    assert.match(originalMessageSection, /Trailing instruction after payload JSON should remain/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});




test("Hermes A2A analysis bridge blocks when explicit sourceBundle files cannot be projected (#960)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-source-projection-block-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");

  try {
    writeFileSync(fakeHermesPath, "#!/usr/bin/env node\nthrow new Error('Hermes should not run when explicit source projection fails');\n");
    chmodSync(fakeHermesPath, 0o755);

    const message = [
      "A2A source-only task with explicit but unusable sourceBundle.files.",
      "Payload JSON:\n" + JSON.stringify({
        mode: "analysis-only",
        noLive: true,
        sourceOnly: true,
        repo: "jinwon-int/a2a-nexus",
        sourceBundle: {
          files: [
            { path: "../unsafe.ts", contentText: "export const unsafe = true;\n" },
            { path: "packages/broker/src/empty.ts", contentText: "" },
          ],
        },
      }),
    ].join("\n\n");

    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: {
        ...process.env,
        HERMES_BIN: fakeHermesPath,
        A2A_ANALYSIS_REPO_MAP_JSON: "{}",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    const payload = JSON.parse(envelope.payloads[0]?.text);
    assert.equal(payload.status, "blocked");
    assert.match(payload.summary, /source projection/i);
    assert.match(payload.summary, /sourceBundle\.files/i);
    assert.ok(payload.risks.some((risk) => /source projection/i.test(risk)));
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes A2A analysis bridge recovers JS-object-ish analysis JSON from Hermes", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-js-object-json-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  try {
    const hermesResponse = [
      "[Roadmap] 방통 analysis follows",
      "",
      "```js",
      "{",
      "  status: 'done',",
      "  summary: '방통 strict JSON 투사 보정 완료',",
      "  findings: ['unquoted keys and single-quoted strings are recovered'],",
      "  risks: ['generic bracket prose before the object must not mask the JSON candidate'],",
      "  recommendations: ['normalize object-ish model output before fail-closed classification'],",
      "  evidenceRefs: ['jinwon-int/a2a-broker:scripts/a2a-task-handler.mjs'],",
      "}",
      "```",
      "",
    ].join("\n");
    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      `process.stdout.write(${JSON.stringify(hermesResponse)});`,
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);
    const message = "Payload JSON:\n" + JSON.stringify({ mode: "analysis-only", noLive: true, sourceOnly: true });
    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: { ...process.env, HERMES_BIN: fakeHermesPath },
    });

    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    const payload = JSON.parse(envelope.payloads[0]?.text);
    assert.equal(payload.status, "done");
    assert.equal(payload.summary, "방통 strict JSON 투사 보정 완료");
    assert.deepEqual(payload.findings, ["unquoted keys and single-quoted strings are recovered"]);
    assert.equal(payload.recoverySource, "direct_stdout");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes A2A analysis bridge skips non-JSON bracket prose before a later strict JSON object", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-bracket-prose-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  try {
    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "console.log('[Roadmap] analysis packet below');",
      "console.log(JSON.stringify({",
      "  status: 'done',",
      "  summary: 'later strict JSON object was selected',",
      "  findings: ['leading bracket prose was ignored'],",
      "  risks: [],",
      "  recommendations: [],",
      "  evidenceRefs: ['jinwon-int/a2a-broker:scripts/a2a-task-handler.mjs']",
      "}));",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);
    const message = "Payload JSON:\n" + JSON.stringify({ mode: "analysis-only", noLive: true, sourceOnly: true });
    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: { ...process.env, HERMES_BIN: fakeHermesPath },
    });

    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    const payload = JSON.parse(envelope.payloads[0]?.text);
    assert.equal(payload.summary, "later strict JSON object was selected");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes A2A analysis bridge fails closed when Hermes returns non-JSON", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-bad-json-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  try {
    writeFileSync(fakeHermesPath, "#!/usr/bin/env node\nconsole.log('not json');\n");
    chmodSync(fakeHermesPath, 0o755);
    const message = "Payload JSON:\n" + JSON.stringify({ mode: "analysis-only", noLive: true, sourceOnly: true });
    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: { ...process.env, HERMES_BIN: fakeHermesPath },
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /valid JSON/i);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes A2A analysis bridge accepts quiet final JSON even when Hermes aborts after output", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-abort-after-json-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  try {
    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "console.log(JSON.stringify({",
      "  status: 'done',",
      "  summary: 'quiet JSON was emitted before Hermes aborted',",
      "  findings: ['stdout JSON is usable terminal evidence'],",
      "  risks: [],",
      "  recommendations: [],",
      "  evidenceRefs: ['jinwon-int/seo-web-bridge:runtime/app-src/app_chat.py']",
      "}));",
      "process.kill(process.pid, 'SIGABRT');",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);
    const message = "Payload JSON:\n" + JSON.stringify({ mode: "analysis-only", noLive: true, sourceOnly: true });
    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: { ...process.env, HERMES_BIN: fakeHermesPath },
    });

    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    const payload = JSON.parse(envelope.payloads[0]?.text);
    assert.equal(payload.status, "done");
    assert.equal(payload.summary, "quiet JSON was emitted before Hermes aborted");
    assert.equal(payload.recoverySource, "abort_stdout");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes A2A analysis bridge retries once when Hermes aborts before JSON", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-abort-before-json-retry-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  const attemptsPath = join(tempDir, "attempts.txt");
  try {
    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
      "const attemptsPath = process.env.FAKE_HERMES_ATTEMPTS_PATH;",
      "const attempts = existsSync(attemptsPath) ? Number(readFileSync(attemptsPath, 'utf8')) : 0;",
      "writeFileSync(attemptsPath, String(attempts + 1));",
      "if (attempts === 0) {",
      "  console.error('session_id: fake-abort-before-json');",
      "  process.kill(process.pid, 'SIGABRT');",
      "}",
      "console.log(JSON.stringify({",
      "  status: 'done',",
      "  summary: 'retry recovered after Hermes aborted before JSON',",
      "  findings: ['second attempt produced valid analysis JSON'],",
      "  risks: [],",
      "  recommendations: [],",
      "  evidenceRefs: ['jinwon-int/a2a-broker:scripts/hermes-a2a-analysis-bridge.mjs']",
      "}));",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);
    const message = "Payload JSON:\n" + JSON.stringify({ mode: "analysis-only", noLive: true, sourceOnly: true });
    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: { ...process.env, HERMES_BIN: fakeHermesPath, FAKE_HERMES_ATTEMPTS_PATH: attemptsPath },
    });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(attemptsPath, "utf8"), "2");
    const envelope = JSON.parse(result.stdout);
    const payload = JSON.parse(envelope.payloads[0]?.text);
    assert.equal(payload.status, "done");
    assert.equal(payload.summary, "retry recovered after Hermes aborted before JSON");
    assert.equal(payload.recoverySource, "retry_stdout");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes A2A analysis bridge recovers final analysis JSON from Hermes state.db after stdout-less abort", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-state-db-fallback-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  const hermesHome = join(tempDir, ".hermes");
  const stateDbPath = join(hermesHome, "state.db");
  try {
    mkdirSync(hermesHome, { recursive: true });
    const db = new DatabaseSync(stateDbPath);
    db.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL)");
    db.prepare("INSERT INTO messages (session_id, role, content) VALUES (?, ?, ?)").run(
      "fake-saved-session",
      "assistant",
      JSON.stringify({
        status: "done",
        summary: "state db fallback recovered JSON saved before abort",
        findings: ["Hermes saved the final assistant response before stdout was lost"],
        risks: ["stdout-only evidence recovery would discard valid worker analysis"],
        recommendations: ["read the saved session response in read-only mode when SIGABRT reports a session_id"],
        evidenceRefs: ["/root/.hermes/state.db:messages"],
      }),
    );
    db.close();

    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "console.error('session_id: fake-saved-session');",
      "process.kill(process.pid, 'SIGABRT');",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);

    const message = "Payload JSON:\n" + JSON.stringify({ mode: "analysis-only", noLive: true, sourceOnly: true });
    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      cwd: hermesHome,
      env: { ...process.env, HERMES_BIN: fakeHermesPath, HERMES_HOME: "", HOME: "" },
    });

    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    const payload = JSON.parse(envelope.payloads[0]?.text);
    assert.equal(payload.status, "done");
    assert.equal(payload.summary, "state db fallback recovered JSON saved before abort");
    assert.equal(payload.recoverySource, "state_db");
    assert.deepEqual(payload.findings, ["Hermes saved the final assistant response before stdout was lost"]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes A2A analysis bridge rejects generic JSON from failed Hermes", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-failed-generic-json-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  try {
    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "console.log(JSON.stringify({ error: 'auth failed' }));",
      "process.exit(1);",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);
    const message = "Payload JSON:\n" + JSON.stringify({ mode: "analysis-only", noLive: true, sourceOnly: true });
    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: { ...process.env, HERMES_BIN: fakeHermesPath },
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Hermes exited with 1/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// #2533: the Hermes failure output is cut to 4000 UTF-16 units; the cut must
// not split a surrogate pair (a lone half reaches stderr as U+FFFD).
test("#2533 Hermes failure output cut never splits a surrogate pair", () => {
  const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  // #2621: a 24+ unit run of one letter reads as secret-like, so pad with
  // "E E E…" (3999 units) to exercise the cut, not the redaction.
  const filler = `${"E ".repeat(1999)}E`;
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-utf16-cut-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  try {
    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      // index 3999 is the high half of the emoji
      `process.stderr.write(${JSON.stringify(`${filler}😀z`)});`,
      "process.exitCode = 1;",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);
    const message = "Payload JSON:\n" + JSON.stringify({ mode: "analysis-only", noLive: true, sourceOnly: true });
    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: { ...process.env, HERMES_BIN: fakeHermesPath },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Hermes exited with 1/);
    assert.equal(result.stderr.includes("\uFFFD"), false, "no replacement character from a split pair");
    assert.equal(LONE_SURROGATE.test(result.stderr), false);
    const line = result.stderr.split("\n").find((entry) => entry.startsWith("Hermes exited with 1"));
    assert.equal(line, `Hermes exited with 1: ${filler}`, "backs off exactly the split pair");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// #2621: runs the bridge with a fake hermes (and optionally a fake gh) that
// writes the given text and exits 1 (hermes: `exitCode`). Every secret below is
// made up.
function runFailingHermes({ stderr = "", stdout = "", exitCode = 1, ghStderr } = {}) {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-redaction-"));
  const fakeCli = (name, err, out, code) => {
    const path = join(tempDir, name);
    writeFileSync(path, [
      "#!/usr/bin/env node",
      `process.stderr.write(${JSON.stringify(err)});`,
      `process.stdout.write(${JSON.stringify(out)});`,
      `process.exitCode = ${code};`,
      "",
    ].join("\n"));
    chmodSync(path, 0o755);
    return path;
  };
  try {
    const payload = { mode: "analysis-only", noLive: true, sourceOnly: true };
    const env = { ...process.env, HERMES_BIN: fakeCli("fake-hermes.mjs", stderr, stdout, exitCode) };
    if (ghStderr !== undefined) {
      Object.assign(payload, { prRepo: "jinwon-int/a2a-nexus", pr: 627 });
      env.A2A_HERMES_ANALYSIS_GITHUB_PR_BIN = fakeCli("fake-gh.mjs", ghStderr, "", 1);
    }
    return spawnSync(process.execPath, openClawArgs(`Payload JSON:\n${JSON.stringify(payload)}`), { encoding: "utf8", env });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

const FAKE_SECRETS = {
  github: ["ghp", "A".repeat(36)].join("_"),
  provider: ["sk", "proj", "x".repeat(24)].join("-"),
  bot: "AAHdqTcvCH1vGW-JxfSeofSAs0K5PALDsaw",
  // The two shapes only the bridge's own rules catch: a prefixed variable
  // name and a Bearer value without an Authorization label.
  prefixed: "short1value",
  bearer: "abc123def",
};
const FAKE_LEAK = `provider said 401: token ${FAKE_SECRETS.github} key ${FAKE_SECRETS.provider} bot 123456789:${FAKE_SECRETS.bot} GH_TOKEN=${FAKE_SECRETS.prefixed} sent Bearer ${FAKE_SECRETS.bearer} end`;

function assertNoFakeSecret(text) {
  for (const [name, secret] of Object.entries(FAKE_SECRETS)) {
    assert.equal(text.includes(secret), false, `leaked ${name}: ${text}`);
  }
}

test("#2621 Hermes failure output is redacted before it is relayed (stderr, or stdout without stderr)", () => {
  for (const streams of [{ stderr: FAKE_LEAK }, { stdout: FAKE_LEAK }]) {
    const result = runFailingHermes(streams);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^Hermes exited with 1: provider said 401: token \[redacted-token\] key \[redacted-token\]/m);
    assert.match(result.stderr, / end$/m, "the ordinary words around the secrets stay readable");
    assertNoFakeSecret(result.stderr + result.stdout);
  }
});

test("#2621 Hermes failure output is redacted before the 4000-unit cut, so no token head survives it", () => {
  // The cut falls 14 units into the key; cutting first would leave
  // "sk-proj-xxxxxx", which is too short for any rule to notice.
  const result = runFailingHermes({ stderr: `${"E ".repeat(1993)}${FAKE_SECRETS.provider} tail` });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Hermes exited with 1: E E /);
  assert.equal(result.stderr.includes("sk-"), false, result.stderr.slice(-80));
});

test("#2621 an invalid-JSON error that quotes the answer is redacted too", () => {
  const result = runFailingHermes({ stdout: `{"status": GH_TOKEN=${FAKE_SECRETS.prefixed} ${FAKE_SECRETS.github}}`, exitCode: 0 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /did not contain valid JSON: .*GH_TOKEN=\[redacted\]/);
  assertNoFakeSecret(result.stderr + result.stdout);
});

test("#2621 a gh failure reason in the blocked response is redacted by the same rules", () => {
  const result = runFailingHermes({ ghStderr: FAKE_LEAK });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /failed: provider said 401: token \[redacted-token\]/);
  assertNoFakeSecret(result.stderr + result.stdout);
});

// #2533 review item 6: the "candidate was not valid JSON" detail quotes the
// candidate cut to 120 units; the cut must not split a surrogate pair.
test("#2533 Hermes invalid-JSON candidate quote never splits a surrogate pair", () => {
  const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-utf16-candidate-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  // "{x" + 117 units puts the emoji's high half at index 119 (cut at 120).
  const candidate = `{x${"a ".repeat(60).slice(0, 117)}😀 }`;
  try {
    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      `process.stdout.write(${JSON.stringify(candidate)});`,
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);
    const message = "Payload JSON:\n" + JSON.stringify({ mode: "analysis-only", noLive: true, sourceOnly: true });
    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: { ...process.env, HERMES_BIN: fakeHermesPath },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /candidate was not valid JSON: /);
    assert.equal(result.stderr.includes("\uFFFD"), false, "no replacement character from a split pair");
    assert.equal(LONE_SURROGATE.test(result.stderr), false);
    assert.ok(result.stderr.includes(`candidate was not valid JSON: ${candidate.slice(0, 119)}\n`), "backs off exactly the split pair");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes A2A analysis bridge fetches GitHub PR diff and metadata into the read-only source bundle", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-pr-source-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  const fakeGhPath = join(tempDir, "fake-gh.mjs");
  const promptPath = join(tempDir, "prompt.txt");
  const ghArgsPath = join(tempDir, "gh-args.jsonl");

  try {
    writeFileSync(fakeGhPath, [
      "#!/usr/bin/env node",
      "import { appendFileSync } from 'node:fs';",
      "appendFileSync(process.env.CAPTURE_GH_ARGS_PATH, JSON.stringify(process.argv.slice(2)) + '\\n');",
      "const args = process.argv.slice(2);",
      "if (args.join(' ') === 'pr diff 627 -R jinwon-int/a2a-nexus --color=never') {",
      "  process.stdout.write('diff --git a/packages/broker/scripts/hermes-a2a-analysis-bridge.mjs b/packages/broker/scripts/hermes-a2a-analysis-bridge.mjs\\n+const prSource = true;\\n');",
      "} else if (args[0] === 'pr' && args[1] === 'view' && args[2] === '627') {",
      "  process.stdout.write(JSON.stringify({ number: 627, title: 'A2A analyze task source fetch', url: 'https://github.com/jinwon-int/a2a-nexus/pull/627', changedFiles: 1 }));",
      "} else {",
      "  console.error('unexpected gh args: ' + args.join(' '));",
      "  process.exit(2);",
      "}",
      "",
    ].join("\n"));
    chmodSync(fakeGhPath, 0o755);

    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "import { writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "const prompt = args[args.indexOf('-q') + 1];",
      "writeFileSync(process.env.CAPTURE_PROMPT_PATH, prompt);",
      "if (!prompt.includes('.github/pr-627.diff')) throw new Error('PR diff virtual file missing');",
      "if (!prompt.includes('diff --git a/packages/broker/scripts/hermes-a2a-analysis-bridge.mjs')) throw new Error('PR diff content missing');",
      "if (!prompt.includes('.github/pr-627.metadata.json')) throw new Error('PR metadata virtual file missing');",
      "if (!prompt.includes('A2A analyze task source fetch')) throw new Error('PR metadata content missing');",
      "console.log(JSON.stringify({ status: 'done', summary: 'PR source reached Hermes', findings: ['diff inspected'], risks: [], recommendations: [], evidenceRefs: ['jinwon-int/a2a-nexus#.github/pr-627.diff'] }));",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);

    const message = [
      "A2A analyze task requiring GitHub PR source.",
      "Payload JSON:\n" + JSON.stringify({
        mode: "analysis-only",
        noLive: true,
        sourceOnly: true,
        prUrl: "https://github.com/jinwon-int/a2a-nexus/pull/627",
      }),
    ].join("\n\n");

    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: {
        ...process.env,
        HERMES_BIN: fakeHermesPath,
        A2A_HERMES_ANALYSIS_GITHUB_PR_BIN: fakeGhPath,
        CAPTURE_PROMPT_PATH: promptPath,
        CAPTURE_GH_ARGS_PATH: ghArgsPath,
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    const payload = JSON.parse(envelope.payloads[0]?.text);
    assert.equal(payload.status, "done");
    assert.equal(payload.summary, "PR source reached Hermes");
    assert.equal(payload.recoverySource, "direct_stdout");
    const ghCalls = readFileSync(ghArgsPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(ghCalls[0], ["pr", "diff", "627", "-R", "jinwon-int/a2a-nexus", "--color=never"]);
    assert.deepEqual(ghCalls[1].slice(0, 5), ["pr", "view", "627", "-R", "jinwon-int/a2a-nexus"]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes A2A analysis bridge blocks without invoking Hermes when explicit PR source is unavailable", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-pr-source-blocked-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  const fakeGhPath = join(tempDir, "fake-gh.mjs");

  try {
    writeFileSync(fakeGhPath, [
      "#!/usr/bin/env node",
      "console.error('AUTH_VALUE_REDACTED rate limited');",
      "process.exit(1);",
      "",
    ].join("\n"));
    chmodSync(fakeGhPath, 0o755);
    writeFileSync(fakeHermesPath, "#!/usr/bin/env node\nthrow new Error('Hermes should not run when PR source is unavailable');\n");
    chmodSync(fakeHermesPath, 0o755);

    const message = [
      "A2A analyze task requiring GitHub PR source.",
      "Payload JSON:\n" + JSON.stringify({
        mode: "analysis-only",
        noLive: true,
        sourceOnly: true,
        prRepo: "jinwon-int/a2a-nexus",
        pr: 627,
      }),
    ].join("\n\n");

    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: {
        ...process.env,
        HERMES_BIN: fakeHermesPath,
        A2A_HERMES_ANALYSIS_GITHUB_PR_BIN: fakeGhPath,
      },
    });

    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /secret-value/);
    const envelope = JSON.parse(result.stdout);
    const payload = JSON.parse(envelope.payloads[0]?.text);
    assert.equal(payload.status, "blocked");
    assert.match(payload.summary, /analysis bridge blocked: GitHub PR source unavailable/);
    assert.deepEqual(payload.findings, []);
    assert.match(payload.evidenceRefs[0], /jinwon-int\/a2a-nexus#627/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes bridge passes the structured reviewLineage block through (#2351)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-lineage-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  const promptPath = join(tempDir, "prompt.txt");
  const block = { newFindings: [], resolvedFindingIds: [], reopenedFindingIds: ["F-7"] };
  try {
    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "import { writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "const q = args.indexOf('-q');",
      "writeFileSync(process.env.CAPTURE_PROMPT_PATH, q >= 0 ? args[q + 1] : args.join(' '));",
      `console.log(JSON.stringify({ status: 'done', summary: 'PASS: fixed', findings: ['fixed'], risks: [], recommendations: [], evidenceRefs: ['src/x.ts:10'], verdict: 'pass', reviewLineage: ${JSON.stringify(block)} }));`,
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);
    const result = spawnSync(process.execPath, openClawArgs("Payload JSON:\n" + JSON.stringify({ mode: "analysis-only", noLive: true, sourceOnly: true })), {
      encoding: "utf8",
      env: { ...process.env, HERMES_BIN: fakeHermesPath, HERMES_PROVIDER: "openai-codex", CAPTURE_PROMPT_PATH: promptPath },
    });
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(JSON.parse(result.stdout).payloads[0].text);
    assert.deepEqual(payload.reviewLineage, block);
    assert.match(readFileSync(promptPath, "utf8"), /request additional top-level keys \(verdict, reviewLineage\)/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes A2A analysis bridge keeps truncated on-disk source reads on UTF-8 boundaries and env limits fall back (#2524, #2528)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-utf8-read-limit-"));
  const repoDir = join(tempDir, "a2a-broker");
  const sourceDir = join(repoDir, "src", "core");
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  const promptPath = join(tempDir, "prompt.txt");
  const MARKER = "UTF8_READ_MARKER\n"; // 17 bytes

  try {
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "import { writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "const prompt = args[args.indexOf('-q') + 1];",
      "writeFileSync(process.env.CAPTURE_PROMPT_PATH, prompt);",
      "console.log(JSON.stringify({ status: 'done', summary: 'utf8 read limit captured', findings: [], risks: [], recommendations: [], evidenceRefs: [] }));",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);

    const message = [
      "A2AD read-only analysis for a2a-broker.",
      "Payload JSON:\n" + JSON.stringify({
        mode: "analysis-only",
        noLive: true,
        sourceOnly: true,
        repo: "jinwon-int/a2a-broker",
        path: "src/core/source.ts",
      }),
    ].join("\n\n");

    // Extract the exact projected source text for src/core/source.ts.
    const HEADER = "### jinwon-int/a2a-broker:src/core/source.ts";
    function projectedSection(prompt, label, header = HEADER) {
      const at = prompt.indexOf(header);
      assert.ok(at >= 0, `${label}: source header missing (${header})`);
      const headerLine = prompt.slice(at, prompt.indexOf("\n", at));
      const fence = prompt.indexOf("```text\n", at);
      assert.equal(fence, at + headerLine.length + 1, `${label}: the text block must follow the header line`);
      const open = fence + "```text\n".length;
      // sourceSectionText emits content, "\n", the (empty) omission note, then "\n```".
      const close = prompt.indexOf("\n\n```", open);
      assert.ok(close >= open, `${label}: source code block not closed as expected`);
      const telemetry = prompt.match(/"canonicalBytes": (\d+)/);
      return { headerLine, content: prompt.slice(open, close), prompt, canonicalBytes: telemetry ? Number(telemetry[1]) : undefined };
    }
    function runBridge(label, envOverrides, bridgeMessage = message, { section = true } = {}) {
      rmSync(promptPath, { force: true });
      const result = spawnSync(process.execPath, openClawArgs(bridgeMessage), {
        encoding: "utf8",
        env: {
          ...process.env,
          HERMES_BIN: fakeHermesPath,
          CAPTURE_PROMPT_PATH: promptPath,
          A2A_ANALYSIS_REPO_MAP_JSON: JSON.stringify({ "jinwon-int/a2a-broker": repoDir }),
          ...envOverrides,
        },
      });
      assert.equal(result.status, 0, `${label}: ${result.stderr}`);
      assert.ok(existsSync(promptPath), `${label}: fake hermes was not invoked`);
      const prompt = readFileSync(promptPath, "utf8");
      assert.ok(!prompt.includes("\uFFFD"), `${label}: a cut must not split a multi-byte character`);
      return section ? { ...projectedSection(prompt, label), prompt } : { prompt };
    }

    // [label, file body after MARKER, MAX_FILE_BYTES, expected body kept, truncated]
    // Character boundaries sit at 17 + 3k for Hangul and 17 + 4k for emoji.
    // The bounded disk read used to keep exactly MAX_FILE_BYTES bytes and
    // never back off a split trailing character, even for integer limits.
    const hangul = "가".repeat(40);
    const emoji = "😀".repeat(20);
    const cases = [
      ["hangul exact boundary", hangul, 47, "가".repeat(10), true],
      ["hangul 1 byte into a syllable", hangul, 48, "가".repeat(10), true],
      ["hangul 2 bytes into a syllable", hangul, 49, "가".repeat(10), true],
      ["emoji 3 bytes into a code point", emoji, 36, "😀".repeat(4), true],
      ["file exactly at the limit (not truncated)", "가".repeat(10), 47, "가".repeat(10), false],
      // #2528 A3: the look-ahead byte is the file's last byte here; it must
      // never leak into the kept content.
      ["file one byte over the limit (look-ahead byte is the last byte)", `${"가".repeat(10)}x`, 47, "가".repeat(10), true],
    ];
    for (const [label, body, fileBytes, kept, truncated] of cases) {
      writeFileSync(join(sourceDir, "source.ts"), MARKER + body);
      const { headerLine, content, canonicalBytes } = runBridge(label, { A2A_HERMES_ANALYSIS_MAX_FILE_BYTES: String(fileBytes) });
      assert.equal(content, MARKER + kept, `${label}: kept content is exactly the whole characters within the limit`);
      // `bytes` metadata (#2528 A3): the projection telemetry sums each file's
      // reported size, which must be the whole file, not the kept or read length.
      assert.equal(canonicalBytes, Buffer.byteLength(MARKER + body, "utf8"), `${label}: reported bytes are the original file size`);
      assert.ok(Buffer.byteLength(content, "utf8") <= fileBytes, `${label}: kept bytes stay within MAX_FILE_BYTES=${fileBytes}`);
      assert.equal(headerLine.endsWith(" (truncated)"), truncated, `${label}: truncated marker`);
    }

    // #2524/#2528 A3: values that are not a positive integer fall back to the
    // defaults for every limit name (a small file is then kept whole) instead
    // of collecting nothing ("0", "0.5", "-1") or breaking the loop bounds ("abc").
    // The payload names a directory holding two files, so the walkTree path
    // (and with it MAX_TREE_ENTRIES) is exercised, and a limit kept below 1
    // instead of falling back ("0.5" -> 0.5) is caught: it admits only one of
    // the two files. "abc" (NaN) left unparsed empties the byte limits
    // (byteBudget(NaN) = 0, so nothing is kept) and is caught for
    // MAX_FILE_BYTES/MAX_TOTAL_BYTES; for the count limits it removes the
    // bounds, which only more files than the default caps could reveal.
    writeFileSync(join(sourceDir, "source.ts"), MARKER + hangul);
    writeFileSync(join(sourceDir, "second.ts"), "SECOND_FILE_MARKER\n");
    const directoryMessage = [
      "A2AD read-only analysis for a2a-broker.",
      "Payload JSON:\n" + JSON.stringify({
        mode: "analysis-only",
        noLive: true,
        sourceOnly: true,
        repo: "jinwon-int/a2a-broker",
        path: "src/core",
      }),
    ].join("\n\n");
    for (const name of ["MAX_FILES", "MAX_FILE_BYTES", "MAX_TOTAL_BYTES", "MAX_TREE_ENTRIES"]) {
      for (const value of ["0", "-1", "abc", "0.5"]) {
        const label = `A2A_HERMES_ANALYSIS_${name}=${JSON.stringify(value)} falls back to the default`;
        const { headerLine, content, prompt } = runBridge(label, { [`A2A_HERMES_ANALYSIS_${name}`]: value }, directoryMessage);
        assert.equal(content, MARKER + hangul, label);
        assert.ok(prompt.includes("### jinwon-int/a2a-broker:src/core/second.ts") && prompt.includes("SECOND_FILE_MARKER"), `${label}: both directory files collected`);
        assert.equal(headerLine.endsWith(" (truncated)"), false, `${label}: not truncated`);
      }
    }

    // Positive controls (#2529 review): a valid value is applied, so a bridge
    // that ignored the env and always used the defaults would fail here.
    // walkTree sorts entries, so second.ts (19 bytes) is collected first.
    const SECOND = "### jinwon-int/a2a-broker:src/core/second.ts";
    for (const name of ["MAX_FILES", "MAX_TREE_ENTRIES"]) {
      const label = `A2A_HERMES_ANALYSIS_${name}="1" is applied`;
      const { prompt } = runBridge(label, { [`A2A_HERMES_ANALYSIS_${name}`]: "1" }, directoryMessage, { section: false });
      assert.ok(prompt.includes(SECOND), `${label}: first file collected`);
      assert.ok(!prompt.includes(HEADER), `${label}: second file not collected`);
    }
    {
      const label = 'A2A_HERMES_ANALYSIS_MAX_TOTAL_BYTES="20" is applied';
      const { headerLine, content } = runBridge(label, { A2A_HERMES_ANALYSIS_MAX_TOTAL_BYTES: "20" }, directoryMessage);
      assert.equal(content, "U", `${label}: 19 bytes went to second.ts, 1 byte is left for source.ts`);
      assert.ok(headerLine.endsWith(" (truncated)"), `${label}: truncated`);
    }
    {
      const label = 'A2A_HERMES_ANALYSIS_MAX_FILE_BYTES="20" is applied';
      const { headerLine, content } = runBridge(label, { A2A_HERMES_ANALYSIS_MAX_FILE_BYTES: "20" }, directoryMessage);
      assert.equal(content, `${MARKER}가`, `${label}: 17 marker bytes + one 3-byte syllable`);
      assert.ok(headerLine.endsWith(" (truncated)"), `${label}: truncated`);
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes A2A analysis bridge warns once per rejected limit env name without echoing the value (#2528)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-env-warning-"));
  const repoDir = join(tempDir, "a2a-broker");
  const sourceDir = join(repoDir, "src", "core");
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");

  try {
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(join(sourceDir, "source.ts"), "ENV_WARNING_MARKER\n");
    const promptPath = join(tempDir, "prompt.txt");
    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "import { writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "writeFileSync(process.env.CAPTURE_PROMPT_PATH, args[args.indexOf('-q') + 1]);",
      "console.log(JSON.stringify({ status: 'done', summary: 'env warning captured', findings: [], risks: [], recommendations: [], evidenceRefs: [] }));",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);
    const message = [
      "A2AD read-only analysis for a2a-broker.",
      "Payload JSON:\n" + JSON.stringify({ mode: "analysis-only", noLive: true, sourceOnly: true, repo: "jinwon-int/a2a-broker", path: "src/core/source.ts" }),
    ].join("\n\n");
    const run = (extraEnv) => {
      const env = { ...process.env, HERMES_BIN: fakeHermesPath, CAPTURE_PROMPT_PATH: promptPath, A2A_ANALYSIS_REPO_MAP_JSON: JSON.stringify({ "jinwon-int/a2a-broker": repoDir }), ...extraEnv };
      rmSync(promptPath, { force: true });
      for (const key of Object.keys(env)) if (key.startsWith("A2A_HERMES_ANALYSIS_") && !(key in extraEnv)) delete env[key];
      const result = spawnSync(process.execPath, openClawArgs(message), { encoding: "utf8", env });
      assert.equal(result.status, 0, result.stderr);
      // The fake Hermes answered, so the run went through the whole bridge,
      // including the second MAX_PROMPT_BYTES parse in the prompt-arg budget.
      const envelope = JSON.parse(result.stdout);
      assert.equal(JSON.parse(envelope.payloads[0]?.text).summary, "env warning captured");
      // The fallback took effect (#2531 review): the source was still collected.
      assert.ok(readFileSync(promptPath, "utf8").includes("ENV_WARNING_MARKER"), "source collected with the fallback limits");
      // Only lines with the exact warning prefix (#2531 review).
      return result.stderr.split("\n").filter((line) => line.startsWith("hermes-a2a-analysis-bridge: ignoring A2A_HERMES_ANALYSIS_"));
    };
    // Match the exact name followed by a space, so MAX_FILES never matches MAX_FILE_BYTES.
    const linesFor = (lines, name) => lines.filter((line) => line.includes(`ignoring ${name} `));

    const SECRETISH = "bogus-value-7f3a";
    const lines = run({
      A2A_HERMES_ANALYSIS_MAX_FILES: SECRETISH,
      A2A_HERMES_ANALYSIS_MAX_PROMPT_BYTES: "0.5", // parsed at two call sites
      A2A_HERMES_ANALYSIS_MAX_TOTAL_BYTES: "0", // the #2528 A2 case: "0" used to disable collection
      A2A_HERMES_ANALYSIS_MAX_TREE_ENTRIES: "-1",
      A2A_HERMES_ANALYSIS_MAX_FILE_BYTES: "4096", // valid: no warning
    });
    const expected = {
      A2A_HERMES_ANALYSIS_MAX_FILES: 16,
      A2A_HERMES_ANALYSIS_MAX_PROMPT_BYTES: 96 * 1024,
      A2A_HERMES_ANALYSIS_MAX_TOTAL_BYTES: 160 * 1024,
      A2A_HERMES_ANALYSIS_MAX_TREE_ENTRIES: 80,
    };
    for (const [name, fallback] of Object.entries(expected)) {
      const mine = linesFor(lines, name);
      assert.equal(mine.length, 1, `exactly one warning for ${name}: ${lines.join(" | ")}`);
      assert.match(mine[0], new RegExp(`\\(not a positive integer\\); falling back to the default ${fallback} before any other caps$`), `${name}: wording and exact default`);
    }
    // #2535: the hermes line keeps the shared shape the task handler moves
    // after the real failure (the regex is imported from the lib, not copied).
    assert.ok(sourceBundleModule.ENV_WARNING_LINE_RE instanceof RegExp, "the lib exports the shared env-warning line regex");
    for (const line of lines) assert.match(line, sourceBundleModule.ENV_WARNING_LINE_RE);
    assert.equal(linesFor(lines, "A2A_HERMES_ANALYSIS_MAX_FILE_BYTES").length, 0, "valid value: no warning");
    assert.equal(lines.length, Object.keys(expected).length, `only the rejected names warn: ${lines.join(" | ")}`);
    assert.ok(lines.every((line) => !line.includes(SECRETISH) && !line.includes("0.5") && !line.includes("-1")), "the rejected value is never echoed");

    assert.deepEqual(run({}), [], "unset env: no warnings");
    assert.deepEqual(run({ A2A_HERMES_ANALYSIS_MAX_FILES: "" }), [], "empty value means unset: no warning");
    assert.deepEqual(run({ A2A_HERMES_ANALYSIS_MAX_FILES: "   " }), [], "whitespace-only value means unset: no warning");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes A2A analysis bridge keeps gh failure diagnostics surrogate-safe and warns for rejected PR_* limits (#2528)", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-gh-diag-"));
  const fakeGhPath = join(tempDir, "fake-gh.mjs");
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  try {
    // 1 ASCII char then emoji pairs: UTF-16 index 999 is a high surrogate, so
    // a plain .slice(0, 1000) would end in a lone surrogate.
    writeFileSync(fakeGhPath, [
      "#!/usr/bin/env node",
      `process.stderr.write("x" + "😀".repeat(700));`,
      "process.exit(1);",
      "",
    ].join("\n"));
    chmodSync(fakeGhPath, 0o755);
    writeFileSync(fakeHermesPath, "#!/usr/bin/env node\nconsole.log(JSON.stringify({ status: 'done', summary: 'should not run', findings: [], risks: [], recommendations: [], evidenceRefs: [] }));\n");
    chmodSync(fakeHermesPath, 0o755);
    const message = [
      "A2AD read-only analysis for a2a-broker.",
      "Payload JSON:\n" + JSON.stringify({ mode: "analysis-only", noLive: true, sourceOnly: true, repo: "jinwon-int/a2a-broker", prNumber: 4242 }),
    ].join("\n\n");
    const env = { ...process.env, HERMES_BIN: fakeHermesPath, A2A_HERMES_ANALYSIS_GITHUB_PR_BIN: fakeGhPath, A2A_HERMES_ANALYSIS_PR_DIFF_BYTES: "0" };
    for (const key of Object.keys(env)) if (key.startsWith("A2A_HERMES_ANALYSIS_") && !["A2A_HERMES_ANALYSIS_GITHUB_PR_BIN", "A2A_HERMES_ANALYSIS_PR_DIFF_BYTES"].includes(key)) delete env[key];
    delete env.A2A_ANALYSIS_REPO_MAP_JSON;
    const result = spawnSync(process.execPath, openClawArgs(message), { encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    const text = JSON.parse(result.stdout).payloads[0]?.text ?? "";
    const response = JSON.parse(text);
    const all = JSON.stringify(response);
    assert.match(all, /gh pr diff 4242 failed/, "the gh failure reason reaches the response");
    const reasonText = [response.summary, ...(response.findings || []), ...(response.risks || [])].join("\n");
    assert.ok(reasonText.includes("😀"), "the diagnostic text is present");
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(reasonText), "no lone surrogate in the diagnostics");
    assert.ok(!text.includes("\\ud83d\""), "no escaped lone surrogate at a string end");
    assert.ok(!reasonText.includes("\uFFFD"), "no replacement character either");
    // PR_* limit names warn too (#2531 review: they were not covered).
    const warnings = result.stderr.split("\n").filter((line) => line.startsWith("hermes-a2a-analysis-bridge: ignoring "));
    assert.deepEqual(warnings.map((line) => line.split(" ")[2]), ["A2A_HERMES_ANALYSIS_PR_DIFF_BYTES"]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// #2518: usage telemetry from Hermes state.db. The fixture `sessions` table
// mirrors the usage columns of hermes-agent's hermes_state.py schema
// (input_tokens = uncached input, cache_read/cache_write separate,
// estimated/actual cost with cost_status actual|estimated|included|unknown).
// ---------------------------------------------------------------------------
const HERMES_ANALYSIS = { status: "done", summary: "hermes usage", findings: ["f"], risks: [], recommendations: [], evidenceRefs: ["embedded:hermes-usage"] };

function createHermesSessionsDb(stateDbPath, rows) {
  const db = new DatabaseSync(stateDbPath);
  db.exec([
    "CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, parent_session_id TEXT, started_at REAL NOT NULL,",
    "tool_call_count INTEGER DEFAULT 0, input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,",
    "cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0, reasoning_tokens INTEGER DEFAULT 0,",
    "estimated_cost_usd REAL, actual_cost_usd REAL, cost_status TEXT, cost_source TEXT, api_call_count INTEGER DEFAULT 0)",
  ].join(" "));
  db.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL)");
  const insert = db.prepare([
    "INSERT INTO sessions (id, source, parent_session_id, started_at, tool_call_count, input_tokens, output_tokens,",
    "cache_read_tokens, cache_write_tokens, estimated_cost_usd, actual_cost_usd, cost_status, api_call_count)",
    "VALUES (?, 'a2a-hermes-analysis-bridge', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ].join(" "));
  for (const row of rows) {
    insert.run(
      row.id, row.parent ?? null, row.startedAt ?? Date.now() / 1000, row.tools ?? 0, row.input ?? 0, row.output ?? 0,
      row.cacheRead ?? 0, row.cacheWrite ?? 0, row.estimated ?? null, row.actual ?? null, row.status ?? null, row.calls ?? 0,
    );
  }
  db.close();
}

function runHermesUsageBridge(tempDir, fakeLines, rows, extraEnv = {}) {
  const hermesHome = join(tempDir, ".hermes");
  mkdirSync(hermesHome, { recursive: true });
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  writeFileSync(fakeHermesPath, ["#!/usr/bin/env node", ...fakeLines, ""].join("\n"));
  chmodSync(fakeHermesPath, 0o755);
  // Rows are written after the bridge starts would be more realistic, but the
  // bridge only counts rows whose started_at is within its own run window, so
  // "now" timestamps written just before the spawn are inside it.
  createHermesSessionsDb(join(hermesHome, "state.db"), rows);
  const message = "Payload JSON:\n" + JSON.stringify({ mode: "analysis-only", noLive: true, sourceOnly: true });
  return spawnSync(process.execPath, openClawArgs(message), {
    encoding: "utf8",
    env: { ...process.env, HERMES_BIN: fakeHermesPath, HERMES_HOME: hermesHome, ...extraEnv },
  });
}

function hermesBridgeErrorRecords(stderr) {
  return stderr.split("\n").filter((line) => line.startsWith("A2A_BRIDGE_ERROR=")).map((line) => JSON.parse(line.slice("A2A_BRIDGE_ERROR=".length)));
}

test("#2518 hermesExecutionTelemetry sums session rows; cost only when every row is actual/estimated", async () => {
  const { hermesExecutionTelemetry } = await import("./lib/analysis-execution-telemetry.mjs");
  const rows = [
    { input_tokens: 100, output_tokens: 20, cache_read_tokens: 1000, cache_write_tokens: 50, api_call_count: 2, tool_call_count: 1, estimated_cost_usd: 0.01, cost_status: "estimated" },
    { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0, api_call_count: 1, tool_call_count: 0, estimated_cost_usd: 0.002, actual_cost_usd: 0.003, cost_status: "actual" },
  ];
  const { costUsd, ...counts } = hermesExecutionTelemetry(rows, 42);
  assert.deepEqual(counts, {
    schemaVersion: "a2a.analysis-execution-telemetry.v1",
    source: "hermes_state_db",
    elapsedMs: 42,
    modelRequests: 3,
    inputTokens: 110,
    outputTokens: 25,
    cacheReadInputTokens: 1000,
    cacheCreationInputTokens: 50,
    toolCalls: 1,
  });
  assert.ok(Math.abs(costUsd - 0.013) < 1e-12, "estimated row + actual row (actual wins over its estimate)");
  // A subscription-included or unknown-priced row makes the lane cost unknown, never free.
  for (const status of ["included", "unknown", null]) {
    const telemetry = hermesExecutionTelemetry([...rows, { input_tokens: 1, output_tokens: 1, estimated_cost_usd: null, cost_status: status }], 1);
    assert.equal(telemetry.costUsd, undefined, String(status));
    assert.equal(telemetry.inputTokens, 111);
  }
  // An older Hermes without usage columns reports no tokens and no cost.
  assert.deepEqual(hermesExecutionTelemetry([{ id: "s" }], 3), { schemaVersion: "a2a.analysis-execution-telemetry.v1", source: "hermes_state_db", elapsedMs: 3 });
});

test("#2518 Hermes bridge success reads the session usage (and its compression parent) from state.db", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-usage-"));
  try {
    const result = runHermesUsageBridge(tempDir, [
      `console.log(${JSON.stringify(JSON.stringify(HERMES_ANALYSIS))});`,
      "console.error('\\nsession_id: sess-cont');",
    ], [
      { id: "sess-old", startedAt: 1_000_000, input: 9_999_999, output: 9_999_999, estimated: 99, status: "estimated" },
      { id: "sess-root", parent: "sess-old", input: 300, output: 40, cacheRead: 5_000, cacheWrite: 200, calls: 2, tools: 3, estimated: 0.02, status: "estimated" },
      { id: "sess-cont", parent: "sess-root", input: 100, output: 60, cacheRead: 1_000, calls: 1, estimated: 0.01, status: "estimated" },
      { id: "sess-other", input: 777, output: 777, status: "estimated", estimated: 7 },
    ]);
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(JSON.parse(result.stdout).payloads[0].text);
    const telemetry = payload.executionTelemetry;
    assert.equal(telemetry.source, "hermes_state_db");
    assert.equal(telemetry.inputTokens, 400, "continuation + root, never the pre-run ancestor or an unrelated session");
    assert.equal(telemetry.outputTokens, 100);
    assert.equal(telemetry.cacheReadInputTokens, 6_000);
    assert.equal(telemetry.cacheCreationInputTokens, 200);
    assert.equal(telemetry.modelRequests, 3);
    assert.equal(telemetry.toolCalls, 3);
    assert.ok(Math.abs(telemetry.costUsd - 0.03) < 1e-9);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("#2518 Hermes bridge counts every retry attempt's session on the recovered path", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-usage-retry-"));
  const attemptsPath = join(tempDir, "attempts.txt");
  try {
    const result = runHermesUsageBridge(tempDir, [
      "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
      "const attemptsPath = process.env.FAKE_HERMES_ATTEMPTS_PATH;",
      "const attempts = existsSync(attemptsPath) ? Number(readFileSync(attemptsPath, 'utf8')) : 0;",
      "writeFileSync(attemptsPath, String(attempts + 1));",
      "if (attempts === 0) { console.error('session_id: sess-a1'); process.kill(process.pid, 'SIGABRT'); }",
      `console.log(${JSON.stringify(JSON.stringify(HERMES_ANALYSIS))});`,
      "console.error('session_id: sess-a2');",
    ], [
      { id: "sess-a1", input: 50, output: 0, calls: 1, status: "included" },
      { id: "sess-a2", input: 70, output: 30, calls: 1, status: "estimated", estimated: 0.004 },
    ], { FAKE_HERMES_ATTEMPTS_PATH: attemptsPath });
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(JSON.parse(result.stdout).payloads[0].text);
    assert.equal(payload.recoverySource, "retry_stdout");
    assert.equal(payload.executionTelemetry.inputTokens, 120);
    assert.equal(payload.executionTelemetry.modelRequests, 2);
    assert.equal(payload.executionTelemetry.costUsd, undefined, "the subscription-included attempt has no price");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("#2518 Hermes bridge failure carries the session usage on a structured A2A_BRIDGE_ERROR line", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-usage-fail-"));
  try {
    const result = runHermesUsageBridge(tempDir, [
      "console.error('Error: provider returned 429');",
      "console.error('session_id: sess-fail');",
      "process.exit(1);",
    ], [
      { id: "sess-fail", input: 900, output: 0, calls: 3, status: "estimated", estimated: 0.005 },
    ]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Hermes exited with 1/);
    const records = hermesBridgeErrorRecords(result.stderr);
    assert.equal(records.length, 1, result.stderr);
    assert.equal(records[0].code, "analysis_bridge_provider_failure");
    assert.equal(records[0].adapterClass, "hermes");
    assert.equal(records[0].executionTelemetry.inputTokens, 900);
    assert.equal(records[0].executionTelemetry.costUsd, 0.005);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("#2518 Hermes bridge without a state.db usage row keeps the pre-#2518 failure shape", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-usage-none-"));
  try {
    const result = runHermesUsageBridge(tempDir, [
      "console.log('not json');",
      "console.error('session_id: sess-missing');",
    ], []);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /valid JSON/i);
    assert.equal(hermesBridgeErrorRecords(result.stderr).length, 0);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes bridge keeps object list items and reports contractViolations instead of dropping them (#2617)", () => {
  const pickLists = (value) => Object.fromEntries(["findings", "risks", "recommendations", "evidenceRefs", "contractViolations"].map((key) => [key, value[key]]));
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-object-items-"));
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  try {
    const analysis = { status: "done", summary: "s", ...{
      findings: ["plain finding", { id: "F1", claim: "carrier drift", severity: "high" }],
      risks: [{ risk: "lost evidence", likelihood: "low" }],
      recommendations: ["  keep strings as they are  "],
      evidenceRefs: ["docs/a.md:1", 42],
      contractViolations: ["findings[7]: object"],
    } };
    writeFileSync(fakeHermesPath, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify(analysis))});\n`);
    chmodSync(fakeHermesPath, 0o755);
    const message = "Payload JSON:\n" + JSON.stringify({ mode: "analysis-only", noLive: true, sourceOnly: true });
    const result = spawnSync(process.execPath, openClawArgs(message), {
      encoding: "utf8",
      env: { ...process.env, HERMES_BIN: fakeHermesPath },
    });
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(JSON.parse(result.stdout).payloads[0]?.text);
    assert.deepEqual(pickLists(payload), {
      findings: ["plain finding", '{"id":"F1","claim":"carrier drift","severity":"high"}'],
      risks: ['{"risk":"lost evidence","likelihood":"low"}'],
      recommendations: ["keep strings as they are"],
      evidenceRefs: ["docs/a.md:1", "42"],
      contractViolations: ["findings[1]: object", "risks[0]: object", "evidenceRefs[1]: number"],
    });
    assert.equal(payload.status, "done");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Hermes bridge: one status rule, and an unknown or missing status is schema_invalid, never done (#2621 P6)", () => {
  const { status: _status, ...withoutStatus } = HERMES_ANALYSIS;
  const runs = [
    ["DONE", "done"], ["block", "blocked"], ["source_blocked", "blocked"],
    ["completed", undefined, "completed"], [undefined, undefined, "undefined"], [["done"], undefined, "array"],
  ];
  for (const [status, expected, label] of runs) {
    const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-status-"));
    try {
      const answer = JSON.stringify({ ...withoutStatus, status });
      const result = runHermesUsageBridge(tempDir, [
        "console.error('session_id: status-session');",
        `console.log(${JSON.stringify(answer)});`,
      ], [{ id: "status-session", input: 1, output: 1, calls: 1 }]);
      if (expected) {
        assert.equal(result.status, 0, result.stderr);
        assert.equal(JSON.parse(JSON.parse(result.stdout).payloads[0].text).status, expected);
        continue;
      }
      assert.equal(result.status, 1, answer);
      assert.equal(result.stdout, "");
      const [record] = hermesBridgeErrorRecords(result.stderr);
      assert.deepEqual([record.code, record.stage, record.failureShape], ["analysis_bridge_invalid_shape", "validate", "schema_invalid"]);
      assert.equal(result.stderr.trimEnd().split("\n").at(-1), `invalid Hermes analysis JSON schema: Hermes response status must be done|blocked, got ${label}`);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
});

// #2621 P4a: hermes calls the lib parseRepoMap(env, "A2A_HERMES_ANALYSIS")
// instead of its former private copy. Through the real bridge process, pin
// that the hermes-prefixed repo-map/root names still pick the source root and
// that the generic A2A_ANALYSIS_* names still win when both are set (the
// pre-move precedence). Each env set reads one probe file; the returned
// prompts are what Hermes would have received.
const REPO_PREFIX_PROBE_REPO = "example-org/prefix-probe";
const HERMES_ROOT_MARKER = "HERMES_PREFIX_ROOT_MARKER";
const GENERIC_ROOT_MARKER = "GENERIC_ROOT_MARKER";

function repoPrefixProbePrompts(envSets) {
  const tempDir = mkdtempSync(join(tmpdir(), "hermes-a2a-bridge-repo-prefix-"));
  const roots = { hermes: join(tempDir, "hermes-root"), generic: join(tempDir, "generic-root") };
  const fakeHermesPath = join(tempDir, "fake-hermes.mjs");
  const promptPath = join(tempDir, "prompt.txt");
  try {
    for (const [root, marker] of [[roots.hermes, HERMES_ROOT_MARKER], [roots.generic, GENERIC_ROOT_MARKER]]) {
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "probe.txt"), `${marker}\n`);
    }
    writeFileSync(fakeHermesPath, [
      "#!/usr/bin/env node",
      "import { writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "writeFileSync(process.env.CAPTURE_PROMPT_PATH, args[args.indexOf('-q') + 1]);",
      "console.log(JSON.stringify({ status: 'done', summary: 's', findings: [], risks: [], recommendations: [], evidenceRefs: [] }));",
      "",
    ].join("\n"));
    chmodSync(fakeHermesPath, 0o755);
    const message = "Payload JSON:\n" + JSON.stringify({ mode: "analysis-only", noLive: true, sourceOnly: true, repo: REPO_PREFIX_PROBE_REPO, paths: ["probe.txt"] });
    return envSets.map((makeEnv) => {
      const env = { ...process.env, HERMES_BIN: fakeHermesPath, CAPTURE_PROMPT_PATH: promptPath };
      for (const key of Object.keys(env)) if (key.startsWith("A2A_ANALYSIS_") || key.startsWith("A2A_HERMES_ANALYSIS_")) delete env[key];
      rmSync(promptPath, { force: true });
      const repoEnv = makeEnv(roots);
      const result = spawnSync(process.execPath, openClawArgs(message), { encoding: "utf8", env: { ...env, ...repoEnv } });
      assert.equal(result.status, 0, result.stderr);
      const response = JSON.parse(JSON.parse(result.stdout).payloads[0]?.text);
      assert.equal(response.sourceProjection.canonicalFileCount, 1, `${Object.keys(repoEnv).join("+")} projects the probe file`);
      const prompt = readFileSync(promptPath, "utf8");
      assert.ok(prompt.includes(`### ${REPO_PREFIX_PROBE_REPO}:probe.txt`), "the probe file is a source section");
      return { names: Object.keys(repoEnv).join("+"), prompt };
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function assertProbeRoot({ names, prompt }, expected, other) {
  assert.ok(prompt.includes(expected), `${names} reads the ${expected} root`);
  assert.ok(!prompt.includes(other), `${names} does not read the ${other} root`);
}

test("#2621 Hermes bridge reads the source root from the hermes-prefixed repo map or repo root alone", () => {
  const runs = repoPrefixProbePrompts([
    (roots) => ({ A2A_HERMES_ANALYSIS_REPO_MAP_JSON: JSON.stringify({ [REPO_PREFIX_PROBE_REPO]: roots.hermes }) }),
    (roots) => ({ A2A_HERMES_ANALYSIS_REPO_ROOT: roots.hermes }),
  ]);
  for (const run of runs) assertProbeRoot(run, HERMES_ROOT_MARKER, GENERIC_ROOT_MARKER);
});

test("#2621 Hermes bridge lets the generic A2A_ANALYSIS_ repo map and repo root win over the hermes-prefixed ones", () => {
  const runs = repoPrefixProbePrompts([
    (roots) => ({
      A2A_HERMES_ANALYSIS_REPO_MAP_JSON: JSON.stringify({ [REPO_PREFIX_PROBE_REPO]: roots.hermes }),
      A2A_ANALYSIS_REPO_MAP_JSON: JSON.stringify({ [REPO_PREFIX_PROBE_REPO]: roots.generic }),
    }),
    (roots) => ({ A2A_HERMES_ANALYSIS_REPO_ROOT: roots.hermes, A2A_ANALYSIS_REPO_ROOT: roots.generic }),
  ]);
  for (const run of runs) assertProbeRoot(run, GENERIC_ROOT_MARKER, HERMES_ROOT_MARKER);
});

// #2621 P4a: the payload/repo/path helpers come from the lib (12 imported;
// repoFromEvidenceRef only runs inside the lib's collectRepos). A re-added
// private copy would fork their behavior from danso/piri again unnoticed.
// safeText moved on to source-carriers.mjs with P6 (source-carriers.test.mjs).
const SHARED_SOURCE_BUNDLE_HELPERS = [
  "parseJsonObject", "extractBalancedJson", "extractPayload", "parseRepoMap", "toArray", "collectRepos",
  "collectPathValues", "isSafeRelativePath", "insideRoot", "walkTree", "resolveRepoRoot", "defaultAnalysisPaths",
];

test("#2621 Hermes bridge declares none of the shared source-bundle helpers and imports them from the lib", () => {
  const source = readFileSync(bridgePath, "utf8");
  for (const name of [...SHARED_SOURCE_BUNDLE_HELPERS, "repoFromEvidenceRef"]) {
    assert.doesNotMatch(source, new RegExp(`^\\s*(?:export\\s+)?(?:async\\s+)?function\\s*\\*?\\s*${name}\\s*\\(`, "m"), `no local function ${name}`);
    assert.doesNotMatch(source, new RegExp(`^\\s*(?:export\\s+)?(?:const|let|var)\\s+${name}\\s*=`, "m"), `no local binding ${name}`);
  }
  const imported = [...source.matchAll(/import\s*\{([^}]*)\}\s*from\s*"\.\/lib\/analysis-source-bundle\.mjs";/g)]
    .flatMap((match) => match[1].split(",").map((item) => item.trim()).filter(Boolean));
  for (const name of SHARED_SOURCE_BUNDLE_HELPERS) {
    assert.ok(imported.includes(name), `hermes imports ${name} (unaliased) from ./lib/analysis-source-bundle.mjs`);
    assert.equal(typeof sourceBundleModule[name], "function", `the lib exports ${name}`);
  }
});
