import { isStudioShotTypeId } from "./shot-type-ids.ts";
import { validateProductionPlanV3, type ProductionPlanV3 } from "../../../../core/src/production-plan-v3.ts";
import type { ArtifactRef, ArtifactType } from "../../../../core/src/studio/common.ts";
import { validateBeats, type Beats } from "../../../../core/src/studio/documents/beats.ts";
import { validateBrief, type Brief } from "../../../../core/src/studio/documents/brief.ts";
import { validateCanon, type Canon } from "../../../../core/src/studio/documents/canon.ts";
import { validateCast, type Cast } from "../../../../core/src/studio/documents/cast.ts";
import { validateClaims, type Claims } from "../../../../core/src/studio/documents/claims.ts";
import { validateConstraints, type Constraints } from "../../../../core/src/studio/documents/constraints.ts";
import { validateDeliverables, type Deliverables } from "../../../../core/src/studio/documents/deliverables.ts";
import { validateDirectionBook, type DirectionBook } from "../../../../core/src/studio/documents/direction-book.ts";
import { planTransitionOf } from "../../../../core/src/studio/documents/index.ts";
import { validatePassage, type Passage } from "../../../../core/src/studio/documents/passage.ts";
import { validateReferences, type References } from "../../../../core/src/studio/documents/references.ts";
import { validateScript, type Script } from "../../../../core/src/studio/documents/script.ts";
import { validateShotContract, type ShotContract } from "../../../../core/src/studio/documents/shot-contract.ts";
import { validateStoredTransition, type Transition } from "../../../../core/src/studio/documents/transition.ts";
import { validateVoiceDirection, type VoiceDirection } from "../../../../core/src/studio/documents/voice-direction.ts";
import type { Json } from "../production-state.ts";
import {
  SHOT_CONTRACT_INHERITS,
  STUDIO_COMPILED_CONTRACT_TYPES,
  STUDIO_REQUIRED_COMPILE_TYPES,
  studioDigest,
  type StudioCompileFailure,
  type StudioCompiledShotContract,
} from "./contract.ts";

/** One contract document as the compile reads it: the current revision's content and its digest. */
export type StudioCompileDocument = {
  readonly artifactId: string;
  readonly type: ArtifactType;
  readonly revision: number;
  readonly digest: string;
  readonly content: Json;
};

export type StudioPlanCompileResult =
  | { readonly ok: true; readonly plan: ProductionPlanV3; readonly digest: string; readonly inputs: ArtifactRef[] }
  | { readonly ok: false; readonly failures: StudioCompileFailure[] };

type Failure = StudioCompileFailure;

/**
 * Plan compile (phase C1, S6). Pure: it validates each contract document with its mirror, checks the cross-document
 * invariants the mirrors leave to the compile, then builds plan v3. Authored content never throws; every problem is a
 * failure that names the document and, where it can, the field. Mapping: L5 to L9 and the compile map
 * (contracts/studio/plan-compile-map.json).
 */
export function compileStudioPlan(documents: readonly StudioCompileDocument[]): StudioPlanCompileResult {
  const sorted = [...documents].sort((a, b) => compareText(a.artifactId, b.artifactId));
  const failures: Failure[] = [];
  for (let index = 1; index < sorted.length; index += 1) {
    if (sorted[index]!.artifactId === sorted[index - 1]!.artifactId) {
      failures.push(fail(sorted[index]!.artifactId, "artifactId", "appears more than once in the compile input"));
    }
  }
  if (failures.length > 0) return { ok: false, failures };

  const compiled = sorted.filter((doc) => (STUDIO_COMPILED_CONTRACT_TYPES as readonly string[]).includes(doc.type));
  for (const type of STUDIO_REQUIRED_COMPILE_TYPES) {
    if (!compiled.some((doc) => doc.type === type)) failures.push(fail(undefined, type, `the compile requires a ${type} document`));
  }

  const checked: Checked[] = [];
  for (const doc of compiled) {
    if (studioDigest(doc.content) !== doc.digest) {
      failures.push(fail(doc.artifactId, "digest", "does not match the document content"));
      continue;
    }
    const result = mirror(doc);
    if (!result.valid) {
      for (const failure of result.failures) failures.push(fail(doc.artifactId, failure.field, failure.reason));
      continue;
    }
    checked.push({ artifactId: doc.artifactId, type: doc.type, revision: doc.revision, digest: doc.digest, content: doc.content, typed: result.typed });
  }
  if (failures.length > 0) return { ok: false, failures };

  const bundled = bundle(checked);
  if (!bundled.ok) return { ok: false, failures: bundled.failures };
  const compiledBundle = bundled.bundle;
  const crossFailures = crossDocumentFailures(compiledBundle);
  if (crossFailures.length > 0) return { ok: false, failures: crossFailures };

  const built = buildPlan(compiledBundle);
  if (!built.ok) return { ok: false, failures: built.failures };
  const validated = validateProductionPlanV3(built.plan);
  if (!validated.valid || validated.plan === undefined) {
    return { ok: false, failures: validated.failures.map((failure) => attributePlanFailure(failure.field, failure.reason, built.shotOrder, compiledBundle)) };
  }
  const inputs: ArtifactRef[] = checked.map((doc) => ({ artifactId: doc.artifactId, revision: doc.revision, digest: doc.digest }));
  return { ok: true, plan: validated.plan, digest: studioDigest(validated.plan), inputs };
}

