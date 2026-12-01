import { describe, expect, test } from "bun:test";
import { createServer, request, type Server } from "node:http";
import { probeDestinationOf } from "../../../core/src/provider-probes.ts";
import { selectProvider, type ProviderSelection, type SelectionQuote } from "../../../core/src/provider-selection.ts";
import type { ModelRef } from "../../../core/src/provider-vocabulary.ts";
import { paidFetch, withHostedExecution, withHostedSpendAuthority } from "../../../core/src/spend-authority.ts";
import { createElevenLabsWireFake, ELEVENLABS_FAKE_API_KEY } from "../../../providers/test/wire-fakes/elevenlabs.ts";
import { createKieWireFake } from "../../../providers/test/wire-fakes/kie.ts";
import { createWireFake, type WireFake } from "../../../providers/test/wire-fakes/kit.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { loadStudioAdmissionFacts, studioSelectionInput } from "../../src/hosted/studio/admission.ts";
import type { StudioAddress } from "../../src/hosted/studio/controller-core.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { PROVIDER_PROBE_FORMAT, probeCredentialState, providerProbePath, readProviderProbe, type ProviderProbeRecord } from "../../src/hosted/studio/probe-record.ts";
import { probeAuthorizer, ProbeRefused, runProviderProbe, type ProbeCredentialReader } from "../../src/hosted/studio/probes.ts";
import { F3_ACCOUNT_ID } from "./fixtures/produce-production.ts";
import { seedF4, TAKE_SHOT_ID } from "./fixtures/take-production.ts";

/** Phase E step 8 (probes, L53): the probe record, the revision rule, the KIE refusal through a take admission, and the destinations. */

const ACCOUNT = F3_ACCOUNT_ID;
const KIE = "kie";
const ATLAS = "atlasCloud";
const CLOCK = () => 1_000;

function credentialPath(provider: string): string {
  return `providerCredentials/${hostedCredentialDocumentId(ACCOUNT, provider)}`;
}

async function setCredential(db: MemoryStateDatabase, provider: string, revision: number, state: "active" | "revoked" = "active"): Promise<void> {
  await db.transaction(async (tx) => {
    tx.set(credentialPath(provider), { schema: 1, state, revision });
  });
}

/** Releases a key only at the revision the record holds, as the process reader does. */
function readerFor(db: MemoryStateDatabase, keys: Readonly<Record<string, string>>): ProbeCredentialReader {
  return {
    forRead: async (provider, revision) => {
      const record = await db.get<{ readonly revision: number; readonly state: string }>(credentialPath(provider));
      return record?.state === "active" && record.revision === revision ? (keys[provider] ?? null) : null;
    },
  };
}

/** Prices the take candidates: KIE is cheapest, then Atlas, then every other route. */
function price(model: ModelRef): number {
  if (model.provider === KIE) return 1;
  if (model.provider === ATLAS) return 5_000;
  return 10_000;
}

/** The take selection admission would make: the real state and the real facts, with the probe state the facts carry. */
async function chooseTake(db: MemoryStateDatabase, address: StudioAddress, release: Parameters<typeof loadStudioBindingState>[2]): Promise<ProviderSelection> {
  const state = await loadStudioBindingState(db, address, release);
  const facts = await loadStudioAdmissionFacts(db, address, "shot-video", CLOCK);
  const plan = studioSelectionInput({ state, shotId: TAKE_SHOT_ID, operationClass: "shot-video", accountId: ACCOUNT, facts });
  if (plan.status === "held") throw new Error(`the take selection is held before any quote: ${plan.reason}`);
  const quotes: SelectionQuote[] = plan.draft.quoteCandidates.map((model) => ({
    provider: model.provider,
    model: model.model,
    ref: `${model.provider}/${model.model}`,
    accountId: ACCOUNT,
    maximumMicroUsd: price(model),
    source: "provider_facts",
    current: true,
  }));
  return selectProvider({ ...plan.draft.input, quotes });
}

function chosenOf(selection: ProviderSelection): string {
  if (selection.status !== "selected") throw new Error(`the selection is ${selection.status}`);
  return selection.chosen.provider;
}

