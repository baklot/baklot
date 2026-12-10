/**
 * A production whose person speaks a recorded line, reached the way an owner reaches it: F3 owned by the account, its cast given a speaking
 * character, SH02 conditioned on that character's recorded line, the references and the shot list accepted, and every still made so the
 * Sources round is open. The Sources decision is then taken through the front door (`sourcesDecision`), so the price it records is the one
 * the page printed, never one a test wrote.
 */
import { MemoryStateDatabase } from "../../../src/hosted/memory-state.ts";
import type { StudioRuntime } from "../../../src/hosted/studio/contract.ts";
import { readStudioProductionView } from "../../../src/hosted/studio/controller.ts";
import { studioApprovedShotStudy } from "../../../src/hosted/studio/graph.ts";
import { studioPrepareStageDecision, studioRecordStageDecision } from "../../../src/hosted/studio/front-door.ts";
import { STUDIO_STAGE_NOTE_HEAD_FORMAT } from "../../../src/hosted/studio/kind.ts";
import { readStudioStageCallView } from "../../../src/hosted/studio/stage-view.ts";
import { studioStageNotePath, studioStageNotesHeadPath } from "../../../src/hosted/studio/stage-calls.ts";
import { studioDigest } from "../../../src/hosted/studio/contract.ts";
import { ACCOUNT, ADDRESS, FLOW_TAKE_FRAMES, RoutedTransport, clock, person, runtimeOf } from "./produce-flow.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../../src/hosted/studio/title.ts";
import { passkeyResponse, testPasskeyVerifier } from "./greenlight-passkey.ts";
import { passIntentGates, spend, stillRoundOpen, studioRuntime, variedStills, type World } from "./l-prod-world.ts";
import { F3_CUE_IDS, F3_SHOT_IDS, f3Documents, seedF3 } from "./produce-production.ts";
import { setCaps } from "./l-prod-audio-spend.ts";
import { bytesOf, writeMedia } from "./l-prod-audio-world.ts";

export const HERO = "hero";
export const SPOKEN_LINE = "d1";
/** The voice file the shot list conditions SH02's performance on. */
export const VOICE_BYTES = bytesOf("the hero's recorded line");
export const CAP = 5_000_000;

const author = { kind: "person" as const, accountId: ACCOUNT };

export interface SpeakingWorld extends World {
  readonly owner: { readonly kind: "person"; readonly accountId: string };
  readonly options: { readonly reads: { readonly release: World["release"]; readonly agentGrants: readonly [] }; readonly hasPasskey: true; readonly timeZone: "UTC" };
}

/** The world's runtime with the media store the stage pages and the starts enumerator ask: it holds nothing, which is all they read here. */
const withMedia = (rt: StudioRuntime): StudioRuntime => ({ ...rt, media: { store: { async stat() { return null; } } } as never });

