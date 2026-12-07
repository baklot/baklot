import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { readStudioConfig } from "../server/config.ts";
import type { StudioProviderIo, StudioServerDeps } from "../server/deps.ts";
import { studioProviderInputPolicy } from "../server/runtime.ts";

const SERVER = join(import.meta.dir, "..", "server");
const address = { accountId: "acct-owner", productionId: "production-one" };
const route = { provider: "fal", endpointId: "fal.queue", operationClass: "still-edit", model: "fal-ai/flux-pro/kontext" } as const;
const io: StudioProviderIo = {
 content: { async put() { throw new Error("not used"); }, async get() { return null; }, async verify() { return false; } },
 async sign() { throw new Error("not used"); },
 async fetch() { throw new Error("not used"); },
};

function depsWith(hosts?: readonly string[]): StudioServerDeps {
 return {
  config: readStudioConfig({ STUDIO_PUBLIC_ORIGIN: "http://localhost:8080" }), db: new MemoryStateDatabase(),
  clock: { now: () => 1_000_000 }, vendorFetch: async () => { throw new Error("network forbidden"); },
  vaultMaster: new Uint8Array(32).fill(7), providerIo: io,
  ...(hosts === undefined ? {} : { providerInputHosts: hosts }),
 };
}

function policyOf(deps: StudioServerDeps) {
 const policy = studioProviderInputPolicy(deps, deps.db, address, "media-action", "worker-one", route, () => 1_000_000, 1_000);
 if (policy === null) throw new Error("the fal still-edit route has no input policy");
 return policy;
}

describe("the provider input hosts", () => {
 test("the deployed default is the signed-storage host alone, and the paid proof's list replaces it whole", () => {
  expect(policyOf(depsWith()).allowedHosts).toEqual(["storage.googleapis.com"]);
  expect(policyOf(depsWith(["v3.fal.media"])).allowedHosts).toEqual(["v3.fal.media"]);
 });

 test("the override is declared local-only and read once by the runtime", async () => {
  const named: string[] = [];
  for (const entry of await readdir(SERVER, { recursive: true })) {
   if (!entry.endsWith(".ts")) continue;
   if ((await readFile(join(SERVER, entry), "utf8")).includes("providerInputHosts")) named.push(entry);
  }
  expect(named.sort()).toEqual(["composition.ts", "deps.ts", "runtime.ts"]);
  const composition = await readFile(join(SERVER, "composition.ts"), "utf8");
  expect(composition).toMatch(/providerInputHosts:\s*localOnly\(/);
  const runtime = await readFile(join(SERVER, "runtime.ts"), "utf8");
  expect(runtime.match(/providerInputHosts/g)).toHaveLength(1);
  expect(runtime).toContain("allowedHosts: deps.providerInputHosts ?? PROVIDER_INPUT_HOSTS,");
 });
});
