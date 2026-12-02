import { expect, test } from "bun:test";
import type { StateDatabase } from "../../src/hosted/production-state.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { assertStudioConsentFence, prepareStudioConsentFence, StudioConsentFenceMoved, StudioConsentHeld, studioConsentCovered } from "../../src/hosted/studio/audio/consent-fence.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { studioArtifactIndexPath, type StudioArtifactIndex } from "../../src/hosted/studio/contract.ts";
import { AUDIO_CLOCK, audioRecordingFixture } from "./fixtures/audio-recording.ts";

const at = () => new Date(AUDIO_CLOCK()).toISOString();

async function world() {
  const w = await audioRecordingFixture();
  await w.grant();
  const added = await addStudioRecording(w.rt, w.address, w.input);
  const lineage = { refs: [{ artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` }], digests: [] };
  return { w, lineage };
}

/** A plan document's index moves, as an edit of the plan does. */
async function moveThePlan(db: StateDatabase, address: { accountId: string; productionId: string }) {
  const path = studioArtifactIndexPath(address.accountId, address.productionId, "cast");
  await db.transaction(async (tx) => {
    const index = await tx.get<StudioArtifactIndex>(path);
    if (index === null) throw new Error("the fixture has a cast");
    const [first] = Object.entries(index.entries);
    if (!first) throw new Error("the fixture's cast has an entry");
    tx.set(path, { ...index, entries: { ...index.entries, [first[0]]: { ...first[1], revision: first[1].revision + 1 } } });
  });
}

test("a picture fence reads nothing inside the transaction", async () => {
  const w = await audioRecordingFixture({ picture: true });
  try {
    const fence = await prepareStudioConsentFence(w.rt, w.address, { refs: [], digests: [] });
    expect(fence).toEqual({ medium: "picture" });
    let reads = 0;
    await assertStudioConsentFence({ get: <T>(path: string) => { reads++; return w.db.get<T>(path); } }, w.address, at(), fence);
    expect(reads).toBe(0);
  } finally { await w.close(); }
});

test("an audio fence holds the act after a withdrawal committed before its transaction", async () => {
  const { w, lineage } = await world();
  try {
    expect(await studioConsentCovered(w.rt, w.address, lineage)).toBe(true);
    const fence = await prepareStudioConsentFence(w.rt, w.address, lineage);
    await w.db.transaction((tx) => assertStudioConsentFence(tx, w.address, at(), fence));
    await w.withdraw();
    await expect(w.db.transaction((tx) => assertStudioConsentFence(tx, w.address, at(), fence))).rejects.toMatchObject({ name: "StudioConsentHeld", reason: "rights_withdrawn" });
    await expect(w.db.transaction((tx) => assertStudioConsentFence(tx, w.address, at(), fence))).rejects.toBeInstanceOf(StudioConsentHeld);
    expect(await studioConsentCovered(w.rt, w.address, lineage)).toBe(false);
  } finally { await w.close(); }
}, 60_000);

test("an unrelated plan write reads as a moved binding and not as held consent, and a derived write does not move the fence", async () => {
  const { w, lineage } = await world();
  try {
    const fence = await prepareStudioConsentFence(w.rt, w.address, lineage);
    // Captions are made from transcripts: writing them while a copy is being made must not fail the copy.
    await writeStudioArtifact(w.db, { lineage: { from: "human_input" },
      ...w.address, artifactId: "captions", type: "captions", baseRevision: null, author: w.person, origin: "human_edit", summary: "Captions",
      content: { schemaVersion: 1, timingSource: "narration_cues", cues: [{ cueId: "c1", text: "Hello", fromFrame: 0, toFrame: 30 }] },
    }, { clock: AUDIO_CLOCK });
    await w.db.transaction((tx) => assertStudioConsentFence(tx, w.address, at(), fence));
    await moveThePlan(w.db, w.address);
    await expect(w.db.transaction((tx) => assertStudioConsentFence(tx, w.address, at(), fence))).rejects.toBeInstanceOf(StudioConsentFenceMoved);
    await expect(w.db.transaction((tx) => assertStudioConsentFence(tx, w.address, at(), fence))).rejects.toMatchObject({ message: "binding_moved" });
  } finally { await w.close(); }
}, 60_000);
