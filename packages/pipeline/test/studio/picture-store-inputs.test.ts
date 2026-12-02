import { expect, test } from "bun:test";
import type { ArtifactRef } from "../../../core/src/studio/common.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { AUDIO_CLOCK, audioRecordingFixture } from "./fixtures/audio-recording.ts";

// The store's inputs rule: a picture revision's `inputs` are exactly the caller's, as on main. An audio revision also keeps the sources its
// lineage declares, because the consent walk reads them.

const COMPOSITE = { schemaVersion: 1, fps: 30, items: [{ kind: "composite", shotId: "S1", digest: `sha256:${"2".repeat(64)}`, durationInFrames: 30 }], transitions: [] } as unknown as Json;

async function castRef(db: Parameters<typeof readStudioArtifact>[0], address: { accountId: string; productionId: string }): Promise<ArtifactRef> {
  const cast = await readStudioArtifact(db, { ...address, artifactId: "cast" });
  if (cast === null) throw new Error("the fixture's cast is missing");
  return { artifactId: "cast", revision: cast.revision.revision, digest: cast.revision.digest };
}

test("a picture revision adds no source its lineage declares, and keeps exactly the inputs its caller gave", async () => {
  const w = await audioRecordingFixture({ picture: true });
  try {
    const cast = await castRef(w.db, w.address);
    const write = (artifactId: string, lineage: Parameters<typeof writeStudioArtifact>[1]["lineage"], inputs?: readonly ArtifactRef[]) => writeStudioArtifact(w.db, {
      ...w.address, artifactId, type: "timeline", baseRevision: null, content: COMPOSITE, author: w.person, origin: "human_edit", summary: "Picture cut",
      lineage, ...(inputs === undefined ? {} : { inputs }),
    }, { clock: AUDIO_CLOCK });

    // Declared sources only: the picture revision records no input at all, as main's writer does.
    const declaredOnly = await write("timeline-declared", { from: "sources", refs: [cast] });
    expect(declaredOnly.inputs).toBeUndefined();

    // Caller inputs: exactly those, in the order given, with no declared source appended.
    const withInputs = await write("timeline-inputs", { from: "sources", refs: [cast] }, [cast]);
    expect(withInputs.inputs).toEqual([cast]);
  } finally { await w.close(); }
}, 60_000);

test("an audio revision keeps the sources its lineage declares", async () => {
  const w = await audioRecordingFixture();
  try {
    const cast = await castRef(w.db, w.address);
    const written = await writeStudioArtifact(w.db, {
      ...w.address, artifactId: "timeline-audio", type: "timeline", baseRevision: null, content: COMPOSITE, author: w.person, origin: "human_edit",
      summary: "Audio cut", lineage: { from: "sources", refs: [cast] },
    }, { clock: AUDIO_CLOCK });
    expect(written.inputs).toEqual([cast]);
  } finally { await w.close(); }
}, 60_000);

test("a picture revision written with declared sources is the record the same write makes with a sourceless declaration", async () => {
  const declared = await audioRecordingFixture({ picture: true });
  const sourceless = await audioRecordingFixture({ picture: true });
  try {
    const cast = await castRef(declared.db, declared.address);
    const base = { artifactId: "timeline-same", type: "timeline" as const, baseRevision: null, content: COMPOSITE, origin: "human_edit" as const, summary: "Picture cut" };
    const withSources = await writeStudioArtifact(declared.db, {
      ...declared.address, ...base, author: declared.person, lineage: { from: "sources", refs: [cast] },
    }, { clock: AUDIO_CLOCK });
    const withoutSources = await writeStudioArtifact(sourceless.db, {
      ...sourceless.address, ...base, author: sourceless.person, lineage: { from: "human_input" },
    }, { clock: AUDIO_CLOCK });
    expect(withSources).toEqual(withoutSources);
    expect(withSources.digest).toBe(withoutSources.digest);
    expect(await readStudioArtifact(declared.db, { ...declared.address, artifactId: "timeline-same" }))
      .toEqual(await readStudioArtifact(sourceless.db, { ...sourceless.address, artifactId: "timeline-same" }));
  } finally {
    await declared.close();
    await sourceless.close();
  }
}, 60_000);