/**
 * One shot contract's compiled view: the authored contract plus the pointers it inherits (L5). Unavailable when the
 * contract fails its mirror. The caller checks the id against its artifact id (buildStudioBindingState does).
 */
export function compiledShotContract(
  shotContract: Json,
  inputs: { readonly directionBook?: Json | undefined; readonly constraints?: Json | undefined } = {},
): StudioCompiledShotContract | { readonly unavailable: string } {
  const validated = validateShotContract(shotContract);
  if (!validated.valid) {
    return { unavailable: `fails the shot-contract mirror: ${validated.failures.map((f) => `${f.field}: ${f.reason}`).join("; ")}` };
  }
  const sources: Record<string, Json | undefined> = { "direction-book": inputs.directionBook, constraints: inputs.constraints };
  const inherited: Record<string, Record<string, Json>> = {};
  for (const [type, pointers] of Object.entries(SHOT_CONTRACT_INHERITS)) {
    const values: Record<string, Json> = {};
    for (const pointer of pointers ?? []) values[pointer] = pointerValue(sources[type], pointer);
    inherited[type] = values;
  }
  const authored = clone(shotContract);
  if (authored !== null && typeof authored === "object" && !Array.isArray(authored)) delete authored.design;
  const content: Json = { shotId: validated.value.id, authored, inherited };
  return { shotId: validated.value.id, digest: studioDigest(content), content };
}

// ---------------------------------------------------------------------------
// Stage 1: each document against its mirror
// ---------------------------------------------------------------------------

type Typed =
  | { readonly type: "brief"; readonly value: Brief }
  | { readonly type: "constraints"; readonly value: Constraints }
  | { readonly type: "cast"; readonly value: Cast }
  | { readonly type: "canon"; readonly value: Canon }
  | { readonly type: "deliverables"; readonly value: Deliverables }
  | { readonly type: "references"; readonly value: References }
  | { readonly type: "beats"; readonly value: Beats }
  | { readonly type: "script"; readonly value: Script }
  | { readonly type: "voice-direction"; readonly value: VoiceDirection }
  | { readonly type: "claims"; readonly value: Claims }
  | { readonly type: "direction-book"; readonly value: DirectionBook }
  | { readonly type: "shot-contract"; readonly value: ShotContract }
  | { readonly type: "transition"; readonly value: Transition }
  | { readonly type: "passage"; readonly value: Passage };

type Checked = {
  readonly artifactId: string;
  readonly type: ArtifactType;
  readonly revision: number;
  readonly digest: string;
  readonly content: Json;
  readonly typed: Typed;
};

type MirrorResult = { valid: true; typed: Typed } | { valid: false; failures: { field: string; reason: string }[] };

