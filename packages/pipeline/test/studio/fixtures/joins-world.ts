import type { Json, StateDatabase } from "../../../src/hosted/production-state.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { StudioAddress } from "../../../src/hosted/studio/controller-core.ts";
import { upgradeStudioCutPolicy } from "../../../src/hosted/studio/production-policy.ts";
import { openStudioTakeRound, readStudioProductionView, readStudioWorkflow } from "../../../src/hosted/studio/controller.ts";
import { advanceStudio } from "../../../src/hosted/studio/loop.ts";
import { MemoryStateDatabase } from "../../../src/hosted/memory-state.ts";
import { extractStudioPassageStill } from "../../../src/hosted/studio/joins/passage-stills.ts";
import { readStudioProductionRead } from "../../../src/hosted/studio/production-read.ts";
import { passageClip, passageFollowClip } from "../../../../bridge/test/fixtures/passage-clip.ts";
import { resolve } from "node:path";
import { measureOutcomeSchema } from "../../../src/hosted/studio/instruments/media/wire.ts";
import type { StudioMeasurePort } from "../../../src/hosted/studio/instruments/media/port.ts";
import { ADDRESS, APPROVER, FLOW_TAKE_FRAMES, OPTIONS, OWNER, RecordingTakeTransport, RoutedTransport, clock, decide, lockIntent, opening, runtimeOf } from "./produce-flow.ts";
import { localRenderTools } from "./local-render-tools.ts";
import { spend } from "./l-prod-spend-setup.ts";
import { DEPS, acceptStage, addressOf, driveStudioProduction, makeAll, studioRuntime, variedStills, type World } from "./l-prod-world.ts";
import type { StudioProductionDeps } from "../../../src/hosted/studio/production-work.ts";
import { f3Documents, seedF3 } from "./produce-production.ts";
import { readStudioStageCallView } from "../../../src/hosted/studio/stage-view.ts";
import { recordStageCall } from "../../../src/hosted/studio/stage-calls.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../../src/hosted/studio/title.ts";
import { withArtifactScope } from "../../../../core/src/gcs-store.ts";
import type { StudioRuntime } from "../../../src/hosted/studio/contract.ts";
import { renderStudioReel, requestStudioReelReviewMedia } from "../../../src/hosted/studio/reels.ts";
import { studioReviewMediaFor } from "../../../src/hosted/studio/review-media.ts";
import { localStudioToolPort } from "./local-tool-port.ts";
import { localStudioMediaRuntime } from "../../../../../apps/studio/server/media-runtime.ts";
import { testDeps } from "../../../../../apps/studio/test/support.ts";

/**
 * Fixture F3 with joins: a generated bridge between SH02 and SH03 (12 frames, and both shots carry 12 frames of handle) and a
 * stitched passage P1 of SH03 and SH04. The plan compiles and the intent gates pass as they do for F3; nothing else is added, so
 * the production is the one a person gets when Transitions asks for a bridge and a passage.
 */
export const BRIDGE_ID = "SH02~SH03";
export const BRIDGE_PROMPT = "A short interstitial conditioned on the last frame of SH02 and the first frame of SH03.";

export function joinsDocuments() {
  const mapped = f3Documents({ generatedTakeFrames: FLOW_TAKE_FRAMES }).map((doc) => {
    const content = doc.content;
    if (doc.type !== "shot-contract" || content === null || typeof content !== "object" || Array.isArray(content)) return doc;
    const first = content["id"] === "SH01";
    return { ...doc, content: {
      ...content, targetFrames: FLOW_TAKE_FRAMES, handleFrames: first ? 0 : 12,
      ...(first ? { performance: { source: { kind: "generated" }, characters: { kind: "none" }, audio: { mode: "none" } }, requirements: { capabilities: [], startFrame: "required" } } : {}),
      measures: { medium: "photoreal", renderStyle: "natural light in a room", forbidText: true, clauses: [], tracks: [] },
    } as Json };
  });
  return [
    ...mapped,
    {
      artifactId: `transition/${BRIDGE_ID}`, type: "transition" as const,
      content: { schemaVersion: 1, id: BRIDGE_ID, from: "SH02", to: "SH03", intent: "Carry the light across the change of room.", method: "generated_bridge", frames: 12, audioRelation: "none", prompt: BRIDGE_PROMPT } as Json,
    },
    {
      artifactId: "passage/P1", type: "passage" as const,
      content: {
        schemaVersion: 1, id: "P1", intent: "One unbroken push through the warm room.", segments: ["SH03", "SH04"], construction: "stitched",
        continuity: { subjects: ["the room"], geography: "the same room", lighting: "warm, fading", cameraPath: "a slow push", audioBed: "room tone" },
      } as Json,
    },
  ];
}

