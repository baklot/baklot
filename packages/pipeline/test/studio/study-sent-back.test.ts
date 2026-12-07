import { expect, test } from "bun:test";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { pinStageNote, recordStageCall } from "../../src/hosted/studio/stage-calls.ts";
import { readStudioStageCallView } from "../../src/hosted/studio/stage-view.ts";
import { studioStudySentBackSince } from "../../src/hosted/studio/study-feedback.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { ADDRESS, OWNER, clock, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";

const options = { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };

test("a study is sent back when its stage is sent back with a note after it was made, and not before", async () => {
  const db = await startedProduction();
  await db.transaction(async (tx) => { tx.set(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Test production" }); });
  let now = clock();
  const rt = runtimeOver(db, null, () => now);
  const madeAt = new Date(now - 60_000).toISOString();
  expect(await studioStudySentBackSince(rt, ADDRESS, "pages", madeAt)).toBe(false);
  const view = await readStudioStageCallView(rt, ADDRESS, OWNER, "pages", options);
  await pinStageNote(rt, ADDRESS, { person: OWNER, clientViewDigest: view.viewDigest, view, body: "Warmer light.", expectedEpoch: null });
  const noted = await readStudioStageCallView(rt, ADDRESS, OWNER, "pages", options);
  // A note on its own sends nothing back.
  expect(await studioStudySentBackSince(rt, ADDRESS, "pages", madeAt)).toBe(false);
  await recordStageCall(rt, ADDRESS, { person: OWNER, call: "send_back", clientViewDigest: noted.viewDigest, view: noted });
  // The study made a minute before the send back is the one rejected; one made after it answers the send back.
  expect(await studioStudySentBackSince(rt, ADDRESS, "pages", madeAt)).toBe(true);
  now += 60_000;
  expect(await studioStudySentBackSince(rt, ADDRESS, "pages", new Date(now + 1).toISOString())).toBe(false);
});
