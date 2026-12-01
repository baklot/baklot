import { expect, test } from "bun:test";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { selectionCredentials, studioConfigured, studioCredentialStanding, studioCredentialStandings } from "../../src/hosted/studio/credential-standing.ts";
import { PROVIDER_PROBE_FORMAT, providerProbePath } from "../../src/hosted/studio/probe-record.ts";

const account = "credential-standing";
const provider = "openai";
const path = `providerCredentials/${hostedCredentialDocumentId(account, provider)}`;

test("configured means active and neither an unprobed nor an unreachable key is failing", async () => {
 const db = new MemoryStateDatabase();
 expect(await studioCredentialStanding(db, account, provider)).toMatchObject({ state: "missing", revision: null });
 await db.transaction(async (tx) => { tx.set(path, { schema: 1, state: "active", revision: 1 }); });
 const unprobed = await studioCredentialStanding(db, account, provider);
 expect(unprobed).toMatchObject({ state: "active", probe: "unprobed" });
 expect(studioConfigured(unprobed)).toBe(true);
 await db.transaction(async (tx) => { tx.set(providerProbePath(account, provider), { format: PROVIDER_PROBE_FORMAT, provider, credentialRevision: 1, endpointId: "openai.models", result: "unreachable", httpStatus: null, checkedAt: 1 }); });
 const unreachable = await studioCredentialStanding(db, account, provider);
 expect(unreachable).toMatchObject({ state: "active", probe: "unreachable" });
 expect(studioConfigured(unreachable)).toBe(true);
 await db.transaction(async (tx) => { tx.set(providerProbePath(account, provider), { format: PROVIDER_PROBE_FORMAT, provider, credentialRevision: 1, endpointId: "openai.models", result: "unauthorized", httpStatus: 401, checkedAt: 2 }); });
 expect(await studioCredentialStanding(db, account, provider)).toMatchObject({ state: "failing", probe: "failing" });
 await db.transaction(async (tx) => { tx.set(path, { schema: 1, state: "active", revision: 2 }); });
 expect(await studioCredentialStanding(db, account, provider)).toMatchObject({ state: "active", probe: "unprobed" });
 const standings = await studioCredentialStandings(db, account, [provider, "gemini", provider]);
 expect(selectionCredentials(standings)).toEqual([{ provider, state: "active" }, { provider: "gemini", state: "missing" }]);
});

test("invalid revisions and revoked keys never count as configured", async () => {
 const db = new MemoryStateDatabase();
 for (const record of [{ schema: 2, state: "active", revision: 1 }, { schema: 1, state: "active", revision: 0 }, { schema: 1, state: "active", revision: 1.5 }, { schema: 1, state: "revoked", revision: 1 }, { schema: 1, state: "unknown", revision: 1 }]) {
  await db.transaction(async (tx) => { tx.set(path, record); });
  expect(studioConfigured(await studioCredentialStanding(db, account, provider))).toBe(false);
 }
});
