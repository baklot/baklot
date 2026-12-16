import type { ArtifactRef, ControlMedium, Principal } from "../../../../core/src/studio/common.ts";
import { defaultClassRoutingRecords } from "../../../../core/src/default-class-routing.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import { validateStudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import { knownValue, type CatalogEntry } from "../../../../core/src/provider-catalog-entry.ts";
import { STUDIO_DEPENDENCY_GRAPH } from "../../../src/hosted/studio/dependency-graph.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../../src/hosted/artifact-grants.ts";
import type { OwnedArtifact } from "../../../src/hosted/artifact-registry-v2.ts";
import { BudgetRepository } from "../../../src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../../src/hosted/credential-identity.ts";
import { hostedContentDigest } from "../../../src/hosted/intent.ts";
import { hostedProductionPath, type Json, type Production, type StateDatabase, type StateTransaction } from "../../../src/hosted/production-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../../src/hosted/provider-catalog.ts";
import { canonicalStateJson } from "../../../src/hosted/state-values.ts";
import { operationClassSettingsPath } from "../../../src/hosted/operation-class-settings.ts";
import { deriveStudioBoard } from "../../../src/hosted/studio/board.ts";
import { readStudioArtifact, writeStudioArtifact, type StudioArtifactWrite } from "../../../src/hosted/studio/artifact-store.ts";
import { loadStudioBindingState, recompileStudioPlan, startStudioIntent } from "../../../src/hosted/studio/controller.ts";
import { readStudioHead } from "../../../src/hosted/studio/controller-core.ts";
import { studioArtifactInputDigest } from "../../../src/hosted/studio/graph.ts";
import { commissionStudioProduction } from "../../../src/hosted/studio/production.ts";
import { placeStudioProduction } from "../../../src/hosted/studio/projects.ts";
import { studioDigest, type StudioArtifactSnapshot, type StudioRuntime } from "../../../src/hosted/studio/contract.ts";
import type { StudioCompileDocument } from "../../../src/hosted/studio/plan-compile.ts";
import { completeGateRecords, confirmedProduceRelease, f1Artifacts, gateReleaseFor, PRE_D3C_RELEASED_DOCUMENT_CHECKS } from "./synthetic-production.ts";

/**
 * Fixture F3 (DISPATCH slice F): a studio-v1 production in produce. Four shots: SH01 composite, SH02 to SH04 generated
 * from an approved still. Every document is built here by hand, in F1's shape. Nothing is compiled or started until
 * seedF3 runs. Test-only: nothing under packages/*\/src reads this file.
 */

export const F3_PRODUCTION_ID = "f3-produce";
export const F3_ACCOUNT_ID = "f3-account";
export const F3_OWNER_ID = "f3-owner";
export const F3_SHOT_IDS = ["SH01", "SH02", "SH03", "SH04"] as const;
export const F3_GENERATED_SHOT_IDS = ["SH02", "SH03", "SH04"] as const;
export const F3_CUE_IDS = ["l1"] as const;

const CREATED_AT = "2026-11-12T00:00:00.000Z";
const SYSTEM = { kind: "system", component: "f3-fixture" } as const;
const OWNER: Principal = { kind: "person", accountId: F3_OWNER_ID };
const SAMPLE_BUDGETS = { production: 20_000_000, sources: 4_000_000, takes: 16_000_000 } as const;
const OPERATION_CAPS = { "shot-still": 1_000_000, "shot-video": 8_000_000 } as const;
const CREDENTIAL_PROVIDERS = ["fal", "atlasCloud", "kie", "oxen"] as const;
const SOURCE_STATION = "sources";
const TAKE_STATION = "takes";

type Doc = { readonly artifactId: string; readonly type: StudioCompileDocument["type"]; readonly content: Json };

/** The take shot's target frames: F3's 48 unless a take fixture asks for another length (decision L58). */
function withTakeFrames<T extends { readonly targetFrames: number }>(shot: T, takeFrames: number | undefined): T {
  return takeFrames === undefined ? shot : { ...shot, targetFrames: takeFrames };
}

/** A requested take length, checked against the picture envelope of 24 to 2400 frames. */
function checkedTakeFrames(takeFrames: number | undefined): number | undefined {
  if (takeFrames === undefined) return undefined;
  if (!Number.isSafeInteger(takeFrames) || takeFrames < 24 || takeFrames > 2400) throw new Error(`takeFrames ${takeFrames} is outside the 24 to 2400 frame envelope`);
  return takeFrames;
}

/** The picture resolution F3 states on its timebase and its picture deliverable, unless a take fixture asks for another. */
export type F3Resolution = { readonly width: number; readonly height: number };
export const F3_RESOLUTION: F3Resolution = { width: 320, height: 180 };

/** What a shot record permits when an escalation cannot go on: a held still, or licensed footage by name. Empty unless a test asks. */
export type F3Substitutions = Readonly<Record<string, ({ kind: "still_frame"; note: string } | { kind: "stock"; licensedSource: string })[]>>;