export async function speakingWorld(): Promise<SpeakingWorld> {
  // Author the speaking shot before seeding, so its board study and the board are derived from its current inputs.
  const inputAudioDigest = await writeDigest();
  const documents = f3Documents({ generatedTakeFrames: FLOW_TAKE_FRAMES }).map(({ artifactId, type, content }) => {
    if (content === null || typeof content !== "object" || Array.isArray(content)) throw new Error(`invalid fixture document ${artifactId}`);
    if (artifactId === "cast") {
      const members = content.members;
      if (!Array.isArray(members)) throw new Error("invalid fixture cast");
      return { artifactId, type, content: { schemaVersion: 1, members: [...members, { role: "character", id: HERO, name: "Hero", visualIdentity: "A woman in a green coat.", voice: { provider: "elevenLabs", voiceId: "hero-voice-1", settings: { use_speaker_boost: true } } }] } };
    }
    if (artifactId === "shot-contract/SH02") {
      return { artifactId, type, content: {
        ...content,
        performance: {
          source: { kind: "generated" }, characters: { kind: "present", ids: [HERO] },
          audio: {
            mode: "audio_conditioned_performance", sceneIntent: "The hero speaks.", dialogue: [{ id: SPOKEN_LINE, speakerId: HERO, text: "The room is bright.", language: "en" }],
            subject: { kind: "fictional", characterId: HERO }, inputAudioDigest, qualificationDigest: `sha256:${"3".repeat(64)}`,
          },
        },
      } };
    }
    return { artifactId, type, content };
  });
  const db = new MemoryStateDatabase();
  const { release } = await seedF3(db, {
    clock, ownerAccountId: ACCOUNT,
    custom: { address: ADDRESS, documents, shotIds: F3_SHOT_IDS, cueIds: F3_CUE_IDS, mediaDigest: async () => null },
  });
  await passIntentGates(db, release, person(ACCOUNT));
  const approved = await readStudioProductionView(db, ADDRESS, release);
  for (const shotId of F3_SHOT_IDS) {
    const study = studioApprovedShotStudy(approved, shotId);
    if (!study.ok) throw new Error(`the board study for ${shotId} is not approved: ${study.reason}`);
  }
  await db.transaction(async (tx) => {
    tx.create(`studioAccounts/${ACCOUNT}`, { format: "studio-account-v1", email: "owner@example.test" });
    tx.set(studioTitlePath(ACCOUNT, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "The speaking production" });
  });
  const base = { db, release, rt: studioRuntime(db, release), runtime: runtimeOf(release, spend, new RoutedTransport(spend, variedStills())), owner: person(ACCOUNT) };
  await setCaps(base, { "shot-still": 1_000_000, "shot-video": 8_000_000, "lip-sync": CAP, "final-voice": CAP, score: CAP, "sound-effect": CAP });
  // The stills are made before the media store is attached: the studio makes them the same way, and the store is read only by the pages and the price.
  await stillRoundOpen(base);
  return { ...base, rt: withMedia(base.rt), options: { reads: { release: base.release, agentGrants: [] as const }, hasPasskey: true as const, timeZone: "UTC" as const } };
}

async function writeDigest(): Promise<string> {
  const { createHash } = await import("node:crypto");
  return `sha256:${createHash("sha256").update(VOICE_BYTES).digest("hex")}`;
}

/** The hero's recorded line, made current: the voice file the shot list conditions on. */
export async function recordHeroVoice(world: SpeakingWorld): Promise<void> {
  await writeMedia(world, `voice-take/${SPOKEN_LINE}/1`, "voice-take", VOICE_BYTES, true);
}

/** An open note on the Sources round, pinned to a shot's picture and recorded by no call yet: the notes a Send back is about to send. */
export async function noteSources(world: SpeakingWorld, shotId: string): Promise<void> {
  const head = await world.db.get<{ readonly notes: readonly { readonly id: string; readonly answer: boolean; readonly withdrawal: boolean }[] }>(studioStageNotesHeadPath(ADDRESS, "sources"));
  const id = `note_sources_${shotId}`;
  await world.db.transaction(async (tx) => {
    tx.set(studioStageNotePath(ADDRESS, "sources", id), {
      schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId: "sources", madeOn: { version: 1, bindingDigest: studioDigest({ sources: shotId }) },
      anchor: { kind: "object", objectId: shotId, digest: studioDigest({ picture: shotId }) }, author, body: `Change ${shotId}.`, createdAt: new Date(clock()).toISOString(),
    });
    tx.set(studioStageNotesHeadPath(ADDRESS, "sources"), { format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId: "sources", notes: [...(head?.notes ?? []), { id, answer: false, withdrawal: false }] });
  });
}

/** The Sources page as the owner reads it, then the decision through the front door with a passkey: what the page printed is what is recorded. */
export async function sourcesDecision(world: SpeakingWorld, call: "accept" | "send_back") {
  const view = await readStudioStageCallView(world.rt, ADDRESS, world.owner, "sources", world.options);
  const prepared = await studioPrepareStageDecision(world.rt, ADDRESS, { person: world.owner, stageId: "sources", call, viewDigest: view.viewDigest, ...(view.startsDigest === undefined ? {} : { startsDigest: view.startsDigest }) }, world.options);
  await studioRecordStageDecision(world.rt, ADDRESS, { person: world.owner, stageId: "sources", challengeId: prepared.challengeId, response: passkeyResponse(prepared) }, { verifier: testPasskeyVerifier });
  return { view, challengeId: prepared.challengeId };
}

/** The world as a runtime that can check the speech of a synced take would see it: the hold on lip sync is off, so the paths behind it can be proven. No production runtime is this. */
export function speechVerified(world: SpeakingWorld): SpeakingWorld {
  return { ...world, rt: { ...world.rt, lipSyncSpeechVerified: true } };
}
