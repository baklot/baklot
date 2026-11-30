import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactType } from "../../../../packages/core/src/studio/common.ts";
import type { Json, StateDatabase } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import type { StudioAddress } from "../../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { toneWav } from "../../../../packages/assembly/test/program-fixtures.ts";

export const AUDIO_TITLE = "A Closer Listen";
export const GUEST_ID = "ana-ruiz";

interface AudioDocument { readonly artifactId: string; readonly type: ArtifactType; readonly content: Json }

/** Synthetic documents for the local production; every line belongs to one recording. */
export const AUDIO_DOCUMENTS: readonly AudioDocument[] = [
  { artifactId: "brief", type: "brief", content: { schemaVersion: 1, title: AUDIO_TITLE, purpose: "Hear how a second attempt changed the work.", subject: "A recorded interview with Ana Ruiz.", reason: "Understand what changed.", decision: "Whether to make the episode.", scope: "One episode.", form: "podcast", story: "documentary/interview", container: "episode" } },
  { artifactId: "constraints", type: "constraints", content: { schemaVersion: 1, timebase: { kind: "audio", sampleRate: 48000, envelope: { minSamples: 48000, maxSamples: 48000 * 60 } }, prohibitions: [], rightsRequirements: [] } },
  {
    artifactId: "cast", type: "cast", content: {
      schemaVersion: 1, members: [
        { role: "narrator", id: "narrator", name: "Narrator", provider: "elevenLabs", voiceId: "voice-1" },
        { role: "known_person", id: "guest", name: "Ana Ruiz", personId: GUEST_ID, rightsRequired: { likeness: false, voice: true } },
      ]
    }
  },
  { artifactId: "canon", type: "canon", content: { schemaVersion: 1, scope: "production", entries: [] } },
  {
    artifactId: "beats", type: "beats", content: {
      schemaVersion: 1, beats: [
        { id: "B01", order: 1, purpose: "Ask about the first attempt." },
        { id: "B02", order: 2, purpose: "Ask what changed." },
      ]
    }
  },
  {
    artifactId: "script", type: "script", content: {
      schemaVersion: 1, scenes: [
        { id: "S01", heading: "The first attempt", argumentPurpose: "Open the interview.", beatIds: ["B01"] },
        { id: "S02", heading: "The second attempt", argumentPurpose: "Hear what changed.", beatIds: ["B02"] },
      ], lines: [
        { id: "L01", beatId: "B01", text: "What happened on the first attempt?" },
        { id: "L02", beatId: "B02", text: "What did you change?" },
      ]
    }
  },
  {
    artifactId: "voice-direction", type: "voice-direction", content: {
      schemaVersion: 1, lines: [
        { lineId: "L01", speakerId: "guest", pauses: "1 second" }, { lineId: "L02", speakerId: "guest", pauses: "1 second" },
      ]
    }
  },
  {
    artifactId: "recording-plan", type: "recording-plan", content: {
      schemaVersion: 1, recordings: [
        { id: "R01", order: 1, segmentId: "S01", where: "Studio", speakerIds: ["guest"], lineIds: ["L01"], targetSeconds: 6 },
        { id: "R02", order: 2, segmentId: "S02", where: "Remote", speakerIds: ["guest"], lineIds: ["L02"], targetSeconds: 6 },
      ]
    }
  },
  { artifactId: "audio-relation/R01~R02", type: "audio-relation", content: { schemaVersion: 1, id: "R01~R02", from: "R01", to: "R02", intent: "The answer carries into the next question.", relation: "j_cut", overlapSamples: 72000 } },
  { artifactId: "deliverables", type: "deliverables", content: { schemaVersion: 1, outputs: { "master/audio": { kind: "sound", mixTarget: "apple-podcasts" } } } },
  { artifactId: "directions", type: "directions", content: { schemaVersion: 1, alternatives: { intimate: { text: "Close, conversational voices over a restrained instrumental bed." } }, chosen: "intimate" } },
];

/** The only writes here are to the local stack's in-memory production. */
export async function seedAudioDocuments(db: StateDatabase, address: StudioAddress): Promise<void> {
  const author = { kind: "person" as const, accountId: address.accountId };
  for (const document of AUDIO_DOCUMENTS) {
    const previous = await readStudioArtifact(db, { ...address, artifactId: document.artifactId });
    await writeStudioArtifact(db, { ...address, ...document, baseRevision: previous?.revision.revision ?? null, author, origin: "human_edit", summary: "Local audio proof", lineage: { from: "human_input" } });
  }
}


/** An actual local WAV, not an invented recording or a request to a voice provider. */
export async function proofWav(seconds = 6, hertz = 440): Promise<{ readonly bytes: Uint8Array; readonly hex: string }> {
  const dir = await mkdtemp(join(tmpdir(), "l-ij-audio-"));
  try {
    const file = join(dir, "recording.wav");
    toneWav(file, seconds, hertz, -18);
    // A recording settles at its end: a tone stopped at full level is the abrupt ending the audio check refuses.
    const faded = join(dir, "faded.wav");
    const fade = Bun.spawnSync(["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", file, "-af", `afade=t=out:st=${Math.max(0, seconds - 1)}:d=1`, "-c:a", "pcm_s16le", faded]);
    if (fade.exitCode !== 0) throw new Error(`the proof recording could not be faded: ${fade.stderr.toString()}`);
    const bytes = await readFile(faded);
    return { bytes, hex: createHash("sha256").update(bytes).digest("hex") };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