/** The authored F3 documents, in a fixed order. Ids are chosen so every cross-document reference resolves. */
function f3Authored(takeFrames?: number, resolution: F3Resolution = F3_RESOLUTION, generatedTakeFrames?: number, substitutions: F3Substitutions = {}, generatedMeasures?: Json): Doc[] {
  const shotBase = {
    schemaVersion: 1,
    handleFrames: 0,
    targetFrames: 48,
    waivedDepartments: [],
    requiredDepartments: [],
    permittedSubstitutions: [],
    prohibitions: [],
    requiredVisible: ["the room"],
  };
  const generated = (id: string, sceneId: string, ordinal: number, canonKeys: string[], prompt: string) => ({
    ...shotBase,
    id,
    sceneId,
    ordinal,
    narrativePurpose: `${id} holds the room.`,
    prompt,
    canonKeys,
    performance: { source: { kind: "generated" }, characters: { kind: "none" }, audio: { mode: "none" } },
    requirements: { capabilities: [], startFrame: "required" },
    ...(generatedMeasures === undefined ? {} : { measures: generatedMeasures }),
  });
  const shots = {
    SH01: {
      ...shotBase,
      id: "SH01",
      sceneId: "s1",
      ordinal: 1,
      narrativePurpose: "Establish the room.",
      prompt: "A bright studio room, empty.",
      canonKeys: ["k1"],
      performance: { source: { kind: "composite" }, characters: { kind: "none" }, audio: { mode: "none" } },
      requirements: { capabilities: [], startFrame: "none" },
      narration: { start: { beatId: "b1", anchor: "start", offsetMs: 400 }, end: "programEnd" },
    },
    SH02: withTakeFrames(generated("SH02", "s1", 2, ["k1"], "The room, the light moving across the floor."), takeFrames ?? generatedTakeFrames),
    SH03: withTakeFrames(generated("SH03", "s2", 1, ["k2"], "The room, warm light, a slow push in."), generatedTakeFrames),
    SH04: withTakeFrames(generated("SH04", "s2", 2, [], "The room, empty again, the light fading."), generatedTakeFrames),
  };
  return [
    {
      artifactId: "brief",
      type: "brief",
      content: { schemaVersion: 1, title: "F3 produce production", purpose: "Prove produce units, stills and takes on a small production.", subject: "A studio room in three shots.", reason: "Phase C3 and C4 fixture.", decision: "Greenlight the produce fixture.", scope: "Four shots.", form: "film", story: "scripted fiction", container: "standalone" },
    },
    {
      artifactId: "constraints",
      type: "constraints",
      content: {
        schemaVersion: 1,
        timebase: { kind: "picture", aspect: "16:9", resolution, fps: 24, envelope: { minFrames: 24, maxFrames: 2400 } },
        prohibitions: [{ kind: "text", detail: "No legible text in frame." }],
        rightsRequirements: [],
      },
    },
    {
      artifactId: "cast",
      type: "cast",
      content: { schemaVersion: 1, members: [{ role: "narrator", id: "narrator", name: "Narrator", voiceId: "narrator-voice-1" }] },
    },
    {
      artifactId: "canon",
      type: "canon",
      content: {
        schemaVersion: 1,
        scope: "production",
        entries: [
          { key: "k1", domain: "environment", body: { setting: "a bright studio room" } },
          { key: "k2", domain: "style", body: { palette: "warm amber" } },
        ],
      },
    },
    {
      artifactId: "deliverables",
      type: "deliverables",
      content: {
        schemaVersion: 1,
        outputs: {
          "film/picture": { kind: "picture", aspect: "16:9", resolution, fps: 24 },
          "film/mix": { kind: "sound", mixTarget: "-16 LUFS stereo" },
        },
      },
    },
    {
      artifactId: "references",
      type: "references",
      content: {
        schemaVersion: 1,
        seriesId: "f3-series",
        entries: [
          {
            id: "src-1",
            claim: "A studio room is bright.",
            classification: "jason_published",
            location: "fixture",
            revisionOrDigest: "fixture-1",
            supportingPassage: "Fixture passage.",
            sourceAccess: "reported",
            useLimit: "Fixture only.",
          },
        ],
      },
    },
    {
      artifactId: "beats",
      type: "beats",
      content: {
        schemaVersion: 1,
        beats: [
          { id: "b1", order: 1, purpose: "Open in the room." },
          { id: "b2", order: 2, purpose: "Hold on the room." },
          { id: "b3", order: 3, purpose: "The light moves." },
          { id: "b4", order: 4, purpose: "Close on the room." },
        ],
      },
    },
    {
      artifactId: "script",
      type: "script",
      content: {
        schemaVersion: 1,
        scenes: [
          { id: "s1", heading: "Scene one", argumentPurpose: "Set the room.", beatIds: ["b1", "b2"] },
          { id: "s2", heading: "Scene two", argumentPurpose: "Move the light.", beatIds: ["b3", "b4"] },
        ],
        lines: [{ id: "l1", beatId: "b1", text: "The room is bright." }],
      },
    },
    {
      artifactId: "voice-direction",
      type: "voice-direction",
      content: { schemaVersion: 1, lines: [{ lineId: "l1", speakerId: "narrator", delivery: "Calm." }] },
    },
    {
      artifactId: "claims",
      type: "claims",
      content: { schemaVersion: 1, claims: [{ id: "c1", lineIds: ["l1"], assertion: "The room is bright.", sourceIds: ["src-1"] }] },
    },
    {
      artifactId: "direction-book",
      type: "direction-book",
      content: {
        schemaVersion: 1,
        look: "Warm and bright.",
        cameraLanguage: ["static", "push_in"],
        shotTypes: ["wide_shot", "medium_shot"],
        rules: ["Hold the room for one beat."],
        shotDefaults: ["Lens 35 mm."],
      },
    },
    { artifactId: "shot-contract/SH01", type: "shot-contract", content: { ...shots.SH01, permittedSubstitutions: substitutions.SH01 ?? [] } },
    { artifactId: "shot-contract/SH02", type: "shot-contract", content: { ...shots.SH02, permittedSubstitutions: substitutions.SH02 ?? [] } },
    { artifactId: "shot-contract/SH03", type: "shot-contract", content: { ...shots.SH03, permittedSubstitutions: substitutions.SH03 ?? [] } },
    { artifactId: "shot-contract/SH04", type: "shot-contract", content: { ...shots.SH04, permittedSubstitutions: substitutions.SH04 ?? [] } },
  ];
}

