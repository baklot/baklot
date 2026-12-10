import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { hasStudioHoldWriterCutover } from "../../../packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";
import { STUDIO_GATE_RELEASE } from "../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { f3Release } from "../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { startStudioLocalStack } from "../server/local-stack.ts";
import type { StudioRouteModule } from "../server/http.ts";
import { loopbackRequest } from "./support.ts";
import { testBundleDirectory } from "./bundle.ts";

const RECORD = "studioProof/record";
const BUNDLE = testBundleDirectory();

describe("studio local stack", () => {
  test("the local stack refuses to bind any address but 127.0.0.1", async () => {
    await expect(startStudioLocalStack({ host: "0.0.0.0" })).rejects.toThrow("127.0.0.1 only");
    await expect(startStudioLocalStack({ host: "::" })).rejects.toThrow("127.0.0.1 only");

    const stack = await startStudioLocalStack({ bundleDir: await BUNDLE });
    try {
      expect(stack.address).toBe("127.0.0.1");
      expect(stack.origin).toBe(`http://localhost:${stack.port}`);
      expect(stack.deps.config.relyingPartyId).toBe("localhost");
      const health = await loopbackRequest(stack.port, { method: "GET", path: "/health" });
      expect(health.status).toBe(200);
    } finally {
      await stack.close();
    }
  });

  test("the fake Atlas scope stays on the explicitly enabled memory stack", async () => {
    const db = new MemoryStateDatabase();
    const fake = async () => { throw new Error("no provider request expected"); };
    const wireFakes = [
      { host: "api.atlascloud.ai", fetch: fake },
      { host: "atlas-output.fake.invalid", fetch: fake },
    ];
    const proof: StudioRouteModule = [{
      method: "GET", path: "/test/atlas-scope",
      handle: (ctx) => {
        const rt = studioRuntimeOf(ctx.deps);
        return ctx.json(200, {
          quote: rt.testOnlyShotJudgedQuote === true,
          atlasVideoHeld: rt.shotRouteHold?.("atlasCloud", "shot-video", "kwaivgi/kling-v3.0-pro/image-to-video"),
          kieVideoHeld: rt.shotRouteHold?.("kie", "shot-video", "kling-3.0/video"),
        });
      },
    }];
    const enabled = await startStudioLocalStack({
      db, accounts: ["proof@example.test"], bundleDir: await BUNDLE, testOnlyAtlasProof: true,
      wireFakes, providerIo: () => ({} as never), routes: [proof],
    });
    const normal = await startStudioLocalStack({ db, bundleDir: await BUNDLE, routes: [proof] });
    try {
      const read = async (port: number) => JSON.parse((await loopbackRequest(port, { method: "GET", path: "/test/atlas-scope" })).body);
      expect(await read(enabled.port)).toEqual({ quote: true, atlasVideoHeld: false, kieVideoHeld: true });
      expect(await read(normal.port)).toEqual({ quote: false, atlasVideoHeld: true, kieVideoHeld: true });
      const nonMemory: StateDatabase = {
        get: <T>(path: string) => db.get<T>(path),
        listActions: (account, productionId) => db.listActions(account, productionId),
        transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction(body),
      };
      await expect(startStudioLocalStack({ db: nonMemory, accounts: ["proof@example.test"], testOnlyAtlasProof: true, wireFakes, providerIo: () => ({} as never) }))
        .rejects.toThrow("in-memory store");
      await expect(startStudioLocalStack({ db, accounts: ["proof@example.test"], testOnlyAtlasProof: true, wireFakes: wireFakes.slice(0, 1), providerIo: () => ({} as never) }))
        .rejects.toThrow("both fake Atlas hosts");
    } finally {
      await enabled.close();
      await normal.close();
    }
  });

  test("a scoped test release is local to one in-memory stack and restores the shipped default", async () => {
    const db = new MemoryStateDatabase();
    const release = f3Release();
    const releaseProbe: StudioRouteModule = [{
      method: "GET", path: "/test/release",
      handle: (ctx) => ctx.json(200, { overridden: studioRuntimeOf(ctx.deps).release === release }),
    }];
    const stack = await startStudioLocalStack({ db, bundleDir: await BUNDLE, routes: [releaseProbe] });
    const other = await startStudioLocalStack({ db, bundleDir: await BUNDLE });
    const probe = async () => JSON.parse((await loopbackRequest(stack.port, { method: "GET", path: "/test/release" })).body) as { overridden: boolean };
    try {
      const runtime = studioRuntimeOf(stack.deps);
      const otherRuntime = studioRuntimeOf(other.deps);
      expect(runtime.release).toBeUndefined();
      expect(runtime.release ?? STUDIO_GATE_RELEASE()).toBe(STUDIO_GATE_RELEASE());
      expect(await probe()).toEqual({ overridden: false });
      const restore = stack.setRelease(release);
      expect(runtime.release).toBe(release);
      expect(studioRuntimeOf(stack.deps).release).toBe(release);
      expect(await probe()).toEqual({ overridden: true });
      expect(otherRuntime.release).toBeUndefined();
      const restoreDefault = stack.setRelease(null);
      expect(runtime.release ?? STUDIO_GATE_RELEASE()).toBe(STUDIO_GATE_RELEASE());
      expect(restore).toThrow("restored in order");
      restoreDefault();
      expect(runtime.release).toBe(release);
      restore();
      restore();
      expect(runtime.release).toBeUndefined();
      expect(await probe()).toEqual({ overridden: false });
      const preset = await startStudioLocalStack({ release, bundleDir: await BUNDLE });
      try {
        expect(studioRuntimeOf(preset.deps).release).toBe(release);
        const restorePreset = preset.setRelease(null);
        expect(studioRuntimeOf(preset.deps).release ?? STUDIO_GATE_RELEASE()).toBe(STUDIO_GATE_RELEASE());
        restorePreset();
        expect(studioRuntimeOf(preset.deps).release).toBe(release);
      } finally {
        await preset.close();
      }

      const nonMemory: StateDatabase = {
        get: <T>(path: string) => db.get<T>(path),
        listActions: (account, productionId) => db.listActions(account, productionId),
        transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction(body),
      };
      await expect(startStudioLocalStack({ db: nonMemory, release })).rejects.toThrow("in-memory non-production");

      const original = process.env.NODE_ENV;
      let denied: Promise<unknown>;
      try {
        process.env.NODE_ENV = "production";
        expect(() => stack.setRelease(release)).toThrow("in-memory non-production");
        denied = startStudioLocalStack({ release });
      } finally {
        if (original === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = original;
      }
      await expect(denied!).rejects.toThrow("in-memory non-production");
    } finally {
      await stack.close();
      await other.close();
    }
    expect(() => stack.setRelease(release)).toThrow("closed");
  });

  test("hold cutover simulation is explicit and cannot attach to a non-memory store", async () => {
    const db = new MemoryStateDatabase();
    const before = structuredClone(Reflect.get(db, "documents"));
    const ordinary = await startStudioLocalStack({ db, bundleDir: await BUNDLE });
    try {
      const rt = studioRuntimeOf(ordinary.deps);
      expect(rt.testOnlySimulatedHoldWriterCutover).toBeUndefined();
      expect(await db.transaction((tx) => hasStudioHoldWriterCutover(rt, tx))).toBe(false);
    } finally {
      await ordinary.close();
    }

    let calls = 0;
    const simulate = async () => { calls++; return true; };
    const enabled = await startStudioLocalStack({ db, bundleDir: await BUNDLE, testOnlySimulatedHoldWriterCutover: simulate });
    try {
      const rt = studioRuntimeOf(enabled.deps);
      expect(await db.transaction((tx) => hasStudioHoldWriterCutover(rt, tx))).toBe(true);
      expect(calls).toBe(1);
      const nonMemory: StateDatabase = {
        get: <T>(path: string) => db.get<T>(path),
        listActions: (account, productionId) => db.listActions(account, productionId),
        transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction(body),
      };
      const refused = studioRuntimeOf({ ...enabled.deps, db: nonMemory });
      expect(refused.testOnlySimulatedHoldWriterCutover).toBeUndefined();
      expect(await nonMemory.transaction((tx) => hasStudioHoldWriterCutover(refused, tx))).toBe(false);
      expect(calls).toBe(1);
      await expect(startStudioLocalStack({ db: nonMemory, bundleDir: await BUNDLE, testOnlySimulatedHoldWriterCutover: simulate }))
        .rejects.toThrow("hold cutover simulation requires an in-memory store");
      expect(Reflect.get(db, "documents")).toEqual(before);
    } finally {
      await enabled.close();
    }
  });

  test("a second server instance over the same MemoryStateDatabase reads what the first wrote", async () => {
    const db = new MemoryStateDatabase();
    const writer: StudioRouteModule = [
      {
        method: "POST",
        path: "/test/write",
        handle: async (ctx) => {
          const input = ctx.readJson() as { value: string };
          await ctx.deps.db.transaction(async (tx) => {
            tx.set(RECORD, { value: input.value });
          });
          ctx.json(200, { ok: true });
        },
      },
    ];
    const reader: StudioRouteModule = [
      {
        method: "GET",
        path: "/test/read",
        handle: async (ctx) => {
          const record = await ctx.deps.db.get<{ value: string }>(RECORD);
          ctx.json(200, record ?? { missing: true });
        },
      },
    ];

    const first = await startStudioLocalStack({ db, routes: [writer], bundleDir: await BUNDLE });
    try {
      const body = Buffer.from(JSON.stringify({ value: "written by the first instance" }));
      const written = await loopbackRequest(first.port, { method: "POST", path: "/test/write", headers: { "content-type": "application/json", "content-length": String(body.length) }, body });
      expect(written.status).toBe(200);
    } finally {
      await first.close();
    }

    const second = await startStudioLocalStack({ db, routes: [reader], bundleDir: await BUNDLE });
    try {
      const read = await loopbackRequest(second.port, { method: "GET", path: "/test/read" });
      expect(read.status).toBe(200);
      expect(JSON.parse(read.body)).toEqual({ value: "written by the first instance" });
    } finally {
      await second.close();
    }
  });
});
