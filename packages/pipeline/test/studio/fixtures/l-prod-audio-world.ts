/**
 * The world the production's audio tests start from: F3 with the intent gates passed and locked, a narrator who has a voice, a chosen
 * music direction, and a scene with sound text. The vendors are not in it: a media job the driver enqueues is finished here by writing
 * the result the engine would write, so the tests prove what the driver asks for and what it does with what comes back.
 */
import { createHash } from "node:crypto";
import type { Json } from "../../../src/hosted/production-state.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../../src/hosted/artifact-grants.ts";
import type { OwnedArtifact } from "../../../src/hosted/artifact-registry-v2.ts";
import { hostedActionPath, ProductionRepository, type Action } from "../../../src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../src/hosted/studio/artifact-store.ts";
import type { StudioMediaActionPayload, StudioMediaOutcome } from "../../../src/hosted/studio/contract.ts";
import { readStudioProductionView, replanStudioProduction } from "../../../src/hosted/studio/controller.ts";
import { studioProduction } from "../../../src/hosted/studio/controller-core.ts";
import { graphStateOf } from "../../../src/hosted/studio/evaluation.ts";
import { studioArtifactInputDigest } from "../../../src/hosted/studio/graph.ts";
import { advanceStudioProduction } from "../../../src/hosted/studio/production-work.ts";
import { studioCallBudgetId } from "../../../src/hosted/studio/call-budget.ts";
import { fundedCallBudget } from "../funding.ts";
import { recordStudioRights } from "../../../src/hosted/studio/rights-ledger.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT, STUDIO_STAGE_NOTE_HEAD_FORMAT } from "../../../src/hosted/studio/kind.ts";
import { readStageBinding, studioStageCallPath, studioStageCallsHeadPath, studioStageNotePath, studioStageNotesHeadPath, type StageId } from "../../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../../src/hosted/studio/stage-registry.ts";
import { ACCOUNT, ADDRESS, OWNER, RoutedTransport, SKEW_MS, claimAction, clock, nextFixtureActTime, runtimeOf, seedWorld } from "./produce-flow.ts";
import { DEPS, WORK, passIntentGates, spend, studioRuntime, variedStills, type World } from "./l-prod-world.ts";

/** A setting the speech route accepts (elevenlabs-request-shape.ts allows use_speaker_boost and clone_strength): any other name holds the line at admission. */
/** What a person's call confirmed as its price in these worlds: far above any one operation, so the make is the thing under test. */
export const CONFIRMED_MICROS = 50_000_000;

export const NARRATOR_SETTINGS = { use_speaker_boost: true } as const;

/** A person's Accept of any stage on its current binding. */
export async function acceptAnyStage(world: Pick<World, "db" | "release">, stageId: StageId, options: { readonly confirmed?: boolean; readonly ceilingMicros?: number } = {}): Promise<void> {
  const { binding } = await readStageBinding(world.db, ADDRESS, loadStudioStageRegistry().byId[stageId], world.release);
  const id = `call_${stageId}_accept`;
  // Spend authority C-A: distinct fixture acts keep their recording order, rather than sharing the fixed runtime clock.
  const createdAt = new Date(nextFixtureActTime(world.db)).toISOString();
  await world.db.transaction(async (tx) => {
    const head = await tx.get<{ readonly callIds: readonly string[] }>(studioStageCallsHeadPath(ADDRESS, stageId));
    tx.set(studioStageCallPath(ADDRESS, stageId, id), { schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId, call: "accept", binding, version: 1, noteIds: [], actor: OWNER, createdAt });
    tx.set(studioStageCallsHeadPath(ADDRESS, stageId), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId, callIds: [...new Set([...(head?.callIds ?? []), id])] });
    if (options.confirmed !== false) {
      const budget = fundedCallBudget(ADDRESS, studioCallBudgetId("stage_call", id), options.ceilingMicros ?? CONFIRMED_MICROS);
      tx.set(budget.path, budget.value);
    }
  });
}