function mirror(doc: StudioCompileDocument): MirrorResult {
  const value = doc.content;
  switch (doc.type) {
    case "brief": {
      const result = validateBrief(value);
      return result.valid ? { valid: true, typed: { type: "brief", value: result.value } } : result;
    }
    case "constraints": {
      const result = validateConstraints(value);
      return result.valid ? { valid: true, typed: { type: "constraints", value: result.value } } : result;
    }
    case "cast": {
      const result = validateCast(value);
      return result.valid ? { valid: true, typed: { type: "cast", value: result.value } } : result;
    }
    case "canon": {
      const result = validateCanon(value);
      return result.valid ? { valid: true, typed: { type: "canon", value: result.value } } : result;
    }
    case "deliverables": {
      const result = validateDeliverables(value);
      return result.valid ? { valid: true, typed: { type: "deliverables", value: result.value } } : result;
    }
    case "references": {
      const result = validateReferences(value);
      return result.valid ? { valid: true, typed: { type: "references", value: result.value } } : result;
    }
    case "beats": {
      const result = validateBeats(value);
      return result.valid ? { valid: true, typed: { type: "beats", value: result.value } } : result;
    }
    case "script": {
      const result = validateScript(value);
      return result.valid ? { valid: true, typed: { type: "script", value: result.value } } : result;
    }
    case "voice-direction": {
      const result = validateVoiceDirection(value);
      return result.valid ? { valid: true, typed: { type: "voice-direction", value: result.value } } : result;
    }
    case "claims": {
      const result = validateClaims(value);
      return result.valid ? { valid: true, typed: { type: "claims", value: result.value } } : result;
    }
    case "direction-book": {
      const result = validateDirectionBook(value);
      return result.valid ? { valid: true, typed: { type: "direction-book", value: result.value } } : result;
    }
    case "shot-contract": {
      const result = validateShotContract(value);
      return result.valid ? { valid: true, typed: { type: "shot-contract", value: result.value } } : result;
    }
    case "transition": {
      // A document already stored reads whatever rules it was written under; the strict validator holds what is written now.
      const result = validateStoredTransition(value);
      return result.valid ? { valid: true, typed: { type: "transition", value: result.value } } : result;
    }
    case "passage": {
      const result = validatePassage(value);
      return result.valid ? { valid: true, typed: { type: "passage", value: result.value } } : result;
    }
    default:
      return { valid: false, failures: [{ field: "type", reason: `${doc.type} is not a compiled contract type` }] };
  }
}

// ---------------------------------------------------------------------------
// Stage 2: the cross-document invariants the mirrors leave to the compile
// ---------------------------------------------------------------------------

type Single<T> = { readonly artifactId: string; readonly content: Json; readonly value: T };
type Multi<T> = { readonly artifactId: string; readonly value: T };

type Bundle = {
  readonly brief: Single<Brief>;
  readonly constraints: Single<Constraints>;
  readonly cast: Single<Cast>;
  readonly canon: Single<Canon>;
  readonly deliverables: Single<Deliverables> | undefined;
  readonly references: Single<References> | undefined;
  readonly beats: Single<Beats> | undefined;
  readonly script: Single<Script> | undefined;
  readonly voice: Single<VoiceDirection> | undefined;
  readonly claims: Single<Claims> | undefined;
  readonly directionBook: Single<DirectionBook> | undefined;
  readonly shots: readonly Multi<ShotContract>[];
  readonly transitions: readonly Multi<Transition>[];
  readonly passages: readonly Multi<Passage>[];
  readonly all: readonly Checked[];
};

const SINGLE_TYPES: readonly ArtifactType[] = [
  "brief",
  "constraints",
  "cast",
  "canon",
  "deliverables",
  "references",
  "beats",
  "script",
  "voice-direction",
  "claims",
  "direction-book",
];

function bundle(checked: readonly Checked[]): { ok: true; bundle: Bundle } | { ok: false; failures: Failure[] } {
  const failures: Failure[] = [];
  const singles = new Map<ArtifactType, Checked>();
  for (const doc of checked) {
    if (!SINGLE_TYPES.includes(doc.type)) continue;
    if (singles.has(doc.type)) failures.push(fail(doc.artifactId, "type", `a plan takes one ${doc.type} document`));
    else singles.set(doc.type, doc);
  }
  const shots: Multi<ShotContract>[] = [];
  const transitions: Multi<Transition>[] = [];
  const passages: Multi<Passage>[] = [];
  for (const doc of checked) {
    if (doc.typed.type === "shot-contract") shots.push({ artifactId: doc.artifactId, value: doc.typed.value });
    if (doc.typed.type === "transition") transitions.push({ artifactId: doc.artifactId, value: doc.typed.value });
    if (doc.typed.type === "passage") passages.push({ artifactId: doc.artifactId, value: doc.typed.value });
  }
  if (failures.length > 0) return { ok: false, failures };

  const briefDoc = singles.get("brief");
  const constraintsDoc = singles.get("constraints");
  const castDoc = singles.get("cast");
  const canonDoc = singles.get("canon");
  if (briefDoc?.typed.type !== "brief" || constraintsDoc?.typed.type !== "constraints" || castDoc?.typed.type !== "cast" || canonDoc?.typed.type !== "canon") {
    return { ok: false, failures: [fail(undefined, "documents", "the compile requires brief, constraints, cast and canon documents")] };
  }
  const brief = { artifactId: briefDoc.artifactId, content: briefDoc.content, value: briefDoc.typed.value };
  const constraints = { artifactId: constraintsDoc.artifactId, content: constraintsDoc.content, value: constraintsDoc.typed.value };
  const cast = { artifactId: castDoc.artifactId, content: castDoc.content, value: castDoc.typed.value };
  const canon = { artifactId: canonDoc.artifactId, content: canonDoc.content, value: canonDoc.typed.value };
  return {
    ok: true,
    bundle: {
      brief,
      constraints,
      cast,
      canon,
      deliverables: optionalDeliverables(checked),
      references: optionalReferences(checked),
      beats: optionalBeats(checked),
      script: optionalScript(checked),
      voice: optionalVoice(checked),
      claims: optionalClaims(checked),
      directionBook: optionalDirectionBook(checked),
      shots,
      transitions,
      passages,
      all: checked,
    },
  };
}

