// #2655: the rollout mode of `images` — runner image retention at the end of a
// worker rollout, the rollout prep disk check, and the egress-proxy census line.
//
// A worker rollout switches A2A_DOCKER_RUNNER_IMAGE from the previous image to
// the current one, so both are known. Rule, in the repository of --current:
// keep --current and --previous (the rollback); remove only tags whose image
// was built before BOTH and that no container (running or stopped), running
// worker env, live env file or --keep uses. Other images — other repositories,
// other a2a-docker-runner flavors, images built after the older of the two —
// are never candidates.
//
// Fail-closed: no tag is a candidate when --current is not a local runner tag,
// --previous is missing or not local, both name the same image, or either has
// no usable creation time. --apply is also refused when /proc could not be read
// completely or an in-use reference does not resolve (same rule as #2547), and
// it re-plans right before deleting.
import { DEFAULT_EGRESS_PROXY_NAME } from "./egress-runtime.js";
import {
  CREATED_FLOOR_MS,
  collectRunnerImageInventory,
  couldBeRunnerImage,
  defaultEngineExec,
  diskSnapshot,
  formatBytes,
  isRunnerRepository,
  normalizeRef,
  removePlannedTags,
  repositoryOf,
  resolveRef,
  resolveRefAll,
  type CollectOptions,
  type DiskUsage,
  type EngineContainer,
  type EngineImage,
  type ImageRef,
  type ImagesArgs,
  type PruneReport,
  type StatfsFn,
} from "./runner-images.js";
import type { RunnerEngine } from "./types.js";

export const ROLLOUT_RULE =
  "keep --current and --previous (rollback) in the --current repository; remove only its tags built before both that no container (running or stopped), running worker env, live env file or --keep uses";

export type RolloutKeepReason = "current" | "previous" | "container" | "in-use" | "keep-flag" | "not-older" | "unknown-build-order" | "rule-blocked";

export interface RolloutTag {
  tag: string;
  id: string;
  created: string;
  sizeBytes: number;
  reason?: RolloutKeepReason;
  why?: string;
}

export interface EgressProxyCensus {
  container: string;
  present: boolean;
  imageId?: string;
  imageRef?: string;
  /** null when there is no proxy container or --current does not resolve. */
  matchesCurrent: boolean | null;
  /** The rollout census line. */
  line: string;
}

export interface RolloutRetentionInput {
  images: readonly EngineImage[];
  /** Every container, running or stopped (`ps -a`). */
  containers: readonly EngineContainer[];
  current: string;
  previous?: string;
  /** Running worker env, live env files and --keep: never removed. */
  protectRefs?: readonly ImageRef[];
  egressProxyName?: string;
  /** Process environs that could not be read: live detection is incomplete. */
  liveUnreadable?: number;
  isRoot?: boolean;
}

export interface RolloutRetentionPlan {
  repository: string;
  currentIds: string[];
  previousIds: string[];
  keep: RolloutTag[];
  candidates: RolloutTag[];
  /** Upper bound: sizes of images whose every tag is a candidate. */
  reclaimableBytes: number;
  egressProxy: EgressProxyCensus;
  applyAllowed: boolean;
  applyRefusals: string[];
}

const shortId = (id: string | undefined): string => (id ?? "").replace(/^sha256:/, "").slice(0, 12);

function createdMs(image: EngineImage | undefined): number {
  const ms = Date.parse(image?.created ?? "");
  return Number.isFinite(ms) && ms > CREATED_FLOOR_MS ? ms : Number.NaN;
}

/** Census line: is the egress-proxy container on the worker's runner image (--current)? */
export function egressProxyCensus(
  images: readonly EngineImage[],
  containers: readonly EngineContainer[],
  current: string,
  name: string = DEFAULT_EGRESS_PROXY_NAME,
): EgressProxyCensus {
  const label = "egress-proxy image = runner image";
  const proxy = containers.find((container) => container.name === name);
  if (!proxy) return { container: name, present: false, matchesCurrent: null, line: `${label}: n/a (no ${name} container)` };
  const imageId = images.some((image) => image.id === proxy.imageId) ? proxy.imageId : resolveRef(proxy.imageRef, images) ?? (proxy.imageId || undefined);
  const currentIds = resolveRefAll(current, images);
  const base = { container: name, present: true, imageId, imageRef: proxy.imageRef };
  if (!imageId || currentIds.length === 0) {
    return { ...base, matchesCurrent: null, line: `${label}: unknown (proxy ${proxy.imageRef || "?"}, runner ${current} not found locally)` };
  }
  if (currentIds.includes(imageId)) return { ...base, matchesCurrent: true, line: `${label}: yes (${shortId(imageId)})` };
  return {
    ...base,
    matchesCurrent: false,
    line: `${label}: NO (proxy ${proxy.imageRef} ${shortId(imageId)}, runner ${current} ${currentIds.map(shortId).join("/")}) — recreate it with a2a-docker-runner install --egress when idle`,
  };
}