export interface AudioWorldOptions {
  /** A scene gets sound text, so Sound effects has a bed to make. */
  readonly sound?: boolean;
  /** The narrator's voice names a provider. Without it the line has no voice on record. */
  readonly voice?: boolean;
  readonly voiceModel?: string;
  /** The narrator's voice settings. Default: one the speech route accepts. */
  readonly voiceSettings?: Readonly<Record<string, Json>>;
  /** Record a grant for the narrator's voice (default). Without one a spoken line holds: a voice is not used on the strength of nothing. */
  readonly voiceGrant?: boolean;
  /**
   * Record the price each intent decision was confirmed at (default). The driver tests read a budget that stands behind the music and the beds; they
   * do not exercise the front door, which records it for a real decision (production-lipsync-routes.test.ts does).
   */
  readonly decisionBudgets?: boolean;
  /** Whether the runtime can check the speech of a synced take. Default true: these worlds prove the paths behind the hold on lip sync, which no production runtime has switched on. */
  readonly speechVerified?: boolean;
}

/**
 * F3, locked, with the authored audio documents. They are written before the intent gates pass, as an author's documents are: a document
 * changed after the screening would stale it. No audio stage is accepted yet.
 */
export async function audioWorld(options: AudioWorldOptions = {}): Promise<World> {
  const { db, release } = await seedWorld();
  const author = { kind: "person" as const, accountId: ACCOUNT };
  const cast = await readStudioArtifact(db, { ...ADDRESS, artifactId: "cast" });
  // F3 seeds a narrator with no provider and a voice take made before. Rewriting the cast moves the line's inputs, so that take is stale and the line is due.
  const narrator = options.voice === false
    ? { role: "narrator", id: "narrator", name: "Narrator, second reading", voiceId: "narrator-voice-1" }
    : {
      role: "narrator", id: "narrator", name: "Narrator", provider: "elevenLabs", voiceId: "narrator-voice-1",
      ...(options.voiceModel === undefined ? {} : { model: options.voiceModel }), settings: options.voiceSettings ?? NARRATOR_SETTINGS,
    };
  await writeStudioArtifact(db, {
    lineage: { from: "human_input" },
    ...ADDRESS, artifactId: "cast", type: "cast", baseRevision: cast?.pointer.revision ?? null, author, origin: "human_edit", summary: "The cast.",
    content: { schemaVersion: 1, members: [narrator] },
  }, { clock });
  const example: Json = { schemaVersion: 1, alternatives: { harbor: { text: "A lantern illuminates a quiet harbor." } }, chosen: "harbor" };
  await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "directions", type: "directions", baseRevision: null, author, origin: "human_edit", summary: "A chosen direction.", content: example }, { clock });
  if (options.sound === true) {
    const contract = await readStudioArtifact(db, { ...ADDRESS, artifactId: "shot-contract/SH02" });
    if (contract === null || contract.content === null || typeof contract.content !== "object" || Array.isArray(contract.content)) throw new Error("F3 has no shot record for SH02");
    await writeStudioArtifact(db, {
      lineage: { from: "human_input" },
      ...ADDRESS, artifactId: "shot-contract/SH02", type: "shot-contract", baseRevision: contract.pointer.revision, author, origin: "human_edit", summary: "Rain on the glass.",
      content: { ...contract.content, sound: "Rain on the window" },
    }, { clock });
    // The planner would write the plan again from the new shot record; the score take reads it, so the seeded take is stale.
    const view = await readStudioProductionView(db, ADDRESS, release);
    const plan = await readStudioArtifact(db, { ...ADDRESS, artifactId: "production-plan" });
    if (!view.state.plan.ok || plan === null) throw new Error("F3 has no plan to write again");
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "production-plan", type: "production-plan", baseRevision: plan.pointer.revision, author, origin: "human_edit", summary: "The plan, with the scene's sound.", content: view.state.plan.plan as unknown as Json }, { clock });
    await replanStudioProduction(db, ADDRESS, { clock });
  }
  if (options.voiceGrant !== false) {
    await recordStudioRights(db, ACCOUNT, { kind: "production", productionId: ADDRESS.productionId }, {
      schemaVersion: 1, useId: "narrator-voice-grant", kind: "voice", subject: "narrator", scope: "production", evidenceDigest: `sha256:${"e".repeat(64)}`,
      terms: { commercialUse: "allowed" }, recordedBy: author, recordedAt: new Date(clock() - 1000).toISOString(), status: "active", withdrawnAt: null, withdrawnBy: null, cites: null,
    });
  }
  await passIntentGates(db, release);
  // A person's decision is recorded with the price it was confirmed at, as the front door records it: the intent screening and the stills.
  const reviewed = await readStudioProductionView(db, ADDRESS, release);
  const challenges = options.decisionBudgets === false ? [] : [...new Set(reviewed.review.versions.flatMap((version) => version.decisions).map((decision) => decision.challengeId))];
  const budgets = challenges.map((challengeId) => fundedCallBudget(ADDRESS, studioCallBudgetId("decision", challengeId), CONFIRMED_MICROS));
  await db.transaction(async (tx) => {
    const present = await Promise.all(budgets.map((budget) => tx.get(budget.path)));
    budgets.forEach((budget, index) => { if (present[index] === null) tx.create(budget.path, budget.value); });
  });
  const world: World = { db, release, rt: options.speechVerified === false ? studioRuntime(db, release) : { ...studioRuntime(db, release), lipSyncSpeechVerified: true }, runtime: runtimeOf(release, spend, new RoutedTransport(spend, variedStills())) };
  await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);
  return world;
}

