import { expect, test } from "bun:test";
import type { Json, StateDatabase, StateTransaction } from "../../src/hosted/production-state.ts";
import { prepareStudioArtifactRevision, prepareStudioArtifactWrite, readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioRecordingsThrough } from "../../src/hosted/studio/audio/recording-gate.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { studioCommissionPath } from "../../src/hosted/studio/commission-store.ts";
import { ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { studioArtifactIndexPath } from "../../src/hosted/studio/contract.ts";
import { studioAudioFirstCut } from "../../src/hosted/studio/editorial/audio-cut.ts";
import { AUDIO_CLOCK, AUDIO_ID, audioRecordingFixture } from "./fixtures/audio-recording.ts";

// A picture production's timeline may carry a passage (narration over a cut). Its write must read inside its transaction exactly what a
// passage-less write reads: the commission is read before the transaction, never inside it.

/** Records every read, and whether it was made inside a transaction. The wrapper is registered as reading through the database it wraps. */
function counting(over: StateDatabase) {
  const inside: string[] = [];
  const outside: string[] = [];
  const db: StateDatabase = {
    get: <T>(path: string) => { outside.push(path); return over.get<T>(path); },
    listActions: (accountKey, productionId) => over.listActions(accountKey, productionId),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => over.transaction<T>((tx) => body({
      get: <V>(path: string) => { inside.push(path); return tx.get<V>(path); },
      create: (path, value) => tx.create(path, value),
      set: (path, value) => tx.set(path, value),
      delete: (path) => tx.delete(path),
    })),
  };
  studioRecordingsThrough(db, over);
  return { db, inside, outside };
}

const COMPOSITE = { kind: "composite", shotId: "S1", digest: `sha256:${"2".repeat(64)}`, durationInFrames: 30 };
const PASSAGE = { kind: "passage", passageId: "narration", digest: `sha256:${"3".repeat(64)}`, durationInFrames: 30 };
const picturePlain = { schemaVersion: 1, fps: 30, items: [COMPOSITE], transitions: [] } as unknown as Json;
const picturePassage = { schemaVersion: 1, fps: 30, items: [PASSAGE], transitions: [] } as unknown as Json;
// The shape the audio fixture writes for its constraints; a picture production writes it the same way.
const constraints = { schemaVersion: 1, timebase: { kind: "audio", sampleRate: 48000, envelope: { minSamples: 1, maxSamples: 4800000 } }, prohibitions: [], rightsRequirements: [] } as unknown as Json;

test("a picture timeline with a passage reads inside its transaction exactly what one without a passage reads", async () => {
  const w = await audioRecordingFixture({ picture: true });
  try {
    const commission = studioCommissionPath(w.address);
    const write = (db: StateDatabase, artifactId: string, content: Json) => writeStudioArtifact(db, {
      ...w.address, artifactId, type: "timeline", baseRevision: null, content, author: w.person, origin: "human_edit", summary: "Picture cut",
      lineage: { from: "human_input" },
    }, { clock: AUDIO_CLOCK });

    const plain = counting(w.db);
    await write(plain.db, "timeline-plain", picturePlain);
    const passage = counting(w.db);
    await write(passage.db, "timeline-passage", picturePassage);

    // The passage-less write never reads the commission, so its count is what a picture write made on main. The passage write must match it.
    expect(passage.inside.length).toBe(plain.inside.length);
    expect(plain.inside).not.toContain(commission);
    expect(passage.inside).not.toContain(commission);
    // The medium is read before the transaction, once, and only by the write whose lineage depends on it.
    expect(plain.outside).not.toContain(commission);
    expect(passage.outside.filter((path) => path === commission)).toHaveLength(1);
  } finally { await w.close(); }
}, 60_000);

test("a picture write that names no take and declares no source reads no commission at all", async () => {
  const w = await audioRecordingFixture({ picture: true });
  try {
    const commission = studioCommissionPath(w.address);
    const counted = counting(w.db);
    await writeStudioArtifact(counted.db, {
      ...w.address, artifactId: "constraints-picture", type: "constraints", baseRevision: null, content: constraints,
      author: w.person, origin: "human_edit", summary: "Picture constraints", lineage: { from: "human_input" },
    }, { clock: AUDIO_CLOCK });
    expect(counted.inside).not.toContain(commission);
    expect(counted.outside).not.toContain(commission);
    const prepared = await prepareStudioArtifactWrite(w.db, {
      ...w.address, artifactId: "constraints-picture-b", type: "constraints", baseRevision: null, content: constraints,
      author: w.person, origin: "human_edit", summary: "Picture constraints", lineage: { from: "human_input" },
    });
    expect(prepared.medium).toBeNull();
  } finally { await w.close(); }
}, 60_000);

test("an audio timeline's passage still resolves to its take inside the transaction, and reads that take's index there", async () => {
  const w = await audioRecordingFixture();
  try {
    await w.grant();
    const added = await addStudioRecording(w.rt, w.address, w.input);
    await ensureStudioTitle(w.db, w.address, "A recorded conversation");
    const recording = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
    const cut = studioAudioFirstCut([{ recordingId: AUDIO_ID, order: 1, file: recording, frames: 60 }], new Map(), 30);
    if (!cut) throw new Error("audio cut missing");
    const counted = counting(w.db);
    const revision = await writeStudioArtifact(counted.db, {
      ...w.address, artifactId: "timeline", type: "timeline", baseRevision: null, content: cut.timeline as unknown as Json,
      author: w.person, origin: "human_edit", summary: "The audio cut", lineage: { from: "sources", refs: [recording] },
    }, { clock: AUDIO_CLOCK });
    expect(revision.inputs).toContainEqual(recording);
    expect(counted.inside).toContain(studioArtifactIndexPath(w.address.accountId, w.address.productionId, "recording"));
    expect(counted.inside).not.toContain(studioCommissionPath(w.address));
    expect(counted.outside).toContain(studioCommissionPath(w.address));
  } finally { await w.close(); }
}, 60_000);

test("a write whose lineage depends on the medium is refused when the medium was not read before its transaction", async () => {
  const w = await audioRecordingFixture({ picture: true });
  try {
    const at = new Date(AUDIO_CLOCK()).toISOString();
    const prepared = await prepareStudioArtifactWrite(w.db, {
      ...w.address, artifactId: "timeline-passage", type: "timeline", baseRevision: null, content: picturePassage,
      author: w.person, origin: "human_edit", summary: "Picture cut", lineage: { from: "human_input" },
    });
    expect(prepared.medium).toBe("picture");
    await expect(w.db.transaction((tx) => prepareStudioArtifactRevision(tx, { ...prepared, medium: null }, at)))
      .rejects.toThrow("the production's medium was not read before this transaction");
    // Prepared with its medium, the same write is accepted. Preparing writes nothing.
    await w.db.transaction((tx) => prepareStudioArtifactRevision(tx, prepared, at));
    expect(await readStudioArtifact(w.db, { ...w.address, artifactId: "timeline-passage" })).toBeNull();
  } finally { await w.close(); }
}, 60_000);
