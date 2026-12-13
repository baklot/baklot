import { expect, test } from "bun:test";
import { withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import { deliveryLinkSchema } from "../../../packages/core/src/studio/delivery-link.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { ensureStudioTitle } from "../../../packages/pipeline/src/hosted/studio/commission.ts";
import { studioDeliveryLinkHeadPath, studioDeliveryLinkPath, studioDeliveryLinkRecordPath } from "../../../packages/pipeline/src/hosted/studio/delivery/links.ts";
import { readLatestStudioDeliveryWork } from "../../../packages/pipeline/src/hosted/studio/delivery/work.ts";
import { seedStudioStarter } from "../../../packages/pipeline/src/hosted/studio/starter.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { localDeliverySigner } from "../server/local-delivery-signer.ts";
import { localStudioMediaRuntime, localStudioMediaStorage } from "../server/media-runtime.ts";
import { studioDeliveryRoutes } from "../server/routes/delivery.ts";
import { stageRoutes } from "../server/routes/stages.ts";
import { ACCOUNT, admitMember, fieldOf, signIn, withServer, type SignedIn } from "./agent-support.ts";
import { loopbackRequest, testDeps, type LoopbackResponse } from "./support.ts";

const address = { accountId: ACCOUNT, productionId: "delivery-records" };
const person = { kind: "person" as const, accountId: ACCOUNT };
const base = `/api/studio/productions/${address.productionId}`;
const links = `${base}/delivery/links`;
const exportsPath = `${base}/delivery/exports`;
const origin = "http://localhost:4317";

function refused(response: LoopbackResponse, status: number, code: string) {
  expect(response.status, response.body).toBe(status);
  expect(JSON.parse(response.body)).toMatchObject({ error: code });
  expect(response.headers.location).toBeUndefined();
}

// A previously released link must keep working even when the current production has no release.
test("only the owner can open or stop a delivery link, and a stale Archive page cannot start another export", async () => {
  const db = new MemoryStateDatabase();
  let now = Date.UTC(2026, 10, 20, 12);
  const clock = () => now;
  const deps = testDeps({ db, clock: { now: clock } });
  await seedStudioStarter(db, address, person, { clock });
  await ensureStudioTitle(db, address, "Delivery records");
  const owner = await signIn(deps, ACCOUNT);
  const member = await signIn(deps, "delivery-member", { listed: false });
  await admitMember(db, address, { ownerEmail: `${ACCOUNT}@example.test`, accountId: "delivery-member", role: "delegate", at: now });
  const media = localStudioMediaRuntime(deps);
  const storage = localStudioMediaStorage(media);
  if (!storage) throw new Error("the local media store has no bucket");
  const signer = localDeliverySigner({ storage, clock });
  const launches: string[] = [];
  const jobs = { start: async ({ workId }: { workId: string }) => { launches.push(workId); return true; } };
  const rt = { ...studioRuntimeOf(deps), media, delivery: { tool: null, signer, jobs } };
  try {
    const file = await withArtifactScope({ untilMs: Date.now() + 60_000 }, () =>
      media.store.put({ ...address, unitId: "delivery", operation: "chapters" }, Buffer.from('{"chapters":[]}'), "application/json"));
    const stored = await signer.stat(file.digest);
    if (!stored) throw new Error("the link fixture has no stored generation");
    const ids = ["a", "b"].map((letter) => `link_${letter.repeat(24)}`);
    const expires = now + 3_600_000;
    await db.transaction(async (tx) => {
      for (const linkId of ids) {
        const record = deliveryLinkSchema.parse({
          schemaVersion: 1, format: "studio-delivery-link-v1", productionId: address.productionId, linkId,
          file: { key: "chapters:episode", label: "The chapters", digest: file.digest, ...stored, mediaType: file.mediaType, filename: "chapters.json" },
          release: { decisionId: "earlier-decision", manifest: { revision: 1, digest: file.digest } }, export: null,
          madeBy: person, madeAt: new Date(now).toISOString(), expiresAt: new Date(expires).toISOString(), revoked: null,
        });
        tx.create(studioDeliveryLinkRecordPath(address, linkId), record);
      }
      tx.create(studioDeliveryLinkHeadPath(address), { format: "studio-delivery-links-head-v1", linkIds: ids });
    });
    const path = studioDeliveryLinkPath(address.productionId, ids[0]!);
    const stop = `${path}/stop`;
    await withServer(deps, [studioDeliveryRoutes({ ...rt, delivery: { ...rt.delivery, signer: null } })], async (port) => {
      refused(await loopbackRequest(port, { method: "GET", path, headers: { cookie: owner.cookie } }), 503, "signer_unavailable");
    });
    await withServer(deps, [stageRoutes(rt), studioDeliveryRoutes(rt)], async (port) => {
      const get = (target: string, session: SignedIn = owner, accept = "application/json") =>
        loopbackRequest(port, { method: "GET", path: target, headers: { cookie: session.cookie, accept } });
      const post = (target: string, data: object, session: SignedIn = owner, headers: Record<string, string> = {}) =>
        loopbackRequest(port, { method: "POST", path: target, body: Buffer.from(JSON.stringify(data)), headers: {
          origin, cookie: session.cookie, "content-type": "application/json", "x-csrf-token": session.csrf, ...headers,
        } });
      const digest = async (stage: string) => {
        const view = await get(`${base}/stages/${stage}?tz=UTC`);
        expect(view.status, view.body).toBe(200);
        return fieldOf(JSON.parse(view.body), "viewDigest");
      };
      const request = { viewDigest: await digest("archive") };
      const mint = { stageId: "destinations", file: "master:16x9", viewDigest: await digest("destinations") };
      const before = db.exportDocuments();
      for (const [target, data] of [[links, mint], [stop, {}], [exportsPath, request]] as const) {
        refused(await post(target, data, member), 403, "not_an_owner");
        refused(await post(target, data, owner, { authorization: "Bearer fixture" }), 401, "bearer_refused");
        refused(await post(target, data, owner, { origin: "https://other.example" }), 403, "origin_refused");
        refused(await post(target, data, owner, { "x-csrf-token": "wrong" }), 403, "csrf_refused");
      }
      refused(await get(path, member), 403, "not_an_owner");
      refused(await get(`${links}/link_${"f".repeat(24)}`), 404, "not_found");
      refused(await post(links, mint), 409, "not_released");
      refused(await post(links, { ...mint, viewDigest: "old" }), 409, "view_changed");
      const opened = await get(path);
      expect(opened.status, opened.body).toBe(302);
      expect(opened.headers.location).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/delivery\/[a-f0-9]{32}$/);
      expect(opened.headers["cache-control"]).toContain("no-store");
      expect(opened.headers["referrer-policy"]).toBe("no-referrer");
      expect(opened.body).toBe("");
      expect(db.exportDocuments()).toEqual(before);
      const queued = await post(exportsPath, request);
      expect(queued.status, queued.body).toBe(200);
      const workId = fieldOf(JSON.parse(queued.body), "workId");
      expect(await readLatestStudioDeliveryWork(db, address, "export")).toMatchObject({ workId, state: "queued" });
      refused(await post(exportsPath, request), 409, "view_changed");
      expect(launches).toEqual([workId]);
      const stopped = await post(stop, {});
      expect(stopped.status, stopped.body).toBe(200);
      expect(JSON.parse(stopped.body)).toEqual({ linkId: ids[0], stoppedAt: new Date(now).toISOString() });
      now += 1000;
      expect((await post(stop, {})).body).toBe(stopped.body);
      refused(await get(path), 410, "link_stopped");
      const page = await get(path, owner, "text/html");
      expect(page.status).toBe(410);
      expect(page.body).toContain(`href="/studio/${address.productionId}/destinations"`);
      expect(page.body).toContain("This link has stopped working. Make a new one.");
      const expiring = studioDeliveryLinkPath(address.productionId, ids[1]!);
      now = expires - 1;
      expect((await get(expiring)).status).toBe(302);
      now = expires;
      refused(await get(expiring), 410, "link_stopped");
    });
  } finally {
    await signer.close();
    await media.store.dispose?.();
  }
});