function optionalDeliverables(checked: readonly Checked[]): Single<Deliverables> | undefined {
  const doc = checked.find((candidate) => candidate.type === "deliverables");
  return doc?.typed.type === "deliverables" ? { artifactId: doc.artifactId, content: doc.content, value: doc.typed.value } : undefined;
}

function optionalReferences(checked: readonly Checked[]): Single<References> | undefined {
  const doc = checked.find((candidate) => candidate.type === "references");
  return doc?.typed.type === "references" ? { artifactId: doc.artifactId, content: doc.content, value: doc.typed.value } : undefined;
}

function optionalBeats(checked: readonly Checked[]): Single<Beats> | undefined {
  const doc = checked.find((candidate) => candidate.type === "beats");
  return doc?.typed.type === "beats" ? { artifactId: doc.artifactId, content: doc.content, value: doc.typed.value } : undefined;
}

function optionalScript(checked: readonly Checked[]): Single<Script> | undefined {
  const doc = checked.find((candidate) => candidate.type === "script");
  return doc?.typed.type === "script" ? { artifactId: doc.artifactId, content: doc.content, value: doc.typed.value } : undefined;
}

function optionalVoice(checked: readonly Checked[]): Single<VoiceDirection> | undefined {
  const doc = checked.find((candidate) => candidate.type === "voice-direction");
  return doc?.typed.type === "voice-direction" ? { artifactId: doc.artifactId, content: doc.content, value: doc.typed.value } : undefined;
}

function optionalClaims(checked: readonly Checked[]): Single<Claims> | undefined {
  const doc = checked.find((candidate) => candidate.type === "claims");
  return doc?.typed.type === "claims" ? { artifactId: doc.artifactId, content: doc.content, value: doc.typed.value } : undefined;
}

function optionalDirectionBook(checked: readonly Checked[]): Single<DirectionBook> | undefined {
  const doc = checked.find((candidate) => candidate.type === "direction-book");
  return doc?.typed.type === "direction-book" ? { artifactId: doc.artifactId, content: doc.content, value: doc.typed.value } : undefined;
}

