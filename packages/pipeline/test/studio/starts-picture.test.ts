import { expect, test } from "bun:test";
import { OPERATION_CLASSES } from "../../../core/src/operation-classes.ts";
import { productionBudgetPath, type Budget } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, type Production } from "../../src/hosted/production-state.ts";
import { studioDigest, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT, STUDIO_STAGE_NOTE_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { readStudioProductionRead } from "../../src/hosted/studio/production-read.ts";
import { studioSourcesStartItems, studioTakesSendBackStartItems } from "../../src/hosted/studio/production-starts.ts";
import { openStudioReviewVersion, studioRoundArtifactDigest } from "../../src/hosted/studio/review.ts";
import { studioClassCeiling } from "../../src/hosted/studio/spend.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { readStageBinding, studioStageCallPath, studioStageCallsHeadPath, studioStageNotePath, studioStageNotesHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { enumerateStudioCallStarts, studioCallStartsDetailed, type StudioCallEnumeration } from "../../src/hosted/studio/starts.ts";
import { F3_GENERATED_SHOT_IDS, seedF3 } from "./fixtures/produce-production.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { replanStudioProduction } from "../../src/hosted/studio/controller.ts";

const now = Date.UTC(2026, 10, 25);
const clock = () => now;
const DIGESTS = { rubricDigest: studioDigest("rubric"), configDigest: studioDigest("config"), controlDigest: studioDigest("control"), implementationDigest: studioDigest("implementation") };

async function world() {
 const db = new MemoryStateDatabase();
 const { address, release } = await seedF3(db, { clock });
 const rt = { db, clock, release, leaseMs: 60_000, maxClockSkewMs: 0, isProven: () => false, media: {} } as unknown as StudioRuntime;
 return { db, address, release, rt };
}
type World = { readonly db: MemoryStateDatabase; readonly address: { readonly accountId: string; readonly productionId: string }; readonly release: StudioRuntime["release"]; readonly rt: StudioRuntime };

async function round(w: World, ids: readonly string[]) {
 const items = ids.map((shotId) => {
  const binding = { artifactDigest: studioDigest({ still: shotId }), inputDigest: studioDigest({ input: shotId }), ...DIGESTS };
  return { shotId, stillDigest: binding.artifactDigest, contractDigest: studioDigest({ contract: shotId }), canonRefsDigest: studioDigest({ canon: shotId }), binding };
 });
 const binding = { artifactDigest: studioRoundArtifactDigest(items), inputDigest: studioDigest([...items].sort((a, b) => a.shotId.localeCompare(b.shotId)).map((item) => item.binding)), ...DIGESTS };
 const production = await w.db.get<Production>(hostedProductionPath(w.address.accountId, w.address.productionId));
 if (production === null) throw new Error("fixture production missing");
 return openStudioReviewVersion(w.db, w.address, { stage: "still", round: items, binding, eligibleReviewersByRole: {}, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: production.revision }, { clock });
}

async function acceptReferences(w: World) {
 const stage = loadStudioStageRegistry().byId.references;
 const { binding } = await readStageBinding(w.db, w.address, stage, w.release);
 const callId = "call_references";
 await w.db.transaction(async (tx) => {
  tx.set(studioStageCallPath(w.address, "references", callId), { schemaVersion: 1, id: callId, productionId: w.address.productionId, stageId: "references", call: "accept", binding, version: 1, noteIds: [], actor: { kind: "person", accountId: w.address.accountId }, createdAt: new Date(now).toISOString() });
  tx.set(studioStageCallsHeadPath(w.address, "references"), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: w.address.productionId, stageId: "references", callIds: [callId] });
 });
}

async function note(w: World, stageId: "takes" | "shot-review" | "sources", ids: readonly string[]) {
 const path = studioStageNotesHeadPath(w.address, stageId);
 await w.db.transaction(async (tx) => {
  const head = await tx.get<{ readonly notes: readonly { readonly id: string; readonly answer: boolean; readonly withdrawal: boolean }[] }>(path);
  for (const shotId of ids) {
   const id = `note_${stageId}_${shotId}`;
   tx.set(studioStageNotePath(w.address, stageId, id), { schemaVersion: 1, id, productionId: w.address.productionId, stageId, madeOn: { version: 1, bindingDigest: studioDigest({ stageId, shotId }) }, anchor: { kind: "object", objectId: shotId, digest: studioDigest({ shotId }) }, author: { kind: "person", accountId: w.address.accountId }, body: `Change ${shotId}.`, createdAt: new Date(now).toISOString() });
  }
  tx.set(path, { format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId: w.address.productionId, stageId, notes: [...(head?.notes ?? []), ...ids.map((shotId) => ({ id: `note_${stageId}_${shotId}`, answer: false, withdrawal: false }))] });
 });
}

