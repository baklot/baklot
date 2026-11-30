import { expect, test } from "bun:test";
import type { Json } from "../../src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { captureStudioAudioConsent, studioAudioReviewConsent } from "../../src/hosted/studio/audio/consent.ts";
import { STUDIO_RECORDING_LINEAGE, studioContentLineage, studioRecordingRefsIn } from "../../src/hosted/studio/audio/lineage.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { rederiveStudioEditDecision } from "../../src/hosted/studio/edit-decision.ts";
import { studioAudioFirstCut } from "../../src/hosted/studio/editorial/audio-cut.ts";
import { AUDIO_CLOCK, AUDIO_ID, audioRecordingFixture } from "./fixtures/audio-recording.ts";

const at = () => new Date(AUDIO_CLOCK()).toISOString();

async function cutOf(w: Awaited<ReturnType<typeof audioRecordingFixture>>) {
  await w.grant();
  const added = await addStudioRecording(w.rt, w.address, w.input);
  await ensureStudioTitle(w.db, w.address, "A recorded conversation");
  const recording = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
  const cut = studioAudioFirstCut([{ recordingId: AUDIO_ID, order: 1, file: recording, frames: 60 }], new Map(), 30);
  if (!cut) throw new Error("audio cut missing");
  return { recording, cut };
}

test("every revision the store writes lists the takes its content names, and the walk from the edit decision reaches them", async () => {
  const w = await audioRecordingFixture();
  try {
    const { recording, cut } = await cutOf(w);
    const write = (artifactId: "timeline" | "sound-edit", content: unknown) => writeStudioArtifact(w.db, {
      ...w.address, artifactId, type: artifactId, baseRevision: null, content: content as Json, author: w.person, origin: "human_edit", summary: "The audio cut",
      lineage: { from: "sources", refs: [recording] },
    }, { clock: AUDIO_CLOCK });
    await write("timeline", cut.timeline);
    await write("sound-edit", cut.soundEdit);
    // Each writer declares the take it was cut from. The store adds that take as an input, and refuses a declaration that omits a take the content names.
    for (const id of ["timeline", "sound-edit"] as const) {
      const revision = await readStudioArtifact(w.db, { ...w.address, artifactId: id });
      expect(revision?.revision.inputs, id).toContainEqual(recording);
    }
    await rederiveStudioEditDecision(w.db, w.address, { clock: AUDIO_CLOCK });
    const edit = await readStudioArtifact(w.db, { ...w.address, artifactId: "edit-decision" });
    if (!edit) throw new Error("edit decision missing");
    const scope = { refs: [{ artifactId: "edit-decision", revision: edit.revision.revision, digest: edit.revision.digest }], digests: [] };
    const snapshot = await captureStudioAudioConsent(w.db, w.address, scope);
    expect(await studioAudioReviewConsent(w.db, w.address, at(), snapshot, scope)).toEqual({ covered: true });
    await w.withdraw();
    const held = await studioAudioReviewConsent(w.db, w.address, at(), await captureStudioAudioConsent(w.db, w.address, scope), scope);
    expect(held).toMatchObject({ covered: false, reason: "rights_withdrawn" });
  } finally { await w.close(); }
}, 60_000);

for (const artifactId of ["timeline", "sound-edit"] as const) {
  test(`${artifactId} writer refuses an unrelated declared source when content names a take`, async () => {
    const w = await audioRecordingFixture();
    try {
      const { cut } = await cutOf(w);
      const unrelated = await readStudioArtifact(w.db, { ...w.address, artifactId: "constraints" });
      if (!unrelated) throw new Error("missing unrelated constraints revision");
      const { revision, digest } = unrelated.revision;
      await expect(writeStudioArtifact(w.db, {
        ...w.address, artifactId, type: artifactId, baseRevision: null,
        content: (artifactId === "timeline" ? cut.timeline : cut.soundEdit) as unknown as Json,
        author: w.person, origin: "human_edit", summary: "The audio cut",
        lineage: { from: "sources", refs: [{ artifactId: "constraints", revision, digest }] },
      }, { clock: AUDIO_CLOCK })).rejects.toThrow("artifact lineage omits a content-visible source");
    } finally { await w.close(); }
  }, 60_000);
}

test("content lineage resolves a passage by its digest and a picture timeline names and reads nothing", async () => {
  const w = await audioRecordingFixture();
  try {
    const { recording, cut } = await cutOf(w);
    expect(await studioContentLineage(w.db, w.address, "timeline", cut.timeline)).toEqual([recording]);
    // A passage whose digest no take has is refused: the lineage never invents a take and never records a timeline without one.
    const other = { ...cut.timeline, items: cut.timeline.items.map((item) => item.kind === "passage" ? { ...item, digest: `sha256:${"1".repeat(64)}` } : item) };
    await expect(studioContentLineage(w.db, w.address, "timeline", other)).rejects.toThrow("a passage names no recorded take");
    const picture = { schemaVersion: 1, fps: 30, items: [{ kind: "composite", shotId: "S1", digest: `sha256:${"2".repeat(64)}`, durationInFrames: 30 }], transitions: [] };
    let reads = 0;
    const counting = { get: <T>(path: string) => { reads++; return w.db.get<T>(path); } };
    expect(await studioContentLineage(counting, w.address, "timeline", picture)).toEqual([]);
    expect(reads).toBe(0);
    expect(studioRecordingRefsIn(picture)).toEqual([]);
    // A picture production's timeline with a passage (narration over a cut) is neither resolved nor refused.
    const pictureWorld = await audioRecordingFixture({ picture: true });
    try {
      expect(await studioContentLineage(pictureWorld.db, pictureWorld.address, "timeline", { ...cut.timeline })).toEqual([]);
    } finally { await pictureWorld.close(); }
    expect(STUDIO_RECORDING_LINEAGE.timeline).toEqual({ from: "content" });
  } finally { await w.close(); }
}, 60_000);