/** The F3 compile documents: each authored document with its revision 1 and digest computed from its content. */
export function f3Documents(options: { readonly takeFrames?: number; readonly generatedTakeFrames?: number; readonly resolution?: F3Resolution } = {}): StudioCompileDocument[] {
  if (options.takeFrames !== undefined && options.generatedTakeFrames !== undefined) throw new Error("takeFrames and generatedTakeFrames are mutually exclusive");
  return f3Authored(checkedTakeFrames(options.takeFrames), options.resolution ?? F3_RESOLUTION, checkedTakeFrames(options.generatedTakeFrames)).map((doc) => ({ artifactId: doc.artifactId, type: doc.type, revision: 1, digest: studioDigest(doc.content), content: doc.content }));
}

/** The series-state F3 writes: F1's committed series-state, unchanged. It is not a compile input. */
export function f3SeriesState(): StudioArtifactSnapshot {
  const series = f1Artifacts().find((artifact) => artifact.type === "series-state");
  if (series === undefined) throw new Error("F1 carries no series-state");
  return series;
}

/** A media digest. No bytes exist: the digest is the one seedF3 records and the binding verifies against its grant. */
export function f3MediaDigest(artifactId: string): string {
  return studioDigest({ f3Media: artifactId });
}

/** The gate policy records of F3. Digests are derived from each record's key, so no two gates share a rubric or config. */
function f3GateRecords(review: "agent" | "human" = "agent", editorial = false): Record<string, unknown>[] {
  const gate = (station: string, unitKind: string, name: string, overrides: Record<string, unknown>) => ({
    station,
    unitKind,
    gate: name,
    rubricDigest: studioDigest({ f3: "rubric", station, unitKind, gate: name }),
    configDigest: studioDigest({ f3: "config", station, unitKind, gate: name }),
    instruments: [],
    ...overrides,
  });
  return completeGateRecords([
    gate("intent", "intent", "greenlight", { authorities: ["instrument", "human"], minimumHumanApprovals: 1, humanStage: "board", instruments: [{ id: "plan_checks", marking: "required" }] }),
    gate("intent", "intent", "screening", { authorities: ["instrument", "human"], minimumHumanApprovals: 1, humanStage: "screening", instruments: [{ id: "screening_checks", marking: "required" }] }),
    gate("produce", "shot", "still", { authorities: ["instrument", "human"], minimumHumanApprovals: 1, humanStage: "still", instruments: [{ id: "still_checks", marking: "required" }] }),
    gate("produce", "shot", "technical", { authorities: ["instrument"], instruments: [{ id: "technical_checks", marking: "required" }] }),
    gate("produce", "shot", "review", review === "human"
      ? { authorities: ["human"], minimumHumanApprovals: 1, humanStage: "take", instruments: [] }
      : { authorities: ["agent"], minimumHumanApprovals: 1, humanStage: "escalation", instruments: [{ id: "review_checks", marking: "required" }] }),
    gate("produce", "audio", "technical", { authorities: ["instrument"], instruments: [{ id: "audio_checks", marking: "required" }] }),
    gate("produce", "audio", "review", { authorities: ["agent"], instruments: [{ id: "audio_review_checks", marking: "required" }] }),
    gate("produce", "passage", "technical", { authorities: ["instrument"], instruments: [{ id: "passage_checks", marking: "required" }] }),
    gate("produce", "passage", "review", { authorities: ["agent"], instruments: [{ id: "passage_review_checks", marking: "required" }] }),
    gate("produce", "bridge", "bridge_continuity", { authorities: ["instrument"], instruments: [{ id: "bridge_checks", marking: "required" }] }),
    gate("produce", "bridge", "review", { authorities: ["agent"], instruments: [{ id: "bridge_review_checks", marking: "required" }] }),
    gate("produce", "cut", "cut_lock", { authorities: editorial ? ["instrument", "agent", "human"] : ["instrument", "human"], minimumHumanApprovals: 1, humanStage: "cut", instruments: [{ id: "cut_checks", marking: "required" }] }),
    gate("produce", "cut", "assembly", { authorities: editorial ? ["instrument"] : ["instrument", "agent"], instruments: [{ id: "assembly_checks", marking: "required" }] }),
    gate("deliver", "deliver", "package", { authorities: ["instrument", "human"], minimumHumanApprovals: 1, humanStage: "package", instruments: [{ id: "package_checks", marking: "required" }] }),
  ]);
}