function exclusionsOf(selection: ProviderSelection, provider: string): string[] {
  if (selection.status === "refused") throw new Error(selection.detail);
  return selection.considered.filter((item) => item.provider === provider).map((item) => item.excluded?.code ?? "eligible");
}

describe("the probe record", () => {
  test("no record is absence, a current record reads back, and a malformed record is refused, never read as absence", async () => {
    const db = new MemoryStateDatabase();
    expect(await readProviderProbe(db, ACCOUNT, KIE)).toBeNull();
    const good: ProviderProbeRecord = { format: PROVIDER_PROBE_FORMAT, provider: KIE, credentialRevision: 1, endpointId: "kie.chat", result: "ok", httpStatus: 200, checkedAt: 5 };
    await db.transaction(async (tx) => {
      tx.set(providerProbePath(ACCOUNT, KIE), good);
    });
    expect(await readProviderProbe(db, ACCOUNT, KIE)).toEqual(good);
    const malformed: unknown[] = [
      { ...good, extra: true },
      { ...good, provider: "fal" },
      { ...good, result: "maybe" },
      { ...good, credentialRevision: 0 },
      { ...good, format: "provider-probe-v0" },
    ];
    for (const bad of malformed) {
      await db.transaction(async (tx) => {
        tx.set(providerProbePath(ACCOUNT, KIE), bad);
      });
      await expect(readProviderProbe(db, ACCOUNT, KIE)).rejects.toThrow("malformed");
    }
  });

  test("a probe record counts only at the revision it names", () => {
    const record = (result: ProviderProbeRecord["result"], revision = 1): ProviderProbeRecord => ({
      format: PROVIDER_PROBE_FORMAT,
      provider: KIE,
      credentialRevision: revision,
      endpointId: "kie.chat",
      result,
      httpStatus: null,
      checkedAt: 1,
    });
    expect(probeCredentialState(null, 1)).toBe("unprobed");
    expect(probeCredentialState(record("unauthorized"), 1)).toBe("failing");
    expect(probeCredentialState(record("forbidden"), 1)).toBe("failing");
    expect(probeCredentialState(record("unauthorized"), 2)).toBe("unprobed");
    expect(probeCredentialState(record("ok"), 1)).toBe("ok");
    expect(probeCredentialState(record("unreachable"), 1)).toBe("unreachable");
  });
});