function crossDocumentFailures(b: Bundle): Failure[] {
  const out: Failure[] = [];
  const beats = b.beats?.value.beats ?? [];
  const beatIds = new Set(beats.map((beat) => beat.id));
  const lines = b.script?.value.lines ?? [];
  const lineIds = new Set(lines.map((line) => line.id));
  const castIds = new Set(b.cast.value.members.map((member) => member.id));
  const characterIds = new Set(b.cast.value.members.filter((member) => member.role === "character").map((member) => member.id));
  const canonKeys = new Set(b.canon.value.entries.map((entry) => entry.key));
  const sourceIds = new Set(b.references?.value.entries.map((entry) => entry.id) ?? []);
  const shotIds = new Set(b.shots.map((shot) => shot.value.id));

  // Beats: order values are exactly 1 to n over the whole map. Mirror uniqueness makes "no order above n" sufficient.
  if (b.beats) {
    beats.forEach((beat, index) => {
      if (beat.order > beats.length) out.push(fail(b.beats!.artifactId, `beats[${index}].order`, `order values must be exactly 1 to ${beats.length} over the beat map`));
    });
  }

  if (b.script) {
    const script = b.script;
    script.value.scenes.forEach((scene, sceneIndex) => {
      scene.beatIds.forEach((beatId, position) => {
        if (!beatIds.has(beatId)) out.push(fail(script.artifactId, `scenes[${sceneIndex}].beatIds[${position}]`, `names no beat of the beat map`));
      });
    });
    const sequence = [...beats].sort((a, b) => a.order - b.order).map((beat) => beat.id);
    let position = 0;
    script.value.scenes.forEach((scene, sceneIndex) => {
      const expected = sequence.slice(position, position + scene.beatIds.length);
      if (!(expected.length === scene.beatIds.length && expected.every((value, at) => value === scene.beatIds[at]))) {
        out.push(fail(script.artifactId, `scenes[${sceneIndex}].beatIds`, `is not the next consecutive run of the beat map (expected ${JSON.stringify(expected)})`));
      }
      position += scene.beatIds.length;
    });
    if (position !== sequence.length) {
      out.push(fail(b.beats?.artifactId ?? script.artifactId, "beats", `the scenes hold ${position} of ${sequence.length} beats; every beat belongs to a scene in order`));
    }
    script.value.lines.forEach((line, index) => {
      if (!beatIds.has(line.beatId)) out.push(fail(script.artifactId, `lines[${index}].beatId`, `names no beat of the beat map`));
    });
  }

  if (b.voice) {
    const voice = b.voice;
    voice.value.lines.forEach((line, index) => {
      if (!lineIds.has(line.lineId)) out.push(fail(voice.artifactId, `lines[${index}].lineId`, `names no script line`));
      if (!castIds.has(line.speakerId)) out.push(fail(voice.artifactId, `lines[${index}].speakerId`, `names no cast member`));
    });
  }

  if (b.claims) {
    const claims = b.claims;
    claims.value.claims.forEach((claim, index) => {
      claim.lineIds.forEach((lineId, position) => {
        if (!lineIds.has(lineId)) out.push(fail(claims.artifactId, `claims[${index}].lineIds[${position}]`, `names no script line`));
      });
      claim.sourceIds.forEach((sourceId, position) => {
        if (!sourceIds.has(sourceId)) out.push(fail(claims.artifactId, `claims[${index}].sourceIds[${position}]`, `names no source ledger entry`));
      });
    });
  }

  if (b.directionBook) {
    const book = b.directionBook;
    book.value.shotTypes.forEach((shotType, index) => {
      if (!isStudioShotTypeId(shotType)) out.push(fail(book.artifactId, `shotTypes[${index}]`, `is not a shot type in the shotgrammar catalog`));
    });
  }

  if (b.constraints.value.timebase.kind !== "picture") {
    out.push(fail(b.constraints.artifactId, "timebase.kind", "the plan needs a picture timebase: its fps places narration and sets durations"));
  }

  for (const shot of b.shots) {
    const id = shot.value.id;
    if (shot.artifactId !== `shot-contract/${id}`) out.push(fail(shot.artifactId, "id", `must equal the id in the artifact id ('shot-contract/${id}')`));
    shot.value.canonKeys.forEach((key, index) => {
      if (!canonKeys.has(key)) out.push(fail(shot.artifactId, `canonKeys[${index}]`, `names no canon entry`));
    });
    if (shot.value.performance.characters.kind === "present") {
      shot.value.performance.characters.ids.forEach((characterId, index) => {
        if (!characterIds.has(characterId)) out.push(fail(shot.artifactId, `performance.characters.ids[${index}]`, `names no character in cast`));
      });
    }
    for (const edge of ["start", "end"] as const) {
      const boundary = shot.value.narration?.[edge];
      if (boundary !== undefined && typeof boundary === "object" && !beatIds.has(boundary.beatId)) {
        out.push(fail(shot.artifactId, `narration.${edge}.beatId`, `names no beat of the beat map`));
      }
    }
  }

  for (const transition of b.transitions) {
    if (transition.artifactId !== `transition/${transition.value.id}`) {
      out.push(fail(transition.artifactId, "id", `must equal the id in the artifact id ('transition/${transition.value.id}')`));
    }
    if (!shotIds.has(transition.value.from)) out.push(fail(transition.artifactId, "from", `names no shot contract`));
    if (!shotIds.has(transition.value.to)) out.push(fail(transition.artifactId, "to", `names no shot contract`));
  }

  for (const passage of b.passages) {
    if (passage.artifactId !== `passage/${passage.value.id}`) {
      out.push(fail(passage.artifactId, "id", `must equal the id in the artifact id ('passage/${passage.value.id}')`));
    }
    passage.value.segments.forEach((segment, index) => {
      if (!shotIds.has(segment)) out.push(fail(passage.artifactId, `segments[${index}]`, `names no shot contract`));
    });
  }

  out.push(...deriveNarration(b).failures);
  return out;
}


