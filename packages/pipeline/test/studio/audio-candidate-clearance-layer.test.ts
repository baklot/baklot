import { expect, test } from "bun:test";
import { prepareStudioConsentFence, StudioConsentHeld, withStudioConsentClearance } from "../../src/hosted/studio/audio/consent-fence.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { AUDIO_CLOCK, audioRecordingFixture } from "./fixtures/audio-recording.ts";

// The candidate clearance alone: the consent check that `completeAgentCandidate` and the editorial commit run before their act.
// No work-fence check is in this path, so a refusal here is the clearance's own.
test("the candidate clearance refuses alone: a withdrawn take stops the act before it runs", async () => {
  const w = await audioRecordingFixture();
  try {
    await w.grant();
    const added = await addStudioRecording(w.rt, w.address, w.input);
    const take = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
    const fence = await prepareStudioConsentFence(w.rt, w.address, { refs: [take], digests: [] });
    const at = new Date(AUDIO_CLOCK()).toISOString();
    let acted = 0;
    const act = async () => { acted++; };
    await w.db.transaction((raw) => withStudioConsentClearance(raw, w.address, at, fence, act));
    expect(acted).toBe(1);
    await w.withdraw();
    const error: unknown = await w.db.transaction((raw) => withStudioConsentClearance(raw, w.address, at, fence, act)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StudioConsentHeld);
    expect(acted).toBe(1);
    expect((error as Error).stack).toContain("withStudioConsentClearance");
    expect((error as Error).stack).not.toContain("assertAgentWorkFenceInTransaction");
  } finally { await w.close(); }
}, 120_000);
