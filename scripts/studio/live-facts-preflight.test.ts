import { describe, expect, test } from "bun:test";
import { describeStudioResource, latestStudioDeploy, readyStudioRevision, studioAccountFacts, studioCheckFacts, studioClassFacts, studioClassVerdict, studioProductionFacts, studioResourceContainer, studioSchedulerReady } from "./live-facts.ts";
import { MemoryStateDatabase } from "../../packages/pipeline/src/hosted/memory-state.ts";
import { identityPath, accountPath } from "../../apps/studio/server/identity.ts";
import { hostedCredentialDocumentId } from "../../packages/pipeline/src/hosted/credential-identity.ts";
import { providerProbePath } from "../../packages/pipeline/src/hosted/studio/probe-record.ts";
import { hostedProductionPath } from "../../packages/pipeline/src/hosted/production-state.ts";
import { productionBudgetPath } from "../../packages/pipeline/src/hosted/budget-state.ts";
import { STUDIO_GATE_RELEASE } from "../../packages/pipeline/src/hosted/studio/release-data.ts";
import { providerKeySavedPath } from "../../apps/studio/server/vault.ts";

const service = {
  status: {
    latestCreatedRevisionName: "studio-1", latestReadyRevisionName: "studio-1",
    conditions: [{ type: "Ready", status: "True" }], traffic: [{ revisionName: "studio-1", percent: 100 }],
  },
  spec: { template: { spec: { containers: [{ image: "studio@sha256:abc" }] } } },
};