// ---------------------------------------------------------------------------
// Narration (L7, Q2 A)
// ---------------------------------------------------------------------------

type NarrationPlacement = { readonly shotId: string; readonly offsetFrames: number };
type NarrationCue = {
  readonly id: string;
  readonly kind: "narration";
  readonly speakerId: string;
  readonly text: string;
  readonly placement: NarrationPlacement;
};

/**
 * Narration cues in script line order. A narrator line on beat B is placed on the one shot whose narration.start is
 * {beatId: B, anchor: "start"}, or programStart when B is the first beat by order. Its offset is the start boundary's
 * offsetMs at the picture fps, or 0 for programStart.
 */
function deriveNarration(b: Bundle): { cues: NarrationCue[]; failures: Failure[] } {
  const failures: Failure[] = [];
  const cues: NarrationCue[] = [];
  if (!b.voice || !b.script || b.constraints.value.timebase.kind !== "picture") return { cues, failures };
  const fps = b.constraints.value.timebase.fps;
  const narrators = new Set(b.cast.value.members.filter((member) => member.role === "narrator").map((member) => member.id));
  const beats = b.beats?.value.beats ?? [];
  const firstBeat = [...beats].sort((x, y) => x.order - y.order)[0]?.id;
  const voiceIndex = new Map(b.voice.value.lines.map((line, index) => [line.lineId, index] as const));

  for (const line of b.script.value.lines) {
    const index = voiceIndex.get(line.id);
    if (index === undefined) continue;
    const voice = b.voice.value.lines[index]!;
    if (!narrators.has(voice.speakerId)) continue;
    const placed = b.shots.flatMap((shot) => {
      const start = shot.value.narration?.start;
      if (start === undefined) return [];
      if (start === "programStart") return line.beatId === firstBeat ? [{ shot, offsetMs: 0 }] : [];
      if (typeof start === "object" && start.anchor === "start" && start.beatId === line.beatId) return [{ shot, offsetMs: start.offsetMs }];
      return [];
    });
    if (placed.length !== 1) {
      failures.push(fail(b.voice.artifactId, `lines[${index}]`, `is placed on ${placed.length === 0 ? "no shot" : `${placed.length} shots`}; a narrator line is placed on exactly one shot`));
      continue;
    }
    const [only] = placed;
    cues.push({
      id: line.id,
      kind: "narration",
      speakerId: voice.speakerId,
      text: line.text,
      placement: { shotId: only!.shot.value.id, offsetFrames: Math.round((only!.offsetMs * fps) / 1000) },
    });
  }
  return { cues, failures };
}

// ---------------------------------------------------------------------------
// Stage 3: plan v3
// ---------------------------------------------------------------------------

