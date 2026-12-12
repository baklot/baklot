/**
 * Fixture state and leaf perturbations for the binding parity proof (Phase C1, slice S9).
 *
 * A ParityFixture is a fixture's artifact snapshots, policy and gate release value. The fixtures are complete: every film gate and shot gate
 * is in the policy, and every shot's board study, board and animatic is in the artifacts.
 *
 * A mutation changes one leaf and is accepted only if the document's mirror still accepts the result. The candidates
 * are tried in this order:
 *   1. the leaf itself: a digest's last hex digit flipped, a timestamp's seconds changed, a date's day changed, a string
 *      suffixed, an integer +1 then -1 then +2 to +8 (the extension is needed for beat order), a boolean flipped;
 *   2. an enum or discriminator takes another value its zod issue names;
 *   3. the object that holds the leaf takes the value of a sibling array item or of the same path in another document
 *      of the same type. This is the only way to change a discriminant, since a discriminant alone is always refused.
 *   4. if all existing probes and donors fail, a number takes a small fractional step accepted by its mirror.
 * A leaf none of these reaches is classed as:
 *   constant: the mirror admits exactly one value (schemaVersion, a single-value literal);
 *   coupled: a change to the leaf breaks a sibling invariant that no donor satisfies.
 */
import { studioDigest, type StudioArtifactSnapshot } from "../../../src/hosted/studio/contract.ts";
import { studioDocumentValidator } from "../../../../core/src/studio/documents/index.ts";
import { validateStudioPolicySnapshot, type StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import { validateStudioGateRelease, type StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import { F1_PRODUCTION_ID, f1Artifacts, f1Policy, f1Release } from "../fixtures/synthetic-production.ts";
import { SAMPLE_PRODUCTION_ID, sampleArtifacts, samplePolicy, sampleRelease } from "../fixtures/sample-episode.ts";
import { F3_PRODUCTION_ID, F3_SHOT_IDS, f3Documents, f3MediaDigest, f3Policy, f3Release, f3SeriesState } from "../fixtures/produce-production.ts";
import type { ProduceContext } from "./produce-state.ts";

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const ISO_SECONDS = /^(.*T\d{2}:\d{2}:)(\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const CALENDAR_DATE = /^(\d{4}-\d{2}-)(\d{2})$/;
const STRING_PROBE = "~parity-probe~";
const NUMBER_PROBE = 999999;
const INTEGER_STEPS = [1, -1, 2, 3, 4, 5, 6, 7, 8];
const SHOTS_PER_GROUP = 9;

export type ParityFixture = {
  readonly name: "F1" | "F2" | "F3" | "F2-sample";
  readonly productionId: string;
  /** F2 is sampled: every leaf outside arrays, and every leaf of the first, middle and last item of each array. */
  readonly sampled: boolean;
  readonly artifacts: readonly StudioArtifactSnapshot[];
  readonly policy: StudioPolicySnapshot;
  readonly release: StudioGateRelease;
  /** The produce state of F3 (S9): the produce context the produce targets read. Absent for the document-level fixtures. */
  readonly produce?: ProduceContext;
};

export type MutationKind = "document" | "media" | "policy" | "release";

/**
 * One perturbation. `pointer` is the leaf whose declared status is tested. `setAt` is where the value is written: the
 * leaf itself, except for a donor, which replaces the object that holds the leaf.
 */
export type Mutation = {
  readonly kind: MutationKind;
  readonly artifact: string;
  readonly pointer: string;
  readonly setAt: string;
  readonly value: unknown;
  readonly description: string;
};

export type Unperturbable = {
  readonly kind: MutationKind;
  readonly artifact: string;
  readonly pointer: string;
  readonly reason: "constant" | "coupled";
};

export type MutationPlan = { readonly mutations: readonly Mutation[]; readonly unperturbable: readonly Unperturbable[] };

type Failure = { readonly field: string; readonly reason: string };
type Validate = (root: unknown) => { readonly valid: boolean; readonly failures: readonly Failure[] };
type Outcome =
  | { readonly kind: "mutation"; readonly setAt: string; readonly value: unknown; readonly description: string }
  | { readonly kind: "unperturbable"; readonly reason: "constant" | "coupled" };

/** F1: the synthetic production, every leaf perturbed. Its policy and artifacts are complete in the fixture. */
export function f1ParityFixture(): ParityFixture {
  return { name: "F1", productionId: F1_PRODUCTION_ID, sampled: false, artifacts: f1Artifacts(), policy: f1Policy(), release: f1Release() };
}

/** F2: the fictional sample episode, sampled. */
export function f2ParityFixture(): ParityFixture {
  return { name: "F2", productionId: SAMPLE_PRODUCTION_ID, sampled: true, artifacts: sampleArtifacts(), policy: samplePolicy(), release: sampleRelease() };
}

/**
 * F3: the Produce fixture's document-level state (the seed's compiled documents, series state and intent media). Its
 * stills and takes are not here: they are produced by the produce state builder, not by these documents.
 */
export function f3ParityFixture(): ParityFixture {
  return { name: "F3", productionId: F3_PRODUCTION_ID, sampled: false, artifacts: f3Artifacts(), policy: f3Policy(), release: f3Release() };
}

/** The F3 artifacts the seed records: every compiled document, the series state, and the board, study, animatic and audio media. */
export function f3Artifacts(): StudioArtifactSnapshot[] {
  const documents = f3Documents().map((doc) => ({ artifactId: doc.artifactId, type: doc.type, revision: doc.revision, digest: doc.digest, content: doc.content, inputDigest: null }));
  const media: { artifactId: string; type: StudioArtifactSnapshot["type"] }[] = [
    ...F3_SHOT_IDS.map((shotId) => ({ artifactId: `board-study/${shotId}`, type: "board-study" as const })),
    { artifactId: "board", type: "board" },
    { artifactId: "animatic", type: "animatic" },
    { artifactId: "voice-take/l1/1", type: "voice-take" },
    { artifactId: "score-take/1", type: "score-take" },
    { artifactId: "sound/bed-room/1", type: "sound" },
  ];
  return [
    ...documents,
    f3SeriesState(),
    ...media.map((item) => ({ ...item, revision: 1, digest: f3MediaDigest(item.artifactId), content: null, inputDigest: null })),
  ];
}

/** Every mutation the fixture admits, in leaf order, and the leaves none of whose mutations the mirror accepts. */
export function planMutations(fixture: ParityFixture, groups?: readonly string[]): MutationPlan {
  const include = (name: string): boolean => groups === undefined || groups.includes(name);
  const mutations: Mutation[] = [];
  const unperturbable: Unperturbable[] = [];
  const record = (kind: MutationKind, artifact: string, pointer: string, outcome: Outcome): void => {
    if (outcome.kind === "unperturbable") unperturbable.push({ kind, artifact, pointer, reason: outcome.reason });
    else mutations.push({ kind, artifact, pointer, setAt: outcome.setAt, value: outcome.value, description: outcome.description });
  };

  for (const artifact of fixture.artifacts) {
    if (artifact.content === null) {
      if (include("media")) {
        mutations.push({ kind: "media", artifact: artifact.artifactId, pointer: "/digest", setAt: "/digest", value: flipDigest(artifact.digest), description: "digest last hex digit flipped" });
        if (artifact.type === "board-study") {
          mutations.push({ kind: "media", artifact: artifact.artifactId, pointer: "/revision", setAt: "/revision", value: artifact.revision + 1, description: "study replaced with identical bytes" });
        }
      }
      continue;
    }
    if (!include(artifact.type) && !include(artifact.artifactId)) continue;
    const validator = studioDocumentValidator(artifact.type);
    if (validator === undefined) throw new Error(`parity: ${artifact.artifactId} has no mirror`);
    const peers = fixture.artifacts.filter((other) => other.type === artifact.type && other.artifactId !== artifact.artifactId && other.content !== null).map((other) => other.content);
    for (const leaf of leavesOf(artifact.content, fixture.sampled)) {
      record("document", artifact.artifactId, leaf.pointer, perturbLeaf(artifact.content, leaf.pointer, (root) => validator(root), peers));
    }
  }

  // The policy is never sampled: every leaf except productionId is perturbed in every fixture (DISPATCH section 8, S9).
  if (include("policy")) {
    for (const leaf of leavesOf(fixture.policy, false)) {
      if (leaf.pointer === "/productionId") continue;
      record("policy", "policy", leaf.pointer, perturbLeaf(fixture.policy, leaf.pointer, (root) => validateStudioPolicySnapshot(root), []));
    }
  }

  // The release is never sampled. Every leaf but its graph identity and its constant schema version is perturbed (DISPATCH section 9, S3).
  if (include("release")) {
    for (const leaf of leavesOf(fixture.release, false)) {
      if (leaf.pointer === "/graphSha256" || leaf.pointer === "/schemaVersion") continue;
      record("release", "release", leaf.pointer, perturbLeaf(fixture.release, leaf.pointer, (root) => validateStudioGateRelease(root), []));
    }
  }
  return { mutations, unperturbable };
}

/** The state a mutation produces: the changed artifact snapshot (its digest follows its content), the changed policy or the changed release. */
export function applyMutation(fixture: ParityFixture, mutation: Mutation): { artifacts: StudioArtifactSnapshot[]; policy: StudioPolicySnapshot; release: StudioGateRelease } {
  if (mutation.kind === "policy") return { artifacts: [...fixture.artifacts], policy: setPointer(fixture.policy, mutation.setAt, mutation.value), release: fixture.release };
  if (mutation.kind === "release") return { artifacts: [...fixture.artifacts], policy: fixture.policy, release: setPointer(fixture.release, mutation.setAt, mutation.value) };
  const artifacts = fixture.artifacts.map((artifact) => {
    if (artifact.artifactId !== mutation.artifact) return artifact;
    if (mutation.kind === "media") {
      if (mutation.setAt === "/digest") return { ...artifact, digest: String(mutation.value) };
      if (mutation.setAt === "/revision" && typeof mutation.value === "number") return { ...artifact, revision: mutation.value };
      throw new Error(`parity: invalid media mutation at ${mutation.artifact}:${mutation.setAt}`);
    }
    const content = setPointer(artifact.content, mutation.setAt, mutation.value);
    return { ...artifact, content, digest: studioDigest(content) };
  });
  return { artifacts, policy: fixture.policy, release: fixture.release };
}

/**
 * Every leaf of a JSON value with its JSON pointer. Sampled: objects are walked in full, but of each array only the
 * first, middle and last items are walked, and each walked item is walked in full.
 */
export function leavesOf(value: unknown, sampled: boolean): { pointer: string; value: unknown }[] {
  const out: { pointer: string; value: unknown }[] = [];
  const walk = (node: unknown, pointer: string, sample: boolean): void => {
    if (node === null || typeof node !== "object") {
      out.push({ pointer, value: node });
      return;
    }
    if (Array.isArray(node)) {
      const indexes = sample ? [...new Set([0, Math.floor(node.length / 2), node.length - 1])] : node.map((_, index) => index);
      for (const index of indexes) if (index >= 0 && index < node.length) walk(node[index], `${pointer}/${index}`, false);
      return;
    }
    for (const [key, child] of Object.entries(node)) walk(child, `${pointer}/${escapeSegment(key)}`, sample);
  };
  walk(value, "", sampled);
  return out;
}

/** A copy of `root` with the value at `pointer` replaced. The root is never mutated. */
export function setPointer<T>(root: T, pointer: string, value: unknown): T {
  const copy = structuredClone(root);
  const segments = pointer.split("/").slice(1).map(unescapeSegment);
  const last = segments[segments.length - 1];
  if (last === undefined) throw new Error("parity: cannot set the root");
  let node = copy as unknown as Record<string, unknown>;
  for (const segment of segments.slice(0, -1)) node = node[segment] as Record<string, unknown>;
  node[last] = value;
  return copy;
}

function getPointer(root: unknown, pointer: string): unknown {
  let node = root;
  for (const segment of pointer.split("/").slice(1).map(unescapeSegment)) {
    if (node === null || typeof node !== "object") return undefined;
    node = (node as Record<string, unknown>)[segment];
  }
  return node;
}

function perturbLeaf(root: unknown, pointer: string, validate: Validate, peers: readonly unknown[]): Outcome {
  const value = getPointer(root, pointer);
  for (const candidate of candidatesFor(value)) {
    if (validate(setPointer(root, pointer, candidate.value)).valid) return { kind: "mutation", setAt: pointer, value: candidate.value, description: candidate.description };
  }
  const field = pointerToField(pointer);
  const probe: string | number | boolean | undefined = typeof value === "string" ? STRING_PROBE : typeof value === "number" ? NUMBER_PROBE : typeof value === "boolean" ? !value : undefined;
  if (probe !== undefined) {
    const issue = validate(setPointer(root, pointer, probe)).failures.find((failure) => field === failure.field || field.startsWith(`${failure.field}.`));
    const options = legalOptions(issue?.reason ?? "");
    if (options.length === 1) return { kind: "unperturbable", reason: "constant" };
    for (const option of options) {
      if (option !== String(value) && validate(setPointer(root, pointer, option)).valid) {
        return { kind: "mutation", setAt: pointer, value: option, description: `takes ${JSON.stringify(option)} from the zod issue options` };
      }
    }
  }
  for (const donor of donorsFor(root, pointer, peers)) {
    if (validate(setPointer(root, donor.setAt, donor.value)).valid) return { kind: "mutation", setAt: donor.setAt, value: donor.value, description: donor.description };
  }
  if (typeof value === "number") {
    for (const step of [0.001, -0.001, 0.1, -0.1]) {
      const candidate: number = Number((value + step).toFixed(6));
      if (candidate !== value && validate(setPointer(root, pointer, candidate)).valid) {
        return { kind: "mutation", setAt: pointer, value: candidate, description: `fractional ${step > 0 ? "+" : ""}${step}` };
      }
    }
  }
  return { kind: "unperturbable", reason: "coupled" };
}

/**
 * Objects that could replace the one holding the leaf. Two sources: the value at the same relative path inside each
 * sibling item of the nearest enclosing array (a membership's principal, a beat), and the value at the same path in the
 * other documents of the type (a shot's performance). An equal object is never a donor.
 */
function donorsFor(root: unknown, pointer: string, peers: readonly unknown[]): { setAt: string; value: unknown; description: string }[] {
  const holder = pointer.slice(0, pointer.lastIndexOf("/"));
  if (holder === "") return [];
  const current = JSON.stringify(getPointer(root, holder));
  const segments = holder.split("/").slice(1);
  const donors: { setAt: string; value: unknown; description: string }[] = [];
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const item = segments[index] ?? "";
    const arrayPointer = pointerOf(segments.slice(0, index));
    const array = getPointer(root, arrayPointer);
    if (!/^\d+$/.test(item) || !Array.isArray(array)) continue;
    const relative = pointerOf(segments.slice(index + 1));
    array.forEach((_, sibling) => {
      if (String(sibling) === item) return;
      const value = getPointer(root, `${arrayPointer}/${sibling}${relative}`);
      if (value !== undefined) donors.push({ setAt: holder, value, description: `takes the value at the same path in sibling item ${sibling}` });
    });
    break;
  }
  for (const peer of peers) {
    const value = getPointer(peer, holder);
    if (value !== undefined) donors.push({ setAt: holder, value, description: "takes the value of the same path in another document of the type" });
  }
  return donors.filter((donor) => donor.value !== null && typeof donor.value === "object" && JSON.stringify(donor.value) !== current);
}

/** A raw (escaped) segment list joined back into a JSON pointer. */
function pointerOf(segments: readonly string[]): string {
  return segments.map((segment) => `/${segment}`).join("");
}

/**
 * The F2 test groups. Shot contracts are the bulk (about 1,900 sampled mutations at roughly 90 ms each, since every
 * mutation recompiles the episode), so they are split into chunks of nine shots. Each chunk is a separate test.
 */
export function f2Groups(fixture: ParityFixture): string[][] {
  const shotIds = fixture.artifacts.filter((artifact) => artifact.type === "shot-contract").map((artifact) => artifact.artifactId);
  const chunks: string[][] = [];
  for (let start = 0; start < shotIds.length; start += SHOTS_PER_GROUP) chunks.push(shotIds.slice(start, start + SHOTS_PER_GROUP));
  return [...chunks, ["script", "voice-direction", "claims", "beats", "references", "canon", "cast"], ["brief", "constraints", "deliverables", "direction-book"], ["policy", "series-state", "media"], ["release"]];
}

function candidatesFor(value: unknown): { value: unknown; description: string }[] {
  if (typeof value === "number") return INTEGER_STEPS.map((step) => ({ value: value + step, description: `${step > 0 ? "+" : ""}${step}` }));
  if (typeof value === "boolean") return [{ value: !value, description: "flipped" }];
  if (typeof value !== "string") return [];
  const candidates: { value: unknown; description: string }[] = [];
  if (DIGEST.test(value)) candidates.push({ value: flipDigest(value), description: "digest last hex digit flipped" });
  const timestamp = ISO_SECONDS.exec(value);
  if (timestamp !== null) {
    const seconds = String((Number(timestamp[2]) + 1) % 60).padStart(2, "0");
    candidates.push({ value: `${timestamp[1] ?? ""}${seconds}${timestamp[3] ?? ""}${timestamp[4] ?? ""}`, description: "seconds changed" });
  }
  const date = CALENDAR_DATE.exec(value);
  if (date !== null) candidates.push({ value: `${date[1] ?? ""}${String((Number(date[2]) % 28) + 1).padStart(2, "0")}`, description: "day changed" });
  candidates.push({ value: `${value}-p`, description: "suffix -p" }, { value: `${value}p`, description: "suffix p" });
  return candidates;
}

/** The legal values a zod message names: an enum or discriminator list, or a single literal. */
function legalOptions(reason: string): string[] {
  const listed = /Expected (.+?)(?:, received|$)/.exec(reason);
  if (listed !== null) return [...(listed[1] ?? "").matchAll(/'([^']*)'/g)].map((item) => item[1] ?? "");
  const literal = /Invalid literal value, expected (.+)$/.exec(reason);
  return literal === null ? [] : [(literal[1] ?? "").replace(/^"(.*)"$/, "$1")];
}

function flipDigest(digest: string): string {
  return `${digest.slice(0, -1)}${digest.endsWith("0") ? "1" : "0"}`;
}

/** The mirror's field form: `shots[0].requirements.audioMode`. */
function pointerToField(pointer: string): string {
  return pointer
    .split("/")
    .slice(1)
    .map(unescapeSegment)
    .reduce((out, segment) => (/^\d+$/.test(segment) ? `${out}[${segment}]` : out === "" ? segment : `${out}.${segment}`), "");
}

function escapeSegment(key: string): string {
  return key.replace(/~/g, "~0").replace(/\//g, "~1");
}

function unescapeSegment(segment: string): string {
  return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}