function buildPolicy(nonCommercial: boolean, owner: Principal = OWNER, review: "agent" | "human" = "agent", address = { accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID }, editorial = false): StudioPolicySnapshot {
  const raw = {
    schemaVersion: 1,
    productionId: address.productionId,
    version: 1,
    createdAt: CREATED_AT,
    createdBy: SYSTEM,
    memberships: [
      { schemaVersion: 1, scope: "account", scopeId: address.accountId, principal: owner, role: "owner", grantedBy: SYSTEM, grantedAt: CREATED_AT },
      { schemaVersion: 1, scope: "production", scopeId: address.productionId, principal: { kind: "person", accountId: "f3-approver-1" }, role: "approver", grantedBy: SYSTEM, grantedAt: CREATED_AT },
      { schemaVersion: 1, scope: "production", scopeId: address.productionId, principal: { kind: "person", accountId: "f3-approver-2" }, role: "approver", grantedBy: SYSTEM, grantedAt: CREATED_AT },
      { schemaVersion: 1, scope: "production", scopeId: address.productionId, principal: { kind: "person", accountId: "f3-screener" }, role: "screener", grantedBy: SYSTEM, grantedAt: CREATED_AT },
    ],
    gates: f3GateRecords(review, editorial),
    minimumScreeners: 1,
    reviewMode: "hosted-model",
    stillAttemptBudget: 4,
    qualitySampleMinimum: 10,
    maxEvaluationsPerArtifact: 2,
    animaticSound: {
      music: { model: "suno/chirp-v6", style: "continuous chamber score", negativeTags: "vocals", cueBreaks: [], requestPaddingSeconds: 6, crossfadeFrames: 30, maxAttemptsPerCue: 3 },
      effects: [],
      ambientBeds: [],
    },
    ...(nonCommercial ? { nonCommercial: true } : {}),
  };
  const parsed = validateStudioPolicySnapshot(raw);
  if (!parsed.valid) throw new Error(`F3 policy does not validate: ${JSON.stringify(parsed.failures)}`);
  return parsed.value;
}

/** F3's policy under the owner's non-commercial mark (L38). */
export function f3Policy(owner: Principal = OWNER, review: "agent" | "human" = "agent"): StudioPolicySnapshot {
  return buildPolicy(true, owner, review);
}

/** F3's policy without the mark: the same records, commercial use allowed. */
export function f3CommercialPolicy(): StudioPolicySnapshot {
  return buildPolicy(false);
}

/** The gate release value of F3: every non-human graph instrument, with its implementation and control digests. */
export function f3Release(): StudioGateRelease {
  return confirmedProduceRelease(gateReleaseFor(F3_PRODUCTION_ID)).release;
}

/** The judging instruments of one gate of one unit kind, from the graph, optionally those that judge one control medium. */
function judgingInstruments(unitKind: string, gate: string, medium?: ControlMedium): string[] {
  return STUDIO_DEPENDENCY_GRAPH().evidence
    .filter((node) => {
      const media: readonly string[] = node.media;
      return node.unitKind === unitKind && node.gate === gate && node.authority !== "human" && (medium === undefined || media.includes(medium));
    })
    .map((node) => node.instrument);
}

/**
 * The arming gaps of a release: each still instrument with no `image` control, and each cut_lock instrument with no
 * `document` control, as "instrument/medium". An empty list means both gates are armed (L31).
 */
export function f3ArmingGaps(release: StudioGateRelease): string[] {
  const gaps: string[] = [];
  for (const instrument of judgingInstruments("shot", "still", "image")) {
    if (typeof release.instruments[instrument]?.controls.image !== "string") gaps.push(`${instrument}/image`);
  }
  for (const instrument of judgingInstruments("cut", "cut_lock", "document")) {
    if (typeof release.instruments[instrument]?.controls.document !== "string") gaps.push(`${instrument}/document`);
  }
  return gaps;
}

/** F3's release with the still gate's `image` controls removed. The still gate is then unarmed (L31). */
export function f3UnarmedStillRelease(): StudioGateRelease {
  const release = f3Release();
  for (const instrument of judgingInstruments("shot", "still", "image")) {
    const entry = release.instruments[instrument];
    if (entry !== undefined) delete entry.controls.image;
  }
  return release;
}

/**
 * A catalog for the `licence_unknown` hold: the real shot-video candidates that have a start frame and image-to-video,
 * each with its licence unknown. Its revision is recomputed the way the loader does, so the value has the loader's shape.
 */
