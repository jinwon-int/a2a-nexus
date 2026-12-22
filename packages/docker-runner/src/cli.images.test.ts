// #2554: `images` CLI wiring of imagesEnvFiles — every --env-file and A2A_DOCKER_RUNNER_ENV_FILE are
// live env files; the first --env-file, else A2A_DOCKER_RUNNER_ENV_FILE, supplies the CLI settings.
// No real engine runs: a fake `docker` / `podman` on PATH answers the inventory calls (dry-run only).
// The CLI scans the fixture's own proc root, so a worker running on this host is not evidence (#2666).
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { test } from "node:test";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("./cli.js", import.meta.url));
// The fake engine must be executable: the OS tmpdir may be mounted noexec, so the fixture lives
// in the package's git-ignored tmp/ directory instead.
const FIXTURE_ROOT = fileURLToPath(new URL("../tmp/", import.meta.url));
const R = "a2a-docker-runner-claude";
const DAY = 86_400_000;

interface ImagesOutput {
  mode: string;
  engine: string;
  evidence: { live: Array<{ ref: string; source: string }>; configured: Array<{ ref: string; source: string; file?: string }> };
  plan: { repositories: Array<{ keep: Array<{ tag: string; reason?: string }> }>; candidates: Array<{ tag: string }> };
}

interface Fixture {
  dir: string;
  envDir: string;
  procRoot: string;
  bin: string;
  callLog: string;
  file: (name: string, body: string) => Promise<string>;
}

/** Fake engine CLI: answers `image ls|inspect`, `ps`, `container inspect`, `info`; logs every call. */
function fakeEngineScript(callLog: string): string {
  const now = Date.now();
  const images = ["one", "two", "three", "old"].map((name, index) => ({
    id: `sha256:${name.padEnd(12, "0")}`,
    tags: [`${R}:${name}`],
    created: new Date(now - (10 + index * 5) * DAY).toISOString(),
  }));
  return `#!${process.execPath}
const { appendFileSync } = process.getBuiltinModule("node:fs");
const { basename } = process.getBuiltinModule("node:path");
const images = ${JSON.stringify(images)};
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(callLog)}, JSON.stringify([basename(process.argv[1]), ...args]) + "\\n");
const [a, b] = args;
if (a === "image" && b === "ls") { process.stdout.write(images.map((img) => img.id).join("\\n") + "\\n"); process.exit(0); }
if (a === "image" && b === "inspect") {
  const withLastTag = args[3].includes("LastTagTime");
  process.stdout.write(images.map((img) => {
    const cols = [img.id, img.tags, [], img.created, 1024];
    if (withLastTag) cols.push("0001-01-01T00:00:00Z");
    return cols.map((col) => JSON.stringify(col)).join("\\t");
  }).join("\\n") + "\\n");
  process.exit(0);
}
if (a === "ps") process.exit(0);
if (a === "info") { process.stdout.write("/var/lib/fake-engine\\n"); process.exit(0); }
process.stderr.write("unexpected " + args.join(" ") + "\\n");
process.exit(1);
`;
}

async function withFixture(body: (fixture: Fixture) => Promise<void>): Promise<void> {
  await mkdir(FIXTURE_ROOT, { recursive: true });
  const dir = await mkdtemp(join(FIXTURE_ROOT, "a2a-images-cli-"));
  try {
    const envDir = join(dir, "env-dir"); // empty: env files are found only through the CLI wiring
    const procRoot = join(dir, "proc"); // empty: no process runs a worker unless the test adds one
    const bin = join(dir, "bin");
    const callLog = join(dir, "engine-calls.log");
    await mkdir(envDir);
    await mkdir(procRoot);
    await mkdir(bin);
    const script = fakeEngineScript(callLog);
    for (const engine of ["docker", "podman"]) {
      await writeFile(join(bin, engine), script, "utf8");
      await chmod(join(bin, engine), 0o755);
    }
    const file = async (name: string, content: string): Promise<string> => {
      const path = join(dir, name);
      await writeFile(path, content, { mode: 0o600 });
      return path;
    };
    await body({ dir, envDir, procRoot, bin, callLog, file });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Env for the CLI: the fake engine first on PATH, the fixture's proc root, no inherited A2A_* settings. */
function cliEnv(fixture: Fixture): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("A2A_")) env[key] = value;
  env.PATH = `${fixture.bin}${delimiter}${process.env.PATH ?? ""}`;
  env.A2A_DOCKER_RUNNER_PROC_ROOT = fixture.procRoot;
  return env;
}

/** Run `images` (dry-run) in the fixture. */
async function runImages(fixture: Fixture, args: string[], envVarFile?: string): Promise<{ report: ImagesOutput; calls: string[][] }> {
  const env = cliEnv(fixture);
  if (envVarFile !== undefined) env.A2A_DOCKER_RUNNER_ENV_FILE = envVarFile;
  const { stdout } = await execFileAsync(process.execPath, [CLI, "images", "--env-dir", fixture.envDir, ...args], { env, timeout: 60_000 });
  const log = await readFile(fixture.callLog, "utf8").catch(() => "");
  const calls = log.split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
  return { report: JSON.parse(stdout) as ImagesOutput, calls };
}

