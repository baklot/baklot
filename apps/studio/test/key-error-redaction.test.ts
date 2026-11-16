import { describe, expect, test } from "bun:test";
import { hostedCredentialDocumentId } from "../../../packages/pipeline/src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { createStudioServer } from "../server/app.ts";
import { keysRoutes } from "../server/routes/keys.ts";
import { providerCredentialPath, studioVault } from "../server/vault.ts";
import { ACCOUNT, browserSession, captureConsole, manualClock, post, storedText } from "./browser-acts.ts";
import { closeServer, listenLoopback, testDeps } from "./support.ts";

describe("key route error redaction", () => {
 test("an unexpected credential-store error cannot put a key in the response or request log", async () => {
  const key = "redaction-fake-key-only";
  const inner = new MemoryStateDatabase();
  let fail = false;
  const path = providerCredentialPath(hostedCredentialDocumentId(ACCOUNT, "openai"));
  const db: StateDatabase = {
   transaction: (body) => inner.transaction(body),
   get: async (candidate) => {
    if (fail && candidate === path) throw new Error(`database rejected ${key}`);
    return inner.get(candidate);
   },
   listActions: (accountId, productionId) => inner.listActions(accountId, productionId),
  };
  const clock = manualClock(1_700_000_000_000);
  let calls = 0;
  const deps = testDeps({ db, clock, vendorFetch: async () => { calls += 1; return new Response("{}"); } });
  await studioVault(deps).save({ accountId: ACCOUNT }, "openai", key);
  const session = () => browserSession(ACCOUNT, clock.now());
  const server = createStudioServer(deps, [keysRoutes(session)]);
  const port = await listenLoopback(server);
  const logs = captureConsole();
  try {
   fail = true;
   const result = await post({ port, origin: deps.config.publicOrigin, session }, "/account/keys/test", { provider: "openai" });
   expect(result.status).toBe(500);
   expect(result.body).toEqual({ error: "internal_error" });
   expect(result.raw).not.toContain(key);
   expect(logs.text()).not.toContain(key);
   expect(storedText(inner)).not.toContain(key);
   expect(calls).toBe(0);
  } finally {
   logs.restore();
   await closeServer(server);
  }
 });
});
