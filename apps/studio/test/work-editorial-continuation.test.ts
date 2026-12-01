import { describe, expect, test } from "bun:test";
import net from "node:net";
import { GoogleAuth } from "google-auth-library";
import { RenderWorkerClient } from "../../../packages/bridge/src/render-client.ts";
import { runWorkContinuation, workContinuationRequests } from "../proof/fixtures/work-continuation.ts";
import { testBundleDirectory } from "./bundle.ts";

/**
 * A First cut recorded by hosted agent work in the deployed work job's entry starts its own render in the deployed editorial job's entry,
 * with nothing open and no request made, and the review-open mail of a round opened during that work is sent. The leg runs on the local stack
 * through `startDeployedWork` and `runStudioEditorialJob`, the functions the deployed `main()`s call.
 */
describe("hosted agent work records an editorial candidate", () => {
  test("its render starts and finishes with no stage page open, the render's terminal write itself lands in the live feed, and review-open mail is sent", async () => {
    const facts = await runWorkContinuation({ bundleDir: await testBundleDirectory() });
    expect(facts.workState).toBe("done");
    expect(facts.render?.state).toBe("finished");
    expect(facts.render?.outcome?.status).toBe("ok");
    expect(facts.launches).toBe(1);
    // The change the page learns of is the terminal render write's own: it was written once, and every write of the editorial job has its entry.
    expect(facts.terminalWrites).toBeGreaterThanOrEqual(1);
    expect(facts.missingFeed).toEqual([]);
    expect(facts.mailed).toEqual(["reviewer@continuation.example"]);
    // No stage page was opened and no request asked for the render: the render route was never reached.
    expect(facts.renderRouteRequests).toEqual([]);
    expect(facts.served.filter((request) => /^POST .*\/stages\/[^/]+\/render$/.test(request))).toEqual([]);
    // The Takes reel the seed made went out of date, and the finishing act made it again through the work job's own render tool.
    expect(facts.staleReelRevision).not.toBeNull();
    expect(facts.reelMade).toBe(true);
    expect(facts.reelRevision).toBeGreaterThan(facts.staleReelRevision!);
    expect(facts.renderClientCalls).toBe(0);
    expect(facts.googleReads).toBe(0);
    expect(facts.remoteConnects).toEqual([]);
    // The finished render made the First cut's review read eligible. It is this candidate's read, named by its persisted record (work id and subject), and it has reached some state
    // (queued, running or done, whichever an eager launch left it in). Which trigger launches the work job and the claim itself are the integrated tree's leg (the mounted sweep is D1's).
    expect(facts.eligibleRead).not.toBeNull();
    expect(facts.eligibleRead?.workId).toMatch(/^work_[a-f0-9]{64}$/);
    expect(facts.eligibleRead?.subject).toBe(facts.candidateId);
    expect(["queued", "running", "done"]).toContain(facts.eligibleRead!.stateWhenFound);
    expect(["queued", "running", "done"]).toContain(facts.eligibleRead!.stateAtEnd);
  }, 600_000);


  test("a proof stack that fails to start leaves no outbound trap installed for the next test", async () => {
    const render = RenderWorkerClient.prototype.render;
    const credential = GoogleAuth.prototype.getIdTokenClient;
    const connect = net.Socket.prototype.connect;
    await expect(runWorkContinuation({ bundleDir: "/nonexistent/studio-bundle" })).rejects.toThrow();
    expect(RenderWorkerClient.prototype.render).toBe(render);
    expect(GoogleAuth.prototype.getIdTokenClient).toBe(credential);
    expect(net.Socket.prototype.connect).toBe(connect);
  });
  test("a run whose scratch directory cannot be made gives the outbound traps back, and the next run may take them", async () => {
    const render = RenderWorkerClient.prototype.render;
    const credential = GoogleAuth.prototype.getIdTokenClient;
    const connect = net.Socket.prototype.connect;
    await expect(runWorkContinuation({ scratchRoot: "/nonexistent/scratch-root" })).rejects.toThrow();
    expect(RenderWorkerClient.prototype.render).toBe(render);
    expect(GoogleAuth.prototype.getIdTokenClient).toBe(credential);
    expect(net.Socket.prototype.connect).toBe(connect);
    // Released, not merely restored: a later run is not refused.
    await expect(runWorkContinuation({ bundleDir: "/nonexistent/studio-bundle" })).rejects.not.toThrow("already installed");
  });

  test("a second continuation run while one is running is refused without touching the first run's request log or traps, and the trapped methods are the originals once both calls end", async () => {
    const render = RenderWorkerClient.prototype.render;
    const credential = GoogleAuth.prototype.getIdTokenClient;
    const connect = net.Socket.prototype.connect;
    const bundleDir = await testBundleDirectory();
    const first = runWorkContinuation({ bundleDir, editorialGroup: false });
    const deadline = Date.now() + 120_000;
    while (workContinuationRequests().length === 0 && Date.now() < deadline) await Bun.sleep(20);
    const before = workContinuationRequests();
    expect(before.length).toBeGreaterThan(0);
    try {
      await expect(runWorkContinuation({ bundleDir })).rejects.toThrow("already installed");
      // The refused run reached nothing of the first one: its log is still there, and its traps are still in force.
      expect(workContinuationRequests().slice(0, before.length)).toEqual(before);
      expect(RenderWorkerClient.prototype.render).not.toBe(render);
    } finally {
      const facts = await first;
      expect(facts.served.slice(0, before.length)).toEqual(before);
      expect(facts.workState).toBe("done");
    }
    expect(RenderWorkerClient.prototype.render).toBe(render);
    expect(GoogleAuth.prototype.getIdTokenClient).toBe(credential);
    expect(net.Socket.prototype.connect).toBe(connect);
  }, 600_000);
  test("negative control: without STUDIO_EDITORIAL_JOB in the work job's environment the candidate is recorded and no render starts", async () => {
    const facts = await runWorkContinuation({ bundleDir: await testBundleDirectory(), editorialGroup: false });
    expect(facts.workState).toBe("done");
    expect(facts.candidateId).toMatch(/^cand_/);
    expect(facts.render).toBeNull();
    expect(facts.launches).toBe(0);
    // With no render there is nothing for it to have made eligible: the candidate has no read.
    expect(facts.eligibleRead).toBeNull();
  }, 600_000);
});