function noMediaOutsidePrice(enumeration: StudioCallEnumeration) {
 expect(enumeration.uncapped.every((item) => OPERATION_CLASSES[item.operationClass].spendClass === "analysis")).toBe(true);
 expect(enumeration.withheld.join(" ")).not.toMatch(/shot-video|shot-still|lip-sync|picture/i);
}

async function readShots(w: World) {
 return readStudioProductionRead(w.rt, w.address, { release: w.release!, agentGrants: [] });
}

test("Sources prices two takes at their own seconds and two tries; a passed take and a composite add nothing", async () => {
 const w = await world(), read = await readShots(w);
 const generated = read.shots.filter((item) => item.shot.stillSource === "generated");
 const composite = read.shots.find((item) => item.shot.stillSource === "composite");
 expect(generated).toHaveLength(3);
 if (!composite) throw new Error("F3 composite missing");
 const shots = [...generated, composite].map((item, index) => ({ shot: item.shot, hasPassedTake: index === 1, stillAttemptsRemaining: 6, note: null }));
 const items = studioSourcesStartItems({ call: "accept", shots });
 // C-A: price items retain the shot each operation is for.
 expect(items).toEqual([0, 2].map((index) => ({ stageId: "takes", operationClass: "shot-video", subject: generated[index]!.shot.id, quantity: Math.ceil(generated[index]!.shot.requirements.durationSeconds), attempts: 2 })));
 expect(studioSourcesStartItems({ call: "accept", shots: shots.map((item) => ({ ...item, hasPassedTake: true })) })).toEqual([]);
});

test("Sources enumeration includes the module's take items and clips their printed ceiling to production headroom", async () => {
 const w = await world();
 await round(w, [...F3_GENERATED_SHOT_IDS]);
 const read = await readShots(w);
 const enumeration = await enumerateStudioCallStarts(w.rt, w.address, "sources", "accept");
 const videos = enumeration.items.filter((item) => item.operationClass === "shot-video");
 // C-B: equal classes are not grouped away, because each subject is part of the digest.
 expect(videos).toEqual(read.shots.filter((item) => item.shot.stillSource === "generated").map(({ shot }) => ({ stageId: "takes", operationClass: "shot-video", subject: shot.id, quantity: Math.ceil(shot.requirements.durationSeconds), attempts: 2 })));
 noMediaOutsidePrice(enumeration);
 const path = productionBudgetPath(w.address.accountId, w.address.productionId);
 const budget = await w.db.get<Budget>(path);
 if (!budget) throw new Error("production budget missing");
 await w.db.transaction(async (tx) => tx.set(path, { ...budget, limitMicros: 1_000_000 }));
 const ceiling = await studioClassCeiling(w.rt, w.address, videos);
 if (ceiling.kind !== "priced") throw new Error(`take price held: ${JSON.stringify(ceiling)}`);
 const detail = await studioCallStartsDetailed(w.rt, w.address, "sources");
 expect(ceiling.maximumMicros).toBe(1_000_000);
 expect(detail?.ceilings.accept).toBe(ceiling.maximumMicros);
 expect(detail?.starts.accept?.line).toContain("at most $1.00");
 const other = await enumerateStudioCallStarts(w.rt, w.address, "premise", "accept");
 expect(other.items.some((item) => item.operationClass === "shot-video" || item.operationClass === "shot-still")).toBe(false);
});

test("Screening approval includes the first generated stills at the remaining attempt budget, never a composite", async () => {
 const w = await world();
 const before = await enumerateStudioCallStarts(w.rt, w.address, "screening", "accept");
 expect(before.items.filter((item) => item.operationClass === "shot-still")).toEqual([]);
 await acceptReferences(w);
 const read = await readShots(w);
 const planned = await enumerateStudioCallStarts(w.rt, w.address, "screening", "accept");
 const stills = planned.items.filter((item) => item.operationClass === "shot-still");
 expect(read.shots.filter((item) => item.shot.stillSource === "generated")).toHaveLength(3);
 expect(read.shots.filter((item) => item.shot.stillSource === "composite")).toHaveLength(1);
 // C-A: each first still is an individual priced subject.
 expect(stills).toEqual(read.shots.filter((item) => item.shot.stillSource === "generated").map(({ shot }) => ({ stageId: "sources", operationClass: "shot-still", subject: shot.id, quantity: 1, attempts: read.view.state.policy.stillAttemptBudget })));
 noMediaOutsidePrice(planned);
});

