import { expect, test } from "bun:test";
import type { Json } from "../../src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import type { StudioProposalRecord } from "../../src/hosted/studio/contract.ts";
import { studioProposalPageView, type StudioProposalView } from "../../src/hosted/studio/views.ts";
import { audioRecordingFixture, AUDIO_CLOCK } from "./fixtures/audio-recording.ts";

test("a proposal cannot return a recording-derived script diff after consent withdrawal", async () => {
 const w = await audioRecordingFixture();
 try {
  await w.grant();
  const added = await addStudioRecording(w.rt, w.address, w.input);
  const recording = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
  const before = await readStudioArtifact(w.db, { ...w.address, artifactId: "script" });
  if (!before || before.content === null) throw new Error("script missing");
  const script = await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [recording] }, ...w.address, artifactId: "script", type: "script", baseRevision: before.revision.revision, content: before.content as Json, author: w.person, origin: "human_edit", summary: "Script based on a recording", inputs: [recording] }, { clock: AUDIO_CLOCK });
  const record = { request: { target: { artifactId: "script", baseRevision: script.revision } } } as StudioProposalRecord;
  const view: StudioProposalView = { proposalId: "proposal", status: "proposed", request: { text: "Revise", baseRevision: script.revision }, interpreterLine: null, refusal: null, clarification: null, diff: [{ op: "set", path: "/lines/0/text", before: "Private words", after: "Private revision" }], preflight: null, goesOutOfDate: [], paidRegeneration: "none", decision: null };
  expect(JSON.stringify(await studioProposalPageView(w.db, w.address, record, view))).toContain("Private words");
  await w.withdraw();
  await expect(studioProposalPageView(w.db, w.address, record, view)).rejects.toMatchObject({ code: "not_found" });
 } finally { await w.close(); }
});
