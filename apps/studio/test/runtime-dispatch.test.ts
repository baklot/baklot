import { expect, test } from "bun:test";
import type { StudioMeasurePort } from "../../../packages/pipeline/src/hosted/studio/instruments/media/port.ts";
import { loadProviderCatalog } from "../../../packages/pipeline/src/hosted/provider-catalog.ts";
import { afterStudioAct } from "../../../packages/pipeline/src/hosted/studio/after-act.ts";
import { studioDigest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { seedStarterFixture } from "../../../packages/pipeline/test/studio/fixtures/starter-production.ts";
import { STUDIO_INSTRUMENTS, type StudioInstrumentEntry } from "../../../packages/pipeline/src/hosted/studio/instruments/index.ts";
import { STUDIO_GATE_RELEASE } from "../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { ACCOUNT, connectAgent, fieldOf, json, member, parse, registeredClient, signIn, verifierOf, withServer } from "./agent-support.ts";
import { loopbackRequest } from "./support.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { testDeps } from "./support.ts";

test("server runtime keeps the configured catalog and measure port", () => {
 const catalog = loadProviderCatalog().entries;
 const measure: StudioMeasurePort = { async measure() { return { checks: [] }; } };
 const deps = { ...testDeps(), catalog, measure };
 const runtime = studioRuntimeOf(deps);
 expect(runtime.catalog).toBe(catalog);
 expect(runtime.measure).toBe(measure);
});

test("front door, server MCP adapter and after-act each pass catalog and measure to the real loop", async () => {
 const catalog = loadProviderCatalog().entries;
 let measurements = 0;
 const observed: unknown[] = [];
 const measure: StudioMeasurePort = { async measure(request) {
  measurements++;
  return { checks: request.checks.map((check) => ({ check, result: "pass" as const, reasons: [], measured: {
   command: ["fixture"], input: [], sha256: studioDigest("input"), values: {}, ran: "2026-11-16T00:00:00.000Z",
   tool: "fixture", toolVersion: "1", read: null } })) };
 } };
 const deps = testDeps({ catalog, measure });
 const runtime = studioRuntimeOf(deps);
 const registry = STUDIO_INSTRUMENTS as Record<string, StudioInstrumentEntry>;
 const originalMeasure = registry["plan-preflight"]!;
 const originalCatalog = registry["plan-preflight-new-checks"]!;
 if (originalCatalog.kind === "media") throw new Error("expected a document check");
 const releaseEntry = STUDIO_GATE_RELEASE.instruments["plan-preflight"]!;
 registry["plan-preflight"] = { kind: "media", name: "Fixture", labels: { shape: "Shape" }, judged: [],
  subject: () => ({ subjects: [{ medium: "document", files: [], input: null, documents: [] }] }),
  operation: (subject, run) => run.measure.measure({ operation: "fixture", subject, checks: run.checks, judge: run.judge }) };
 registry["plan-preflight-new-checks"] = { ...originalCatalog, run(state, input) {
  observed.push(input.catalog);
  return originalCatalog.run(state, input);
 } };
 try {
  const person = { kind: "person" as const, accountId: ACCOUNT };
  // The dispatch reads the starter episode's brief, constraints and script, so the production is the starter, seeded.
  const productionId = await seedStarterFixture(runtime, ACCOUNT, "Dispatch proof", "dispatch-proof");
  expect(measurements).toBe(1);
  expect(observed.at(-1)).toBe(catalog);
  await withServer(deps, [], async (port) => {
   const session = await signIn(deps, ACCOUNT);
   const clientId = await registeredClient(port);
   const token = (await connectAgent(port, deps, session, clientId, verifierOf())).access;
   const call = async (name: string, args: unknown) => {
    const response = await loopbackRequest(port, { method: "POST", path: "/mcp", headers: { authorization: `Bearer ${token}`,
     "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
     body: json({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    expect(response.status).toBe(200);
    const result = member(parse(response), "result");
    const content = member(result, "content");
    const first: unknown = Array.isArray(content) ? content[0] : undefined;
    return JSON.parse(fieldOf(first, "text")) as Record<string, unknown>;
   };
   const bound = await call("studio_plan_read_bound", { productionId });
   STUDIO_GATE_RELEASE.instruments["plan-preflight"] = { ...releaseEntry, implementationDigest: studioDigest("adapter-dispatch") };
   const result = await call("studio_plan_complete", { productionId, actionId: bound.actionId, challengeId: bound.challengeId,
    outcome: "pass", summary: "Read the plan.", evidence: [{ id: "plan", digest: studioDigest(bound.binding) }] });
   expect(result.result).toBe("pass");
   expect(measurements).toBe(2);
   expect(observed.at(-1)).toBe(catalog);
  });
  STUDIO_GATE_RELEASE.instruments["plan-preflight"] = { ...releaseEntry, implementationDigest: studioDigest("after-act-dispatch") };
  await afterStudioAct(runtime, { accountId: ACCOUNT, productionId }, { kind: "commission" });
  expect(measurements).toBe(3);
  expect(observed.at(-1)).toBe(catalog);
 } finally {
  registry["plan-preflight"] = originalMeasure;
  registry["plan-preflight-new-checks"] = originalCatalog;
  STUDIO_GATE_RELEASE.instruments["plan-preflight"] = releaseEntry;
 }
}, 300_000);