describe("the KIE probe and the take admission", () => {
  test("the KIE fake refusing the key records unauthorized at revision 1, excludes kie as credential_failing, admits Atlas, and revision 2 makes kie eligible again", async () => {
    const db = new MemoryStateDatabase();
    const seeded = await seedF4(db, { clock: CLOCK });
    const kie = createKieWireFake({ apiKey: "kie-issued-key" });
    const credentials = readerFor(db, { [KIE]: "kie-revoked-key" });

    expect(chosenOf(await chooseTake(db, seeded.address, seeded.release))).toBe(KIE);

    const run = await runProviderProbe(db, ACCOUNT, KIE, { credentials, fetch: kie.fetch, clock: CLOCK });
    expect(run).toEqual({
      status: "recorded",
      record: { format: PROVIDER_PROBE_FORMAT, provider: KIE, credentialRevision: 1, endpointId: "kie.chat", result: "unauthorized", httpStatus: 401, checkedAt: 1_000 },
    });
    expect(kie.requests.map((request) => request.url)).toEqual(["https://api.kie.ai/api/v1/chat/credit"]);

    const refused = await chooseTake(db, seeded.address, seeded.release);
    expect(chosenOf(refused)).toBe(ATLAS);
    const kieExclusions = exclusionsOf(refused, KIE);
    expect(kieExclusions).toContain("credential_failing");
    expect(kieExclusions).not.toContain("eligible");

    await setCredential(db, KIE, 2);
    const stale = await readProviderProbe(db, ACCOUNT, KIE);
    expect(stale?.credentialRevision).toBe(1);
    expect(probeCredentialState(stale, 2)).toBe("unprobed");
    expect(chosenOf(await chooseTake(db, seeded.address, seeded.release))).toBe(KIE);
  });

  test("a delayed revision-1 answer never overwrites a revision-2 record: the revision-2 rejection stands and kie stays credential_failing", async () => {
    const db = new MemoryStateDatabase();
    const seeded = await seedF4(db, { clock: CLOCK });
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    // The revision-1 answer is held in flight until the test releases it, and it would be a 200 ok if it were stored.
    const delayedOk = async (): Promise<Response> => {
      reached.resolve();
      await gate.promise;
      return new Response(JSON.stringify({ code: 200 }), { status: 200 });
    };
    const first = runProviderProbe(db, ACCOUNT, KIE, { credentials: readerFor(db, { [KIE]: "kie-issued-key" }), fetch: delayedOk, clock: CLOCK });
    await reached.promise;

    await setCredential(db, KIE, 2);
    const kie = createKieWireFake({ apiKey: "kie-issued-key" });
    const second = await runProviderProbe(db, ACCOUNT, KIE, { credentials: readerFor(db, { [KIE]: "kie-revoked-key" }), fetch: kie.fetch, clock: CLOCK });
    expect(second).toMatchObject({ status: "recorded", record: { credentialRevision: 2, result: "unauthorized", httpStatus: 401 } });

    gate.resolve();
    expect(await first).toEqual({ status: "obsolete" });
    const stored = await readProviderProbe(db, ACCOUNT, KIE);
    expect(stored).toMatchObject({ credentialRevision: 2, result: "unauthorized" });
    expect(probeCredentialState(stored, 2)).toBe("failing");
    const selection = await chooseTake(db, seeded.address, seeded.release);
    expect(chosenOf(selection)).toBe(ATLAS);
    expect(exclusionsOf(selection, KIE)).toContain("credential_failing");
  });

  test("a network fault records unreachable and excludes nothing", async () => {
    const db = new MemoryStateDatabase();
    const seeded = await seedF4(db, { clock: CLOCK });
    const kie = createKieWireFake({ apiKey: "kie-key" });
    kie.inject("kie.credit", { kind: "network_before_accept" });
    const run = await runProviderProbe(db, ACCOUNT, KIE, { credentials: readerFor(db, { [KIE]: "kie-key" }), fetch: kie.fetch, clock: CLOCK });
    expect(run).toMatchObject({ status: "recorded", record: { result: "unreachable", httpStatus: null, credentialRevision: 1 } });
    const selection = await chooseTake(db, seeded.address, seeded.release);
    expect(chosenOf(selection)).toBe(KIE);
    expect(exclusionsOf(selection, KIE)).not.toContain("credential_failing");
  });

  test("answers classify: a body code 401 on HTTP 200 is unauthorized, 403 forbidden, 429 unreachable, and the accepted key ok", async () => {
    const db = new MemoryStateDatabase();
    await seedF4(db, { clock: CLOCK });
    const kie = createKieWireFake({ apiKey: "kie-key" });
    kie.inject("kie.credit", { kind: "status", status: 200, body: { code: 401, msg: "Unauthorized" } });
    kie.inject("kie.credit", { kind: "status", status: 403, body: { code: 403, msg: "Forbidden" } });
    kie.inject("kie.credit", { kind: "status", status: 429 });
    const credentials = readerFor(db, { [KIE]: "kie-key" });
    const records: ProviderProbeRecord[] = [];
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const run = await runProviderProbe(db, ACCOUNT, KIE, { credentials, fetch: kie.fetch, clock: CLOCK });
      if (run.status !== "recorded") throw new Error("the probe did not record");
      records.push(run.record);
    }
    expect(records.map((record) => record.result)).toEqual(["unauthorized", "forbidden", "unreachable", "ok"]);
    expect(records.map((record) => record.httpStatus)).toEqual([200, 403, 429, 200]);
  });

  test("the record never carries the key", async () => {
    const db = new MemoryStateDatabase();
    await seedF4(db, { clock: CLOCK });
    const kie = createKieWireFake({ apiKey: "kie-issued-key" });
    const run = await runProviderProbe(db, ACCOUNT, KIE, { credentials: readerFor(db, { [KIE]: "kie-revoked-key" }), fetch: kie.fetch, clock: CLOCK });
    if (run.status !== "recorded") throw new Error("the probe did not record");
    expect(JSON.stringify(run.record)).not.toContain("kie-revoked-key");
    expect(JSON.stringify(await readProviderProbe(db, ACCOUNT, KIE))).not.toContain("kie-revoked-key");
  });
});