test("Takes and Shot review send back one take per noted shot, once", async () => {
 const w = await world();
 const before = await enumerateStudioCallStarts(w.rt, w.address, "takes", "send_back");
 expect(before.items.filter((item) => item.operationClass === "shot-video")).toEqual([]);
 await note(w, "takes", ["SH02", "SH04"]);
 await note(w, "shot-review", ["SH02", "SH04"]);
 const read = await readShots(w);
 const expected = studioTakesSendBackStartItems({ shots: read.shots.map(({ shot }) => ({ shot, noted: shot.id === "SH02" || shot.id === "SH04" })) });
 expect(expected).toHaveLength(2);
 expect(expected.every((item) => item.attempts === 1)).toBe(true);
 for (const stage of ["takes", "shot-review"] as const) {
  const found = await enumerateStudioCallStarts(w.rt, w.address, stage, "send_back");
  // C-A: each noted shot remains an individual operation.
  expect(found.items.filter((item) => item.operationClass === "shot-video")).toEqual([...expected]);
  noMediaOutsidePrice(found);
 }
});

test("whatDigest ignores spend but changes when a note or changed round changes the work", async () => {
 const w = await world();
 await round(w, [...F3_GENERATED_SHOT_IDS]);
 const initial = await studioCallStartsDetailed(w.rt, w.address, "sources");
 const path = productionBudgetPath(w.address.accountId, w.address.productionId), budget = await w.db.get<Budget>(path);
 if (!budget) throw new Error("production budget missing");
 await w.db.transaction(async (tx) => tx.set(path, { ...budget, spentMicros: budget.spentMicros + 1 }));
 expect((await studioCallStartsDetailed(w.rt, w.address, "sources"))?.whatDigest?.accept).toBe(initial?.whatDigest?.accept);
 await note(w, "sources", ["SH02"]);
 expect((await studioCallStartsDetailed(w.rt, w.address, "sources"))?.whatDigest?.accept).not.toBe(initial?.whatDigest?.accept);
 const next = await world();
 await round(next, [...F3_GENERATED_SHOT_IDS]);
 const all = await studioCallStartsDetailed(next.rt, next.address, "sources");
 await round(next, ["SH02"]);
 const one = await studioCallStartsDetailed(next.rt, next.address, "sources");
 expect(one?.whatDigest?.accept).not.toBe(all?.whatDigest?.accept);
});

test("Sources counts one lip sync for one speaking shot, only when speech checking is available", async () => {
 const w = await world(), author = { kind: "person", accountId: w.address.accountId } as const;
 const cast = await readStudioArtifact(w.db, { ...w.address, artifactId: "cast" });
 const contract = await readStudioArtifact(w.db, { ...w.address, artifactId: "shot-contract/SH02" });
 if (!cast || !contract || cast.content === null || typeof cast.content !== "object" || Array.isArray(cast.content) || !Array.isArray(cast.content.members) || contract.content === null || typeof contract.content !== "object" || Array.isArray(contract.content)) throw new Error("speaking fixtures missing");
 const members = cast.content.members;
 await writeStudioArtifact(w.db, { lineage: { from: "human_input" },
  ...w.address, artifactId: "cast", type: "cast", baseRevision: cast.pointer.revision, author, origin: "human_edit", summary: "A speaking character.",
  content: { schemaVersion: 1, members: [...members, { role: "character", id: "hero", name: "Hero", visualIdentity: "A woman in a green coat.", voice: { provider: "elevenLabs", voiceId: "hero-voice-1", settings: { use_speaker_boost: true } } }] },
 }, { clock });
 await writeStudioArtifact(w.db, { lineage: { from: "human_input" },
  ...w.address, artifactId: "shot-contract/SH02", type: "shot-contract", baseRevision: contract.pointer.revision, author, origin: "human_edit", summary: "SH02 speaks.",
  content: { ...contract.content, performance: { source: { kind: "generated" }, characters: { kind: "present", ids: ["hero"] },
   audio: { mode: "audio_conditioned_performance", sceneIntent: "The hero speaks.", dialogue: [{ id: "d1", speakerId: "hero", text: "The room is bright.", language: "en" }], subject: { kind: "fictional", characterId: "hero" }, inputAudioDigest: `sha256:${"2".repeat(64)}`, qualificationDigest: `sha256:${"3".repeat(64)}` } } },
 }, { clock });
 await replanStudioProduction(w.db, w.address, { clock });
 await round(w, [...F3_GENERATED_SHOT_IDS]);
 const closed = await enumerateStudioCallStarts(w.rt, w.address, "sources", "accept");
 expect(closed.items.filter((item) => item.operationClass === "lip-sync")).toEqual([]);
 const open = await enumerateStudioCallStarts({ ...w.rt, lipSyncSpeechVerified: true }, w.address, "sources", "accept");
 // C-A: lip sync names the speaking shot and takes remain separate.
 expect(open.items.filter((item) => item.operationClass === "lip-sync")).toEqual([{ stageId: "takes", operationClass: "lip-sync", subject: "SH02", quantity: 1, attempts: 1 }]);
 expect(open.items.filter((item) => item.operationClass === "shot-video")).toHaveLength(F3_GENERATED_SHOT_IDS.length);
 noMediaOutsidePrice(open);
});
