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

/**
 * The render-to-successor proof. Locally nothing wakes queued work except the mounted sweep (the one D1 mounts), so this leg refuses the eager send that follows the First cut's
 * render at the launcher, lets the persisted retry deadline pass on the stack's clock, and calls the mounted `local.sweep()`: the real work entry has to consume the ticket and claim
 * exactly the read the render made eligible.
 */
describe("the work the render made eligible reaches the work job when the eager send is lost", () => {
  const claimsOfRead = (claims: readonly { readonly workId: string }[], workId: string) => claims.filter((claim) => claim.workId === workId).length;

  test("the sweep, once the persisted retry deadline has passed, consumes the refused send's ticket and claims exactly that read", async () => {
    const facts = await runWorkContinuation({ bundleDir: await testBundleDirectory(), successor: { refuseEager: true, sweep: true } });
    const read = facts.eligibleRead!;
    const leg = facts.successor!;
    expect(facts.render?.state).toBe("finished");
    expect(read.workId).toMatch(/^work_[a-f0-9]{64}$/);
    expect(read.subject).toBe(facts.candidateId);
    // The one eager send after the render was refused at the launcher; its ticket records the failure and the persisted retry deadline.
    expect(leg.refusedSends).toBe(1);
    expect(read.stateWhenFound).toBe("queued");
    expect(leg.before.read).toEqual({ workId: read.workId, subject: facts.candidateId, state: "queued" });
    expect(leg.before.launch).toMatchObject({ state: "failed", consumed: false });
    expect(leg.deadlineMs).toBeGreaterThan(0);
    expect(claimsOfRead(leg.before.claims, read.workId)).toBe(0);
    // A sweep before that deadline wakes nothing.
    expect(leg.early!.read.state).toBe("queued");
    expect(leg.early!.started).toBe(leg.before.started);
    expect(claimsOfRead(leg.early!.claims, read.workId)).toBe(0);
    // The clock moved past the deadline, and the sweep's own dispatch started the work job.
    expect(leg.sweptAtMs).toBeGreaterThan(leg.deadlineMs!);
    expect(leg.after.started).toBeGreaterThanOrEqual(leg.before.started + 1);
    // That run's first claim is the read: this work id, this subject, once, under the very ticket the refused send left, which the run consumed. (The run goes on to what the read made claimable.)
    const claimedBySweep = leg.after.claims.slice(leg.before.claims.length);
    expect(claimedBySweep[0]).toMatchObject({ workId: read.workId, kind: "read", subject: facts.candidateId });
    expect(claimedBySweep[0]!.launch).toMatchObject({ attemptId: leg.before.launch!.attemptId, consumed: true });
    expect(claimsOfRead(leg.after.claims, read.workId)).toBe(1);
    expect(leg.after.read.state).not.toBe("queued");
  }, 600_000);

  test("negative control: with the sweep not called the read stays unclaimed", async () => {
    const facts = await runWorkContinuation({ bundleDir: await testBundleDirectory(), successor: { refuseEager: true, sweep: false } });
    const read = facts.eligibleRead!;
    const leg = facts.successor!;
    expect(leg.refusedSends).toBe(1);
    expect(leg.before.launch).toMatchObject({ state: "failed", consumed: false });
    expect(leg.after.read).toEqual({ workId: read.workId, subject: facts.candidateId, state: "queued" });
    expect(claimsOfRead(leg.after.claims, read.workId)).toBe(0);
    expect(leg.after.started).toBe(leg.before.started);
    expect(leg.after.launch).toEqual(leg.before.launch);
  }, 600_000);

  test("negative control: with the eager send not refused it claims the read, and the sweep has nothing to recover, so the read is claimed once and not twice", async () => {
    const facts = await runWorkContinuation({ bundleDir: await testBundleDirectory(), successor: { refuseEager: false, sweep: true } });
    const read = facts.eligibleRead!;
    const leg = facts.successor!;
    expect(leg.refusedSends).toBe(0);
    expect(leg.sendsAfterRender).toBeGreaterThanOrEqual(1);
    expect(claimsOfRead(leg.before.claims, read.workId)).toBe(1);
    expect(leg.before.launch?.consumed).toBe(true);
    expect(claimsOfRead(leg.after.claims, read.workId)).toBe(1);
    // Whatever the sweep claimed after that, the read is not in it.
    expect(leg.after.claims.slice(leg.before.claims.length).map((claim) => claim.workId)).not.toContain(read.workId);
  }, 600_000);
});
