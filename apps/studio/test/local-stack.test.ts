import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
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
      const health = await loopbackRequest(stack.port, { method: "GET", path: "/healthz" });
      expect(health.status).toBe(200);
    } finally {
      await stack.close();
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
