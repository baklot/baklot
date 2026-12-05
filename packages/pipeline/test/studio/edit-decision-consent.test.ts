import { expect, test } from "bun:test";
import type { Json, StateDatabase, StateTransaction } from "../../src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { studioRecordingsThrough } from "../../src/hosted/studio/audio/recording-gate.ts";
import { ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { rederiveStudioEditDecision } from "../../src/hosted/studio/edit-decision.ts";
import { studioAudioFirstCut } from "../../src/hosted/studio/editorial/audio-cut.ts";
import { AUDIO_CLOCK, AUDIO_ID, audioRecordingFixture } from "./fixtures/audio-recording.ts";

async function withCut() {
  const w = await audioRecordingFixture();
  try {
    await w.grant();
    const added = await addStudioRecording(w.rt, w.address, w.input);
    await ensureStudioTitle(w.db, w.address, "A recorded conversation");
    const file = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
    const cut = studioAudioFirstCut([{ recordingId: AUDIO_ID, order: 1, file, frames: 60 }], new Map(), 30)!;
    for (const [artifactId, content] of [["timeline", cut.timeline], ["sound-edit", cut.soundEdit]] as const) {
      await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [file] }, ...w.address, artifactId, type: artifactId, baseRevision: null, content: content as unknown as Json,
        author: w.person, origin: "human_edit", summary: "Cut fixture" }, { clock: AUDIO_CLOCK });
    }
    return w;
  } catch (error) { await w.close(); throw error; }
}

test("rederiving an edit decision refuses a withdrawn source while a covered cut is written", async () => {
  const held = await withCut();
  try {
    await held.withdraw();
    await expect(rederiveStudioEditDecision(held.db, held.address, { clock: AUDIO_CLOCK })).rejects.toMatchObject({ name: "StudioConsentHeld", reason: "rights_withdrawn" });
    expect(await readStudioArtifact(held.db, { ...held.address, artifactId: "edit-decision" })).toBeNull();
  } finally { await held.close(); }
  const covered = await withCut();
  try {
    expect((await rederiveStudioEditDecision(covered.db, covered.address, { clock: AUDIO_CLOCK })).changed).toBe(true);
    expect((await readStudioArtifact(covered.db, { ...covered.address, artifactId: "edit-decision" }))?.revision.inputs?.map((ref) => ref.artifactId)).toEqual(["timeline", "sound-edit"]);
    await covered.withdraw();
    await expect(rederiveStudioEditDecision(covered.db, covered.address, { clock: AUDIO_CLOCK })).rejects.toMatchObject({ name: "StudioConsentHeld", reason: "rights_withdrawn" });
  } finally { await covered.close(); }
}, 60_000);

test("a withdrawal after derivation but before its revision transaction is refused", async () => {
  const w = await withCut();
  try {
    let withdrawn = false;
    const db: StateDatabase = {
      get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
      async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
        let publishedPage = false;
        const result = await w.db.transaction((tx) => body({
          get: tx.get.bind(tx),
          create(path, value) { if (path.includes("/stateValues/studio-document-") && path.includes("/pages/")) publishedPage = true; tx.create(path, value); },
          set: tx.set.bind(tx), delete: tx.delete.bind(tx),
        }));
        if (publishedPage && !withdrawn) { withdrawn = true; await w.withdraw(); }
        return result;
      },
    };
    studioRecordingsThrough(db, w.db);
    await expect(rederiveStudioEditDecision(db, w.address, { clock: AUDIO_CLOCK })).rejects.toMatchObject({ name: "StudioConsentHeld", reason: "rights_withdrawn" });
    expect(withdrawn).toBe(true);
    expect(await readStudioArtifact(w.db, { ...w.address, artifactId: "edit-decision" })).toBeNull();
  } finally { await w.close(); }
}, 60_000);