/** The input stages of Narration, Music and Sound effects, accepted by a person. */
export async function acceptAudioInputs(world: World, options: { readonly confirmed?: boolean; readonly ceilingMicros?: number } = {}): Promise<void> {
  for (const stageId of ["dialogue-voice", "pages", "directions", "shot-plan"] as const) await acceptAnyStage(world, stageId, options);
}

export const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);
export const digestOf = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** Writes a media revision as a finished job or a finished animatic source would: the bytes' digest, bound to the graph's inputs. */
export async function writeMedia(world: Pick<World, "db" | "release">, artifactId: string, type: "voice-take" | "score-take" | "sound" | "scratch-narration" | "temp-score" | "take", bytes: Uint8Array, generated = false, inputDigestOverride?: string, inputs: readonly { readonly artifactId: string; readonly revision: number; readonly digest: string }[] = [], at: () => number = clock): Promise<{ readonly revision: number; readonly digest: string }> {
  const view = await readStudioProductionView(world.db, ADDRESS, world.release);
  const input = inputDigestOverride === undefined ? studioArtifactInputDigest(graphStateOf(view.state), artifactId) : { ok: true as const, digest: inputDigestOverride };
  if (!input.ok) throw new Error(input.reasons.join("; "));
  const existing = await readStudioArtifact(world.db, { ...ADDRESS, artifactId });
  const digest = digestOf(bytes);
  const mediaType = "audio/wav";
  await world.db.transaction(async (tx) => {
    const owned = await tx.get<OwnedArtifact>(hostedArtifactPath(ACCOUNT, digest));
    const granted = await tx.get(hostedArtifactProductionGrantPath(ACCOUNT, digest, ADDRESS.productionId));
    if (owned === null) tx.create(hostedArtifactPath(ACCOUNT, digest), { digest, mediaType, bytes: bytes.length, verifiedAtMs: clock() } satisfies OwnedArtifact);
    if (granted === null) tx.create(hostedArtifactProductionGrantPath(ACCOUNT, digest, ADDRESS.productionId), { digest, productionId: ADDRESS.productionId });
  });
  const written = await writeStudioArtifact(world.db, {
    lineage: inputs.length > 0 ? { from: "sources", refs: inputs } : { from: "no_recording_content" },
    ...ADDRESS, artifactId, type, baseRevision: existing?.pointer.revision ?? null, content: null, digest, author: { kind: "system", component: "test" },
    ...(generated
      ? { origin: "generation" as const, operationId: `operation-${"a".repeat(64)}`, generator: { provider: "elevenLabs", model: "eleven_v4", parametersDigest: `sha256:${"b".repeat(64)}`, promptDigest: `sha256:${"c".repeat(64)}`, catalogRevision: `sha256:${"d".repeat(64)}` } }
      : { origin: "transform" as const, inputs }),
    inputDigest: input.digest, summary: `${artifactId} for the test`,
  }, { clock: at });
  return { revision: written.revision, digest };
}