const configuredFiles = (report: ImagesOutput): string[] => [...new Set(report.evidence.configured.map((ref) => ref.file ?? ""))].sort();
const reasonOf = (report: ImagesOutput, tag: string): string | undefined =>
  report.plan.repositories.flatMap((repo) => repo.keep).find((entry) => entry.tag === tag)?.reason;

test("#2554 images: repeated --env-file flags and A2A_DOCKER_RUNNER_ENV_FILE are all live env files", async () => {
  await withFixture(async (fixture) => {
    const first = await fixture.file("first.env", `A2A_DOCKER_RUNNER_IMAGE=${R}:one\n`);
    const second = await fixture.file("second.env", `A2A_DOCKER_RUNNER_IMAGE=${R}:two\n`);
    const fromVar = await fixture.file("from-var.env", `A2A_DOCKER_RUNNER_IMAGE=${R}:three\n`);
    // "--flag value" and "--flag=value" both repeat.
    const { report, calls } = await runImages(fixture, ["--env-file", first, `--env-file=${second}`], fromVar);
    assert.equal(report.mode, "dry-run");
    assert.deepEqual(configuredFiles(report), [first, fromVar, second].sort(), JSON.stringify(report.evidence.configured));
    for (const tag of [`${R}:one`, `${R}:two`, `${R}:three`]) assert.equal(reasonOf(report, tag), "in-use", tag);
    assert.ok(!report.plan.candidates.some((entry) => [`${R}:one`, `${R}:two`, `${R}:three`].includes(entry.tag)));
    // Dry-run: the fake engine only ever answered inventory calls.
    assert.ok(calls.length > 0, "the fake engine on PATH was used");
    assert.ok(!calls.some(([, a, b]) => (a === "image" && b === "rm") || a === "builder"), JSON.stringify(calls));
  });
});

test("#2554 images: the same file as --env-file and A2A_DOCKER_RUNNER_ENV_FILE is one live env file", async () => {
  await withFixture(async (fixture) => {
    const shared = await fixture.file("shared.env", `A2A_DOCKER_RUNNER_IMAGE=${R}:one\n`);
    const { report } = await runImages(fixture, ["--env-file", shared], shared);
    assert.deepEqual(report.evidence.configured.map((ref) => ref.file), [shared], JSON.stringify(report.evidence.configured));
  });
});

test("#2554 images: without --env-file, A2A_DOCKER_RUNNER_ENV_FILE is the settings file and live evidence", async () => {
  await withFixture(async (fixture) => {
    const fromVar = await fixture.file("from-var.env", `A2A_DOCKER_RUNNER_ENGINE=podman\nA2A_DOCKER_RUNNER_IMAGE=${R}:three\n`);
    const { report, calls } = await runImages(fixture, [], fromVar);
    assert.equal(report.engine, "podman", "the engine setting comes from A2A_DOCKER_RUNNER_ENV_FILE");
    assert.ok(calls.length > 0 && calls.every(([engine]) => engine === "podman"), JSON.stringify(calls));
    assert.deepEqual(configuredFiles(report), [fromVar]);
    assert.equal(reasonOf(report, `${R}:three`), "in-use");
  });
});

test("#2554 images: the first --env-file supplies settings; A2A_DOCKER_RUNNER_ENV_FILE stays live evidence only", async () => {
  await withFixture(async (fixture) => {
    const first = await fixture.file("first.env", `A2A_DOCKER_RUNNER_ENGINE=docker\nA2A_DOCKER_RUNNER_IMAGE=${R}:one\n`);
    const second = await fixture.file("second.env", `A2A_DOCKER_RUNNER_ENGINE=podman\nA2A_DOCKER_RUNNER_IMAGE=${R}:two\n`);
    const fromVar = await fixture.file("from-var.env", `A2A_DOCKER_RUNNER_ENGINE=podman\nA2A_DOCKER_RUNNER_IMAGE=${R}:three\n`);
    const { report, calls } = await runImages(fixture, ["--env-file", first, "--env-file", second], fromVar);
    assert.equal(report.engine, "docker", "settings come from the first --env-file, not the second or the env var's file");
    assert.ok(calls.length > 0 && calls.every(([engine]) => engine === "docker"), JSON.stringify(calls));
    assert.deepEqual(configuredFiles(report), [first, fromVar, second].sort());
    assert.equal(reasonOf(report, `${R}:three`), "in-use");

    // Flag order decides: the other file first switches the settings to it.
    const swapped = await runImages(fixture, ["--env-file", second, "--env-file", first], fromVar);
    assert.equal(swapped.report.engine, "podman");
    assert.deepEqual(configuredFiles(swapped.report), [first, fromVar, second].sort());
  });
});