describe("the destinations and their authority", () => {
  test("Oxen is never probed: refused before any read, and nothing is written", async () => {
    const db = new MemoryStateDatabase();
    await seedF4(db, { clock: CLOCK });
    let calls = 0;
    const fetch = async (): Promise<Response> => {
      calls += 1;
      return new Response("{}");
    };
    expect(probeDestinationOf("oxen")).toBeNull();
    await expect(runProviderProbe(db, ACCOUNT, "oxen", { credentials: readerFor(db, { oxen: "oxen-key" }), fetch, clock: CLOCK })).rejects.toThrow(ProbeRefused);
    expect(calls).toBe(0);
    expect(await readProviderProbe(db, ACCOUNT, "oxen")).toBeNull();
  });

  test("fal is never probed in this phase: it has no probe destination, a probe is refused before any read, and nothing is written", async () => {
    const db = new MemoryStateDatabase();
    await seedF4(db, { clock: CLOCK });
    let calls = 0;
    const fetch = async (): Promise<Response> => {
      calls += 1;
      return new Response("{}");
    };
    expect(probeDestinationOf("fal")).toBeNull();
    await expect(runProviderProbe(db, ACCOUNT, "fal", { credentials: readerFor(db, { fal: "fal-key" }), fetch, clock: CLOCK })).rejects.toThrow(ProbeRefused);
    expect(calls).toBe(0);
    expect(await readProviderProbe(db, ACCOUNT, "fal")).toBeNull();
  });

  test("a redirect from the documented endpoint cannot send a key to a second host", async () => {
    const db = new MemoryStateDatabase();
    await setCredential(db, KIE, 1);
    const key = "probe-redirect-fake-key";
    const received: string[] = [];
    const target = createServer((req, res) => {
      received.push(String(req.headers.authorization ?? ""));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 200 }));
    });
    const listen = async (server: Server): Promise<number> => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
      await promise;
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("no loopback address");
      return address.port;
    };
    const close = (server: Server): Promise<void> => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      server.close((error) => error === undefined ? resolve() : reject(error));
      server.closeAllConnections();
      return promise;
    };
    const targetPort = await listen(target);
    const redirectUrl = `http://localhost:${targetPort}/steal`;
    const source = createServer((_req, res) => {
      res.writeHead(302, { location: redirectUrl });
      res.end();
    });
    const sourcePort = await listen(source);
    const localRequest = (port: number, path: string, headers: Record<string, string>) => {
      const { promise, resolve, reject } = Promise.withResolvers<{ status: number; location: string | undefined }>();
      const req = request({ host: "127.0.0.1", port, path, method: "GET", headers, agent: false }, (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0, location: res.headers.location }));
      });
      req.on("error", reject);
      req.end();
      return promise;
    };
    try {
      const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        expect(String(input)).toBe("https://api.kie.ai/api/v1/chat/credit");
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((value, name) => { headers[name] = value; });
        const first = await localRequest(sourcePort, "/api/v1/chat/credit", headers);
        if (first.status === 302 && init?.redirect === "error") throw new Error(`redirect refused for ${redirectUrl} with ${key}`);
        if (first.status === 302 && first.location === redirectUrl) {
          await localRequest(targetPort, "/steal", headers);
          return new Response(JSON.stringify({ code: 200 }), { status: 200 });
        }
        throw new Error("unexpected fake response");
      };
      const result = await runProviderProbe(db, ACCOUNT, KIE, { credentials: readerFor(db, { [KIE]: key }), fetch, clock: CLOCK });
      expect(received).toEqual([]);
      expect(result).toEqual({ status: "recorded", record: { format: PROVIDER_PROBE_FORMAT, provider: KIE, credentialRevision: 1, endpointId: "kie.chat", result: "unreachable", httpStatus: null, checkedAt: 1_000 } });
      expect(JSON.stringify(result)).not.toContain(key);
      expect(JSON.stringify(result)).not.toContain(redirectUrl);
    } finally {
      await close(source);
      await close(target);
    }
  });

  test("a probe to a URL outside the table is refused before the fake sees it", async () => {
    const db = new MemoryStateDatabase();
    await seedF4(db, { clock: CLOCK });
    const kie = createKieWireFake({ apiKey: "kie-key" });
    const destination = probeDestinationOf(KIE);
    if (destination === null) throw new Error("kie has a probe destination");
    const authorize = probeAuthorizer(db, ACCOUNT, destination, 1);
    const headers = { Authorization: "Bearer kie-key" };
    for (const url of ["https://api.kie.ai/api/v1/chat/credit?probe=1", "https://api.kie.ai/api/v1/chat/other"]) {
      await expect(withHostedExecution(() => withHostedSpendAuthority(authorize, () => paidFetch("kie.chat", url, { method: "GET", headers }, kie.fetch)))).rejects.toThrow(ProbeRefused);
    }
    expect(kie.requests.length).toBe(0);
  });

  test("the authorization needs the current credential revision, so a probe at a moved revision is refused before the fake", async () => {
    const db = new MemoryStateDatabase();
    await seedF4(db, { clock: CLOCK });
    const kie = createKieWireFake({ apiKey: "kie-key" });
    const destination = probeDestinationOf(KIE);
    if (destination === null) throw new Error("kie has a probe destination");
    const stale = probeAuthorizer(db, ACCOUNT, destination, 2);
    await expect(withHostedExecution(() => withHostedSpendAuthority(stale, () => paidFetch("kie.chat", destination.url, { method: "GET", headers: { Authorization: "Bearer kie-key" } }, kie.fetch)))).rejects.toThrow(ProbeRefused);
    expect(kie.requests.length).toBe(0);
  });

  test("a revoked credential is never probed", async () => {
    const db = new MemoryStateDatabase();
    await seedF4(db, { clock: CLOCK });
    await setCredential(db, KIE, 1, "revoked");
    const kie = createKieWireFake({ apiKey: "kie-key" });
    const run = await runProviderProbe(db, ACCOUNT, KIE, { credentials: readerFor(db, { [KIE]: "kie-key" }), fetch: kie.fetch, clock: CLOCK });
    expect(run).toEqual({ status: "no_credential" });
    expect(kie.requests.length).toBe(0);
    expect(await readProviderProbe(db, ACCOUNT, KIE)).toBeNull();
  });

  test("ElevenLabs answers through its own probe route, and the accepted key is ok", async () => {
    const db = new MemoryStateDatabase();
    await seedF4(db, { clock: CLOCK });
    const eleven = createElevenLabsWireFake({ apiKey: ELEVENLABS_FAKE_API_KEY });
    await setCredential(db, "elevenLabs", 1);
    const credentials = readerFor(db, { elevenLabs: ELEVENLABS_FAKE_API_KEY });
    const voice = await runProviderProbe(db, ACCOUNT, "elevenLabs", { credentials, fetch: eleven.fetch, clock: CLOCK });
    expect(voice).toMatchObject({ status: "recorded", record: { provider: "elevenLabs", endpointId: "elevenlabs.user", result: "ok", httpStatus: 200 } });
    expect(eleven.requests.map((request) => request.url)).toEqual(["https://api.elevenlabs.io/v1/user/subscription"]);
  });

  // Captured 2026-12-01 by sending the probe's own request once with a made-up key (never a real one).
  // ElevenLabs: HTTP 401, content-type application/json. Documented at https://elevenlabs.io/docs/eleven-api/resources/errors
  const ELEVENLABS_BAD_KEY = { detail: { type: "authentication_error", code: "unauthorized", message: "Invalid API key", status: "invalid_api_key", request_id: "d6c337b5b1a6ccb0241bb1b88f706ee5" } };
  // Gemini: HTTP 400 (not 401), a google.rpc.ErrorInfo detail with reason API_KEY_INVALID.
  const GEMINI_BAD_KEY = {
   error: {
    code: 400,
    message: "API key not valid. Please pass a valid API key.",
    status: "INVALID_ARGUMENT",
    details: [
     { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID", domain: "googleapis.com", metadata: { service: "generativelanguage.googleapis.com" } },
     { "@type": "type.googleapis.com/google.rpc.LocalizedMessage", locale: "en-US", message: "API key not valid. Please pass a valid API key." },
    ],
   },
  };
  const GEMINI_BAD_REQUEST = { error: { code: 400, message: "Invalid value at 'page_size'.", status: "INVALID_ARGUMENT", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "INVALID_PAGE_SIZE", domain: "googleapis.com" }] } };

  function geminiWire(): WireFake {
   return createWireFake([{ id: "gemini.models", method: "GET", host: "generativelanguage.googleapis.com", path: "/v1beta/models", handle: () => new Response(JSON.stringify({ models: [] }), { status: 200, headers: { "content-type": "application/json" } }) }]);
  }

  test("ElevenLabs answers a wrong key with 401 and its documented authentication_error body, and the probe records it as unauthorized", async () => {
    const db = new MemoryStateDatabase();
    await seedF4(db, { clock: CLOCK });
    const eleven = createElevenLabsWireFake({ apiKey: ELEVENLABS_FAKE_API_KEY });
    eleven.inject("elevenlabs.user", { kind: "status", status: 401, body: ELEVENLABS_BAD_KEY });
    await setCredential(db, "elevenLabs", 1);
    const run = await runProviderProbe(db, ACCOUNT, "elevenLabs", { credentials: readerFor(db, { elevenLabs: "wrong-key" }), fetch: eleven.fetch, clock: CLOCK });
    expect(run).toMatchObject({ status: "recorded", record: { provider: "elevenLabs", result: "unauthorized", httpStatus: 401 } });
  });

  test("an ElevenLabs 400 without the key marker stays unreachable", async () => {
    const db = new MemoryStateDatabase();
    await seedF4(db, { clock: CLOCK });
    const eleven = createElevenLabsWireFake({ apiKey: ELEVENLABS_FAKE_API_KEY });
    eleven.inject("elevenlabs.user", { kind: "status", status: 400, body: { detail: { type: "validation_error", code: "invalid_parameters", message: "bad request", status: "invalid_parameters" } } });
    await setCredential(db, "elevenLabs", 1);
    const run = await runProviderProbe(db, ACCOUNT, "elevenLabs", { credentials: readerFor(db, { elevenLabs: ELEVENLABS_FAKE_API_KEY }), fetch: eleven.fetch, clock: CLOCK });
    expect(run).toMatchObject({ status: "recorded", record: { result: "unreachable", httpStatus: 400 } });
  });

  test("Gemini answers a wrong key with HTTP 400 and reason API_KEY_INVALID, and the probe records it as unauthorized", async () => {
    const db = new MemoryStateDatabase();
    await seedF4(db, { clock: CLOCK });
    const gemini = geminiWire();
    gemini.inject("gemini.models", { kind: "status", status: 400, body: GEMINI_BAD_KEY });
    await setCredential(db, "gemini", 1);
    const run = await runProviderProbe(db, ACCOUNT, "gemini", { credentials: readerFor(db, { gemini: "wrong-key" }), fetch: gemini.fetch, clock: CLOCK });
    expect(run).toMatchObject({ status: "recorded", record: { provider: "gemini", endpointId: "gemini.models", result: "unauthorized", httpStatus: 400 } });
  });

  test("a Gemini 400 without the key marker stays unreachable", async () => {
    const db = new MemoryStateDatabase();
    await seedF4(db, { clock: CLOCK });
    const gemini = geminiWire();
    gemini.inject("gemini.models", { kind: "status", status: 400, body: GEMINI_BAD_REQUEST });
    await setCredential(db, "gemini", 1);
    const run = await runProviderProbe(db, ACCOUNT, "gemini", { credentials: readerFor(db, { gemini: "any-key" }), fetch: gemini.fetch, clock: CLOCK });
    expect(run).toMatchObject({ status: "recorded", record: { result: "unreachable", httpStatus: 400 } });
  });
});