/** The outstanding action the driver enqueued, as the media job it is. */
export async function mediaPayloadOf(world: Pick<World, "db">, actionId: string): Promise<StudioMediaActionPayload> {
  const action = await world.db.get<Action>(hostedActionPath(ACCOUNT, actionId));
  if (action === null) throw new Error(`no action ${actionId}`);
  return action.payload as unknown as StudioMediaActionPayload;
}

/** Finishes an enqueued media job the way the engine does: the result artifact, then the action's outcome. */
export async function finishMediaAction(world: Pick<World, "db" | "release">, actionId: string, bytes: Uint8Array = bytesOf(actionId), at: () => number = clock): Promise<void> {
  const payload = await mediaPayloadOf(world, actionId);
  const made = await writeMedia(world, payload.result.artifactId, payload.result.type as "voice-take", bytes, true, undefined, [], at);
  const production = await studioProduction(world.db, ADDRESS);
  const lease = await claimAction(world.db, actionId, production.revision);
  const outcome: StudioMediaOutcome = { outcome: "result", artifactId: payload.result.artifactId, revision: made.revision, digest: made.digest, mediaType: "audio/wav", operationId: `operation-${"a".repeat(64)}`, provider: "elevenLabs", model: "eleven_v4" };
  await new ProductionRepository(world.db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock }).finish({
    productionId: ADDRESS.productionId, expectedRevision: production.revision, lease, outcome: "succeeded", result: outcome as unknown as Json, nextStatus: "active", nextState: production.state,
  });
}

/** Ends an enqueued media job with a held outcome: nothing was sent, and the reason is the vendor-free one admission gives. */
export async function holdMediaAction(world: Pick<World, "db">, actionId: string, reason: "spend_refused" | "credential_unavailable" | "submission_unknown", detail: string): Promise<void> {
  const production = await studioProduction(world.db, ADDRESS);
  const lease = await claimAction(world.db, actionId, production.revision);
  const outcome: StudioMediaOutcome = { outcome: "held", reason, detail };
  await new ProductionRepository(world.db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock }).finish({
    productionId: ADDRESS.productionId, expectedRevision: production.revision, lease, outcome: "succeeded", result: outcome as unknown as Json, nextStatus: "active", nextState: production.state,
  });
}

