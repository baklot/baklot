import { expect, test } from "bun:test";
import type { StudioMeasurePort } from "../../../packages/pipeline/src/hosted/studio/instruments/media/port.ts";
import { loadProviderCatalog } from "../../../packages/pipeline/src/hosted/provider-catalog.ts";
import { afterStudioAct } from "../../../packages/pipeline/src/hosted/studio/after-act.ts";
import { studioDigest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { seedStarterFixture } from "../../../packages/pipeline/test/studio/fixtures/starter-production.ts";
import { readStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { studioCommissionPath } from "../../../packages/pipeline/src/hosted/studio/commission-store.ts";
import { STUDIO_COMMISSION_FORMAT } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { validateBrief } from "../../../packages/core/src/studio/documents/brief.ts";
import { validateConstraints } from "../../../packages/core/src/studio/documents/constraints.ts";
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
 const registry = STUDIO_INSTRUMENTS() as Record<string, StudioInstrumentEntry>;
 const originalMeasure = registry["plan-preflight"]!;
 const originalCatalog = registry["plan-preflight-new-checks"]!;
 if (originalCatalog.kind === "media") throw new Error("expected a document check");
 const releaseEntry = STUDIO_GATE_RELEASE().instruments["plan-preflight"]!;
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
  const address = { accountId: ACCOUNT, productionId };
  const brief = validateBrief((await readStudioArtifact(deps.db, { ...address, artifactId: "brief" }))?.content);
  const constraints = validateConstraints((await readStudioArtifact(deps.db, { ...address, artifactId: "constraints" }))?.content);
  if (!brief.valid || !constraints.valid || brief.value.container === "series") throw new Error("invalid commission fixture");
  await deps.db.transaction(async (tx) => {
   tx.set(studioCommissionPath(address), {
    format: STUDIO_COMMISSION_FORMAT, commission: {
     schemaVersion: 1, productionId, title: brief.value.title, form: brief.value.form, medium: constraints.value.timebase.kind,
     story: brief.value.story, container: brief.value.container, ask: brief.value.purpose,
     createdAt: new Date(deps.clock.now()).toISOString(), createdBy: person,
    }
   });
  });
  await afterStudioAct(runtime, address, { kind: "commission" });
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
   const listed = await call("studio_work_list", { productionId });
   if (!Array.isArray(listed.items)) throw new Error("missing work list");
   const gate = listed.items.find((item: unknown) => member(item, "stageId") === "script-review" && member(item, "kind") === "read");
   const workId = fieldOf(gate, "workId");
   const bound = await call("studio_work_read", { workId });
   const material = member(bound, "material");
   const items = member(material, "items");
   if (!Array.isArray(items)) throw new Error("missing served material");
   const subject = items.find((item: unknown) => member(item, "kind") === "subject");
   const result = await call("studio_read_submit", {
    workId, challengeId: bound.challengeId, outcome: "no_concerns",
    text: "Read the plan.", evidence: [{ id: fieldOf(subject, "id"), digest: fieldOf(subject, "digest") }]
   });
   expect(result.result).toBe("pass");
  });
  const beforeReplay = measurements;
  STUDIO_GATE_RELEASE().instruments["plan-preflight"] = { ...releaseEntry, implementationDigest: studioDigest("after-act-dispatch") };
  await afterStudioAct(runtime, { accountId: ACCOUNT, productionId }, { kind: "commission" });
  expect(measurements).toBe(beforeReplay + 1);
  expect(observed.at(-1)).toBe(catalog);
 } finally {
  registry["plan-preflight"] = originalMeasure;
  registry["plan-preflight-new-checks"] = originalCatalog;
  STUDIO_GATE_RELEASE().instruments["plan-preflight"] = releaseEntry;
 }
}, 300_000);