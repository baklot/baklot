import { describe, expect, test } from "bun:test";
import { EgressRefused } from "../server/deps.ts";
import { run, type Lane, type LaneStep } from "../proof/lanes/l-agents.ts";
import { createProviderLaneFakes } from "../proof/lanes/l-prov.ts";
import { testBundleDirectory } from "./bundle.ts";

const LANE_TIMEOUT_MS = 120_000;
/** An address outside loopback (TEST-NET-3). The browser's route answers it, so nothing leaves the machine. */
const OUTSIDE = "http://203.0.113.7";
/** The shared stack's identity, the only part of it the lane reads. The lane drives a stack of its own, so the test opens no other. */
const SHARED = { accountId: "acct_shared", productionId: "prod_shared" };

/** The lane's own browser asks for an image at an address outside loopback, the request browser.test.ts counts on a session. */
const reachOutside: LaneStep = async (lane: Lane) => {
  await lane.session.context.route(`${OUTSIDE}/**`, (route) => route.fulfill({ status: 200, contentType: "image/png", body: Buffer.alloc(0) }));
  await lane.page.setContent(`<!doctype html><img src="${OUTSIDE}/pixel.png" alt="">`, { waitUntil: "load" });
};

/** The lane's own server is asked for a vendor host no wire fake serves. Its guard refuses the request before any network and counts it. */
const reachVendor: LaneStep = async (lane: Lane) => {
  await lane.local.deps.vendorFetch("https://vendor.test.invalid/send").then(
    () => {
      throw new Error("the guard served a host no wire fake serves");
    },
    (error: unknown) => {
      if (!(error instanceof EgressRefused)) throw error;
    },
  );
};

/** The lane on a stack of its own, running the given steps in place of its own. */
async function runLane(steps: readonly LaneStep[]): Promise<readonly string[]> {
  return run({ ...SHARED, providers: await createProviderLaneFakes() }, { steps, bundleDir: await testBundleDirectory() });
}

// lanes.ts checks the shared stack's browser and server after run() returns. These steps act on the stack the lane opened for itself.
describe("the l-agents lane checks the browser and the server it drives itself", () => {
  test("a lane whose own browser and server stay on loopback passes", async () => {
    expect(await runLane([])).toEqual(["0 non-loopback requests"]);
  }, LANE_TIMEOUT_MS);

  test("a request outside loopback from the lane's own browser fails the lane", async () => {
    await expect(runLane([reachOutside])).rejects.toThrow(`lane proof made non-loopback requests: ${OUTSIDE}; refused vendor requests 0`);
  }, LANE_TIMEOUT_MS);

  test("a vendor request that the lane's own server refuses fails the lane", async () => {
    await expect(runLane([reachVendor])).rejects.toThrow("lane proof made non-loopback requests: ; refused vendor requests 1");
  }, LANE_TIMEOUT_MS);
});
