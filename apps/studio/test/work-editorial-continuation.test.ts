import { describe, expect, test } from "bun:test";
import { runWorkContinuation } from "../proof/fixtures/work-continuation.ts";
import { testBundleDirectory } from "./bundle.ts";

/**
 * A First cut recorded by hosted agent work in the deployed work job's entry starts its own render in the deployed editorial job's entry,
 * with nothing open and no request made, and the review-open mail of a round opened during that work is sent. The leg runs on the local stack
 * through `startDeployedWork` and `runStudioEditorialJob`, the functions the deployed `main()`s call.
 */
describe("hosted agent work records an editorial candidate", () => {
  test("its render starts and finishes with no stage page open, its live feed entry lands, and review-open mail is sent", async () => {
    const facts = await runWorkContinuation({ bundleDir: await testBundleDirectory() });
    expect(facts.workState).toBe("done");
    expect(facts.render?.state).toBe("finished");
    expect(facts.render?.outcome?.status).toBe("ok");
    expect(facts.launches).toBe(1);
    expect(facts.liveAfter).toBeGreaterThan(facts.liveBefore);
    expect(facts.mailed).toEqual(["reviewer@continuation.example"]);
  }, 600_000);

  test("negative control: without STUDIO_EDITORIAL_JOB in the work job's environment the candidate is recorded and no render starts", async () => {
    const facts = await runWorkContinuation({ bundleDir: await testBundleDirectory(), editorialGroup: false });
    expect(facts.workState).toBe("done");
    expect(facts.candidateId).toMatch(/^cand_/);
    expect(facts.render).toBeNull();
    expect(facts.launches).toBe(0);
  }, 600_000);
});
