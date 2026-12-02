import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryGcsStorageDriver } from "../../../../core/src/gcs-driver.ts";
import type { ArtifactType } from "../../../../core/src/studio/common.ts";
import type { RightsRecord } from "../../../../core/src/studio/rights.ts";
import { MemoryStateDatabase } from "../../../src/hosted/memory-state.ts";
import { hostedProductionPath, type Json, type Production } from "../../../src/hosted/production-state.ts";
import { publishJsonValue } from "../../../src/hosted/state-values.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../src/hosted/studio/artifact-store.ts";
import { openStudioRecordingsForTest } from "../../../src/hosted/studio/audio/recording-gate.ts";
import { studioCommissionPath } from "../../../src/hosted/studio/commission-store.ts";
import { studioDigest, studioHeadPath, studioProductionScope, type StudioRuntime } from "../../../src/hosted/studio/contract.ts";
import { STUDIO_COMMISSION_FORMAT, STUDIO_HEAD_FORMAT, STUDIO_RUN_FORMAT } from "../../../src/hosted/studio/kind.ts";
import { createStudioMediaStore } from "../../../src/hosted/studio/media-store.ts";
import { recordStudioRights, studioRightsHistoryPath, studioRightsPath } from "../../../src/hosted/studio/rights-ledger.ts";
import { seedStudioStarter, STUDIO_STARTER } from "../../../src/hosted/studio/starter.ts";
import { runtimeWithFixedReadiness } from "./readiness-port.ts";

export const AUDIO_NOW = Date.UTC(2026, 10, 16, 12);
export const AUDIO_CLOCK = () => AUDIO_NOW;
export const AUDIO_BYTES = Buffer.from("synthetic recording bytes");
export const AUDIO_HEX = createHash("sha256").update(AUDIO_BYTES).digest("hex");
export const AUDIO_ID = "interview";

