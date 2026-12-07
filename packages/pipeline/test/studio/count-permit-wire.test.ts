import { describe, expect, test } from "bun:test";
import { studioTextPortOf } from "../../../../apps/studio/server/interpreter.ts";
import type { StudioServerDeps } from "../../../../apps/studio/server/deps.ts";
import type { FetchImpl } from "../../../core/src/spend-authority.ts";
import { bindLoopbackFetch } from "../../../core/test/loopback-fetch.ts";
import { GEMINI_FAKE_API_KEY } from "../../../providers/test/wire-fakes/gemini.ts";
import { OPENAI_FAKE_API_KEY } from "../../../providers/test/wire-fakes/openai.ts";
import { literalReplaceAnswer, type ScenarioAnswer } from "../../../providers/test/wire-fakes/text-scenarios.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import type { StateDatabase, StateTransaction } from "../../src/hosted/production-state.ts";
import { createHostedChangeInterpreter, type StudioTextPort } from "../../src/hosted/studio/interpretation.ts";
import { PAGES_STATION } from "../../src/hosted/studio/interpretation-availability.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { studioSendPermitsBlockArchive } from "../../src/hosted/studio/send-permit.ts";
import { ADDRESS, MODELS, NOW_MS, PERSON, ROUTING_TARGET, budgetsOf, changeContext, changeRequest, fakesWith, moveTarget, seed, storedActions, storedOperations, storedText } from "./fixtures/interpretation-harness.ts";

const HOLD_ID = "77777777-7777-4777-8777-777777777777";
const input = () => ({ address: ADDRESS, stationId: PAGES_STATION, person: PERSON, request: changeRequest(), context: changeContext() });

function trackWrites(memory: StateDatabase) {
 let writes = 0;
 const db: StateDatabase = {
  get: (path) => memory.get(path),
  listActions: (accountId, productionId) => memory.listActions(accountId, productionId),
  transaction: (body) => memory.transaction((tx) => body({
   get: <T>(path: string) => tx.get<T>(path),
   create: <T>(path: string, value: T) => { writes++; tx.create(path, value); },
   set: <T>(path: string, value: T) => { writes++; tx.set(path, value); },
   delete: (path: string) => { writes++; tx.delete(path); },
  } satisfies StateTransaction)),
 };
 return { db, writes: () => writes };
}

async function holdAndRelease(db: StateDatabase): Promise<void> {
 const hold = {
  format: STUDIO_RESUME_HOLD_FORMAT, holdId: HOLD_ID, archivedAt: new Date(NOW_MS).toISOString(),
  archivedBy: { kind: "person" as const, accountId: ADDRESS.accountId }, source: { kind: "legacy_archive_entry" as const },
 };
 await db.transaction(async (tx) => { tx.create(studioResumeHoldPath(ADDRESS), { ...hold, state: "held" }); });
 await db.transaction(async (tx) => { tx.set(studioResumeHoldPath(ADDRESS), { ...hold, state: "released", release: { previewDigest: `sha256:${"a".repeat(64)}`, at: hold.archivedAt, by: hold.archivedBy }, wake: "done" }); });
}

function loopbackCounts(provider: "openai" | "gemini") {
 const requests: { path: string; body: string }[] = [];
 const server = Bun.serve({
  hostname: "127.0.0.1", port: 0, async fetch(request) {
   const path = new URL(request.url).pathname;
   requests.push({ path, body: await request.text() });
   return Response.json(path.endsWith("/input_tokens") ? { object: "response.input_tokens", input_tokens: 42 } : { totalTokens: 42 });
  }
 });
 const fetchImpl = bindLoopbackFetch(provider === "openai" ? "https://api.openai.com" : "https://generativelanguage.googleapis.com", server.url);
 return { requests, fetchImpl, close: () => server.stop(true) };
}

const cases = [
 { provider: "openai" as const, model: MODELS.openaiCheap, key: OPENAI_FAKE_API_KEY },
 { provider: "gemini" as const, model: { provider: "gemini", model: "gemini-3.5-flash-lite" } as const, key: GEMINI_FAKE_API_KEY },
];