/** A person's Send back of an audio stage, one note for each anchor (null is a note pinned to nothing). */
export async function sendBackAudioStage(world: Pick<World, "db" | "release">, stageId: "voice" | "score" | "sound", anchors: readonly (Record<string, Json> | null)[], body: string, options: { readonly confirmed?: boolean } = {}): Promise<string> {
  const { binding } = await readStageBinding(world.db, ADDRESS, loadStudioStageRegistry().byId[stageId], world.release);
  const calls = await world.db.get<{ readonly callIds: readonly string[] }>(studioStageCallsHeadPath(ADDRESS, stageId));
  const n = calls?.callIds.length ?? 0;
  const id = `call_${stageId}_back_${n}`;
  // Each call is a little later than the one before, so "newer than the call" has an order to read.
  const createdAt = new Date(clock() + 1000 * (n + 1)).toISOString();
  const noteIds = anchors.map((_, index) => `note_${stageId}_${n}_${index}`);
  await world.db.transaction(async (tx) => {
    for (const [index, anchor] of anchors.entries()) {
      tx.set(studioStageNotePath(ADDRESS, stageId, noteIds[index]!), {
        schemaVersion: 1, id: noteIds[index]!, productionId: ADDRESS.productionId, stageId, madeOn: { version: 1, bindingDigest: binding.digest }, anchor, author: OWNER, body, createdAt,
      });
    }
    tx.set(studioStageNotesHeadPath(ADDRESS, stageId), { format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId, notes: noteIds.map((noteId) => ({ id: noteId, answer: false, withdrawal: false })) });
    tx.set(studioStageCallPath(ADDRESS, stageId, id), { schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId, call: "send_back", binding, version: 1, noteIds, actor: OWNER, createdAt });
    tx.set(studioStageCallsHeadPath(ADDRESS, stageId), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId, callIds: [...(calls?.callIds ?? []), id] });
    if (options.confirmed !== false) {
      const budget = fundedCallBudget(ADDRESS, studioCallBudgetId("stage_call", id), CONFIRMED_MICROS);
      tx.set(budget.path, budget.value);
    }
  });
  return id;
}

/** An open note on an audio stage, pinned to an anchor or to nothing: the state a person is in before they press Send back. */
export async function noteAudioStage(world: Pick<World, "db" | "release">, stageId: "voice" | "score" | "sound", anchor: Record<string, Json> | null, body: string): Promise<void> {
  const { binding } = await readStageBinding(world.db, ADDRESS, loadStudioStageRegistry().byId[stageId], world.release);
  const head = await world.db.get<{ readonly notes: readonly { readonly id: string; readonly answer: boolean; readonly withdrawal: boolean }[] }>(studioStageNotesHeadPath(ADDRESS, stageId));
  const id = `note_${stageId}_open_${head?.notes.length ?? 0}`;
  await world.db.transaction(async (tx) => {
    tx.set(studioStageNotePath(ADDRESS, stageId, id), {
      schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId, madeOn: { version: 1, bindingDigest: binding.digest }, anchor, author: OWNER, body, createdAt: new Date(clock()).toISOString(),
    });
    tx.set(studioStageNotesHeadPath(ADDRESS, stageId), { format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId, notes: [...(head?.notes ?? []), { id, answer: false, withdrawal: false }] });
  });
}

/** The person presses Send back on the notes already open on the stage: the call that carries them, later than they are. */
export async function pressSendBack(world: Pick<World, "db" | "release">, stageId: "voice" | "score" | "sound", options: { readonly confirmed?: boolean } = {}): Promise<string> {
  const { binding } = await readStageBinding(world.db, ADDRESS, loadStudioStageRegistry().byId[stageId], world.release);
  const calls = await world.db.get<{ readonly callIds: readonly string[] }>(studioStageCallsHeadPath(ADDRESS, stageId));
  const notes = await world.db.get<{ readonly notes: readonly { readonly id: string }[] }>(studioStageNotesHeadPath(ADDRESS, stageId));
  const n = calls?.callIds.length ?? 0;
  const id = `call_${stageId}_back_${n}`;
  const createdAt = new Date(clock() + 1000 * (n + 1)).toISOString();
  await world.db.transaction(async (tx) => {
    tx.set(studioStageCallPath(ADDRESS, stageId, id), { schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId, call: "send_back", binding, version: 1, noteIds: (notes?.notes ?? []).map((note) => note.id), actor: OWNER, createdAt });
    tx.set(studioStageCallsHeadPath(ADDRESS, stageId), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId, callIds: [...(calls?.callIds ?? []), id] });
    if (options.confirmed !== false) {
      const budget = fundedCallBudget(ADDRESS, studioCallBudgetId("stage_call", id), CONFIRMED_MICROS);
      tx.set(budget.path, budget.value);
    }
  });
  return id;
}