/** Pure planner of the rollout rule (see the file header). */
export function planRolloutRetention(input: RolloutRetentionInput): RolloutRetentionPlan {
  const { images } = input;
  const byId = new Map(images.map((image) => [image.id, image]));
  const repository = repositoryOf(normalizeRef(input.current));
  const runnerRepository = isRunnerRepository(repository);
  const currentIds = runnerRepository ? resolveRefAll(input.current, images) : [];
  const previousIds = input.previous ? resolveRefAll(input.previous, images) : [];

  // Any of these leaves the rollback image unidentified: no tag is a candidate.
  const blocked: string[] = [];
  if (!runnerRepository) blocked.push(`--current ${input.current} is not a tag of an a2a-docker-runner* repository`);
  else if (currentIds.length === 0) blocked.push(`--current ${input.current} not found among local images`);
  if (!input.previous) blocked.push("no --previous: the rollback image is unknown");
  else if (previousIds.length === 0) blocked.push(`--previous ${input.previous} not found among local images — the rollback image is gone or the ref is wrong`);
  if (previousIds.some((id) => currentIds.includes(id))) blocked.push("--current and --previous are the same image — no separate rollback image is identified");
  const anchorIds = [...new Set([...currentIds, ...previousIds])];
  const unordered = anchorIds.filter((id) => !Number.isFinite(createdMs(byId.get(id))));
  if (unordered.length > 0) blocked.push(`--current/--previous image ${unordered.map(shortId).join(", ")} has no usable creation time — build order unknown`);
  const thresholdMs = Math.min(...anchorIds.map((id) => createdMs(byId.get(id))));

  const containerOf = new Map<string, string>();
  for (const container of input.containers) {
    const id = byId.has(container.imageId) ? container.imageId : resolveRef(container.imageRef, images);
    if (id && !containerOf.has(id)) containerOf.set(id, container.name || container.id.slice(0, 12));
  }
  const guarded = new Map<string, { reason: RolloutKeepReason; why: string }>();
  const unresolved: string[] = [];
  for (const ref of input.protectRefs ?? []) {
    const reason: RolloutKeepReason = ref.source === "--keep" ? "keep-flag" : "in-use";
    const ids = resolveRefAll(ref.ref, images);
    if (ids.length === 0 && (reason === "keep-flag" || couldBeRunnerImage(ref.ref)) && !unresolved.includes(ref.ref)) unresolved.push(ref.ref);
    for (const id of ids) if (!guarded.has(id)) guarded.set(id, { reason, why: `${ref.ref} (${ref.source})` });
  }

  const keep: RolloutTag[] = [];
  const candidates: RolloutTag[] = [];
  for (const image of runnerRepository ? images : []) {
    for (const tag of image.repoTags) {
      if (repositoryOf(normalizeRef(tag)) !== repository) continue;
      const entry: RolloutTag = { tag, id: image.id, created: image.created, sizeBytes: image.sizeBytes };
      const container = containerOf.get(image.id);
      const guard = guarded.get(image.id);
      const ms = createdMs(image);
      if (currentIds.includes(image.id)) keep.push({ ...entry, reason: "current", why: input.current });
      else if (previousIds.includes(image.id)) keep.push({ ...entry, reason: "previous", why: `${input.previous} (rollback)` });
      else if (container) keep.push({ ...entry, reason: "container", why: `container ${container}` });
      else if (guard) keep.push({ ...entry, ...guard });
      else if (blocked.length > 0) keep.push({ ...entry, reason: "rule-blocked", why: blocked[0] });
      else if (!Number.isFinite(ms)) keep.push({ ...entry, reason: "unknown-build-order", why: `creation time ${image.created || "missing"} carries no build order` });
      else if (ms >= thresholdMs) keep.push({ ...entry, reason: "not-older", why: "not built before both --current and --previous" });
      else candidates.push(entry);
    }
  }

  const candidateTags = new Set(candidates.map((tag) => tag.tag));
  let reclaimableBytes = 0;
  for (const id of new Set(candidates.map((tag) => tag.id))) {
    const image = byId.get(id);
    if (image && image.repoTags.every((tag) => candidateTags.has(tag))) reclaimableBytes += image.sizeBytes;
  }
  const applyRefusals = [...blocked];
  if (unresolved.length > 0) applyRefusals.push(`in-use or --keep reference(s) not found among local images: ${unresolved.join(", ")} — cannot prove they are not a candidate`);
  if ((input.liveUnreadable ?? 0) > 0) applyRefusals.push(`${input.liveUnreadable} process environ(s) unreadable — live detection incomplete; run as root`);
  else if (input.isRoot === false) applyRefusals.push("not running as root — live detection may miss other users' workers");
  return {
    repository,
    currentIds,
    previousIds,
    keep,
    candidates,
    reclaimableBytes,
    egressProxy: egressProxyCensus(images, input.containers, input.current, input.egressProxyName),
    applyAllowed: applyRefusals.length === 0,
    applyRefusals,
  };
}