describe("bounded Change count wire", () => {
 for (const { provider, model, key } of cases) {
  test(`${provider}: active quote sends one bounded count and creates no paid reservation`, async () => {
   const db = await seed({ keys: [provider], routing: { mode: "pinned", pin: model, permitted: [model] } });
   const wire = loopbackCounts(provider);
   try {
    const text = studioTextPortOf({ vendorFetch: wire.fetchImpl } as StudioServerDeps);
    const before = await budgetsOf(db);
    const interpreter = createHostedChangeInterpreter({ db, text, keys: async () => key, clock: () => NOW_MS });
    expect((await interpreter.quote(input())).kind).toBe("quoted");
    expect(wire.requests).toHaveLength(1);
    expect(wire.requests[0]!.body).toContain("zorbling");
    expect(await db.transaction((tx) => studioSendPermitsBlockArchive(tx, ADDRESS, NOW_MS, 0))).toBe(false);
    expect(await budgetsOf(db)).toEqual(before);
    expect(storedOperations(db)).toEqual([]);
    expect(await storedActions(db)).toEqual([]);
   } finally { wire.close(); }
  });

  test(`${provider}: the permit remains live until the response body closes`, async () => {
   const db = await seed({ keys: [provider], routing: { mode: "pinned", pin: model, permitted: [model] } });
   const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
   let requests = 0;
   const payload = provider === "openai" ? '{"object":"response.input_tokens","input_tokens":42}' : '{"totalTokens":42}';
   const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, fetch() {
     requests++;
     return new Response(new ReadableStream({
      start(controller) {
       controller.enqueue(new TextEncoder().encode(payload.slice(0, 4)));
       entered.resolve();
       void release.promise.then(() => { controller.enqueue(new TextEncoder().encode(payload.slice(4))); controller.close(); });
      },
     }));
    }
   });
   try {
    const vendorFetch = bindLoopbackFetch(provider === "openai" ? "https://api.openai.com" : "https://generativelanguage.googleapis.com", server.url);
    const text = studioTextPortOf({ vendorFetch } as StudioServerDeps);
    const interpreter = createHostedChangeInterpreter({ db, text, keys: async () => key, clock: () => NOW_MS });
    const pending = interpreter.quote(input());
    await Promise.race([entered.promise, pending.then(() => { throw new Error("count body did not remain open"); })]);
    expect(requests).toBe(1);
    expect(await db.transaction((tx) => studioSendPermitsBlockArchive(tx, ADDRESS, NOW_MS, 0))).toBe(true);
    release.resolve();
    expect((await pending).kind).toBe("quoted");
    expect(requests).toBe(1);
    expect(await db.transaction((tx) => studioSendPermitsBlockArchive(tx, ADDRESS, NOW_MS, 0))).toBe(false);
    expect(storedOperations(db)).toEqual([]);
   } finally { release.resolve(); server.stop(true); }
  });

  test(`${provider}: a hold cycle while the credential is pending refuses with zero writes and zero count requests`, async () => {
   const memory = await seed({ keys: [provider], routing: { mode: "pinned", pin: model, permitted: [model] } });
   const tracked = trackWrites(memory), wire = loopbackCounts(provider);
   const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
   try {
    const text = studioTextPortOf({ vendorFetch: wire.fetchImpl } as StudioServerDeps);
    const interpreter = createHostedChangeInterpreter({ db: tracked.db, text, keys: async () => { entered.resolve(); await resume.promise; return key; }, clock: () => NOW_MS });
    const pending = interpreter.quote(input());
    await Promise.race([entered.promise, pending.then(() => { throw new Error("count did not reach the key read"); })]);
    await holdAndRelease(memory);
    const writes = tracked.writes(), snapshot = storedText(memory);
    resume.resolve();
    await expect(pending).rejects.toThrow();
    expect(wire.requests).toHaveLength(0);
    expect(tracked.writes()).toBe(writes);
    expect(storedText(memory)).toBe(snapshot);
    expect(storedOperations(memory)).toEqual([]);
   } finally { resume.resolve(); wire.close(); }
  });

  test(`${provider}: a changed credential revision after arming refuses before the wire`, async () => {
   const memory = await seed({ keys: [provider], routing: { mode: "pinned", pin: model, permitted: [model] } });
   const tracked = trackWrites(memory), wire = loopbackCounts(provider);
   const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
   try {
    const base = studioTextPortOf({ vendorFetch: wire.fetchImpl } as StudioServerDeps);
    const text: StudioTextPort = {
     ...base, count(call, options) {
      return base.count(call, {
       ...options, arm: async (subject) => {
        const permit = await options.arm(subject);
        entered.resolve();
        await resume.promise;
        return permit;
       }
      });
     }
    };
    const interpreter = createHostedChangeInterpreter({ db: tracked.db, text, keys: async () => key, clock: () => NOW_MS });
    const pending = interpreter.quote(input());
    await Promise.race([entered.promise, pending.then(() => { throw new Error("count did not arm"); })]);
    await memory.transaction(async (tx) => {
     tx.set(`providerCredentials/${hostedCredentialDocumentId(ADDRESS.accountId, provider)}`, { schema: 1, state: "active", revision: 2 });
    });
    const writes = tracked.writes(), snapshot = storedText(memory);
    resume.resolve();
    await expect(pending).rejects.toThrow("provider credential unavailable or changed");
    expect(wire.requests).toHaveLength(0);
    expect(tracked.writes()).toBe(writes);
    expect(storedText(memory)).toBe(snapshot);
   } finally { resume.resolve(); wire.close(); }
  });

  test(`${provider}: the live permit blocks Archive and an expired delayed authorization cannot send`, async () => {
   const memory = await seed({ keys: [provider], routing: { mode: "pinned", pin: model, permitted: [model] } });
   const tracked = trackWrites(memory), wire = loopbackCounts(provider);
   let now = NOW_MS;
   const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
   try {
    const base = studioTextPortOf({ vendorFetch: wire.fetchImpl } as StudioServerDeps);
    const text: StudioTextPort = {
     ...base, count(call, options) {
      return base.count(call, {
       ...options, arm: async (subject) => {
        const permit = await options.arm(subject);
        return { ...permit, authorize: async () => { await permit.authorize(); entered.resolve(); await resume.promise; } };
       }
      });
     }
    };
    const interpreter = createHostedChangeInterpreter({ db: tracked.db, text, keys: async () => key, clock: () => now, maxClockSkewMs: 1_000 });
    const pending = interpreter.quote(input());
    await Promise.race([entered.promise, pending.then(() => { throw new Error("count did not reach the send edge"); })]);
    expect(await memory.transaction((tx) => studioSendPermitsBlockArchive(tx, ADDRESS, NOW_MS + 1_000, 1_000))).toBe(true);
    // The sender is one skew slow and the archiver is one skew fast.
    now = NOW_MS + 31_000;
    expect(await memory.transaction((tx) => studioSendPermitsBlockArchive(tx, ADDRESS, NOW_MS + 33_000, 1_000))).toBe(false);
    await holdAndRelease(memory);
    const writes = tracked.writes(), snapshot = storedText(memory);
    resume.resolve();
    await expect(pending).rejects.toThrow("send permit expired");
    expect(wire.requests).toHaveLength(0);
    expect(tracked.writes()).toBe(writes);
    expect(storedText(memory)).toBe(snapshot);
   } finally { resume.resolve(); wire.close(); }
  });
 }

 test("a moved target after arming refuses the count before the socket", async () => {
  const model = MODELS.openaiCheap;
  const memory = await seed({ keys: ["openai"], routing: { mode: "pinned", pin: model, permitted: [model] } });
  const tracked = trackWrites(memory), wire = loopbackCounts("openai");
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  try {
   const base = studioTextPortOf({ vendorFetch: wire.fetchImpl } as StudioServerDeps);
   const text: StudioTextPort = {
    ...base, count(call, options) {
     return base.count(call, {
      ...options, arm: async (subject) => {
       const permit = await options.arm(subject);
       entered.resolve();
       await resume.promise;
       return permit;
      }
     });
    }
   };
   const interpreter = createHostedChangeInterpreter({ db: tracked.db, text, keys: async () => OPENAI_FAKE_API_KEY, clock: () => NOW_MS });
   const pending = interpreter.quote({ ...input(), request: changeRequest("req-target", "Change the routing.", ROUTING_TARGET) });
   await Promise.race([entered.promise, pending.then(() => { throw new Error("count did not arm"); })]);
   await moveTarget(memory);
   const writes = tracked.writes(), snapshot = storedText(memory);
   resume.resolve();
   await expect(pending).rejects.toThrow("the change target moved during the count");
   expect(wire.requests).toHaveLength(0);
   expect(tracked.writes()).toBe(writes);
   expect(storedText(memory)).toBe(snapshot);
  } finally { resume.resolve(); wire.close(); }
 });

 test("a reprice count cannot cross a later hold after the first paid result", async () => {
  const model = MODELS.openaiCheap;
  const memory = await seed({ keys: ["openai"], routing: { mode: "pinned", pin: model, permitted: [model] } });
  const tracked = trackWrites(memory), wire = loopbackCounts("openai");
  let answers = 0, now = NOW_MS, counts = 0;
  const fakes = fakesWith((message): ScenarioAnswer => ++answers === 1 ? ({ status: "unknown" } as unknown as ScenarioAnswer) : literalReplaceAnswer(message));
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  try {
   const vendorFetch: FetchImpl = (url, init) => String(url).endsWith("/input_tokens") ? wire.fetchImpl(url, init) : fakes.openai.fetch(url, init);
   const base = studioTextPortOf({ vendorFetch } as StudioServerDeps);
   const text: StudioTextPort = {
    ...base, count(call, options) {
     counts++;
     if (counts !== 2) return base.count(call, options);
     return base.count(call, {
      ...options, arm: async (subject) => {
       const permit = await options.arm(subject);
       return { ...permit, authorize: async () => { await permit.authorize(); entered.resolve(); await resume.promise; } };
      }
     });
    }
   };
   const interpreter = createHostedChangeInterpreter({ db: tracked.db, text, keys: async () => OPENAI_FAKE_API_KEY, clock: () => now });
   const pending = interpreter.interpret(input());
   await Promise.race([entered.promise, pending.then(() => { throw new Error("retry did not reach its count"); })]);
   expect(wire.requests).toHaveLength(1);
   expect(fakes.openai.generations).toHaveLength(1);
   expect(await memory.transaction((tx) => studioSendPermitsBlockArchive(tx, ADDRESS, now, 0))).toBe(true);
   now += 30_001;
   await holdAndRelease(memory);
   const writes = tracked.writes(), snapshot = storedText(memory);
   resume.resolve();
   await expect(pending).rejects.toThrow();
   expect(wire.requests).toHaveLength(1);
   expect(fakes.openai.generations).toHaveLength(1);
   expect(tracked.writes()).toBe(writes);
   expect(storedText(memory)).toBe(snapshot);
  } finally { resume.resolve(); wire.close(); }
 });
});