function buildPlan(b: Bundle): { ok: true; plan: Json; shotOrder: readonly ShotContract[] } | { ok: false; failures: Failure[] } {
  const failures: Failure[] = [];
  const constraints = b.constraints.value.timebase;
  if (constraints.kind !== "picture") return { ok: false, failures: [fail(b.constraints.artifactId, "timebase.kind", "the plan needs a picture timebase")] };

  const narration = deriveNarration(b);
  if (narration.failures.length > 0) return { ok: false, failures: narration.failures };
  const cues = narration.cues;

  const canonDigests = new Map<string, string>();
  for (const entry of b.canon.value.entries) canonDigests.set(entry.key, studioDigest(entry));

  const sceneIds = b.script?.value.scenes.map((scene) => scene.id) ?? [];
  const shots = orderShots(b.shots.map((shot) => shot.value), sceneIds);

  const planShots: Json[] = [];
  for (const shot of shots) {
    const canonRefs: Json[] = [];
    for (const key of shot.canonKeys) {
      const digest = canonDigests.get(key);
      if (digest === undefined) {
        failures.push(fail(`shot-contract/${shot.id}`, "canonKeys", `names no canon entry: ${key}`));
        continue;
      }
      canonRefs.push({ key, digest });
    }
    const cuesOnShot = cues
      .map((cue, index) => ({ cue, index }))
      .filter(({ cue }) => cue.placement.shotId === shot.id)
      .sort((x, y) => x.cue.placement.offsetFrames - y.cue.placement.offsetFrames || x.index - y.index);
    const narrationCueId = cuesOnShot[0]?.cue.id ?? null;
    planShots.push(planShot(shot, constraints.fps, narrationCueId, canonRefs));
  }
  if (failures.length > 0) return { ok: false, failures };

  const contractDocuments = [...b.all]
    .sort((x, y) => compareText(x.artifactId, y.artifactId))
    .map((doc) => ({ artifactId: doc.artifactId, digest: studioDigest(doc.content) }));

  const prohibitions: Json[] = b.constraints.value.prohibitions.map((prohibition) => ({ kind: prohibition.kind, scope: "production", detail: prohibition.detail }));
  for (const shot of shots) {
    for (const prohibition of shot.prohibitions) {
      prohibitions.push({ kind: prohibition.kind, scope: "shot", shotId: shot.id, detail: prohibition.detail });
    }
  }

  const cast: Json[] = [];
  b.cast.value.members.forEach((member, index) => {
    if (member.role === "character") {
      cast.push(compact({ id: member.id, name: member.name, role: "character", visualIdentity: member.visualIdentity, voiceDescription: member.voiceDescription }));
    } else if (member.role === "narrator") {
      cast.push({ id: member.id, name: member.name, role: "narrator", voiceId: member.voiceId });
    } else if (member.role === "known_person") {
      if (!member.rightsRequired.likeness && !member.rightsRequired.voice) {
        failures.push(fail(b.cast.artifactId, `members[${index}].rightsRequired`, "a known person must require likeness or voice rights"));
      }
    } else if (member.role === "product") {
      if (typeof member.geometryReference === "string" || member.geometryReference.artifactId !== `product/${member.id}`) {
        failures.push(fail(b.cast.artifactId, `members[${index}].geometryReference`, `must name product/${member.id}`));
      }
    }
  });
  if (failures.length > 0) return { ok: false, failures };

  const deliverables: Json[] = b.deliverables
    ? Object.keys(b.deliverables.value.outputs)
      .sort(compareText)
      .map((id) => {
        const output = b.deliverables!.value.outputs[id]!;
        if (output.kind === "picture") {
          return {
            id,
            output: compact({
              kind: "picture",
              aspect: output.aspect,
              resolution: { width: output.resolution.width, height: output.resolution.height },
              fps: output.fps,
              framing: output.framing,
            }),
          };
        }
        return { id, output: { kind: "sound", mixTarget: output.mixTarget } };
      })
    : [];

  const transitions = [...b.transitions].sort((x, y) => compareText(x.value.id, y.value.id)).map((transition) => clone(planTransitionOf(transition.value)));
  const passages = [...b.passages].sort((x, y) => compareText(x.value.id, y.value.id)).map((passage) => clone(passage.value));

  const plan: Record<string, Json> = {
    schemaVersion: 3,
    title: b.brief.value.title,
    brief: b.brief.value.purpose,
    canonVersion: studioDigest(b.canon.content),
    aspectRatio: constraints.aspect,
    resolution: { width: constraints.resolution.width, height: constraints.resolution.height },
    fps: constraints.fps,
    durationEnvelope: { minFrames: constraints.envelope.minFrames, maxFrames: constraints.envelope.maxFrames },
    cast,
    narration: cues.map((cue) => clone(cue)),
    canon: b.canon.value.entries.map((entry) => clone(entry)),
    prohibitions,
    contractDocuments,
    deliverables,
    transitions,
    passages,
    shots: planShots,
  };
  return { ok: true, plan: plan as Json, shotOrder: shots };
}

/**
 * L8: shots whose sceneId is no script scene come first, by (sceneId, ordinal, id). Then script scenes in document
 * order, by (ordinal, id) within a scene.
 */
function orderShots(shots: readonly ShotContract[], sceneIds: readonly string[]): ShotContract[] {
  const sceneIndex = new Map(sceneIds.map((id, index) => [id, index] as const));
  return [...shots].sort((a, b) => {
    const ra = sceneIndex.get(a.sceneId);
    const rb = sceneIndex.get(b.sceneId);
    if (ra === undefined && rb !== undefined) return -1;
    if (ra !== undefined && rb === undefined) return 1;
    if (ra === undefined && rb === undefined) {
      if (a.sceneId !== b.sceneId) return compareText(a.sceneId, b.sceneId);
    } else if (ra !== rb) {
      return (ra ?? 0) - (rb ?? 0);
    }
    if (a.ordinal !== b.ordinal) return a.ordinal - b.ordinal;
    return compareText(a.id, b.id);
  });
}