// ── CLI arguments ────────────────────────────────────────────────────────────

export interface RolloutArgs {
  current: string;
  previous?: string;
  minFreeBytes?: number;
}

const ROLLOUT_FLAGS = ["--current", "--previous", "--min-free"];
const GENERAL_ONLY_FLAGS = ["--keep-rollback", "--keep-newer", "--min-age", "--repository", "--deploy-record-dir"];

/** Size with an optional K/M/G/T suffix (powers of 1024, like `df -BG`), e.g. `10G`. */
export function parseSizeBytes(value: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*(?:([KMGT])(?:i?B)?|B)?$/i.exec(value.trim());
  if (!match) throw new Error(`invalid size: ${value} (e.g. 10G; K/M/G/T are powers of 1024)`);
  return Math.round(Number(match[1]) * 1024 ** " KMGT".indexOf((match[2] ?? " ").toUpperCase()));
}

/** The rollout mode of `images`, or undefined for the #2547 plan. Mixing the two modes is an error. */
export function rolloutImagesArgs(args: ImagesArgs): RolloutArgs | undefined {
  const used = ROLLOUT_FLAGS.filter((flag) => (args.values[flag] ?? []).length > 0);
  if (used.length === 0) return undefined;
  for (const flag of used) if ((args.values[flag] ?? []).length > 1) throw new Error(`images: ${flag} given more than once`);
  const current = args.values["--current"]?.[0];
  if (!current) throw new Error(`images: ${used.join(", ")} needs --current <image-ref> (the worker's new A2A_DOCKER_RUNNER_IMAGE)`);
  const other = GENERAL_ONLY_FLAGS.filter((flag) => args.values[flag]);
  if (args.builderCache) other.push("--builder-cache");
  if (args.includeNewer) other.push("--include-newer");
  if (other.length > 0) throw new Error(`images: ${other.join(", ")} cannot be combined with --current (the rollout mode keeps exactly --current and --previous)`);
  const minFree = args.values["--min-free"]?.[0];
  const minFreeBytes = minFree === undefined ? undefined : parseSizeBytes(minFree);
  if (minFreeBytes !== undefined && args.apply) throw new Error("images: --min-free is the rollout prep disk check (dry-run); it cannot be combined with --apply");
  return { current, previous: args.values["--previous"]?.[0], ...(minFreeBytes !== undefined ? { minFreeBytes } : {}) };
}

// ── report / apply ───────────────────────────────────────────────────────────

export interface RolloutImagesOptions extends CollectOptions, RolloutArgs {
  apply?: boolean;
  egressProxyName?: string;
  isRoot?: boolean;
  statfsFn?: StatfsFn;
}

export interface RolloutImagesReport {
  mode: "dry-run" | "apply";
  engine: RunnerEngine;
  rule: string;
  current: string;
  previous?: string;
  census: string;
  plan: RolloutRetentionPlan;
  evidence: { live: ImageRef[]; liveUnreadable: number; configured: ImageRef[]; containers: Array<{ name: string; imageRef: string; imageId: string }> };
  disk: { before: DiskUsage[]; after?: DiskUsage[] };
  /** --min-free: the rollout prep disk check on / and the engine root. */
  diskCheck?: { ok: boolean; minFreeBytes: number; low: DiskUsage[] };
  removed?: PruneReport["removed"];
  ok: boolean;
}