export async function audioRecordingFixture(options: { readonly accountId?: string; readonly productionId?: string; readonly db?: MemoryStateDatabase; readonly twoSpeakers?: boolean; readonly locked?: boolean; readonly picture?: boolean; readonly recordingId?: string; readonly recordings?: "closed" } = {}) {
 const db = options.db ?? new MemoryStateDatabase();
 // A deployed studio is closed; every fixture that adds a take opens recording itself, as a test and the local stack do.
 if (options.recordings !== "closed") openStudioRecordingsForTest(db);
 const accountId = options.accountId ?? "audio_owner";
 const address = { accountId, productionId: options.productionId ?? "audio_production" };
 const person = { kind: "person" as const, accountId };
 await seedStudioStarter(db, address, person, { clock: AUDIO_CLOCK });
 const write = async (artifactId: string, type: ArtifactType, content: Json) => {
  const before = await readStudioArtifact(db, { ...address, artifactId });
  await writeStudioArtifact(db, { ...address, artifactId, type, baseRevision: before?.pointer.revision ?? null, content, author: person, origin: "human_edit", summary: "Audio recording fixture", lineage: { from: "human_input" } }, { clock: AUDIO_CLOCK });
 };
 await write("constraints", "constraints", { schemaVersion: 1, timebase: { kind: "audio", sampleRate: 48000, envelope: { minSamples: 1, maxSamples: 4800000 } }, prohibitions: [], rightsRequirements: [] });
 await write("cast", "cast", { schemaVersion: 1, members: [
  { role: "narrator", id: "narrator", name: "Narrator", voiceId: "voice-1" },
  { role: "known_person", id: "guest-a", name: "Ana Ruiz", personId: "person-a", rightsRequired: { likeness: false, voice: true } },
  ...(options.twoSpeakers ? [{ role: "known_person", id: "guest-b", name: "Ben Reed", personId: "person-b", rightsRequired: { likeness: false, voice: true } }] : []),
 ] });
 await write("deliverables", "deliverables", { schemaVersion: 1, outputs: { "master/audio": { kind: "sound", mixTarget: "podcast" } } });
 await write("voice-direction", "voice-direction", { schemaVersion: 1, lines: [{ lineId: STUDIO_STARTER.beatId, speakerId: "guest-a" }] });
 await write("recording-plan", "recording-plan", { schemaVersion: 1, recordings: [{ id: options.recordingId ?? AUDIO_ID, order: 1, segmentId: STUDIO_STARTER.sceneId, where: "Studio", speakerIds: options.twoSpeakers ? ["guest-a", "guest-b"] : ["guest-a"], lineIds: [STUDIO_STARTER.beatId], targetSeconds: 30 }] });
 const commission = { format: STUDIO_COMMISSION_FORMAT, commission: { schemaVersion: 1, productionId: address.productionId, title: "A recorded conversation", form: options.picture ? "film" : "podcast", medium: options.picture ? "picture" : "audio", story: "factual essay", container: options.picture ? "standalone" : "episode", ask: "Record a conversation.", createdAt: new Date(AUDIO_NOW).toISOString(), createdBy: person } };
 const run = { format: STUDIO_RUN_FORMAT, run: { stations: [{ slug: "intent", status: options.locked === false ? "active" : "locked" }] }, evidence: [] } as unknown as Json;
 const runRef = await publishJsonValue(db, studioProductionScope(accountId, address.productionId), "studio-run", run);
 const production = await db.get<Production>(hostedProductionPath(accountId, address.productionId));
 if (!production || !production.state || typeof production.state !== "object" || Array.isArray(production.state)) throw new Error("fixture production missing");
 await db.transaction(async (tx) => {
  tx.set(studioCommissionPath(address), commission);
  tx.set(hostedProductionPath(accountId, address.productionId), { ...production, state: { ...production.state as Record<string, Json>, engine: { planRevision: 1, planDigest: studioDigest("audio-plan") } } });
  tx.set(studioHeadPath(accountId, address.productionId), { format: STUDIO_HEAD_FORMAT, accountId, productionId: address.productionId, productionRevision: production.revision, planRevision: 1, planDigest: studioDigest("audio-plan"), runRef, held: null, sequence: 1, tailDigest: studioDigest("head") });
 });
 const dir = await mkdtemp(join(tmpdir(), "studio-audio-recording-test-"));
 const driver = new MemoryGcsStorageDriver();
 const bucket = "audio-recording-fixture";
 const store = createStudioMediaStore({ db, bucket, driver, cacheDir: dir, probe: async () => ({ durationSeconds: 2 }), clock: AUDIO_CLOCK, maxClockSkewMs: 1000 });
 const media = { store, tool: null, jobs: { async start() { return false; } }, async notify() {} };
 const rt: StudioRuntime = { ...runtimeWithFixedReadiness({ db, clock: AUDIO_CLOCK, leaseMs: 60_000, maxClockSkewMs: 1000, isProven: () => false, interpreter: null }), media };
 const layer = { kind: "project" as const, projectId: "own" };
 async function grant(subject = "person-a", expires?: string, commercialUse: "allowed" | "prohibited" = "allowed"): Promise<RightsRecord> {
  const record: RightsRecord = { schemaVersion: 1, useId: `grant-${subject}`, kind: "consent", subject, scope: "project", scopeId: "own", evidenceDigest: studioDigest(`release-${subject}`), terms: { commercialUse, territory: "worldwide", ...(expires === undefined ? {} : { expires }) }, recordedBy: person, recordedAt: new Date(AUDIO_NOW - 60_000).toISOString(), status: "active", withdrawnAt: null, withdrawnBy: null, cites: null };
  await recordStudioRights(db, accountId, layer, record);
  return record;
 }
 async function withdraw(subject = "person-a"): Promise<void> {
  const path = studioRightsPath(accountId, layer, `grant-${subject}`);
  await db.transaction(async (tx) => {
   const original = await tx.get<RightsRecord>(path);
   if (!original) throw new Error("fixture grant missing");
   tx.create(studioRightsHistoryPath(accountId, layer, original.useId, 1), original);
   tx.set(path, { ...original, status: "withdrawn", withdrawnAt: new Date(AUDIO_NOW - 1000).toISOString(), withdrawnBy: person });
  });
 }
 return { db, rt, store, media, driver, bucket, dir, address, person, grant, withdraw, input: { person, recordingId: options.recordingId ?? AUDIO_ID, bytes: AUDIO_BYTES, mediaType: "audio/wav", hex: AUDIO_HEX }, async close() { await store.dispose?.(); await rm(dir, { recursive: true, force: true }); } };
}
