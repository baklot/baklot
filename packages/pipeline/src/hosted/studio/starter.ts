/** Synthetic one-shot starter for local examples and authorized proof. */
import type { ArtifactType, Authority, EngineGate, HumanStage } from "../../../../core/src/studio/common.ts";
import { validateStudioPolicySnapshot, type StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import type { Json, StateDatabase } from "../production-state.ts";
import { readStudioArtifact, StudioArtifactConflict, writeStudioArtifact } from "./artifact-store.ts";
import { studioDigest, studioPolicyPath, type StudioPerson } from "./contract.ts";
import { commissionStudioProduction, type StudioProductionAddress, type StudioProductionOptions } from "./production.ts";
import { readStudioLayerArtifact, SERIES_BIBLE_ID, writeStudioLayerArtifacts } from "./scope-store.ts";
import { defaultClassRoutingRecords } from "../../../../core/src/default-class-routing.ts";
import { loadProviderCatalog } from "../provider-catalog.ts";
import { placeStudioProduction, readStudioPlacement } from "./projects.ts";
import { readStudioWorkFence } from "./resume-hold.ts";
import { STUDIO_PRODUCE_STILL_ATTEMPT_BUDGET, studioProducePolicyGates } from "./production-policy.ts";

const BRIEF: Json = {
 schemaVersion: 1,
 title: "Harbor at dawn",
 purpose: "Introduce a fictional harbor through a single observed moment.",
 subject: "A lantern is lit beside an empty harbor.",
 reason: "The example demonstrates a short visual sequence.",
 decision: "Whether to approve the sample production.",
 scope: "One fictional scene and one shot.",
 form: "episodic",
 story: "factual essay",
 container: "episode",
};

const CONSTRAINTS: Json = {
 schemaVersion: 1,
 timebase: { kind: "picture", aspect: "16:9", resolution: { width: 1920, height: 1080 }, fps: 30, envelope: { minFrames: 381, maxFrames: 381 } },
 prohibitions: [],
 rightsRequirements: [],
};

const CAST: Json = { schemaVersion: 1, members: [] };

const CANON: Json = {
 schemaVersion: 1,
 scope: "series",
 entries: [{ key: "motif:harbor-light", domain: "style", body: { description: "A lantern provides a warm accent against cool morning light." } }],
};

const BEATS: Json = {
 schemaVersion: 1,
 beats: [{ id: "SAMPLE-B01", order: 1, purpose: "Introduce the setting." }],
};

const SCRIPT: Json = {
 schemaVersion: 1,
 scenes: [{ id: "SAMPLE-SC01", heading: "EXT. FICTIONAL HARBOR - DAWN", argumentPurpose: "Introduce the harbor.", beatIds: ["SAMPLE-B01"] }],
 lines: [{ id: "SAMPLE-B01", beatId: "SAMPLE-B01", text: "Morning reaches the harbor." }],
};

const SHOT_CONTRACT: Json = {
 schemaVersion: 1,
 id: "SAMPLE-SH01",
 sceneId: "SAMPLE-SC01",
 ordinal: 1,
 narrativePurpose: "Establish the harbor before the day begins.",
 prompt: "A lantern glows beside a fictional harbor at dawn.",
 targetFrames: 381,
 handleFrames: 0,
 requiredVisible: ["A lantern on a stone ledge.", "Still water beyond the ledge."],
 prohibitions: [{ kind: "generated_imagery", detail: "Generated imagery." }],
 canonKeys: ["motif:harbor-light"],
 requiredDepartments: [],
 waivedDepartments: [],
 permittedSubstitutions: [],
 performance: { source: { kind: "composite" }, characters: { kind: "none" }, audio: { mode: "none" } },
 requirements: { capabilities: [], startFrame: "none" },
 visualStatus: "deterministic diagram",
 renderRationale: "The scene uses simple shapes and a fixed view.",
 audienceInference: "The day is beginning.",
 narration: {
  start: { beatId: "SAMPLE-B01", anchor: "start", offsetMs: 0 },
  end: { beatId: "SAMPLE-B01", anchor: "end", offsetMs: 0 },
 },
 subjectAction: "The lantern brightens.",
 cameraMotion: "Locked wide.",
 sound: "No source sound.",
 referenceRequirements: ["Use a fictional setting."],
 continuity: { withinShot: ["The lantern remains on the ledge."] },
 grammarRequest: { shotType: "insert_shot", beat: "Morning reaches the harbor.", scene: "A fictional harbor at dawn." },
 measures: {
  medium: "cel_animation",
  renderStyle: "flat shapes and a fixed camera",
  forbidText: true,
  clauses: [
   { clause: "A lantern on a stone ledge.", kind: "look", measuredBy: [{ gate: "human" }] },
   { clause: "Still water beyond the ledge.", kind: "look", measuredBy: [{ gate: "human" }] },
  ],
  tracks: [],
 },
};

const ANIMATIC_SOUND: Json = { music: null, effects: [], ambientBeds: [] };

const DELIVERABLES: Json = {
 schemaVersion: 1,
 outputs: { "master/16x9": { kind: "picture", aspect: "16:9", resolution: { width: 1920, height: 1080 }, fps: 30 } },
};

const SERIES_EPISODE: Json = {
 schemaVersion: 1,
 scope: "episode",
 seriesId: "harbor-stories",
 episodeNumber: 1,
 inheritance: { kind: "genesis" },
 adds: ["el:lantern"],
 description: "A lantern lights the harbor.",
};

const SERIES_BIBLE: Json = {
 schemaVersion: 1,
 scope: "series",
 seriesId: "harbor-stories",
 elements: [
  { key: "el:harbor", role: "fixed", description: "A fictional harbor at dawn." },
  { key: "el:lantern", role: "progression", description: "A lantern lights the stone ledge." },
 ],
};

export type StudioStarterDocument = { readonly artifactId: string; readonly type: ArtifactType; readonly content: Json };

/** The starter's identifiers and its documents, revision 1 each. Every document is human_edit by the creating person. */
export const STUDIO_STARTER: {
 readonly title: string;
 readonly shotId: string;
 readonly sceneId: string;
 readonly beatId: string;
 readonly summary: string;
 readonly documents: readonly StudioStarterDocument[];
 readonly series: { readonly seriesId: string; readonly title: string; readonly plannedEpisodes: number; readonly bible: Json; readonly canon: Json };
} = {
 title: "Harbor stories, episode 1",
 shotId: "SAMPLE-SH01",
 sceneId: "SAMPLE-SC01",
 beatId: "SAMPLE-B01",
 summary: "Synthetic harbor starter",
 documents: [
  { artifactId: "brief", type: "brief", content: BRIEF },
  { artifactId: "constraints", type: "constraints", content: CONSTRAINTS },
  { artifactId: "cast", type: "cast", content: CAST },
  { artifactId: "canon", type: "canon", content: { schemaVersion: 1, scope: "production", entries: [] } },
  { artifactId: "beats", type: "beats", content: BEATS },
  { artifactId: "script", type: "script", content: SCRIPT },
  { artifactId: "shot-contract/SAMPLE-SH01", type: "shot-contract", content: SHOT_CONTRACT },
  { artifactId: "deliverables", type: "deliverables", content: DELIVERABLES },
  { artifactId: "series-state", type: "series-state", content: SERIES_EPISODE },
 ],
 series: { seriesId: "harbor-stories", title: "Harbor stories", plannedEpisodes: 1, bible: SERIES_BIBLE, canon: CANON },
};

/** The gate records of the starter (L46). Every record is an intent gate and carries no instrument. */
const STARTER_GATES: readonly { readonly gate: EngineGate; readonly authorities: readonly Authority[]; readonly humanStage?: HumanStage; readonly minimumHumanApprovals?: number }[] = [
 { gate: "plan", authorities: ["instrument", "agent"] },
 { gate: "board", authorities: ["instrument"] },
 { gate: "greenlight", authorities: ["human"], humanStage: "board", minimumHumanApprovals: 1 },
 { gate: "animatic", authorities: ["instrument"] },
 { gate: "screening", authorities: ["instrument", "human"], humanStage: "screening", minimumHumanApprovals: 1 },
];

const STARTER_SYSTEM = { kind: "system", component: "studio-starter" } as const;

function gateRecord(gate: (typeof STARTER_GATES)[number]): Json {
 return {
  station: "intent",
  unitKind: "intent",
  gate: gate.gate,
  authorities: [...gate.authorities],
  ...(gate.minimumHumanApprovals === undefined ? {} : { minimumHumanApprovals: gate.minimumHumanApprovals }),
  ...(gate.humanStage === undefined ? {} : { humanStage: gate.humanStage }),
  instruments: [],
  rubricDigest: studioDigest({ template: "studio-starter-v1", gate: gate.gate, part: "rubric" }),
  configDigest: studioDigest({ template: "studio-starter-v1", gate: gate.gate, part: "config" }),
 };
}

/**
 * The starter's policy, version 1 (L46): one account-scoped owner membership naming the person, whose scopeId is the
 * account id. Validated by its mirror before it is returned.
 */
export function studioStarterPolicy(productionId: string, owner: StudioPerson, createdAt: string): StudioPolicySnapshot {
 const parsed = validateStudioPolicySnapshot({
  schemaVersion: 1,
  productionId,
  version: 1,
  createdAt,
  createdBy: STARTER_SYSTEM,
  memberships: [
   {
    schemaVersion: 1,
    scope: "account",
    scopeId: owner.accountId,
    principal: { kind: "person", accountId: owner.accountId },
    role: "owner",
    grantedBy: STARTER_SYSTEM,
    grantedAt: createdAt,
   },
  ],
  // The produce gates a new picture production starts with (K20): who decides each still, take and review. A starter has no confirmed judge, so a person reviews.
  gates: [...STARTER_GATES.map(gateRecord), ...studioProducePolicyGates({ medium: "picture", confirmed: {} })],
  minimumScreeners: 1,
  reviewMode: "connected-agent",
  stillAttemptBudget: STUDIO_PRODUCE_STILL_ATTEMPT_BUDGET,
  qualitySampleMinimum: 10,
  maxEvaluationsPerArtifact: 2,
  animaticSound: ANIMATIC_SOUND,
 });
 if (!parsed.valid) throw new Error(`the starter policy does not validate: ${JSON.stringify(parsed.failures)}`);
 return parsed.value;
}

function createdAtOf(policy: Json | null): string | undefined {
 if (policy === null || typeof policy !== "object" || Array.isArray(policy)) return undefined;
 const createdAt = policy.createdAt;
 return typeof createdAt === "string" ? createdAt : undefined;
}

/**
 * Commissions the starter with budget limit 0 and routing for every priced class with a catalog member.
 * New starters are placed before their documents are seeded. Existing shared documents are never replaced,
 * and an unplaced legacy canon is left for the migration. A replay does not rewrite current documents.
 * Refuses an owner outside the production's account.
 */
export async function seedStudioStarter(db: StateDatabase, address: StudioProductionAddress, person: StudioPerson, options: StudioProductionOptions = {}): Promise<void> {
 if (person.accountId !== address.accountId) throw new Error("the starter's owner must hold the production's account");
 const fence = await readStudioWorkFence(db, address);
 const clock = options.clock ?? Date.now;
 const { seriesId, title, plannedEpisodes } = STUDIO_STARTER.series;
 const stored = await db.get<Json>(studioPolicyPath(address.accountId, address.productionId, 1));
 const createdAt = createdAtOf(stored) ?? new Date(clock()).toISOString();
 const policy = studioStarterPolicy(address.productionId, person, createdAt);
 const catalog = loadProviderCatalog();
 const routing = defaultClassRoutingRecords({ productionId: address.productionId, catalog: (operationClass) => catalog.forClass(operationClass) });
 await commissionStudioProduction(db, { accountId: address.accountId, productionId: address.productionId, budgetLimitMicros: 0, policy, classRouting: routing.records }, { clock });
 const oldCanon = await readStudioArtifact(db, { ...address, artifactId: "canon" });
 if (oldCanon !== null && oldCanon.content !== null && typeof oldCanon.content === "object" && !Array.isArray(oldCanon.content) && oldCanon.content.scope === "series" && await readStudioPlacement(db, address) === null) return;
 await placeStudioProduction(db, address, person, { client: { projectId: "own" }, part: { projectId: seriesId } }, null, { clock, seedSeries: { seriesId, title, plannedEpisodes } });
 await seedSeriesDocument(db, address, person, SERIES_BIBLE_ID, "series-state", STUDIO_STARTER.series.bible, clock);
 await seedSeriesDocument(db, address, person, "canon", "canon", STUDIO_STARTER.series.canon, clock);
 for (const doc of STUDIO_STARTER.documents) await seedDocument(db, address, person, doc, clock, fence.epoch);
}

/** Seed absent shared documents without replacing another production's existing series material. */
async function seedSeriesDocument(db: StateDatabase, address: StudioProductionAddress, person: StudioPerson, artifactId: string, type: ArtifactType, content: Json, clock: () => number): Promise<void> {
 const { seriesId } = STUDIO_STARTER.series;
 const layer = { kind: "project" as const, projectId: seriesId };
 if (await readStudioLayerArtifact(db, address.accountId, layer, artifactId) !== null) return;
 try {
  await writeStudioLayerArtifacts(db, address.accountId, [{ layer, artifactId, type, baseRevision: null, content: type === "canon" && content !== null && typeof content === "object" && !Array.isArray(content) ? { ...content, scope: "project" } : content, author: person, origin: "human_edit", summary: STUDIO_STARTER.summary, lineage: { from: "seed" } }], { clock });
 } catch (error) {
  if (!(error instanceof StudioArtifactConflict) || await readStudioLayerArtifact(db, address.accountId, layer, artifactId) === null) throw error;
 }
}

async function seedDocument(db: StateDatabase, address: StudioProductionAddress, person: StudioPerson, doc: StudioStarterDocument, clock: () => number, expectedEpoch: string | null): Promise<void> {
 const digest = studioDigest(doc.content);
 const current = await readStudioArtifact(db, { accountId: address.accountId, productionId: address.productionId, artifactId: doc.artifactId });
 if (current !== null) {
  if (doc.artifactId === "canon") return;
  if (current.pointer.digest !== digest) throw new Error(`${doc.artifactId} holds a different revision`);
  return;
 }
 await writeStudioArtifact(
  db,
  {
   accountId: address.accountId,
   productionId: address.productionId,
   artifactId: doc.artifactId,
   type: doc.type,
   baseRevision: null,
   content: doc.content,
   author: person,
   origin: "human_edit",
   summary: STUDIO_STARTER.summary,
   lineage: { from: "seed" },
  },
  { clock, expectedEpoch },
 );
}
