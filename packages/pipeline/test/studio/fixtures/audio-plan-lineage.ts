import { seedAudioDocuments } from "../../../../../apps/studio/proof/fixtures/l-ij-audio.ts";
import type { StudioReviewSource } from "../../../../core/src/studio/review-media.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../src/hosted/studio/artifact-store.ts";
import { studioAnimaticEvidencePath } from "../../../src/hosted/studio/animatic-record.ts";
import { addStudioRecording, type StudioRecordingInput } from "../../../src/hosted/studio/audio/recordings.ts";
import { studioArtifactRevisionPath, type StudioPerson, type StudioRuntime } from "../../../src/hosted/studio/contract.ts";
import type { StudioAddress } from "../../../src/hosted/studio/controller-core.ts";
import type { StateDatabase } from "../../../src/hosted/production-state.ts";
import type { StudioMediaStore } from "../../../src/hosted/studio/media-ports.ts";
import { recompileStudioPlan } from "../../../src/hosted/studio/controller.ts";
import { readStudioLayerArtifact, studioLayerArtifactRevisionPath, writeStudioLayerArtifacts } from "../../../src/hosted/studio/scope-store.ts";
import { AUDIO_CLOCK } from "./audio-recording.ts";

interface AudioFixture {
 readonly db: StateDatabase;
 readonly rt: StudioRuntime;
 readonly address: StudioAddress;
 readonly person: StudioPerson;
 readonly input: StudioRecordingInput;
 grant(subject?: string): Promise<unknown>;
}

/** A compiled plan inherits a project cast copied from a cast that cites a recording. */
export async function inheritedRecordingPlan(w: AudioFixture) {
 await seedAudioDocuments(w.db, w.address);
 await w.grant("ana-ruiz");
 const recording = await addStudioRecording(w.rt, w.address, { ...w.input, recordingId: "R01" });
 const cast = await readStudioArtifact(w.db, { ...w.address, artifactId: "cast" });
 if (!cast) throw new Error("source cast missing");
 const recordingRef = { artifactId: recording.artifactId, revision: recording.revision, digest: `sha256:${w.input.hex}` };
 const layer = { kind: "project" as const, projectId: "own" };
 await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
  lineage: { from: "human_input" },
  layer, artifactId: "cast", type: "cast", baseRevision: null,
  content: { schemaVersion: 1, members: [{ role: "known_person", id: "other", name: "Other Guest", personId: "other-person", rightsRequired: { likeness: false, voice: true } }] },
  author: w.person, origin: "human_edit", summary: "Project cast",
 }], { clock: AUDIO_CLOCK });
 const shared = await readStudioLayerArtifact(w.db, w.address.accountId, layer, "cast");
 if (!shared) throw new Error("project cast missing");
 const copy = { productionId: w.address.productionId, artifactId: "cast", revision: cast.revision.revision, digest: cast.revision.digest };
 await w.db.transaction(async (tx) => {
  tx.set(studioArtifactRevisionPath(w.address.accountId, w.address.productionId, "cast", cast.revision.revision), { ...cast.revision, inputs: [recordingRef] });
  tx.set(studioLayerArtifactRevisionPath(w.address.accountId, layer, "cast", shared.revision.revision), {
   ...shared.revision, origin: "change_request", proposalId: "share-test", inputs: [{ artifactId: copy.artifactId, revision: copy.revision, digest: copy.digest }], copiedFrom: copy,
  });
 });
 const compiled = await recompileStudioPlan(w.db, w.address, { clock: AUDIO_CLOCK });
 if (compiled.failures.length || !compiled.pointer) throw new Error(`plan compile failed: ${JSON.stringify(compiled.failures)}`);
 return { plan: { artifactId: "production-plan", revision: compiled.pointer.revision, digest: compiled.pointer.digest }, recording: recordingRef };
}

export async function inheritedRecordingRough(w: AudioFixture & { readonly store: StudioMediaStore }) {
 const { plan, recording } = await inheritedRecordingPlan(w);
 const timeline = "{\"fixture\":\"listening rough\"}";
 const media = await w.store.put({ ...w.address, unitId: "intent", operation: "nested-plan-rough" }, Buffer.from(timeline), "audio/mp4");
 const rough = { artifactId: "animatic", revision: 1, digest: media.digest };
 await writeStudioArtifact(w.db, {
  lineage: { from: "sources", refs: [plan] },
  ...w.address, artifactId: rough.artifactId, type: "animatic", baseRevision: null, content: null,
  digest: rough.digest, author: w.person, origin: "human_edit", summary: "Listening rough from inherited cast", inputs: [plan],
 }, { clock: AUDIO_CLOCK });
 const source: StudioReviewSource = {
  schemaVersion: 1, productionId: w.address.productionId, stageId: "screening", version: 1,
  label: "Version 1", title: "The listening rough", rate: 25, frames: 50,
  programs: [{ key: "DEFAULT_MEDIA", digest: rough.digest, mediaType: "audio/mp4" }],
  tracks: [{
   id: "A1", kind: "Audio", label: "Voices", items: [{
    id: "line", label: "Line", description: null, start: 0, duration: 50,
    source: { ...rough, start: 0, duration: 50 },
   }]
  }], markers: [], joins: null,
 };
 await w.db.transaction(async (tx) => tx.set(studioAnimaticEvidencePath(w.address, 1), {
  format: "studio-animatic-evidence-v1", planRevision: plan.revision,
  measurement: {
   format: "studio-animatic-measurement-v1", animatic: rough,
   plan: { revision: plan.revision, digest: plan.digest, frames: 50, fps: 25 },
   frames: 50, fps: 25, endGapFrames: 0, integratedLufs: -16, truePeakDbtp: -1,
   lines: [{ lineId: "L01", startFrame: 0, endFrame: 50, meanVolumeDb: -20 }],
   bundleDigest: rough.digest, commands: [{ id: "rough", line: "fixture", inputs: ["fixture"], outputSha256: rough.digest }],
  },
  timeline, media: {},
  render: { renderId: `render_${"a".repeat(32)}`, program: { digest: rough.digest, bytes: media.bytes, mediaType: "audio/mp4" } },
  audio: { cueSheet: { rate: 48_000, totalSamples: 96_000, lines: [{ lineId: "L01", recordingId: "R01", startSample: 0, endSample: 96_000 }], relations: [] }, reviewSource: source },
 }));
 return { plan, recording, rough, source, bytes: Buffer.from(timeline) };
}
