import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const dockerfile = readFileSync(new URL("../docker/hermes-runner.Dockerfile", import.meta.url), "utf8");
const claudeCodeDockerfile = readFileSync(new URL("../docker/claude-code-runner.Dockerfile", import.meta.url), "utf8");
const codexDockerfile = readFileSync(new URL("../docker/codex-runner.Dockerfile", import.meta.url), "utf8");

test("Hermes runner image pins the current GPT-5.6-capable Hermes release", () => {
  assert.match(
    dockerfile,
    /ARG HERMES_REF=9de9c25f620ff7f1ce0fd5457d596052d5159596/,
  );
  assert.match(dockerfile, /org\.openclaw\.a2a-docker-runner\.hermes\.ref="\$\{HERMES_REF\}"/);
});

test("Hermes runner image bakes in an external secret scanner for release-gate tasks (#780)", () => {
  assert.match(dockerfile, /ARG GITLEAKS_VERSION=\d+\.\d+\.\d+/);
  assert.match(dockerfile, /gitleaks_\$\{GITLEAKS_VERSION\}_linux_\$\{gitleaks_arch\}\.tar\.gz/);
  assert.match(dockerfile, /install -m 0755 \/tmp\/gitleaks \/usr\/bin\/gitleaks/);
  assert.match(dockerfile, /gitleaks version/);
});

test("Claude Code cccb runner image bakes required patch bridge and tools (#1030)", () => {
  assert.match(claudeCodeDockerfile, /ARG CLAUDE_CODE_PACKAGE=@anthropic-ai\/claude-code/);
  assert.match(claudeCodeDockerfile, /npm install -g "\$\{CLAUDE_CODE_PACKAGE\}"/);
  assert.match(claudeCodeDockerfile, /claude --version/);
  assert.match(claudeCodeDockerfile, /gh_\$\{GH_VERSION\}_linux_\$\{gh_arch\}\.tar\.gz/);
  assert.match(claudeCodeDockerfile, /gitleaks_\$\{GITLEAKS_VERSION\}_linux_\$\{gitleaks_arch\}\.tar\.gz/);
  assert.match(claudeCodeDockerfile, /claude-a2a-patch-bridge\.mjs/);
  assert.match(claudeCodeDockerfile, /\/opt\/a2a-broker\/scripts\/claude-a2a-patch-bridge\.mjs/);
  assert.match(claudeCodeDockerfile, /\/opt\/a2a-broker\/scripts\/lib\//);
  assert.match(claudeCodeDockerfile, /lib\/claude-runtime-flags\.mjs/);
  assert.match(claudeCodeDockerfile, /lib\/claude-model-telemetry\.mjs/);
  assert.match(claudeCodeDockerfile, /org\.openclaw\.a2a-docker-runner\.harness="claude-code"/);
});

// #2518: the image's build step imports the bridge to prove its module
// closure; every relative import the bridge reaches (transitively) must be
// installed, or the image build fails (the #2425 imports were missing).
test("Claude Code runner image installs the patch bridge's whole relative import closure (#2518)", () => {
  const scriptsRoot = new URL("../../broker/scripts/", import.meta.url);
  const pending = ["claude-a2a-patch-bridge.mjs"];
  const closure = new Set<string>();
  while (pending.length > 0) {
    const rel = pending.pop()!;
    if (closure.has(rel)) continue;
    closure.add(rel);
    const source = readFileSync(new URL(rel, scriptsRoot), "utf8");
    const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/") + 1) : "";
    for (const match of source.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+["'](\.\/[^"']+)["']/gm)) {
      pending.push(`${dir}${match[1].slice(2)}`);
    }
  }
  assert.ok(closure.has("lib/analysis-execution-telemetry.mjs"));
  // #2621 P5: the helpers shared with the analysis bridge, and the redaction
  // rule the patch bridge now imports instead of carrying a copy.
  assert.ok(closure.has("lib/claude-bridge-core.mjs"));
  assert.ok(closure.has("lib/secret-redaction.mjs"));
  for (const rel of closure) {
    assert.match(
      claudeCodeDockerfile,
      new RegExp(`install -m 0755 packages/broker/scripts/${rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} /opt/a2a-broker/scripts/`),
      `${rel} is installed into the image`,
    );
  }
});

test("Claude Code cccb runner image keeps credentials runtime-mounted only (#1030)", () => {
  assert.doesNotMatch(claudeCodeDockerfile, /COPY\s+.*\.claude/i);
  assert.doesNotMatch(claudeCodeDockerfile, /ADD\s+.*\.claude/i);
  assert.doesNotMatch(claudeCodeDockerfile, /A2A_DOCKER_RUNNER_CLAUDE_CONFIG_DIR\s*=/);
  assert.match(claudeCodeDockerfile, /credentials are mounted at runtime/i);
});

test("Codex runner image pins the validated CLI and keeps credentials runtime-mounted", () => {
  assert.match(codexDockerfile, /ARG CODEX_PACKAGE=@openai\/codex@0\.144\.1/);
  assert.match(codexDockerfile, /npm install -g "\$\{CODEX_PACKAGE\}"/);
  assert.match(codexDockerfile, /codex --version/);
  assert.match(codexDockerfile, /\s+python3\s+\\/);
  assert.match(codexDockerfile, /\s+ripgrep\s+\\/);
  assert.match(codexDockerfile, /org\.openclaw\.a2a-docker-runner\.harness="codex"/);
  assert.doesNotMatch(codexDockerfile, /COPY\s+.*\.codex/i);
  assert.doesNotMatch(codexDockerfile, /ADD\s+.*\.codex/i);
  assert.match(codexDockerfile, /credentials are mounted at runtime/i);
});
