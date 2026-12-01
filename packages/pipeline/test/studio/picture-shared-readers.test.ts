import { expect, test } from "bun:test";
import type { Json } from "../../src/hosted/production-state.ts";
import { captureStudioAudioConsent } from "../../src/hosted/studio/audio/consent.ts";
import { loadStudioLayers, readStudioEffectiveDocument } from "../../src/hosted/studio/effective.ts";
import { readStudioLayerArtifact, writeStudioLayerArtifacts } from "../../src/hosted/studio/scope-store.ts";
import { AUDIO_CLOCK, audioRecordingFixture } from "./fixtures/audio-recording.ts";

// A picture production that inherits a project asset which has been edited. An edit that declares its base as its source records that base as an
// input, which the consent walk reads for audio productions. These tests pin the reader side: a picture production's layer snapshots, effective
// document and consent do not depend on that input. The stage view's moved-input line does read it; see ~/audio-notes/s1c-readers.md.

const PROJECT = { kind: "project" as const, projectId: "own" };
const CAST_1 = { schemaVersion: 1, members: [{ role: "known_person", id: "other", name: "Other Guest", personId: "other-person", rightsRequired: { likeness: false, voice: true } }] };
const CAST_2 = { schemaVersion: 1, members: [{ role: "known_person", id: "other", name: "Other Guest Revised", personId: "other-person", rightsRequired: { likeness: false, voice: true } }] };

/** A picture production whose project cast was edited once. `withBase` declares the first revision as the edit's source, so the edit records it as its input. */
async function editedProjectCast(withBase: boolean) {
  const w = await audioRecordingFixture({ picture: true });
  const created = await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
    layer: PROJECT, artifactId: "cast", type: "cast", baseRevision: null, content: CAST_1 as unknown as Json, author: w.person,
    origin: "human_edit", summary: "Project cast", lineage: { from: "human_input" },
  }], { clock: AUDIO_CLOCK });
  const base = { artifactId: "cast", revision: created[0]!.revision, digest: created[0]!.digest };
  const lineage = withBase ? { from: "sources" as const, refs: [base] } : { from: "human_input" as const };
  await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
    layer: PROJECT, artifactId: "cast", type: "cast", baseRevision: 1, content: CAST_2 as unknown as Json, author: w.person,
    origin: "human_edit", summary: "Revised project cast", lineage,
  }], { clock: AUDIO_CLOCK });
  return { w, base };
}

test("a picture production's layer snapshots, effective document and consent are the same with or without the base input", async () => {
  const withBase = await editedProjectCast(true);
  const withoutBase = await editedProjectCast(false);
  try {
    const recorded = await readStudioLayerArtifact(withBase.w.db, withBase.w.address.accountId, PROJECT, "cast");
    const plain = await readStudioLayerArtifact(withoutBase.w.db, withoutBase.w.address.accountId, PROJECT, "cast");
    // The precondition: the edit that declares its base records it as an input, and the plain edit records no input.
    expect(recorded?.revision.inputs).toEqual([withBase.base]);
    expect(plain?.revision.inputs).toBeUndefined();

    // Layer snapshots, which feed the effective view, the binding and the currency check, carry the record's digest, revision and inputDigest, not its inputs.
    expect(await loadStudioLayers(withBase.w.db, withBase.w.address)).toEqual(await loadStudioLayers(withoutBase.w.db, withoutBase.w.address));
    expect(await readStudioEffectiveDocument(withBase.w.db, withBase.w.address, "cast"))
      .toEqual(await readStudioEffectiveDocument(withoutBase.w.db, withoutBase.w.address, "cast"));

    // The consent walk is an audio reader: a picture production never walks the inputs of its project records.
    expect(await captureStudioAudioConsent(withBase.w.db, withBase.w.address)).toEqual({ medium: "picture" });
    expect(await captureStudioAudioConsent(withoutBase.w.db, withoutBase.w.address)).toEqual({ medium: "picture" });
  } finally {
    await withBase.w.close();
    await withoutBase.w.close();
  }
}, 60_000);
