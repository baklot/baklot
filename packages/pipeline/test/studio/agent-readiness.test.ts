import { describe, expect, test } from "bun:test";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import type { StateDatabase } from "../../src/hosted/production-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { providersAgentReadinessOver } from "../../src/hosted/studio/agent-readiness.ts";
import { ADDRESS, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";

/**
 * The providers readiness port uses synthetic catalog facts, the account cap and saved Gemini key.
 */

const VIDEO_READ = { stageId: "pages", operationClass: "model-review", medium: "video", maxOutputTokens: 1024 } as const;
/** Synthetic retired models exercise catalog deprecation without relying on house facts. */
const DEPRECATED_VIDEO_MODELS = ["synthetic-retired-one", "synthetic-retired-two"];
const CONTROL_MODEL = "gemini-3.5-flash-lite";

/** Narrow the fixture catalog and add retired controls derived from its synthetic model. */
function geminiCatalog(models: readonly string[]): ProviderCatalog {
  const real = loadProviderCatalog();
  const control = real.entry("gemini", CONTROL_MODEL);
  if (!control || !("source" in control.deprecation)) throw new Error("missing synthetic control model");
  const source = control.deprecation.source;
  const entries = models.map((model) => model === CONTROL_MODEL ? control : {
    ...control, model, deprecation: { value: { status: "deprecated" as const }, source },
  });
  return {
    revision: real.revision,
    entries,
    entry: (provider, model) => entries.find((entry) => entry.provider === provider && entry.model === model),
    forClass: (operationClass) => entries.filter((entry) => entry.operationClasses.includes(operationClass)),
  };
}

/** The records an account has once it has set the model-review cap and saved a Gemini key, as the owner's writes leave them. */
async function seedAccount(db: StateDatabase, parts: { readonly cap: boolean; readonly key: boolean }): Promise<void> {
  await db.transaction(async (tx) => {
    if (parts.cap) tx.set(operationClassSettingsPath(ADDRESS.accountId), { schemaVersion: 1, revision: 1, classes: { "model-review": { maxOperationMicroUsd: 1_000_000 } } });
    if (parts.key) tx.set(`providerCredentials/${hostedCredentialDocumentId(ADDRESS.accountId, "gemini")}`, { schema: 1, revision: 1, state: "active" });
  });
}

describe("the providers agent readiness port, on its production path", () => {
  test("without a model-review cap the video read is held as a spend refusal", async () => {
    const db = await startedProduction();
    await seedAccount(db, { cap: false, key: true });
    expect(await providersAgentReadinessOver(() => geminiCatalog([CONTROL_MODEL]))(runtimeOver(db, null), ADDRESS, VIDEO_READ))
      .toEqual({ state: "held", reason: "spend_refused", cause: "cap_unset" });
  });

  test("with a cap and no saved Gemini key the video read is held as a missing credential", async () => {
    const db = await startedProduction();
    await seedAccount(db, { cap: true, key: false });
    expect(await providersAgentReadinessOver(() => geminiCatalog([CONTROL_MODEL]))(runtimeOver(db, null), ADDRESS, VIDEO_READ))
      .toEqual({ state: "held", reason: "credential_unavailable", cause: "key_missing" });
  });

  test("a catalog holding only the deprecated Gemini video models is held as model unavailable", async () => {
    const db = await startedProduction();
    await seedAccount(db, { cap: true, key: true });
    expect(await providersAgentReadinessOver(() => geminiCatalog(DEPRECATED_VIDEO_MODELS))(runtimeOver(db, null), ADDRESS, VIDEO_READ))
      .toEqual({ state: "held", reason: "route_unavailable", cause: "model_unavailable" });
  });

  test("the synthetic control model is ready under the same cap and key", async () => {
    const db = await startedProduction();
    await seedAccount(db, { cap: true, key: true });
    expect(await providersAgentReadinessOver(() => geminiCatalog([CONTROL_MODEL]))(runtimeOver(db, null), ADDRESS, VIDEO_READ))
      .toEqual({ state: "ready" });
  });

  test("deprecated video models beside the control do not hide the ready control", async () => {
    const db = await startedProduction();
    await seedAccount(db, { cap: true, key: true });
    expect(await providersAgentReadinessOver(() => geminiCatalog([...DEPRECATED_VIDEO_MODELS, CONTROL_MODEL]))(runtimeOver(db, null), ADDRESS, VIDEO_READ))
      .toEqual({ state: "ready" });
  });
});