export function f3UnknownLicenceCatalog(): ProviderCatalog {
  const candidates = loadProviderCatalog()
    .forClass("shot-video")
    .filter((entry) => knownValue(entry.capabilities.startFrame) === true && knownValue(entry.capabilities.imageToVideo) === true);
  if (candidates.length === 0) throw new Error("the real catalog has no shot-video candidate with a start frame and image-to-video");
  const entries: CatalogEntry[] = candidates
    .map((entry) => {
      const unknown = { ...entry, licence: { commercialUse: { unknown: true as const } } };
      const { revision: _revision, ...withoutRevision } = unknown;
      return { ...withoutRevision, revision: hostedContentDigest(withoutRevision) } as CatalogEntry;
    })
    .sort((a, b) => (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
  const revision = hostedContentDigest({ schemaVersion: 1, entries: entries.map((entry) => ({ provider: entry.provider, model: entry.model, revision: entry.revision })) });
  return {
    revision,
    entries,
    entry: (provider, model) => entries.find((entry) => entry.provider === provider && entry.model === model),
    forClass: (operationClass) => entries.filter((entry) => entry.operationClasses.includes(operationClass)),
  };
}

/** Production-scoped timeline for F3: SH01 composite, then the accepted take of each generated shot, joined by cuts. */
export function f3Timeline(accepted: Readonly<Record<string, ArtifactRef>>, takeFrames = 48): Json {
  const take = (shotId: string) => {
    const ref = accepted[shotId];
    if (ref === undefined) throw new Error(`f3Timeline needs the accepted take of ${shotId}`);
    return { kind: "take", shotId, take: { artifactId: ref.artifactId, revision: ref.revision, digest: ref.digest }, inFrame: 0, outFrame: takeFrames };
  };
  const order = ["SH01", ...F3_GENERATED_SHOT_IDS];
  const items: Json[] = [
    { kind: "composite", shotId: "SH01", digest: studioDigest({ f3Composite: "SH01", frames: 48 }), durationInFrames: 48 },
    ...F3_GENERATED_SHOT_IDS.map(take),
  ];
  const transitions: Json[] = order.flatMap((from, index) => {
    const to = order[index + 1];
    return to === undefined ? [] : [{ from, to, method: "cut", frames: 0, audioRelation: "none" }];
  });
  return { schemaVersion: 1, fps: 24, items, transitions };
}

/** F3's sound edit: the narrator line on SH01, a score and a room bed under the composite. */
export function f3SoundEdit(takeFrames = 48): Json {
  const ref = (artifactId: string) => ({ artifactId, revision: 1, digest: f3MediaDigest(artifactId) });
  return {
    schemaVersion: 2,
    placements: {
      "VC-F3-l1": { kind: "voice", artifact: ref("voice-take/l1/1"), anchor: { shotId: "SH01", offsetFrames: 10 }, sourceInFrame: 0, durationInFrames: 48, volume: 1, duckTo: 0.25, fadeInFrames: 0, fadeOutFrames: 0 },
      "SC-F3-1": { kind: "score", artifact: ref("score-take/1"), anchor: { shotId: "SH01", offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: 48 + 3 * takeFrames, volume: 0.4, fadeInFrames: 0, fadeOutFrames: 0 },
      "BD-F3-1": { kind: "bed", artifact: ref("sound/bed-room/1"), anchor: { shotId: "SH01", offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: 48 + 3 * takeFrames, volume: 0.2, fadeInFrames: 0, fadeOutFrames: 0, loop: true },
    },
    intentionalSilences: [],
    duckRampFrames: 1,
  };
}

/** The class routing records of the real catalog, as a commission writes them (phase E, L13). */
function f3ClassRouting(productionId = F3_PRODUCTION_ID) {
  const catalog = loadProviderCatalog();
  return defaultClassRoutingRecords({ productionId, catalog: (operationClass) => catalog.forClass(operationClass) }).records;
}

export type F3Seeded = {
  readonly address: { readonly accountId: string; readonly productionId: string };
  readonly release: StudioGateRelease;
  readonly shotIds: readonly string[];
  readonly cueIds: readonly string[];
  /** The media artifact ids seedF3 wrote, in write order. */
  readonly mediaIds: readonly string[];
  readonly stationIds: readonly string[];
};

/** Writes a value at a path unless it is there with the same canonical content; a different value is refused. */
async function ensureDocument(db: StateDatabase, path: string, value: Json): Promise<void> {
  await db.transaction(async (tx) => {
    const stored = await tx.get<Json>(path);
    if (stored === null) {
      tx.create(path, value);
      return;
    }
    if (canonicalStateJson(stored) !== canonicalStateJson(value)) throw new Error(`${path} holds a different value`);
  });
}

/** Writes one document revision unless the artifact is current with the same digest. */
async function ensureDocumentRevision(db: StateDatabase, address: F3Seeded["address"], doc: Doc, clock: () => number): Promise<void> {
  const digest = studioDigest(doc.content);
  const current = await readStudioArtifact(db, { ...address, artifactId: doc.artifactId });
  if (current !== null) {
    if (current.pointer.digest !== digest) throw new Error(`${doc.artifactId} holds a different revision`);
    return;
  }
  await writeStudioArtifact(
    db,
    { lineage: { from: "human_input" }, ...address, artifactId: doc.artifactId, type: doc.type, baseRevision: null, content: doc.content, author: OWNER, origin: "human_edit", summary: `F3 ${doc.artifactId}` },
    { clock },
  );
}

/** Records the owned-artifact record and this production's grant of one media digest, unless they are already there. */
async function ensureOwnedMedia(db: StateDatabase, address: F3Seeded["address"], digest: string, mediaType: string, clock: () => number): Promise<void> {
  await db.transaction(async (tx) => {
    const owned = await tx.get<OwnedArtifact>(hostedArtifactPath(address.accountId, digest));
    const grant = await tx.get<{ digest: string; productionId: string }>(hostedArtifactProductionGrantPath(address.accountId, digest, address.productionId));
    if (owned === null) tx.create(hostedArtifactPath(address.accountId, digest), { digest, mediaType, bytes: 4096, verifiedAtMs: clock() } satisfies OwnedArtifact);
    if (grant === null) tx.create(hostedArtifactProductionGrantPath(address.accountId, digest, address.productionId), { digest, productionId: address.productionId });
  });
}

type MediaSpec = {
  readonly artifactId: string;
  readonly type: StudioArtifactWrite["type"];
  readonly mediaType: string;
  readonly origin: "generation" | "transform";
  readonly generator?: { readonly provider: string; readonly model: string };
  readonly inputs?: readonly ArtifactRef[];
  readonly summary: string;
};

/**
 * Writes one media revision. A generation records its operation, generator and input digest; a transform records its
 * inputs and input digest. The input digest is derived from the current bindings, never supplied.
 */
async function ensureMedia(db: StateDatabase, seeded: { readonly address: F3Seeded["address"]; readonly release: StudioGateRelease; readonly clock: () => number; readonly mediaDigest?: (artifactId: string) => Promise<string | null> }, media: MediaSpec): Promise<void> {
  const { address, release, clock } = seeded;
  const digest = (await seeded.mediaDigest?.(media.artifactId)) ?? f3MediaDigest(media.artifactId);
  const current = await readStudioArtifact(db, { ...address, artifactId: media.artifactId });
  if (current !== null) {
    if (current.pointer.digest !== digest) throw new Error(`${media.artifactId} holds a different revision`);
    return;
  }
  const state = await loadStudioBindingState(db, address, release);
  const inputs = studioArtifactInputDigest(state, media.artifactId);
  if (!inputs.ok) throw new Error(`${media.artifactId} has no input digest: ${inputs.reasons.join("; ")}`);
  await ensureOwnedMedia(db, address, digest, media.mediaType, clock);
  const common = {
    ...address,
    artifactId: media.artifactId,
    type: media.type,
    baseRevision: null,
    content: null,
    digest,
    summary: media.summary,
    inputDigest: inputs.digest,
  };
  if (media.origin === "generation") {
    if (media.generator === undefined) throw new Error(`${media.artifactId} is a generation with no generator`);
    await writeStudioArtifact(
      db,
      {
        lineage: { from: "no_recording_content" },
        ...common,
        author: { kind: "system", component: "studio.render" },
        origin: "generation",
        operationId: `operation-${studioDigest({ f3Operation: media.artifactId }).slice(7)}`,
        generator: {
          provider: media.generator.provider,
          model: media.generator.model,
          parametersDigest: studioDigest({ f3Parameters: media.artifactId }),
          promptDigest: studioDigest({ f3Prompt: media.artifactId }),
          catalogRevision: loadProviderCatalog().revision,
        },
      },
      { clock },
    );
    return;
  }
  await writeStudioArtifact(db, { lineage: media.inputs?.length ? { from: "sources", refs: media.inputs } : { from: "no_recording_content" }, ...common, author: { kind: "system", component: "studio.compose" }, origin: "transform", inputs: [...(media.inputs ?? [])] }, { clock });
}

/**
 * Seeds fixture F3 into a database: commission with the real catalog's class routing, the documents, the series state,
 * the plan, the intent start, the budgets, the caps, the credential metadata and the media with their grants. Every
 * write is replay-safe: a second call on the same database writes nothing and leaves every document unchanged.
 * A take fixture passes `takeFrames` to set SH02's length (decision L58); without it SH02 keeps F3's 48 frames.
 * `ownerAccountId` selects a different fixture owner, for example the account behind a local browser session.
 * `generatedMeasures` declares what the three generated shots are measured against (`measures` of their contracts: the medium that picks a take's control set, and the text and track declarations); without it they declare none.
 */
export async function seedF3(db: StateDatabase, options: { readonly clock: () => number; readonly skipAccountSetup?: boolean; readonly takeFrames?: number; readonly generatedTakeFrames?: number; readonly resolution?: F3Resolution; readonly ownerAccountId?: string; readonly reviewRoute?: "agent" | "human"; readonly editorialPolicy?: boolean; readonly unarmedInstruments?: readonly string[]; readonly unarmed?: readonly string[]; readonly substitutions?: F3Substitutions; readonly generatedMeasures?: Json; readonly custom?: { readonly address: F3Seeded["address"]; readonly documents: readonly Doc[]; readonly shotIds: readonly string[]; readonly cueIds: readonly string[]; readonly soundId?: string; readonly mediaDigest: (artifactId: string) => Promise<string | null> } }): Promise<F3Seeded> {
  const { clock } = options;
  const owner: Principal = options.ownerAccountId === undefined ? OWNER : { kind: "person", accountId: options.ownerAccountId };
  if (options.takeFrames !== undefined && options.generatedTakeFrames !== undefined) throw new Error("takeFrames and generatedTakeFrames are mutually exclusive");
  const takeFrames = checkedTakeFrames(options.takeFrames);
  const generatedTakeFrames = checkedTakeFrames(options.generatedTakeFrames);
  const address = options.custom?.address ?? { accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID };
  const shotIds = options.custom?.shotIds ?? F3_SHOT_IDS;
  const cueIds = options.custom?.cueIds ?? F3_CUE_IDS;
  const soundId = options.custom?.soundId ?? "sound/bed-room/1";
  const editorialChecks = STUDIO_DEPENDENCY_GRAPH().evidence.filter((node) => node.unitKind === "cut" && node.authority === "instrument" && node.decides === "required").map((node) => node.instrument);
  // `unarmed` (below) names further required instruments left without a confirmation: each decides on its committed controls alone (D3(c)), so a test can make its failing answer a deciding one.
  const unarmedRequired = [...PRE_D3C_RELEASED_DOCUMENT_CHECKS, "passage-join-instruments", ...(options.editorialPolicy ? editorialChecks : []), ...(options.unarmedInstruments ?? [])];
  const fixture = confirmedProduceRelease(gateReleaseFor(address.productionId), options.editorialPolicy || options.unarmedInstruments !== undefined
    ? { armRequiredExcept: unarmedRequired } : {});
  const release = fixture.release;
  for (const instrument of options.unarmed ?? []) {
    const entry = release.instruments[instrument];
    if (entry === undefined) throw new Error(`F3 has no instrument ${instrument} to leave unarmed`);
    const { armed: _armed, ...rest } = entry;
    release.instruments[instrument] = rest;
  }
  for (const call of fixture.calls) await ensureDocument(db, call.path, call.value);

  await commissionStudioProduction(db, { ...address, budgetLimitMicros: SAMPLE_BUDGETS.production, policy: buildPolicy(true, owner, options.reviewRoute ?? "agent", address, options.editorialPolicy), classRouting: f3ClassRouting(address.productionId) }, { clock });
  const series = f3SeriesState();
  if (series.content === null || typeof series.content !== "object" || Array.isArray(series.content) || series.content.scope !== "episode" || typeof series.content.seriesId !== "string") throw new Error("F3 series-state is not an episode");
  const seriesId = options.custom === undefined ? series.content.seriesId : `f3-${address.productionId}`;
  const seriesContent = options.custom === undefined ? series.content : { ...series.content, seriesId };
  await placeStudioProduction(db, address, owner, { client: { projectId: "own" }, part: { projectId: seriesId } }, null, { clock, seedSeries: { seriesId, title: options.custom === undefined ? "Harbor at dawn" : `Editorial fixture ${address.productionId}`, plannedEpisodes: 10 } });

  if (!options.skipAccountSetup) {
    const budgets = new BudgetRepository(db, address.accountId);
    if ((await budgets.getStationBudget(address.productionId, SOURCE_STATION)) === null) await budgets.createStationBudget(address.productionId, SOURCE_STATION, SAMPLE_BUDGETS.sources);
    if ((await budgets.getStationBudget(address.productionId, TAKE_STATION)) === null) await budgets.createStationBudget(address.productionId, TAKE_STATION, SAMPLE_BUDGETS.takes);

    await ensureDocument(db, operationClassSettingsPath(address.accountId), { schemaVersion: 1, revision: 1, classes: Object.fromEntries(Object.entries(OPERATION_CAPS).map(([key, cap]) => [key, { maxOperationMicroUsd: cap }])) });
    for (const provider of CREDENTIAL_PROVIDERS) {
      await ensureDocument(db, `providerCredentials/${hostedCredentialDocumentId(address.accountId, provider)}`, { schema: 1, state: "active", revision: 1 });
    }
  }

  for (const doc of options.custom?.documents ?? f3Authored(takeFrames, options.resolution ?? F3_RESOLUTION, generatedTakeFrames, options.substitutions, options.generatedMeasures)) await ensureDocumentRevision(db, address, doc, clock);
  await ensureDocumentRevision(db, address, { artifactId: "series-state", type: "series-state", content: seriesContent }, clock);

  const compiled = await recompileStudioPlan(db, address, { clock });
  if (compiled.failures.length > 0) throw new Error(`F3 does not compile: ${JSON.stringify(compiled.failures)}`);

  if ((await readStudioHead(db, address)) === null) await startStudioIntent(db, address, { clock });

  const seeded = { address, release, clock, ...(options.custom === undefined ? {} : { mediaDigest: options.custom.mediaDigest }) };
  const studies = shotIds.map((shotId) => `board-study/${shotId}`);
  for (const artifactId of studies) {
    await ensureMedia(db, seeded, { artifactId, type: "board-study", mediaType: "image/png", origin: "generation", generator: { provider: "fal", model: "fal-ai/flux/dev" }, summary: `Board study for ${artifactId}` });
  }
  // The real board composer records its index and exact study refs. Reviews are still opened and decided by each test's driver.
  const boardRuntime = {
    db, release, clock, leaseMs: 60_000,
    media: { store: {
      async put(_owner: unknown, bytes: Uint8Array, mediaType: string, guard?: (tx: StateTransaction) => Promise<unknown>) {
        if (guard !== undefined) await db.transaction(async (tx) => { await guard(tx); });
        const digest = studioDigest(JSON.parse(new TextDecoder().decode(bytes)));
        await ensureOwnedMedia(db, address, digest, mediaType, clock);
        return { digest, bytes: bytes.byteLength, mediaType, durationSeconds: null };
      },
    } },
  } as unknown as StudioRuntime;
  if (await deriveStudioBoard(boardRuntime, address, null) === null) throw new Error("F3 board could not be derived");

  const bound = await loadStudioBindingState(db, address, release);
  const plan = bound.artifacts.get("production-plan");
  const voice = bound.artifacts.get("voice-direction");
  if (plan === undefined || voice === undefined) throw new Error("F3 has no plan or voice direction to derive the animatic from");
  await ensureMedia(db, seeded, {
    artifactId: "animatic",
    type: "animatic",
    mediaType: "video/mp4",
    origin: "transform",
    inputs: [
      { artifactId: plan.artifactId, revision: plan.revision, digest: plan.digest },
      { artifactId: voice.artifactId, revision: voice.revision, digest: voice.digest },
    ],
    summary: "Animatic from the plan and the voice direction",
  });
  for (const cueId of cueIds) await ensureMedia(db, seeded, { artifactId: `voice-take/${cueId}/1`, type: "voice-take", mediaType: "audio/wav", origin: "generation", generator: { provider: "elevenlabs", model: "eleven_multilingual_v2" }, summary: `Narration take for cue ${cueId}` });
  await ensureMedia(db, seeded, { artifactId: "score-take/1", type: "score-take", mediaType: "audio/wav", origin: "generation", generator: { provider: "suno", model: "suno/chirp-v6" }, summary: "Score take" });
  await ensureMedia(db, seeded, { artifactId: soundId, type: "sound", mediaType: "audio/wav", origin: "generation", generator: { provider: "elevenlabs", model: "sound-effects" }, summary: "Room bed" });

  return {
    address,
    release,
    shotIds,
    cueIds,
    mediaIds: [...studies, "board", "animatic", ...cueIds.map((cueId) => `voice-take/${cueId}/1`), "score-take/1", soundId],
    stationIds: options.skipAccountSetup ? [] : [SOURCE_STATION, TAKE_STATION],
  };
}

/** The production document as stored, for tests that read the production state. */
export async function readF3Production(db: StateDatabase): Promise<Production | null> {
  return db.get<Production>(hostedProductionPath(F3_ACCOUNT_ID, F3_PRODUCTION_ID));
}

/** The constants the seed writes, for tests that check what it stored. */
export const F3_SEED_CONSTANTS = { SAMPLE_BUDGETS, OPERATION_CAPS, CREDENTIAL_PROVIDERS, SOURCE_STATION, TAKE_STATION } as const;

/**
 * A database that runs the hook after the final transaction has read and validated its inputs, but before it writes.
 * The first authoritative mutation aborts that attempt; the hook uses the inner store, then the transaction retries.
 * Read-only fences and immutable state-value publications do not trigger the hook.
 */
export function interposed(inner: StateDatabase): { readonly db: StateDatabase; arm(hook: () => Promise<void>): void } {
  let pending: (() => Promise<void>) | null = null;
  const pause = new Error("pause before the authoritative transaction writes");
  const db: StateDatabase = {
    get: (path) => inner.get(path),
    listActions: (accountKey, productionId) => inner.listActions(accountKey, productionId),
    transaction: async <T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> => {
      if (pending === null) return inner.transaction(body);
      const beforeMutation = (path: string): void => {
        if (!path.includes("/stateValues/")) throw pause;
      };
      try {
        return await inner.transaction((tx) => body({
          get: <V>(path: string) => tx.get<V>(path),
          create: (path, value) => { beforeMutation(path); tx.create(path, value); },
          set: (path, value) => { beforeMutation(path); tx.set(path, value); },
          delete: (path) => { beforeMutation(path); tx.delete(path); },
        }));
      } catch (error) {
        if (error !== pause) throw error;
        const hook = pending;
        pending = null;
        if (hook === null) throw new Error("the interposition hook was cleared");
        await hook();
        return inner.transaction(body);
      }
    },
  };
  return { db, arm: (hook) => { pending = hook; } };
}