/** Seeds the joins production into `db`, upgrades its policy with the join gate records, and returns the release. */
export async function seedJoinsProduction(db: StateDatabase, ownerAccountId?: string, address: StudioAddress = ADDRESS, reviewRoute?: "agent" | "human"): Promise<StudioGateRelease> {
  const seeded = await seedF3(db, {
    clock, unarmedInstruments: ["passage-join-instruments", "bridge-continuity-composite"], ...(ownerAccountId === undefined ? {} : { ownerAccountId }), ...(reviewRoute === undefined ? {} : { reviewRoute }),
    custom: { address, documents: joinsDocuments(), shotIds: ["SH01", "SH02", "SH03", "SH04"], cueIds: ["l1"], mediaDigest: async () => null },
  });
  await upgradeStudioCutPolicy(db, address, null, clock);
  return seeded.release;
}

export const JOIN_TAKE_FRAMES = FLOW_TAKE_FRAMES + 24;

/** Hold the first and last real frames so the clip covers the planned take and its handles. */
function paddedJoinClip(source: Uint8Array): Uint8Array {
  const result = Bun.spawnSync([
    "ffmpeg", "-nostdin", "-v", "error", "-f", "mp4", "-i", "pipe:0",
    "-vf", "tpad=start_mode=clone:start=12:stop_mode=clone:stop=112", "-frames:v", String(JOIN_TAKE_FRAMES),
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "12", "-pix_fmt", "yuv420p",
    "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1",
  ], { stdin: source, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`ffmpeg could not pad the join clip: ${result.stderr.toString().slice(-400)}`);
  return result.stdout;
}

/**
 * A world over a production already seeded and locked in `db` (a lane's, under its own account, or F3's): the driver runs the real
 * `extractStudioPassageStill` with the worker's own executor and real ffmpeg, and every take is a real clip, so a stitched passage's
 * still is cut from the last frame of a take and is not generated.
 */
export function joinsWorldOver(db: StateDatabase, release: StudioGateRelease, address: StudioAddress): World {
  const clip = paddedJoinClip(passageClip());
  // SH04 follows SH03: the held boundary frames are the same picture.
  const takes = new RecordingTakeTransport({ SH01: clip, SH02: clip, SH03: clip, SH04: paddedJoinClip(passageFollowClip()) });
  const runtime = runtimeOf(release, spend, new RoutedTransport(spend, variedStills(), takes), address.accountId);
  const render = localRenderTools(db, runtime.artifacts);
  return { db, release, address, rt: { ...studioRuntime(db, release), tools: render.tools, media: render.media, measure: decoderMeasurePort(runtime.artifacts) }, runtime };
}

const DECODER = resolve(import.meta.dir, "../../../../bridge/inspection-worker/decode.ts");

/**
 * The measurement port with the worker's own decoder (the process the inspection worker runs, over the bytes the production stored): a
 * measurement is a real `join_window` over real frames. It reads no grant; the lane and the deployed port do (apps/studio/server/measure-port.ts).
 */
export function decoderMeasurePort(artifacts: { bytesOf(digest: string): { readonly bytes: Uint8Array; readonly mediaType: string } }): StudioMeasurePort {
  return {
    async measure(request) {
      const files = request.subject.files.map((file) => ({ file, stored: artifacts.bytesOf(file.digest) }));
      const envelope = {
        format: "studio-measure-v1", operation: request.operation, input: request.subject.input, checks: request.checks, documents: request.subject.documents,
        files: files.map(({ file, stored }) => ({ role: file.role, digest: file.digest, bytes: stored.bytes.byteLength, mediaType: stored.mediaType, label: file.label })),
      };
      const json = Buffer.from(JSON.stringify(envelope));
      const head = Buffer.alloc(4);
      head.writeUInt32BE(json.length);
      const metadata = Buffer.from(JSON.stringify({ operation: "measure" })).toString("base64url");
      const result = Bun.spawnSync([process.execPath, "run", DECODER, metadata], { stdin: Buffer.concat([head, json, ...files.map(({ stored }) => Buffer.from(stored.bytes))]), stdout: "pipe", stderr: "pipe" });
      if (result.exitCode !== 0) return { unavailable: `the decoder failed: ${result.stderr.toString().slice(-300)}` };
      const outcome = measureOutcomeSchema.parse(JSON.parse(result.stdout.toString()));
      return outcome.kind === "measure" ? { checks: outcome.checks } : { unavailable: outcome.reason };
    },
  };
}

/** The joins production on a fresh database, review by a person, intent locked: the world the driver runs in. */
export async function joinsWorld(): Promise<World> {
  const db = new MemoryStateDatabase();
  const release = await seedJoinsProduction(db, undefined, ADDRESS, "human");
  await lockIntent(db, release);
  return joinsWorldOver(db, release, ADDRESS);
}


/** Status of each produce unit, by unit id. */
export async function joinsUnitStatuses(w: World): Promise<Readonly<Record<string, string>>> {
  const view = await readStudioWorkflow(w.db, addressOf(w), { release: w.release });
  return Object.fromEntries(view.graph!.stations.find((station) => station.id === "produce")!.units.map((unit) => [unit.id, unit.status]));
}

/** A local production media store with the same review worker used by the studio stack. */
export function joinsReviewMedia(w: World): NonNullable<StudioRuntime["media"]> {
  return localStudioMediaRuntime(testDeps({ db: w.db, clock: { now: clock } }));
}

/** Publish the driver's actual takes, render the production reel, and ask the real review worker for its copy. */
export async function prepareJoinsReviewReel(w: World, media: NonNullable<StudioRuntime["media"]>, now?: () => number) {
  const address = addressOf(w);
  const state = (await readStudioProductionView(w.db, address, w.release)).state;
  const rt: StudioRuntime = { ...w.rt, media, tools: localStudioToolPort(media.store), ...(now === undefined ? {} : { clock: now }) };
  return withArtifactScope({ untilMs: Date.now() + 600_000 }, async () => {
    for (const take of state.artifacts.values()) {
      if (take.type !== "take" || take.content !== null) continue;
      const file = w.runtime.artifacts.bytesOf(take.digest);
      if (file.mediaType !== "video/mp4") throw new Error(`${take.artifactId} is ${file.mediaType}, not a playable take`);
      const stored = await media.store.put({ ...address, unitId: take.artifactId, operation: "joins-review" }, file.bytes, file.mediaType);
      if (stored.digest !== take.digest) throw new Error(`${take.artifactId} bytes changed`);
    }
    const reel = await renderStudioReel(rt, address, "takes", null);
    await requestStudioReelReviewMedia(rt, address, "takes", null);
    return { rt, version: reel.revision };
  });
}

export async function waitForJoinsReviewReel(w: World, version: number): Promise<void> {
  const deadline = Date.now() + 60_000;
  let lastState = "missing";
  while (Date.now() < deadline) {
    const state = await studioReviewMediaFor(w.db, addressOf(w), "takes", version);
    if (state?.state.state === "finished") return;
    if (state?.state.state === "failed") throw new Error(`takes review copy failed: ${JSON.stringify(state.state.failure)}`);
    lastState = JSON.stringify(state?.state ?? null);
    await Bun.sleep(100);
  }
  throw new Error(`takes review copy never became ready: ${lastState}`);
}

async function newestRound(w: World): Promise<{ readonly stage: string; readonly version: number; readonly ids: readonly string[] } | null> {
  const read = await readStudioProductionRead(w.rt, addressOf(w), { release: w.release, agentGrants: [] });
  const newest = read.view.review.versions.at(-1);
  if (newest === undefined || newest.version.round === undefined) return null;
  return { stage: newest.version.stage, version: newest.version.version, ids: newest.version.round.items.map((item: { readonly shotId: string }) => item.shotId) };
}

async function acceptMeasuredJoins(w: World): Promise<void> {
  const address = addressOf(w);
  await w.db.transaction(async (tx) => {
    const account = `studioAccounts/${address.accountId}`;
    const title = studioTitlePath(address.accountId, address.productionId);
    const [hasAccount, hasTitle] = [await tx.get(account) !== null, await tx.get(title) !== null];
    if (!hasAccount) tx.create(account, { format: "studio-account-v1", email: "owner@example.test" });
    if (!hasTitle) tx.create(title, { format: STUDIO_TITLE_FORMAT, title: "Joins" });
  });
  const person = { kind: "person" as const, accountId: address.accountId };
  const options = { reads: { release: w.release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
  const media = joinsReviewMedia(w);
  try {
    const { rt, version } = await prepareJoinsReviewReel(w, media);
    await waitForJoinsReviewReel(w, version);
    await withArtifactScope({ untilMs: Date.now() + 60_000 }, async () => {
      const view = await readStudioStageCallView(rt, address, person, "bridges", options);
      await recordStageCall(rt, address, { person, call: "accept", clientViewDigest: view.viewDigest, view });
    });
  } finally {
    await media.store.dispose?.();
  }
}

/**
 * Runs the real driver, and a person's calls at the engine, until the stitched passage P1 is passed (or the turns run out): the stills
 * of the shots that can be made, their round, the takes, their round, then SH04's still cut from SH03's accepted take, its round and its
 * take. Returns what the driver made, in order, as `artifact:shot`; the still it cut is `passage-still:SH04`. `owner` is the person who
 * opens the rounds (the production's owner, for a world over a lane's own production).
 */
export async function driveJoinsToPassage(w: World, owner = OWNER, passageStill?: NonNullable<StudioProductionDeps["passageStill"]>, stopAtTechnicalPass = false): Promise<readonly string[]> {
  const address = addressOf(w);
  await acceptStage(w.db, "references", undefined, address, owner);
  await acceptStage(w.db, "shot-plan", undefined, address, owner);
  const made: string[] = [];
  const decided = new Set<string>();
  const deps: StudioProductionDeps = {
    ...DEPS, passageStill: passageStill ?? (async (...args) => {
      const cut = await extractStudioPassageStill(...args);
      if (cut.kind === "made") made.push(`passage-still:${args[2]}`);
      return cut;
    })
  };
  for (let turn = 0; turn < 10; turn++) {
    const payloads = (await makeAll(w, deps)).map((payload) => `${payload.artifact}:${payload.shotId}`);
    made.push(...payloads);
    let current = await newestRound(w);
    if (current !== null && current.stage === "still" && !decided.has(`still:${current.version}`)) {
      decided.add(`still:${current.version}`);
      await decide(w.db, w.release, APPROVER, current.version, { vector: current.ids.map((shotId) => ({ shotId, decision: "approve" as const })) }, address);
      continue;
    }
    if (current === null || current.stage !== "take") {
      const takes = made.filter((entry) => entry.startsWith("take:")).map((entry) => entry.slice(5)).filter((shotId) => !decided.has(`take:${shotId}`));
      if (takes.length > 0) {
        await acceptStage(w.db, "takes", w.release, address, owner);
        await openStudioTakeRound(w.db, address, { ...opening(w.release, owner), shotIds: takes }, OPTIONS);
        current = await newestRound(w);
      }
    }
    if (current !== null && current.stage === "take" && !decided.has(`take-round:${current.version}`)) {
      decided.add(`take-round:${current.version}`);
      for (const shotId of current.ids) decided.add(`take:${shotId}`);
      await decide(w.db, w.release, APPROVER, current.version, { vector: current.ids.map((shotId) => ({ shotId, decision: "approve" as const })) }, address);
      continue;
    }
    await driveStudioProduction(w, deps);
    // The passage's measuring gate is measured by the loop (joins/gate-actions.ts); the driver then resolves the unit it has passed.
    await advanceStudio(w.db, address, w.rt);
    await driveStudioProduction(w, deps);
    const view = await readStudioWorkflow(w.db, address, { release: w.release });
    const passage = view.graph?.stations.flatMap((station) => station.units).find((unit) => unit.id === "passage/P1");
    if (passage?.gates.find((gate) => gate.id === "technical")?.status === "passed" && passage.gates.find((gate) => gate.id === "review")?.status !== "passed") {
      if (stopAtTechnicalPass) break;
      await acceptMeasuredJoins(w);
      await driveStudioProduction(w, deps);
    }
    if ((await joinsUnitStatuses(w))["passage/P1"] === "passed") break;
  }
  return made;
}
