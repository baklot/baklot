import { expect, test } from "bun:test";
import { OPERATION_CLASS_IDS } from "../../../core/src/operation-classes.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { studioClassReadiness } from "../../src/hosted/studio/class-readiness.ts";

const account = "readiness";
const now = Date.UTC(2026, 10, 16);
const opts = { commercial: true, pin: null, now } as const;

test("every class returns a state and mesh stays held", async () => {
 const db = new MemoryStateDatabase();
 await db.transaction(async (tx) => { tx.set(operationClassSettingsPath(account), { schemaVersion: 1, revision: 1, classes: Object.fromEntries(OPERATION_CLASS_IDS.map((id) => [id, { maxOperationMicroUsd: 1000000 }])) }); });
 for (const id of OPERATION_CLASS_IDS) {
  const result = await studioClassReadiness(db, account, id, opts);
  expect(["ready", "needs_key", "no_cap", "not_cleared", "no_route"]).toContain(result.kind);
  if (id === "model-3d") expect(result).toEqual({ kind: "no_route" });
 }
});

test("a saved cap and credential are required for a sourced offer", async () => {
 const db = new MemoryStateDatabase();
 const original = loadProviderCatalog().forClass("shot-still").find((item) => item.provider === "atlasCloud" && item.model === "atlas:black-forest-labs/flux-dev")!;
 const source = { kind: "provider_document" as const, observedAt: "2026-11-16", url: "https://example.org/model" };
 const entry = { ...original, licence: { commercialUse: { value: "allowed" as const, source } }, deprecation: { value: { status: "active" as const }, source } };
 const entries = [entry];
 const catalog = { revision: "test", entries, entry: (p: string, m: string) => entries.find((e) => e.provider === p && e.model === m), forClass: () => entries };
 const draft = { schemaVersion: 1 as const, operationClass: "shot-still" as const, shotId: "shot", provider: entry.provider, model: entry.model,
  prompt: "a scene", steering: [], width: 1024, height: 1024, aspect: "1:1" as const, fps: null, frames: null, durationSeconds: null, audioMode: null, startFrame: null, seed: null };
 expect(await studioClassReadiness(db, account, "shot-still", { ...opts, catalog, draft })).toEqual({ kind: "no_cap" });
 await db.transaction(async (tx) => { tx.set(operationClassSettingsPath(account), { schemaVersion: 1, revision: 1, classes: { "shot-still": { maxOperationMicroUsd: 1000000 } } }); });
 expect(await studioClassReadiness(db, account, "shot-still", { ...opts, catalog, draft })).toEqual({ kind: "needs_key", providers: ["atlasCloud"] });
 await db.transaction(async (tx) => { tx.set(`providerCredentials/${hostedCredentialDocumentId(account, "atlasCloud")}`, { schema: 1, revision: 1, state: "active" }); });
 expect(await studioClassReadiness(db, account, "shot-still", { ...opts, catalog, draft })).toEqual({ kind: "ready", candidates: [{ provider: entry.provider, model: entry.model }] });
 const retired = { ...entry, deprecation: { value: { status: "removed" as const }, source } };
 expect(await studioClassReadiness(db, account, "shot-still", { ...opts, draft, catalog: { ...catalog, entries: [retired], forClass: () => [retired] } })).toEqual({ kind: "no_route" });
 const uncleared = { ...entry, licence: { commercialUse: { unknown: true as const } } };
 expect(await studioClassReadiness(db, account, "shot-still", { ...opts, draft, catalog: { ...catalog, entries: [uncleared], forClass: () => [uncleared] } })).toEqual({ kind: "not_cleared" });
});

test("request-dependent edit needs a representable draft", async () => {
 const db = new MemoryStateDatabase();
 const original = loadProviderCatalog().forClass("still-edit").find((item) => item.provider === "fal")!;
 const source = { kind: "provider_document" as const, observedAt: "2026-11-16", url: "https://example.org/model" };
 const entry = { ...original, capabilities: { ...original.capabilities, imageEdit: { value: true as const, source } },
  requestShape: { editInput: { value: true as const, source } }, licence: { commercialUse: { value: "allowed" as const, source } },
  deprecation: { value: { status: "active" as const }, source } };
 const entries = [entry];
 const catalog = { revision: "test", entries, entry: (p: string, m: string) => entries.find((e) => e.provider === p && e.model === m), forClass: () => entries };
 await db.transaction(async (tx) => {
  tx.set(operationClassSettingsPath(account), { schemaVersion: 1, revision: 1, classes: { "still-edit": { maxOperationMicroUsd: 1000000 } } });
  tx.set(`providerCredentials/${hostedCredentialDocumentId(account, "fal")}`, { schema: 1, revision: 1, state: "active" });
 });
 expect(await studioClassReadiness(db, account, "still-edit", { ...opts, catalog })).toEqual({ kind: "no_route" });
 expect(await studioClassReadiness(db, account, "still-edit", { ...opts, catalog, draft: "any" })).toEqual({ kind: "ready", candidates: [{ provider: entry.provider, model: entry.model }] });
 const draft = { kind: "image_edit" as const, base: { artifactId: "input", revision: 1, digest: `sha256:${"a".repeat(64)}`, mediaType: "image/png", durationSeconds: null }, instruction: "change", area: null };
 expect(await studioClassReadiness(db, account, "still-edit", { ...opts, catalog, draft })).toEqual({ kind: "ready", candidates: [{ provider: entry.provider, model: entry.model }] });
});
