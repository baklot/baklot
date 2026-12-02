import { describe, expect, spyOn, test } from "bun:test";
import { request as httpRequest } from "node:http";
import { loadStudioArtifacts } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { STUDIO_RECORDING_MAX_BYTES } from "../../../packages/pipeline/src/hosted/studio/audio/recordings.ts";
import { listStudioRights, recordStudioRights, studioRightsIndexPath } from "../../../packages/pipeline/src/hosted/studio/rights-ledger.ts";
import { AUDIO_BYTES, AUDIO_HEX, audioRecordingFixture } from "../../../packages/pipeline/test/studio/fixtures/audio-recording.ts";
import { recordingsRoutes } from "../server/routes/recordings.ts";
import { signIn, withServer, type SignedIn } from "./agent-support.ts";
import { loopbackRequest, testDeps } from "./support.ts";

const path = (id: string, recording = "interview", hex = AUDIO_HEX) => `/api/studio/productions/${id}/recordings/${recording}/files/sha256/${hex}`;
const headers = (session: SignedIn) => ({ cookie: session.cookie, origin: "http://localhost:4317", "x-csrf-token": session.csrf, "content-type": "audio/wav" });
const result = (response: { status: number; body: string }, status: number, code: string) => { expect(response.status).toBe(status); expect(JSON.parse(response.body).error).toBe(code); };

/** Send the headers without ending the declared upload until the server has answered. */
function headerExchange(port: number, url: string, requestHeaders: Record<string, string>): Promise<{ status: number; body: string }> {
 const { promise, resolve, reject } = Promise.withResolvers<{ status: number; body: string }>();
 let settled = false;
 const request = httpRequest({ host: "127.0.0.1", port, method: "PUT", path: url, agent: false, headers: requestHeaders }, (response) => {
  const chunks: Buffer[] = [];
  response.on("data", (chunk: Buffer) => chunks.push(chunk));
  response.on("error", reject);
  response.on("end", () => {
   settled = true;
   resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
   request.destroy();
  });
 });
 request.on("error", (error) => { if (!settled) reject(error); });
 request.flushHeaders();
 return promise;
}