function planShot(shot: ShotContract, fps: number, narrationCueId: string | null, canonRefs: Json[]): Json {
  const requirements: Record<string, Json> = {
    capabilities: clone(shot.requirements.capabilities),
    startFrame: shot.requirements.startFrame,
    durationSeconds: (shot.targetFrames + 2 * shot.handleFrames) / fps,
    audioMode: shot.performance.audio.mode,
  };
  const plan: Record<string, Json> = {
    id: shot.id,
    sceneId: shot.sceneId,
    ordinal: shot.ordinal,
    narrativePurpose: shot.narrativePurpose,
    prompt: shot.prompt,
    targetFrames: shot.targetFrames,
    handleFrames: shot.handleFrames,
    requiredVisible: clone(shot.requiredVisible),
    canonRefs,
    requiredDepartments: clone(shot.requiredDepartments),
    waivedDepartments: clone(shot.waivedDepartments),
    permittedSubstitutions: clone(shot.permittedSubstitutions),
    narrationCueId,
    stillSource: shot.performance.source.kind,
    performance: clone(shot.performance),
    requirements,
  };
  const optional: Record<string, unknown> = {
    referenceImages: shot.referenceImages,
    elements: shot.elements,
    measures: shot.measures,
    previz: shot.previz,
    repairPrompt: shot.repairPrompt,
    visualStatus: shot.visualStatus,
    renderRationale: shot.renderRationale,
    audienceInference: shot.audienceInference,
    subjectAction: shot.subjectAction,
    cameraMotion: shot.cameraMotion,
    sound: shot.sound,
    referenceRequirements: shot.referenceRequirements,
    continuity: shot.continuity,
    grammarRequest: shot.grammarRequest,
    visualStudy: shot.visualStudy,
  };
  for (const [key, value] of Object.entries(optional)) {
    if (value !== undefined) plan[key] = clone(value);
  }
  return plan;
}

/** Maps a plan-level failure to the document that authored it, where the plan's array position says which one. */
function attributePlanFailure(field: string, reason: string, shotOrder: readonly ShotContract[], b: Bundle): Failure {
  const shotMatch = /^shots\[(\d+)\]\.(.+)$/.exec(field);
  if (shotMatch) {
    const shot = shotOrder[Number(shotMatch[1])];
    if (shot) return fail(`shot-contract/${shot.id}`, shotMatch[2]!, reason);
  }
  const transitionMatch = /^transitions\[(\d+)\]\.(.+)$/.exec(field);
  if (transitionMatch) {
    const transition = b.transitions[Number(transitionMatch[1])];
    if (transition) return fail(transition.artifactId, transitionMatch[2]!, reason);
  }
  const passageMatch = /^passages\[(\d+)\]\.(.+)$/.exec(field);
  if (passageMatch) {
    const passage = b.passages[Number(passageMatch[1])];
    if (passage) return fail(passage.artifactId, passageMatch[2]!, reason);
  }
  return fail(undefined, field, reason);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fail(artifactId: string | undefined, field: string, reason: string): Failure {
  return artifactId === undefined ? { field, reason } : { artifactId, field, reason };
}


function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}


function clone(value: unknown): Json {
  return JSON.parse(JSON.stringify(value)) as Json;
}

/** Drops undefined members, which canonical JSON refuses. */
function compact(record: Record<string, unknown>): Json {
  const out: Record<string, Json> = {};
  for (const [key, value] of Object.entries(record)) if (value !== undefined) out[key] = clone(value);
  return out;
}

/** RFC 6901 JSON pointer over a value. A missing pointer is null, as an inherited pointer that the source lacks. */
function pointerValue(document: Json | undefined, pointer: string): Json {
  if (document === undefined) return null;
  let current: unknown = document;
  for (const raw of pointer.split("/").slice(1)) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(current)) {
      const index = Number(key);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return null;
      current = current[index];
      continue;
    }
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, key)) return null;
    current = (current as Record<string, unknown>)[key];
  }
  return current === undefined ? null : clone(current);
}
