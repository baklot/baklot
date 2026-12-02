import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { productionBudgetPath, type Budget } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import type { Json } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioActJournalPath } from "../../../packages/pipeline/src/hosted/studio/act-journal-store.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../../packages/pipeline/src/hosted/studio/commission.ts";
import { studioDigest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { recompileStudioPlan } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { readStudioResumeAct, readStudioResumeHold, STUDIO_RESUME_HOLD_FORMAT, studioResumeActPath, studioResumeHoldPath } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { seedStudioStarter } from "../../../packages/pipeline/src/hosted/studio/starter.ts";
import { ArchiveResumeObserver } from "../proof/archive-resume-observer.ts";
import { jsonOf, LISTED, OTHER_LISTED, send, signIn, startChangeStack, textOf } from "./integration-change-support.ts";

// #285 over the real routes: a paused production whose own document does not compile is offered Resume without the plan update, which
// releases the hold with nothing named. Local stack only; the vendor fakes are counted to show that nothing was called.

const PRODUCTION_ID = "resume-plan-deferral";
const TITLE = "A production whose plan does not compile";
const HOLD_ID = "0f8c6a52-6f3e-4d55-9c1b-3e7a2b4c5d6e";

/** The starter with its plan compiled, then its script broken, one accepted continuation waiting, and the hold written as a restore leaves it. */
async function seedBroken(db: ArchiveResumeObserver, accountId: string, now: number): Promise<void> {
  const address = { accountId, productionId: PRODUCTION_ID };
  const person = { kind: "person" as const, accountId };
  const clock = () => now;
  const at = new Date(now).toISOString();
  await seedStudioStarter(db, address, person, { clock });
  await ensureStudioTitle(db, address, TITLE);
  await ensureStudioIndexEntry(db, accountId, PRODUCTION_ID, at);
  const compiled = await recompileStudioPlan(db, address, { clock });
  if (compiled.pointer === null) throw new Error(JSON.stringify(compiled.failures));
  const script = await readStudioArtifact(db, { ...address, artifactId: "script" });
  if (script?.content === null || script === null) throw new Error("starter script missing");
  const content = structuredClone(script.content) as unknown as { lines: { beatId: string }[] };
  content.lines[0]!.beatId = "missing-beat";
  await writeStudioArtifact(db, { lineage: { from: "human_input" },
    ...address, artifactId: "script", type: "script", baseRevision: script.pointer.revision,
    content: content as unknown as Json, author: person, origin: "human_edit", summary: "Break a beat reference",
  }, { clock });
  const act = { kind: "plan_assessed" as const, actionId: "held-plan-assessment" };
  const key = studioDigest(act);
  await db.transaction(async (tx) => {
    tx.set(productionBudgetPath(accountId, PRODUCTION_ID), { limitMicros: 1_000_000, spentMicros: 100_000, reservedMicros: 0, breached: false, revision: 1 });
    tx.set(studioActJournalPath(address), { format: "studio-act-journal-v1", entries: { [key]: { key, tokenId: randomUUID(), act, dueAtMs: now, failures: 0 } } });
    tx.create(studioResumeHoldPath(address), {
      format: STUDIO_RESUME_HOLD_FORMAT, holdId: HOLD_ID, archivedAt: at, archivedBy: person, source: { kind: "legacy_archive_entry" }, state: "held",
    });
  });
}

test("Resume without the plan update over HTTP: offered with the failing document, refused where it is not, released once with nothing named", async () => {
  const db = new ArchiveResumeObserver();
  const stack = await startChangeStack({ db, accounts: [LISTED, OTHER_LISTED] });
  try {
    const session = await signIn(stack, LISTED);
    const stranger = await signIn(stack, OTHER_LISTED);
    const address = { accountId: session.accountId, productionId: PRODUCTION_ID };
    await seedBroken(db, session.accountId, stack.deps.clock.now());
    const path = `/api/studio/productions/${PRODUCTION_ID}/resume`;
    const vendorCalls = stack.vendor.served();
    const quiet = (mark: number, snapshot: string): void => {
      expect(db.writesSince(mark)).toEqual([]);
      expect(db.snapshot()).toBe(snapshot);
    };

    // The read: the refusal stays, in the compiler's words, and the deferral names the document and the reason. Nothing is written.
    let mark = db.mark(), snapshot = db.snapshot();
    const read = await send(stack, "GET", path, { cookie: session.cookie });
    expect(read.status).toBe(200);
    expect(read.headers["cache-control"]).toBe("no-store");
    expect(jsonOf(read)).toMatchObject({
      holdId: HOLD_ID,
      refusal: { code: "unresolved_work", message: expect.stringContaining("plan does not compile") },
      deferral: { omitted: 0, sharedEditable: true, failures: [{ artifactId: "script", field: expect.stringContaining("beatId"), reason: expect.stringContaining("missing-beat") }] },
    });
    quiet(mark, snapshot);
    const previewDigest = textOf(read, "previewDigest");

    // A plain press is still refused with the same words; the deferral is a separate, explicit request.
    mark = db.mark(); snapshot = db.snapshot();
    const plain = await send(stack, "POST", path, { ...session, json: { holdId: HOLD_ID, previewDigest } });
    expect(plain.status).toBe(409);
    expect(jsonOf(plain)).toMatchObject({ error: "unresolved_work", message: expect.stringContaining("plan does not compile"), links: [{ text: "Open the production", path: `/studio/${PRODUCTION_ID}` }] });
    quiet(mark, snapshot);

    // The flag is exactly `true`, and nothing else rides with it.
    const bodies: readonly unknown[] = [
      { holdId: HOLD_ID, previewDigest, deferPlanUpdate: false },
      { holdId: HOLD_ID, previewDigest, deferPlanUpdate: "true" },
      { holdId: HOLD_ID, previewDigest, deferPlanUpdate: 1 },
      { holdId: HOLD_ID, previewDigest, deferPlanUpdate: null },
      { holdId: HOLD_ID, previewDigest, deferPlanUpdate: true, accountId: session.accountId },
      { holdId: HOLD_ID, deferPlanUpdate: true },
      { previewDigest, deferPlanUpdate: true },
      { holdId: HOLD_ID, previewDigest: "not-a-digest", deferPlanUpdate: true },
      { holdId: "not-a-hold", previewDigest, deferPlanUpdate: true },
    ];
    for (const json of bodies) {
      mark = db.mark(); snapshot = db.snapshot();
      const reply = await send(stack, "POST", path, { ...session, json });
      expect(reply.status).toBe(400);
      expect(jsonOf(reply)).toEqual({ error: "invalid_body" });
      quiet(mark, snapshot);
    }

    // Anyone else is answered not found, and learns nothing about the production or its plan.
    mark = db.mark(); snapshot = db.snapshot();
    for (const method of ["GET", "POST"] as const) {
      const reply = await send(stack, method, path, { cookie: stranger.cookie, ...(method === "POST" ? { csrf: stranger.csrf, json: { holdId: HOLD_ID, previewDigest, deferPlanUpdate: true } } : {}) });
      expect(reply.status).toBe(404);
      expect(jsonOf(reply)).toEqual({ error: "not_found" });
    }
    quiet(mark, snapshot);

    // A page that moved after it was read cannot be deferred from: the preview is the binding.
    await db.transaction(async (tx) => {
      const budget = await tx.get<Budget>(productionBudgetPath(session.accountId, PRODUCTION_ID));
      if (budget === null) throw new Error("budget missing");
      tx.set(productionBudgetPath(session.accountId, PRODUCTION_ID), { ...budget, spentMicros: budget.spentMicros + 1 });
    });
    mark = db.mark(); snapshot = db.snapshot();
    const stale = await send(stack, "POST", path, { ...session, json: { holdId: HOLD_ID, previewDigest, deferPlanUpdate: true } });
    expect(stale.status).toBe(409);
    expect(jsonOf(stale)).toMatchObject({ error: "preview_changed" });
    quiet(mark, snapshot);
    const fresh = textOf(await send(stack, "GET", path, { cookie: session.cookie }), "previewDigest");
    expect(fresh).not.toBe(previewDigest);

    // The deferral: released once, with nothing named, writing only the hold and its act.
    mark = db.mark();
    const deferred = await send(stack, "POST", path, { ...session, json: { holdId: HOLD_ID, previewDigest: fresh, deferPlanUpdate: true } });
    expect(deferred.status).toBe(200);
    expect(jsonOf(deferred)).toEqual({ productionId: PRODUCTION_ID, holdId: HOLD_ID, changed: true, deferred: true });
    expect(db.writesSince(mark).map((write) => write.path).sort()).toEqual([studioResumeActPath(address, HOLD_ID), studioResumeHoldPath(address)].sort());
    expect(await readStudioResumeHold(db, address)).toMatchObject({ state: "released", wake: "done", release: { previewDigest: fresh } });
    expect(await readStudioResumeAct(db, address, HOLD_ID)).toMatchObject({
      approvedHeadroomMicros: 0, journal: [], afterWork: [], rendererWaits: [], agentWork: [], instrumentGates: [], approvalReads: [],
      intent: { compile: null, start: null, replan: null }, deferral: { omitted: 0, failures: [{ artifactId: "script" }] },
    });

    // A retry answers the same, and writes nothing; a plain press of the same page is not the same request.
    mark = db.mark(); snapshot = db.snapshot();
    const retried = await send(stack, "POST", path, { ...session, json: { holdId: HOLD_ID, previewDigest: fresh, deferPlanUpdate: true } });
    expect(retried.status).toBe(200);
    expect(jsonOf(retried)).toEqual({ productionId: PRODUCTION_ID, holdId: HOLD_ID, changed: false, deferred: true });
    const mistaken = await send(stack, "POST", path, { ...session, json: { holdId: HOLD_ID, previewDigest: fresh } });
    expect(mistaken.status).toBe(409);
    expect(jsonOf(mistaken)).toMatchObject({ error: "preview_changed" });
    quiet(mark, snapshot);

    // It is no longer paused, and nothing was sent to any vendor.
    const after = await send(stack, "GET", path, { cookie: session.cookie });
    expect(after.status).toBe(409);
    expect(jsonOf(after)).toMatchObject({ error: "not_paused" });
    expect(stack.vendor.served()).toBe(vendorCalls);
  } finally {
    await stack.close();
  }
}, 300_000);
