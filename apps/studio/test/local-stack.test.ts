import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { hasStudioHoldWriterCutover } from "../../../packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";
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
