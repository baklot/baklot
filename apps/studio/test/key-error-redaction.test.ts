import { describe, expect, test } from "bun:test";
import { hostedCredentialDocumentId } from "../../../packages/pipeline/src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { createStudioServer } from "../server/app.ts";
import { relyingPartyOf } from "../server/passkeys.ts";
import { keysRoutes } from "../server/routes/keys.ts";
import { providerCredentialPath, studioVault } from "../server/vault.ts";
import { ACCOUNT, browserSession, captureConsole, enroll, get, manualClock, post, sha256Hex, storedText, wire } from "./browser-acts.ts";
import { SoftwareAuthenticator } from "./software-authenticator.ts";
import { closeServer, listenLoopback, testDeps } from "./support.ts";


interface Step {
 readonly stepId: string;
 readonly webAuthnChallenge: string;
}
describe("key route error redaction", () => {
 test.each(["list", "save", "remove"] as const)("a credential-store error is redacted on %s", async (operation) => {
  const key = `redaction-${operation}-fake-key`;
  const inner = new MemoryStateDatabase();
  let fail = false;
  let failures = 0;
  let calls = 0;
  const db: StateDatabase = {
   transaction: (body) => inner.transaction(body),
   get: async (path) => {
    if (fail && path.startsWith("providerCredentials/")) {
     failures += 1;
     throw new Error(`database rejected ${key}`);
    }
    return inner.get(path);
   },
   listActions: (accountId, productionId) => inner.listActions(accountId, productionId),
  };
  const clock = manualClock(1_700_000_000_000);
  const deps = testDeps({ db, clock, vendorFetch: async () => { calls += 1; return new Response("{}"); } });
  const rp = relyingPartyOf(deps.config);
  const auth = new SoftwareAuthenticator();
  await enroll(inner, rp, auth, ACCOUNT, clock);
  await studioVault(deps).save({ accountId: ACCOUNT }, "openai", key);
  const session = () => browserSession(ACCOUNT, clock.now());
  const server = createStudioServer(deps, [keysRoutes(session)]);
  const port = await listenLoopback(server);
  const client = { port, origin: deps.config.publicOrigin, session };
  try {
   let path = "";
   let body: unknown = null;
   if (operation === "save") {
    const step = await post<Step>(client, "/account/keys/save/options", { provider: "openai", keyDigest: sha256Hex(key) });
    expect(step.status).toBe(200);
    path = "/account/keys/save";
    body = { provider: "openai", key, stepId: step.body.stepId, response: wire(auth.assert({ challenge: step.body.webAuthnChallenge, rpId: rp.id, origin: rp.origin })) };
   } else if (operation === "remove") {
    const step = await post<Step>(client, "/account/keys/remove/options", { provider: "openai" });
    expect(step.status).toBe(200);
    path = "/account/keys/remove";
    body = { provider: "openai", stepId: step.body.stepId, response: wire(auth.assert({ challenge: step.body.webAuthnChallenge, rpId: rp.id, origin: rp.origin })) };
   }
   const logs = captureConsole();
   try {
    fail = true;
    const result = operation === "list" ? await get(client, "/account/keys") : await post(client, path, body);
    expect(result.status).toBe(500);
    expect(result.body).toEqual({ error: "internal_error" });
    expect(failures).toBe(1);
    expect(result.raw).not.toContain(key);
    expect(logs.text()).not.toContain(key);
    expect(storedText(inner)).not.toContain(key);
    expect(calls).toBe(0);
   } finally {
    logs.restore();
   }
  } finally {
   await closeServer(server);
  }
 });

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