describe("preflight resource facts", () => {
  test("checks package standing separately for each production medium", async () => {
    const db = new MemoryStateDatabase();
    for (const medium of ["picture", "audio"] as const) {
      const facts = await studioCheckFacts(db, medium);
      expect(facts.find((fact) => fact.package)).toMatchObject({ productionMedium: medium, controlMedium: "document", standing: { decides: true } });
      const missing = { ...STUDIO_GATE_RELEASE(), instruments: { ...STUDIO_GATE_RELEASE().instruments, "package-inspection": { implementationDigest: null, controls: {} } } };
      const changed = await studioCheckFacts(db, medium, missing);
      expect(changed.find((fact) => fact.package)?.standing).toEqual({ holds: "unarmed" });
    }
  });

  test("reads an existing production's budget and fence without changing it", async () => {
    const db = new MemoryStateDatabase(), address = { accountId: "acct_test", productionId: "production" };
    await expect(studioProductionFacts(db, address, 1000)).rejects.toThrow("production not found");
    const budget = { limitMicros: 100, reservedMicros: 10, spentMicros: 20, breached: false };
    await db.transaction(async (tx) => {
      tx.set(hostedProductionPath(address.accountId, address.productionId), { id: address.productionId });
      tx.set(productionBudgetPath(address.accountId, address.productionId), budget);
    });
    expect(await studioProductionFacts(db, address, 1000)).toEqual({
      budget, fence: { state: "active", epoch: null }, staleEditorial: [], refusedDelivery: [], failedAgentLaunch: false,
    });
    await db.transaction(async (tx) => { tx.set(productionBudgetPath(address.accountId, address.productionId), { ...budget, spentMicros: -1 }); });
    await expect(studioProductionFacts(db, address, 1000)).rejects.toThrow("invalid production budget");
  });

  test("reports an intentionally held class separately from an unset cap", async () => {
    const db = new MemoryStateDatabase();
    expect(await studioClassFacts(db, "acct_test", "model-3d", { commercial: true, now: 1 })).toEqual({ cap: { kind: "unset" }, result: { kind: "held", reason: "mesh_delivery" } });
    expect(await studioClassFacts(db, "acct_test", "agent-authoring", { commercial: true, now: 1 })).toEqual({ cap: { kind: "unset" }, result: { kind: "no_cap" } });
  });

  test("applies the final-run class scope without hiding held or out-of-scope states", () => {
    expect(studioClassVerdict("shot-still", { kind: "no_cap" }, null)).toEqual({ level: "INFO", detail: "not ready, outside the checked scope: no_cap" });
    expect(studioClassVerdict("shot-still", { kind: "no_cap" }, new Set(["shot-still"]))).toEqual({ level: "FAIL", detail: "not ready in checked scope: no_cap" });
    expect(studioClassVerdict("agent-authoring", { kind: "no_cap" }, null)).toEqual({ level: "FAIL", detail: "not ready in checked scope: no_cap" });
    expect(studioClassVerdict("model-3d", { kind: "held", reason: "mesh_delivery" }, new Set(["model-3d"]))).toEqual({ level: "INFO", detail: "held: mesh_delivery" });
  });

  test("reads account metadata and never treats a stale probe as a current key test", async () => {
    const db = new MemoryStateDatabase(), email = "owner@example.test", account = "acct_test";
    expect(await studioAccountFacts(db, email)).toBeNull();
    await db.transaction(async (tx) => {
      tx.set(identityPath(email), { format: "studio-identity-v1", accountId: account, email, createdAt: 1 });
      tx.set(accountPath(account), { format: "studio-account-v1", email, createdAt: 1 });
      tx.set(`providerCredentials/${hostedCredentialDocumentId(account, "openai")}`, { schema: 1, revision: 2, state: "active" });
      tx.set(providerKeySavedPath(account, "openai"), { format: "studio-key-saved-v1", provider: "openai", revision: 2, savedAt: "2026-01-01T00:00:00.000Z" });
      tx.set(providerProbePath(account, "openai"), { format: "provider-probe-v1", provider: "openai", credentialRevision: 1, endpointId: "test", result: "ok", httpStatus: 200, checkedAt: 1 });
    });
    const facts = await studioAccountFacts(db, email);
    expect(facts?.accountId).toBe(account);
    expect(facts?.executor).toBe("assistant");
    expect(facts?.assistantConnected).toBe(false);
    expect(facts?.keys[0]).toMatchObject({ standing: { state: "active", probe: "unprobed" }, savedAt: "2026-01-01T00:00:00.000Z", probe: null });
    expect(facts?.keys[1]?.standing.state).toBe("missing");
  });

  test("reads the newest deploy for the exact revision without dispatching", async () => {
    const revision = "a".repeat(40);
    const fake = (async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.method).toBeUndefined();
      const url = new URL(String(input));
      expect(url.searchParams.get("head_sha")).toBe(revision);
      expect(url.searchParams.get("branch")).toBe("main");
      return Response.json({ workflow_runs: [{ id: 1, head_sha: revision, head_branch: "main", status: "completed", conclusion: "success" }] });
    }) as typeof fetch;
    expect(await latestStudioDeploy({ repository: "owner/repo", revision, token: "test", fetch: fake })).toEqual({ id: 1, status: "completed", conclusion: "success" });
    const wrong = (async () => Response.json({ workflow_runs: [{ id: 1, head_sha: "b".repeat(40), head_branch: "main", status: "completed", conclusion: "success" }] })) as unknown as typeof fetch;
    await expect(latestStudioDeploy({ repository: "owner/repo", revision, token: "test", fetch: wrong })).rejects.toThrow("invalid deploy run record");
  });

  test("reads a service without invoking or modifying it", async () => {
    let args: readonly string[] = [];
    const result = await describeStudioResource({ kind: "service", name: "studio", project: "project-id", region: "us-central1", run: async (call) => { args = call; return JSON.stringify(service); } });
    expect(args).toEqual(["run", "services", "describe", "studio", "--region=us-central1", "--project=project-id", "--format=json"]);
    expect(readyStudioRevision(result)).toBe("studio-1");
    expect(studioResourceContainer(result, "service")?.image).toBe("studio@sha256:abc");
  });

  test("refuses split traffic, an unready revision and a malformed container", () => {
    expect(readyStudioRevision({ ...service, status: { ...service.status, traffic: [{ revisionName: "studio-2", percent: 100 }] } })).toBeNull();
    expect(readyStudioRevision({ ...service, status: { ...service.status, conditions: [{ type: "Ready", status: "False" }] } })).toBeNull();
    expect(studioResourceContainer({ spec: { template: { spec: { containers: [] } } } }, "service")).toBeNull();
  });

  test("reads the nested job container and rejects resource names that are flags", async () => {
    const job = { spec: { template: { spec: { template: { spec: { containers: [{ image: "job" }] } } } } } };
    expect(studioResourceContainer(job, "job")?.image).toBe("job");
    await expect(describeStudioResource({ kind: "job", name: "--bad", project: "project-id", region: "us-central1", run: async () => "{}" })).rejects.toThrow("invalid studio resource identifier");
  });

  test("requires an enabled scheduler with a recent successful attempt to the sweep", () => {
    const now = Date.parse("2026-01-01T00:00:00Z"), origin = "https://studio.example";
    const url = `${origin}/__work/sweep`;
    const job = { state: "ENABLED", lastAttemptTime: "2025-12-31T23:59:00Z", httpTarget: { uri: url, oidcToken: { audience: url } } };
    expect(studioSchedulerReady(job, origin, now)).toBe(true);
    expect(studioSchedulerReady({ ...job, status: { code: 7 } }, origin, now)).toBe(false);
    expect(studioSchedulerReady({ ...job, lastAttemptTime: "2025-12-31T23:50:00Z" }, origin, now)).toBe(false);
    expect(studioSchedulerReady({ ...job, httpTarget: { uri: url, oidcToken: { audience: origin } } }, origin, now)).toBe(false);
  });
});