export async function rolloutRunnerImages(options: RolloutImagesOptions): Promise<RolloutImagesReport> {
  const exec = options.exec ?? defaultEngineExec;
  const inspect = async () => {
    // Deploy records are not read: the rollout names its rollback image (--previous).
    const inventory = await collectRunnerImageInventory({ ...options, exec, deployRecordDirs: [] });
    const plan = planRolloutRetention({
      images: inventory.images,
      containers: inventory.containers,
      current: options.current,
      previous: options.previous,
      protectRefs: [...inventory.live.refs, ...inventory.configured, ...inventory.keep],
      egressProxyName: options.egressProxyName,
      liveUnreadable: inventory.live.unreadable,
      isRoot: options.isRoot,
    });
    return { inventory, plan };
  };
  const { inventory, plan } = await inspect();
  const before = await diskSnapshot(options.engine, exec, options.statfsFn);
  const report: RolloutImagesReport = {
    mode: options.apply ? "apply" : "dry-run",
    engine: options.engine,
    rule: ROLLOUT_RULE,
    current: options.current,
    ...(options.previous ? { previous: options.previous } : {}),
    census: plan.egressProxy.line,
    plan,
    evidence: {
      live: inventory.live.refs,
      liveUnreadable: inventory.live.unreadable,
      configured: inventory.configured,
      containers: inventory.containers.map(({ name, imageRef, imageId }) => ({ name, imageRef, imageId })),
    },
    disk: { before },
    ok: true,
  };
  const minFreeBytes = options.minFreeBytes;
  if (minFreeBytes !== undefined) {
    const low = before.filter((usage) => usage.freeBytes < minFreeBytes);
    report.diskCheck = { ok: before.length > 0 && low.length === 0, minFreeBytes, low };
    report.ok = report.diskCheck.ok;
  }
  if (!options.apply) return report;
  if (!plan.applyAllowed) {
    report.ok = false;
    return report;
  }
  // Re-plan right before deleting: a container started or a worker switched since the first look wins.
  const recheck = (await inspect()).plan;
  if (!recheck.applyAllowed) {
    report.plan = { ...plan, applyAllowed: false, applyRefusals: recheck.applyRefusals.map((reason) => `re-check: ${reason}`) };
    report.ok = false;
    return report;
  }
  report.removed = await removePlannedTags(options.engine, exec, plan.candidates, recheck.candidates);
  report.disk.after = await diskSnapshot(options.engine, exec, options.statfsFn);
  report.ok = report.removed.every((entry) => entry.ok || entry.stderr?.startsWith("skipped:"));
  return report;
}

/** Cleanup candidates as `tag · size · id` lines. */
export function cleanupCandidateLines(plan: Pick<RolloutRetentionPlan, "candidates" | "reclaimableBytes" | "applyAllowed" | "applyRefusals">): string[] {
  if (plan.candidates.length === 0) {
    return [`cleanup candidates: none${plan.applyRefusals.length > 0 ? ` (${plan.applyRefusals.join("; ")})` : ""}`];
  }
  const note = plan.applyAllowed ? "" : ` — indicative only: ${plan.applyRefusals.join("; ")}`;
  return [
    `cleanup candidates (${plan.candidates.length} tag(s), up to ${formatBytes(plan.reclaimableBytes)} reclaimable${note}):`,
    ...plan.candidates.map((tag) => `  ${tag.tag} · ${formatBytes(tag.sizeBytes)} · ${shortId(tag.id)}`),
  ];
}

/** stderr lines when the --min-free check fails: the low disks, then the cleanup candidates. */
export function diskCheckFailureLines(report: Pick<RolloutImagesReport, "diskCheck" | "plan">): string[] {
  const check = report.diskCheck;
  if (!check || check.ok) return [];
  const need = formatBytes(check.minFreeBytes);
  const lines = check.low.length > 0
    ? check.low.map((usage) => `disk check failed: ${formatBytes(usage.freeBytes)} free on ${usage.path} (needs ${need})`)
    : [`disk check failed: could not read free space (needs ${need})`];
  return [...lines, ...cleanupCandidateLines(report.plan)];
}
