// #2655: rollout mode of `images` — keep --current + --previous, remove only older unused runner tags,
// prep disk check with cleanup candidates, egress-proxy census line. No real engine: a fake exec answers.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  cleanupCandidateLines,
  diskCheckFailureLines,
  egressProxyCensus,
  parseSizeBytes,
  planRolloutRetention,
  rolloutImagesArgs,
  rolloutRunnerImages,
  type RolloutRetentionInput,
} from "./runner-image-rollout.js";
import { parseImagesArgs, type EngineContainer, type EngineExec, type EngineImage, type StatfsFn } from "./runner-images.js";

const NOW = Date.parse("2026-12-16T05:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const GB = 1024 ** 3;
const R = "a2a-docker-runner-claude";
const CUR = `${R}:6642f7e-claude-2.1.322`;
const PREV = `${R}:267d018-claude-2.1.322`;
const OLD = `${R}:9ce562a-claude-2.1.322`;
const OLDER = `${R}:b5dafd9-claude-2.1.318`;

function image(id: string, tags: string[], ageDays: number, extra: Partial<EngineImage> = {}): EngineImage {
  return { id: `sha256:${id.padEnd(12, "0")}`, repoTags: tags, repoDigests: [], created: new Date(NOW - ageDays * DAY).toISOString(), sizeBytes: Math.round(1.9 * GB), ...extra };
}
const container = (name: string, img: EngineImage, ref = img.repoTags[0] ?? ""): EngineContainer => ({ id: `${name}-id`.padEnd(64, "0"), name, imageId: img.id, imageRef: ref });

// Node shape of 2026-12-16: current, previous (rollback), two older runner tags, other repositories.
const CUR_IMG = image("c0c0", [CUR], 2);
const PREV_IMG = image("b0b0", [PREV], 23);
const OLD_IMG = image("a0a0", [OLD], 30);
const OLDER_IMG = image("9090", [OLDER], 45);
const OTHER_FLAVOR = image("8080", ["a2a-docker-runner-codex:1a2b3c4"], 60);
const NON_RUNNER = image("7070", ["node:22-bookworm-slim"], 90, { sizeBytes: 4 * GB });
const IMAGES = [CUR_IMG, PREV_IMG, OLD_IMG, OLDER_IMG, OTHER_FLAVOR, NON_RUNNER];

const plan = (overrides: Partial<RolloutRetentionInput> = {}) =>
  planRolloutRetention({ images: IMAGES, containers: [], current: CUR, previous: PREV, isRoot: true, ...overrides });
const tags = (list: Array<{ tag: string }>): string[] => list.map((entry) => entry.tag).sort();
const reasonOf = (result: ReturnType<typeof plan>, tag: string): string | undefined => result.keep.find((entry) => entry.tag === tag)?.reason;

test("#2655 keeps --current and --previous, removes only older runner tags of the --current repository", () => {
  const result = plan();
  assert.deepEqual(tags(result.candidates), [OLD, OLDER].sort());
  assert.equal(reasonOf(result, CUR), "current");
  assert.equal(reasonOf(result, PREV), "previous");
  assert.equal(result.applyAllowed, true, result.applyRefusals.join("; "));
  assert.equal(result.reclaimableBytes, 2 * Math.round(1.9 * GB));
  // Non-runner images and other runner flavors are never planned at all.
  const planned = [...result.keep, ...result.candidates].map((entry) => entry.tag);
  assert.ok(!planned.includes("node:22-bookworm-slim") && !planned.includes("a2a-docker-runner-codex:1a2b3c4"), planned.join(","));
});

test("#2655 pinned: an image any container uses — running or stopped — is never a candidate", () => {
  // The 2026-12-16 case on node-a: the egress proxy still runs the two-steps-back image.
  const proxy = container("a2a-egress-proxy", OLD_IMG);
  const stopped = container("runner-task-exited", OLDER_IMG); // `ps -a` lists exited containers too
  const result = plan({ containers: [proxy, stopped] });
  assert.deepEqual(result.candidates, []);
  assert.equal(reasonOf(result, OLD), "container");
  assert.equal(reasonOf(result, OLDER), "container");
  assert.match(result.keep.find((entry) => entry.tag === OLDER)?.why ?? "", /runner-task-exited/);
  // A container that references the image only by tag (id not listed) still protects it.
  const byRef = plan({ containers: [{ id: "x".repeat(64), name: "by-ref", imageId: "sha256:gone", imageRef: OLD }] });
  assert.equal(reasonOf(byRef, OLD), "container");
});

test("#2655 pinned: the --previous image is always kept, whatever its age or the build order", () => {
  // Previous is the oldest runner image on the node.
  const oldest = plan({ previous: OLDER });
  assert.equal(reasonOf(oldest, OLDER), "previous");
  assert.ok(!oldest.candidates.some((entry) => entry.id === OLDER_IMG.id));
  // Rolling back: --previous (the image rolled away from) is newer than --current.
  const rollback = plan({ current: PREV, previous: CUR });
  assert.equal(reasonOf(rollback, CUR), "previous");
  assert.deepEqual(tags(rollback.candidates), [OLD, OLDER].sort());
  // Previous given as an image id or a docker.io/-prefixed tag resolves to the same image.
  assert.equal(reasonOf(plan({ previous: PREV_IMG.id }), PREV), "previous");
  assert.equal(reasonOf(plan({ previous: `docker.io/${PREV}` }), PREV), "previous");
});

test("#2655 pinned (exhaustive): no candidate is --current, --previous or container-used, and each is older than both", () => {
  const pool = [image("1111", [`${R}:a`], 50), image("2222", [`${R}:b`], 40), image("3333", [`${R}:c`], 30), image("4444", [`${R}:d`], 20), image("5555", [`${R}:e`], 10)];
  let cases = 0;
  for (const cur of pool) {
    for (const prev of pool) {
      if (prev === cur) continue;
      for (let mask = 0; mask < 1 << pool.length; mask += 1) {
        const used = pool.filter((_, index) => mask & (1 << index));
        const result = planRolloutRetention({ images: pool, containers: used.map((img, index) => container(`c${index}`, img)), current: cur.repoTags[0], previous: prev.repoTags[0], isRoot: true });
        const floor = Math.min(Date.parse(cur.created), Date.parse(prev.created));
        for (const candidate of result.candidates) {
          assert.notEqual(candidate.id, cur.id);
          assert.notEqual(candidate.id, prev.id);
          assert.ok(!used.some((img) => img.id === candidate.id), `container image ${candidate.tag} became a candidate`);
          assert.ok(Date.parse(candidate.created) < floor, `${candidate.tag} is not older than both`);
        }
        const expected = pool.filter((img) => img !== cur && img !== prev && !used.includes(img) && Date.parse(img.created) < floor).map((img) => img.repoTags[0]);
        assert.deepEqual(tags(result.candidates), expected.sort());
        cases += 1;
      }
    }
  }
  assert.equal(cases, 5 * 4 * 32);
});

test("#2655 previous missing or not local: nothing is a candidate and --apply is refused", () => {
  for (const previous of [undefined, `${R}:deleted-already`]) {
    const result = plan({ previous });
    assert.deepEqual(result.candidates, [], String(previous));
    assert.equal(result.applyAllowed, false);
    assert.match(result.applyRefusals.join(" "), /--previous/);
    assert.equal(reasonOf(result, OLD), "rule-blocked");
    assert.equal(reasonOf(result, CUR), "current");
  }
});

test("#2655 current == previous (same tag or same id): no separate rollback image, nothing removed", () => {
  const alias = image("c0c0", [CUR, `${R}:latest-rollout`], 2);
  const images = [alias, PREV_IMG, OLD_IMG];
  for (const previous of [CUR, `${R}:latest-rollout`]) {
    const result = planRolloutRetention({ images, containers: [], current: CUR, previous, isRoot: true });
    assert.deepEqual(result.candidates, [], previous);
    assert.match(result.applyRefusals.join(" "), /same image/);
    // The untouched older image would have been the real rollback: kept, not deleted.
    assert.equal(result.keep.find((entry) => entry.tag === PREV)?.reason, "rule-blocked");
  }
});

test("#2655 current not local or not a runner tag: nothing is a candidate", () => {
  assert.match(plan({ current: `${R}:not-loaded` }).applyRefusals.join(" "), /--current .* not found/);
  const foreign = plan({ current: "node:22-bookworm-slim" });
  assert.deepEqual([...foreign.keep, ...foreign.candidates], []);
  assert.match(foreign.applyRefusals.join(" "), /not a tag of an a2a-docker-runner/);
  assert.match(plan({ current: CUR_IMG.id }).applyRefusals.join(" "), /not a tag of an a2a-docker-runner/);
});

test("#2655 images built between --previous and --current, or after --current, are kept (not older than both)", () => {
  const between = image("bbbb", [`${R}:rebuilt-unused`], 10);
  const staged = image("dddd", [`${R}:next-rollout`], 1);
  const result = planRolloutRetention({ images: [...IMAGES, between, staged], containers: [], current: CUR, previous: PREV, isRoot: true });
  assert.equal(reasonOf(result, `${R}:rebuilt-unused`), "not-older");
  assert.equal(reasonOf(result, `${R}:next-rollout`), "not-older");
  assert.deepEqual(tags(result.candidates), [OLD, OLDER].sort());
});

test("#2655 creation time without build order: blocks the rule on --current/--previous, keeps that tag otherwise", () => {
  const sentinel = { created: "0001-01-01T00:00:00Z" };
  const unknownPrev = planRolloutRetention({ images: [CUR_IMG, { ...PREV_IMG, ...sentinel }, OLD_IMG], containers: [], current: CUR, previous: PREV, isRoot: true });
  assert.deepEqual(unknownPrev.candidates, []);
  assert.match(unknownPrev.applyRefusals.join(" "), /no usable creation time/);
  const unknownOld = planRolloutRetention({ images: [CUR_IMG, PREV_IMG, { ...OLD_IMG, ...sentinel }, OLDER_IMG], containers: [], current: CUR, previous: PREV, isRoot: true });
  assert.equal(reasonOf(unknownOld, OLD), "unknown-build-order");
  assert.deepEqual(tags(unknownOld.candidates), [OLDER]);
  assert.equal(unknownOld.applyAllowed, true);
});

test("#2655 running worker env, live env files and --keep protect; unresolved runner refs or partial /proc refuse --apply", () => {
  const result = plan({ protectRefs: [{ ref: OLD, source: "/etc/default/a2a-hermes-worker-b A2A_DOCKER_RUNNER_IMAGE" }, { ref: OLDER, source: "--keep" }] });
  assert.equal(reasonOf(result, OLD), "in-use");
  assert.equal(reasonOf(result, OLDER), "keep-flag");
  assert.deepEqual(result.candidates, []);

  const unresolved = plan({ protectRefs: [{ ref: `${R}:only-in-env`, source: "pid 10 A2A_DOCKER_RUNNER_IMAGE" }, { ref: "example-org/tool:1", source: "pid 11 A2A_TOOL_IMAGE" }] });
  assert.deepEqual(tags(unresolved.candidates), [OLD, OLDER].sort(), "candidates are still listed (indicative)");
  assert.equal(unresolved.applyAllowed, false);
  assert.match(unresolved.applyRefusals.join(" "), new RegExp(`${R}:only-in-env`));
  assert.doesNotMatch(unresolved.applyRefusals.join(" "), /example-org\/tool/, "a non-runner ref cannot be a candidate");

  assert.match(plan({ liveUnreadable: 3 }).applyRefusals.join(" "), /3 process environ\(s\) unreadable/);
  assert.match(plan({ isRoot: false }).applyRefusals.join(" "), /not running as root/);
});

test("#2655 a candidate tag sharing its image with a kept tag frees nothing; a tag aliasing --current is kept", () => {
  const shared = image("a0a0", [OLD, "example-org/mirror:runner-9ce562a"], 30);
  const aliasOfCurrent = image("c0c0", [CUR, `${R}:stable`], 2);
  const result = planRolloutRetention({ images: [aliasOfCurrent, PREV_IMG, shared, OLDER_IMG], containers: [], current: CUR, previous: PREV, isRoot: true });
  assert.equal(reasonOf(result, `${R}:stable`), "current");
  assert.deepEqual(tags(result.candidates), [OLD, OLDER].sort());
  assert.equal(result.reclaimableBytes, OLDER_IMG.sizeBytes, "only the image whose every tag goes counts");
});

test("#2655 census: egress-proxy image vs the worker runner image (--current)", () => {
  assert.equal(egressProxyCensus(IMAGES, [container("a2a-egress-proxy", CUR_IMG)], CUR).line, "egress-proxy image = runner image: yes (c0c000000000)");
  const stale = egressProxyCensus(IMAGES, [container("a2a-egress-proxy", PREV_IMG)], CUR);
  assert.equal(stale.matchesCurrent, false);
  assert.match(stale.line, /^egress-proxy image = runner image: NO \(proxy a2a-docker-runner-claude:267d018/);
  assert.match(stale.line, /install --egress/);
  const none = egressProxyCensus(IMAGES, [container("other", OLD_IMG)], CUR);
  assert.deepEqual([none.present, none.matchesCurrent, none.line], [false, null, "egress-proxy image = runner image: n/a (no a2a-egress-proxy container)"]);
  assert.equal(egressProxyCensus(IMAGES, [container("proxy-b", CUR_IMG)], CUR, "proxy-b").matchesCurrent, true);
  assert.equal(egressProxyCensus(IMAGES, [container("a2a-egress-proxy", CUR_IMG)], `${R}:missing`).matchesCurrent, null);
  assert.equal(plan({ containers: [container("a2a-egress-proxy", OLD_IMG)] }).egressProxy.matchesCurrent, false);
});

test("#2655 rollout arguments: mode selection, required --current, no mixing with the #2547 flags", () => {
  assert.equal(rolloutImagesArgs(parseImagesArgs(["--apply"])), undefined);
  assert.deepEqual(rolloutImagesArgs(parseImagesArgs(["--current", CUR, `--previous=${PREV}`])), { current: CUR, previous: PREV });
  assert.deepEqual(rolloutImagesArgs(parseImagesArgs(["--current", CUR, "--previous", PREV, "--min-free", "10G"])), { current: CUR, previous: PREV, minFreeBytes: 10 * GB });
  assert.throws(() => rolloutImagesArgs(parseImagesArgs(["--previous", PREV])), /needs --current/);
  assert.throws(() => rolloutImagesArgs(parseImagesArgs(["--current", CUR, "--current", PREV])), /given more than once/);
  for (const extra of [["--keep-rollback", "1"], ["--min-age", "0"], ["--repository", R], ["--deploy-record-dir", "/tmp"], ["--builder-cache"], ["--include-newer"]]) {
    assert.throws(() => rolloutImagesArgs(parseImagesArgs(["--current", CUR, ...extra])), /cannot be combined with --current/, extra.join(" "));
  }
  assert.throws(() => rolloutImagesArgs(parseImagesArgs(["--current", CUR, "--min-free", "10G", "--apply"])), /cannot be combined with --apply/);
  assert.throws(() => parseImagesArgs(["--current"]), /needs a value/);
});

test("#2655 parseSizeBytes: powers of 1024 like df -BG, strict", () => {
  assert.equal(parseSizeBytes("10G"), 10 * GB);
  assert.equal(parseSizeBytes("10GiB"), 10 * GB);
  assert.equal(parseSizeBytes("1.5g"), 1.5 * GB);
  assert.equal(parseSizeBytes("512M"), 512 * 1024 ** 2);
  assert.equal(parseSizeBytes("2048"), 2048);
  assert.equal(parseSizeBytes("7B"), 7);
  for (const bad of ["", "G", "10X", "-1G", "10iB", "ten"]) assert.throws(() => parseSizeBytes(bad), /invalid size/, bad);
});

test("#2655 disk check failure prints the low disk and the cleanup candidates as tag · size", () => {
  const result = plan();
  const lines = diskCheckFailureLines({ plan: result, diskCheck: { ok: false, minFreeBytes: 10 * GB, low: [{ path: "/", totalBytes: 48 * GB, freeBytes: 5.4 * GB, freeRatio: 0.11 }] } });
  assert.equal(lines[0], "disk check failed: 5.4GiB free on / (needs 10.0GiB)");
  assert.equal(lines[1], "cleanup candidates (2 tag(s), up to 3.8GiB reclaimable):");
  assert.ok(lines.includes(`  ${OLD} · 1.9GiB · a0a000000000`), lines.join("\n"));
  assert.ok(lines.includes(`  ${OLDER} · 1.9GiB · 909000000000`), lines.join("\n"));
  assert.deepEqual(diskCheckFailureLines({ plan: result, diskCheck: { ok: true, minFreeBytes: GB, low: [] } }), []);
  assert.deepEqual(diskCheckFailureLines({ plan: result }), []);
  assert.match(diskCheckFailureLines({ plan: result, diskCheck: { ok: false, minFreeBytes: GB, low: [] } })[0], /could not read free space/);
  // Blocked rule: no candidates, the reason is printed instead.
  assert.match(cleanupCandidateLines(plan({ previous: undefined })).join(" "), /^cleanup candidates: none \(no --previous/);
  assert.match(cleanupCandidateLines(plan({ isRoot: false }))[0], /indicative only: not running as root/);
});

// ── engine-backed (fake exec) ────────────────────────────────────────────────

interface FakeOptions {
  containers?: EngineContainer[];
  /** Called on every `ps`: lets a test start a container between the plan and the re-check. */
  onPs?: (count: number) => void;
}

function fakeEngine(images: EngineImage[], options: FakeOptions = {}): { exec: EngineExec; calls: string[][] } {
  const calls: string[][] = [];
  let psCount = 0;
  const exec: EngineExec = async (engine, args) => {
    calls.push(args);
    const [a, b] = args;
    if (a === "image" && b === "ls") return { code: 0, stdout: images.map((img) => img.id).join("\n"), stderr: "" };
    if (a === "image" && b === "inspect" && args[3] === "{{json .Id}}") {
      const id = images.find((img) => img.repoTags.includes(args[4]))?.id;
      return id ? { code: 0, stdout: `${JSON.stringify(id)}\n`, stderr: "" } : { code: 1, stdout: "", stderr: "no such image" };
    }
    if (a === "image" && b === "inspect") {
      assert.ok(!args[3].includes("Config.Env"));
      const rows = images.map((img) => [img.id, img.repoTags, img.repoDigests, img.created, img.sizeBytes, ...(engine === "docker" ? ["0001-01-01T00:00:00Z"] : [])].map((col) => JSON.stringify(col)).join("\t"));
      return { code: 0, stdout: rows.join("\n"), stderr: "" };
    }
    if (a === "ps") {
      assert.ok(args.includes("-a"), "stopped containers must be listed too");
      options.onPs?.(++psCount);
      return { code: 0, stdout: (options.containers ?? []).map((c) => c.id).join("\n"), stderr: "" };
    }
    if (a === "container" && b === "inspect") {
      return { code: 0, stdout: (options.containers ?? []).map((c) => [c.id, `/${c.name}`, c.imageId, c.imageRef].map((col) => JSON.stringify(col)).join("\t")).join("\n"), stderr: "" };
    }
    if (a === "info") return { code: 0, stdout: "/var/lib/docker\n", stderr: "" };
    if (a === "image" && b === "rm") return { code: 0, stdout: `Untagged: ${args[2]}\n`, stderr: "" };
    return { code: 1, stdout: "", stderr: `unexpected ${args.join(" ")}` };
  };
  return { exec, calls };
}

async function withNode<T>(body: (paths: { envDir: string; procRoot: string }) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "a2a-images-rollout-"));
  try {
    const envDir = join(root, "default");
    const procRoot = join(root, "proc");
    await mkdir(envDir);
    await mkdir(join(procRoot, "100"), { recursive: true });
    await writeFile(join(envDir, "a2a-hermes-worker"), `A2A_DOCKER_RUNNER_IMAGE=${CUR}\n`);
    await writeFile(join(procRoot, "100", "environ"), `A2A_DOCKER_RUNNER_IMAGE=${CUR}`);
    // An env backup naming the two-steps-back image: the rollout mode does not treat it as a rollback.
    await writeFile(join(envDir, "a2a-hermes-worker.bak-pre-267d018-20261124T000000Z"), `A2A_DOCKER_RUNNER_IMAGE=${OLD}\n`);
    return await body({ envDir, procRoot });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const statfs = (freeGb: number): StatfsFn => async () => ({ blocks: 48 * 2, bavail: Math.round(freeGb * 2), bsize: GB / 2 });
const noUnits = async (): Promise<string[]> => [];
const runRollout = (exec: EngineExec, paths: { envDir: string; procRoot: string }, extra: Record<string, unknown> = {}) =>
  rolloutRunnerImages({ engine: "docker", exec, ...paths, current: CUR, previous: PREV, isRoot: true, statfsFn: statfs(30), unitEnvFiles: noUnits, ...extra });

test("#2655 rollout dry-run never removes anything and reports the census line", async () => {
  await withNode(async (paths) => {
    const { exec, calls } = fakeEngine(IMAGES, { containers: [container("a2a-egress-proxy", CUR_IMG)] });
    const report = await runRollout(exec, paths);
    assert.equal(report.mode, "dry-run");
    assert.equal(report.ok, true);
    assert.deepEqual(tags(report.plan.candidates), [OLD, OLDER].sort(), "an env backup is not a rollback here");
    assert.equal(report.census, "egress-proxy image = runner image: yes (c0c000000000)");
    assert.equal(report.diskCheck, undefined);
    assert.ok(!calls.some((args) => args[1] === "rm"), JSON.stringify(calls));
  });
});

test("#2655 --min-free: below it the check fails and the candidates come with their size", async () => {
  await withNode(async (paths) => {
    const { exec, calls } = fakeEngine(IMAGES, { containers: [container("a2a-egress-proxy", OLD_IMG)] });
    const low = await runRollout(exec, paths, { minFreeBytes: 10 * GB, statfsFn: statfs(5.5) });
    assert.equal(low.ok, false);
    assert.equal(low.diskCheck?.ok, false);
    assert.deepEqual(low.diskCheck?.low.map((usage) => usage.path), ["/", "/var/lib/docker"]);
    const lines = diskCheckFailureLines(low);
    assert.match(lines[0], /^disk check failed: 5\.5GiB free on \/ \(needs 10\.0GiB\)/);
    assert.ok(lines.includes(`  ${OLDER} · 1.9GiB · 909000000000`), lines.join("\n"));
    assert.ok(!lines.some((line) => line.includes(OLD)), "the proxy's image is not a candidate");
    assert.match(low.census, /: NO \(proxy/);
    const enough = await runRollout(exec, paths, { minFreeBytes: 10 * GB, statfsFn: statfs(15) });
    assert.deepEqual([enough.ok, enough.diskCheck?.ok], [true, true]);
    assert.ok(!calls.some((args) => args[1] === "rm"));
  });
});

test("#2655 --apply removes only the planned older tags, without -f, after a re-check", async () => {
  await withNode(async (paths) => {
    const { exec, calls } = fakeEngine(IMAGES);
    const report = await runRollout(exec, paths, { apply: true });
    const removed = calls.filter((args) => args[0] === "image" && args[1] === "rm");
    assert.deepEqual(removed.map((args) => args[2]).sort(), [OLD, OLDER].sort());
    assert.ok(removed.every((args) => !args.includes("-f") && !args.includes("--force")));
    assert.ok(!removed.some((args) => [CUR, PREV, "node:22-bookworm-slim", "a2a-docker-runner-codex:1a2b3c4"].includes(args[2])));
    assert.equal(calls.filter((args) => args[0] === "ps").length, 2, "planned, then re-planned before deleting");
    assert.equal(report.ok, true);
    assert.ok(report.disk.after);
  });
});

test("#2655 --apply: a container started between the plan and the re-check keeps its image", async () => {
  await withNode(async (paths) => {
    const containers: EngineContainer[] = [];
    const { exec, calls } = fakeEngine(IMAGES, { containers, onPs: (count) => { if (count === 2) containers.push(container("late-task", OLDER_IMG)); } });
    const report = await runRollout(exec, paths, { apply: true });
    assert.deepEqual(calls.filter((args) => args[1] === "rm").map((args) => args[2]), [OLD]);
    assert.match(report.removed?.find((entry) => entry.tag === OLDER)?.stderr ?? "", /skipped: no longer a candidate on re-check/);
  });
});

test("#2655 --apply is refused and deletes nothing when --previous is missing or the same image", async () => {
  await withNode(async (paths) => {
    for (const previous of [undefined, `${R}:deleted-already`, CUR]) {
      const { exec, calls } = fakeEngine(IMAGES);
      const report = await runRollout(exec, paths, { apply: true, previous });
      assert.equal(report.ok, false, String(previous));
      assert.equal(report.plan.applyAllowed, false);
      assert.ok(!calls.some((args) => args[1] === "rm"), String(previous));
    }
  });
});