describe("recording upload route", () => {
 test("session, bearer, origin, CSRF and ownership are checked before reading the upload", async () => {
  const w = await audioRecordingFixture();
  try {
   const deps = testDeps({ db: w.db, clock: { now: () => 1763294400000 } });
   const owner = await signIn(deps, w.address.accountId), stranger = await signIn(deps, "stranger");
   const put = spyOn(w.store, "put");
   await withServer(deps, [recordingsRoutes(w.rt)], async (port) => {
    const url = path(w.address.productionId);
    const send = (extra: Record<string, string>) => headerExchange(port, url, { "content-length": String(STUDIO_RECORDING_MAX_BYTES + 1), ...extra });
    result(await send({ origin: deps.config.publicOrigin }), 401, "unauthenticated");
    result(await send({ ...headers(owner), authorization: "Bearer fake" }), 401, "bearer_refused");
    result(await send({ ...headers(owner), origin: "https://elsewhere.test" }), 403, "origin_refused");
    result(await send({ ...headers(owner), "x-csrf-token": "wrong" }), 403, "csrf_refused");
    result(await send(headers(stranger)), 404, "not_found");
    result(await send(headers(owner)), 413, "too_large");
    expect(put).not.toHaveBeenCalled();
   });
   expect(await loadStudioArtifacts(w.db, w.address, ["recording", "recording-set"])).toEqual([]);
   expect(await listStudioRights(w.db, w.address.accountId, [{ kind: "production", productionId: w.address.productionId }])).toEqual([]);
  } finally { await w.close(); }
 });

 for (const scenario of [
  { name: "not sound only", options: { picture: true }, status: 409, code: "not_audio" },
  { name: "intent not locked", options: { locked: false }, status: 409, code: "not_started" },
  { name: "recording absent", options: {}, recording: "missing", status: 404, code: "not_found" },
  { name: "different digest", options: {}, hex: "f".repeat(64), status: 400, code: "digest_mismatch" },
  { name: "non-audio type", options: {}, mediaType: "video/mp4", status: 415, code: "not_audio_file" },
  { name: "consent missing", options: {}, status: 409, code: "consent_missing" },
  { name: "consent withdrawn", options: {}, withdrawn: true, status: 409, code: "consent_withdrawn" },
 ] as const) {
  test(`${scenario.name} refuses without a recording, set or use`, async () => {
   const w = await audioRecordingFixture(scenario.options);
   try {
    if ("withdrawn" in scenario) { await w.grant(); await w.withdraw(); }
    const deps = testDeps({ db: w.db, clock: { now: () => 1763294400000 } });
    const owner = await signIn(deps, w.address.accountId);
    const put = spyOn(w.store, "put");
    await withServer(deps, [recordingsRoutes(w.rt)], async (port) => {
     const response = await loopbackRequest(port, { method: "PUT", path: path(w.address.productionId, "recording" in scenario ? scenario.recording : "interview", "hex" in scenario ? scenario.hex : AUDIO_HEX), headers: { ...headers(owner), "content-type": "mediaType" in scenario ? scenario.mediaType : "audio/wav" }, body: AUDIO_BYTES });
     result(response, scenario.status, scenario.code);
     if (scenario.code === "consent_missing") expect(JSON.parse(response.body).line).toBe("Ana Ruiz has no consent on record for this recording. Add their consent in the shared library first.");
     if (scenario.code === "consent_withdrawn") expect(JSON.parse(response.body).line).toBe("Ana Ruiz's consent was withdrawn on 16 November.");
    });
    expect(put).not.toHaveBeenCalled();
    expect(await loadStudioArtifacts(w.db, w.address, ["recording", "recording-set"])).toEqual([]);
    expect(await listStudioRights(w.db, w.address.accountId, [{ kind: "production", productionId: w.address.productionId }])).toEqual([]);
   } finally { await w.close(); }
  });
 }

 test("the streaming limit returns too_large; other routes retain their default overflow error", async () => {
  const w = await audioRecordingFixture();
  try {
   const deps = testDeps({ db: w.db, clock: { now: () => 1763294400000 } });
   const owner = await signIn(deps, w.address.accountId);
   const routes = recordingsRoutes(w.rt);
   expect(routes[0]?.bodyLimit).toBe(STUDIO_RECORDING_MAX_BYTES);
   const small = routes.map((route) => ({ ...route, bodyLimit: 2 }));
   await withServer(deps, [small, [{ method: "PUT", path: "/test/overflow", bodyLimit: 2, handle: (ctx) => ctx.json(200, {}) }]], async (port) => {
    const recording = await loopbackRequest(port, { method: "PUT", path: path(w.address.productionId), headers: headers(owner), body: Buffer.from("123") });
    result(recording, 413, "too_large");
    const ordinary = await loopbackRequest(port, { method: "PUT", path: "/test/overflow", body: Buffer.from("123") });
    result(ordinary, 413, "payload_too_large");
   });
   expect(await loadStudioArtifacts(w.db, w.address, ["recording", "recording-set"])).toEqual([]);
   expect(await listStudioRights(w.db, w.address.accountId, [{ kind: "production", productionId: w.address.productionId }])).toEqual([]);
  } finally { await w.close(); }
 });

 test("a duplicate of a withdrawn take is refused even with another grant selected", async () => {
  const w = await audioRecordingFixture();
  try {
   const grant = await w.grant();
   const deps = testDeps({ db: w.db, clock: { now: () => 1763294400000 } });
   const owner = await signIn(deps, w.address.accountId);
   await withServer(deps, [recordingsRoutes(w.rt)], async (port) => {
    const send = () => loopbackRequest(port, { method: "PUT", path: path(w.address.productionId), headers: headers(owner), body: AUDIO_BYTES });
    const first = await send();
    expect(first.status).toBe(200);
    const layer = { kind: "project" as const, projectId: "own" };
    await recordStudioRights(w.db, w.address.accountId, layer, { ...grant, useId: "alternate-consent" });
    const indexPath = studioRightsIndexPath(w.address.accountId, layer);
    await w.db.transaction(async (tx) => {
     const index = await tx.get<{ recordIds: string[] }>(indexPath);
     if (!index) throw new Error("rights index missing");
     tx.set(indexPath, { ...index, recordIds: [...index.recordIds].reverse() });
    });
    await w.withdraw();
    const artifacts = await loadStudioArtifacts(w.db, w.address, ["recording", "recording-set"]);
    const uses = await listStudioRights(w.db, w.address.accountId, [{ kind: "production", productionId: w.address.productionId }]);
    const grants = await listStudioRights(w.db, w.address.accountId, [layer]);
    expect(grants.find((item) => item.useId === "alternate-consent")?.status).toBe("active");
    const put = spyOn(w.store, "put");
    const duplicate = await send();
    expect(duplicate.status).toBe(409);
    expect(JSON.parse(duplicate.body)).toEqual({
     error: "consent_withdrawn",
     line: "This is the file whose consent was withdrawn on 16 November. It stays held. Record it again and add the new file.",
    });
    expect(put).not.toHaveBeenCalled();
    expect(await loadStudioArtifacts(w.db, w.address, ["recording", "recording-set"])).toEqual(artifacts);
    expect(await listStudioRights(w.db, w.address.accountId, [{ kind: "production", productionId: w.address.productionId }])).toEqual(uses);
    expect(await listStudioRights(w.db, w.address.accountId, [layer])).toEqual(grants);
   });
  } finally { await w.close(); }
 });

 test("an owner adds an audio file with its cited consent", async () => {
  const w = await audioRecordingFixture();
  try {
   const grant = await w.grant();
   const deps = testDeps({ db: w.db, clock: { now: () => 1763294400000 } });
   const owner = await signIn(deps, w.address.accountId);
   await withServer(deps, [recordingsRoutes(w.rt)], async (port) => {
    const response = await loopbackRequest(port, { method: "PUT", path: path(w.address.productionId), headers: headers(owner), body: AUDIO_BYTES });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ artifactId: "recording/interview/1", revision: 1, setRevision: 1 });
   });
   expect((await listStudioRights(w.db, w.address.accountId, [{ kind: "production", productionId: w.address.productionId }]))[0]).toMatchObject({ cites: grant.useId, subject: "person-a" });
  } finally { await w.close(); }
 });
});