/** Run `images` and keep the exit code and stderr (execFile rejects on a non-zero exit). */
async function runImagesRaw(fixture: Fixture, args: string[]): Promise<{ code: number; stdout: string; stderr: string; calls: string[][] }> {
  const env = cliEnv(fixture);
  const result = await execFileAsync(process.execPath, [CLI, "images", "--env-dir", fixture.envDir, ...args], { env, timeout: 60_000 }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (error: { code?: number; stdout?: string; stderr?: string }) => ({ code: Number(error.code ?? -1), stdout: error.stdout ?? "", stderr: error.stderr ?? "" }),
  );
  const log = await readFile(fixture.callLog, "utf8").catch(() => "");
  return { ...result, calls: log.split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]) };
}

test("#2655 images rollout mode: a failed --min-free check exits 3 and prints the candidates (tag · size) on stderr", async () => {
  await withFixture(async (fixture) => {
    const rollout = ["--current", `${R}:one`, "--previous", `${R}:two`];
    const low = await runImagesRaw(fixture, [...rollout, "--min-free", "1000000T"]);
    assert.equal(low.code, 3, low.stderr);
    const report = JSON.parse(low.stdout) as { mode: string; census: string; diskCheck: { ok: boolean }; plan: { candidates: Array<{ tag: string }> } };
    assert.equal(report.mode, "dry-run");
    assert.equal(report.diskCheck.ok, false);
    assert.deepEqual(report.plan.candidates.map((entry) => entry.tag).sort(), [`${R}:old`, `${R}:three`]);
    assert.equal(report.census, "egress-proxy image = runner image: n/a (no a2a-egress-proxy container)");
    assert.match(low.stderr, /^disk check failed: \S+ free on \/ \(needs 1000000\.0TiB\)$/m);
    for (const tag of ["three", "old"]) assert.match(low.stderr, new RegExp(`^  ${R}:${tag} · 1\\.0KiB · `, "m"), low.stderr);
    assert.doesNotMatch(low.stderr, new RegExp(`^  ${R}:(one|two) · `, "m"));

    const enough = await runImagesRaw(fixture, [...rollout, "--min-free", "1B"]);
    assert.equal(enough.code, 0, enough.stderr);
    assert.equal((JSON.parse(enough.stdout) as { diskCheck: { ok: boolean } }).diskCheck.ok, true);
    assert.equal(enough.stderr, "");
    // Dry-run: the fake engine only ever answered inventory calls.
    assert.ok(!enough.calls.some(([, a, b]) => a === "image" && b === "rm"), JSON.stringify(enough.calls));
  });
});

test("#2655 images rollout mode: #2547-only flags and --min-free with --apply are errors, nothing runs", async () => {
  await withFixture(async (fixture) => {
    const mixed = await runImagesRaw(fixture, ["--current", `${R}:one`, "--keep-rollback", "1"]);
    assert.equal(mixed.code, 1);
    assert.match(mixed.stderr, /--keep-rollback cannot be combined with --current/);
    const applyCheck = await runImagesRaw(fixture, ["--current", `${R}:one`, "--previous", `${R}:two`, "--min-free", "10G", "--apply"]);
    assert.equal(applyCheck.code, 1);
    assert.match(applyCheck.stderr, /--min-free is the rollout prep disk check/);
    assert.deepEqual(applyCheck.calls, [], "argument errors stop before any engine call");
  });
});

test("#2666 images: running workers come from the given proc root, not from this host", async () => {
  await withFixture(async (fixture) => {
    await mkdir(join(fixture.procRoot, "100"));
    await writeFile(join(fixture.procRoot, "100", "environ"), `A2A_DOCKER_RUNNER_IMAGE=${R}:old`);
    const onlyWorker = [{ ref: `${R}:old`, source: "pid 100 A2A_DOCKER_RUNNER_IMAGE" }];

    const { report } = await runImages(fixture, []);
    assert.deepEqual(report.evidence.live, onlyWorker);
    assert.equal(reasonOf(report, `${R}:old`), "in-use");

    // Rollout mode: without that worker the "old" tag would be a candidate (see the #2655 test above).
    const rollout = await runImages(fixture, ["--current", `${R}:one`, "--previous", `${R}:two`]);
    assert.deepEqual(rollout.report.evidence.live, onlyWorker);
    assert.deepEqual(rollout.report.plan.candidates.map((entry) => entry.tag), [`${R}:three`]);
  });
});

test("#2666 images: --apply refuses a test proc root in both modes, nothing runs", async () => {
  await withFixture(async (fixture) => {
    for (const args of [["--apply"], ["--current", `${R}:one`, "--previous", `${R}:two`, "--apply"]]) {
      const refused = await runImagesRaw(fixture, args);
      assert.equal(refused.code, 1, refused.stderr);
      assert.match(refused.stderr, /A2A_DOCKER_RUNNER_PROC_ROOT is a test setting and is refused with --apply/);
      assert.deepEqual(refused.calls, [], "refused before any engine call");
    }
  });
});
