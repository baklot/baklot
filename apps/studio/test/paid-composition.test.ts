import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { OPERATION_CLASSES, type OperationClass } from "../../../packages/core/src/operation-classes.ts";
import { hostedAccountKey } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { readStudioCallBudget } from "../../../packages/pipeline/src/hosted/studio/call-budget.ts";
import { readStudioLedger, type LedgerRow } from "../../../packages/pipeline/src/hosted/studio/provider-views.ts";
import { readStudioMediaJob } from "../../../packages/pipeline/src/hosted/studio/media-jobs.ts";
import { enqueueFundedMediaJob as enqueueStudioMediaJob } from "../../../packages/pipeline/test/studio/funding.ts";
import type { VendorFetch } from "../server/deps.ts";
import { nudgeStudioWork } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";
import { buildPaidQuotePlan, paidCapOf, paidJobOf, paidStep, type PaidQuotePlan } from "../proof/paid-plan.ts";
import { runPaidRoutes, type PaidRunEvidence, type PaidRunReport, type PaidRunSink } from "../proof/paid-routes.ts";
import { createPaidWorld, paidApiHosts, paidResultHosts, PaidSendRefused, setPaidClassCap, steppedPaidClock, type PaidClock, type PaidWorld } from "../proof/paid-world.ts";
import { createPaidFakes, FAKE_KEYS, injectPaidFetchPolicies, type PaidFakes } from "./paid-fakes.ts";
import fetchPolicies from "../server/media-fetch-policies.json";

/** Ahead of real time: the studio's direct-audio spool compares its deadline with the process clock, so a stepped clock in the past would expire it. */
const START = Date.now() + 3_600_000;
const HEAD = "a".repeat(40);
const A1 = { reservationId: "paid-routes-1-1", reservedMicros: 15_000_000, remainingBeforeMicros: 100_000_000 } as const;

/** What the process held when this file began. Every test here puts back what it takes, and the last test in the file proves it. */
let fetchAtStart: typeof fetch;
let policiesAtStart: typeof fetchPolicies;
beforeAll(() => { fetchAtStart = globalThis.fetch; policiesAtStart = structuredClone(fetchPolicies); });

interface MemorySink {
 readonly sink: PaidRunSink;
 readonly settlements: { readonly spentMicros: number; readonly heldMicros: number }[];
 /** The index of the summary each step ended with: what the next step's write-ahead hold is added to. */
 readonly stepEnds: number[];
 readonly outputs: Map<string, number>;
 evidence(): PaidRunEvidence | null;
}
function memorySink(): MemorySink {
 const settlements: { spentMicros: number; heldMicros: number }[] = [];
 const stepEnds: number[] = [];
 const outputs = new Map<string, number>();
 let evidence: PaidRunEvidence | null = null;
 return {
  settlements, stepEnds, outputs, evidence: () => evidence,
  sink: {
   async writeSettlement(totals) { settlements.push({ ...totals }); },
   // The run writes a step's ending summary and then its evidence, so the summary written last is where that step ended.
   async writeEvidence(next) { evidence = next; stepEnds.push(settlements.length - 1); },
   async writeOutput(name, bytes) { outputs.set(name, bytes.byteLength); },
  },
 };
}

/** What the fakes saw of the money: every non-GET request that reached a vendor, told from the plan's routes by its endpoint and the model on the wire. */
interface Receipts {
 /** Each paid request, in arrival order, as `step: wire`: the step the run had armed when it arrived, and the endpoint and model it sent. */
 readonly paid: string[];
 /** The requests that move no money, by kind: a price quote, a token count, an upload, a delete. */
 readonly free: Record<string, number>;
 /** Everything the run did that the table, the armed step or the hold cannot account for. */
 readonly violations: string[];
}

interface WireRequest {
 readonly method: string;
 readonly host: string;
 readonly path: string;
 readonly body: Record<string, unknown> | null;
}
const recordOf = (value: unknown): Record<string, unknown> | null => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
const bodyOf = (raw: string): Record<string, unknown> | null => { try { return recordOf(JSON.parse(raw)); } catch { return null; } };
const catalogModel = (model: string): string => model.replace(/^atlas:/, "");

const ATLAS = "api.atlascloud.ai";
const GEMINI = "generativelanguage.googleapis.com";
const atlas = (path: string, model: string) => (request: WireRequest): boolean => request.method === "POST" && request.host === ATLAS && request.path === path && request.body?.["model"] === model;
const kie = (model: string) => (request: WireRequest): boolean => request.method === "POST" && request.host === "api.kie.ai" && request.path === "/api/v1/jobs/createTask" && request.body?.["model"] === model;

/**
 * Every request that spends, as it is on the wire: the billable endpoint and the model it carries. `model` is the catalog model the
 * plan names for the route. KIE's music is `ai-music-api/generate` with the model V6 in its input, not `suno/v6`, and a take, a
 * still, an edit, a voice and a track each have an endpoint of their own.
 */
const PAID_WIRES: readonly { readonly wire: string; readonly model: string; readonly is: (request: WireRequest) => boolean }[] = [
 { wire: "fal.run /fal-ai/flux/schnell", model: "fal-ai/flux/schnell", is: (r) => r.method === "POST" && r.host === "fal.run" && r.path === "/fal-ai/flux/schnell" },
 { wire: "queue.fal.run /fal-ai/flux-pro/kontext", model: "fal-ai/flux-pro/kontext", is: (r) => r.method === "POST" && r.host === "queue.fal.run" && r.path === "/fal-ai/flux-pro/kontext" },
 { wire: "atlas generateImage black-forest-labs/flux-dev", model: "black-forest-labs/flux-dev", is: atlas("/api/v1/model/generateImage", "black-forest-labs/flux-dev") },
 { wire: "atlas generateImage black-forest-labs/flux-2-pro/edit", model: "black-forest-labs/flux-2-pro/edit", is: atlas("/api/v1/model/generateImage", "black-forest-labs/flux-2-pro/edit") },
 { wire: "atlas generateVideo kwaivgi/kling-v3.0-pro/image-to-video", model: "kwaivgi/kling-v3.0-pro/image-to-video", is: atlas("/api/v1/model/generateVideo", "kwaivgi/kling-v3.0-pro/image-to-video") },
 { wire: "atlas generateVideo alibaba/wan-2.7/video-edit", model: "alibaba/wan-2.7/video-edit", is: atlas("/api/v1/model/generateVideo", "alibaba/wan-2.7/video-edit") },
 { wire: "atlas generateAudio elevenlabs/v3/text-to-speech", model: "elevenlabs/v3/text-to-speech", is: atlas("/api/v1/model/generateAudio", "elevenlabs/v3/text-to-speech") },
 { wire: "atlas generateAudio suno/chirp-v6", model: "suno/chirp-v6", is: atlas("/api/v1/model/generateAudio", "suno/chirp-v6") },
 { wire: "kie createTask kling-3.0/video", model: "kling-3.0/video", is: kie("kling-3.0/video") },
 { wire: "kie createTask volcengine/video-to-video-lip-sync", model: "volcengine/video-to-video-lip-sync", is: kie("volcengine/video-to-video-lip-sync") },
 { wire: "kie createTask ai-music-api/generate V6", model: "suno/v6", is: (r) => kie("ai-music-api/generate")(r) && recordOf(r.body?.["input"])?.["model"] === "V6" },
 { wire: "elevenlabs text-to-speech eleven_flash_v2_5", model: "eleven_flash_v2_5", is: (r) => r.method === "POST" && r.host === "api.elevenlabs.io" && r.path.startsWith("/v1/text-to-speech/") && r.body?.["model_id"] === "eleven_flash_v2_5" },
 { wire: "gemini generateContent gemini-3.5-flash-lite", model: "gemini-3.5-flash-lite", is: (r) => r.method === "POST" && r.host === GEMINI && r.path === "/v1beta/models/gemini-3.5-flash-lite:generateContent" },
];
/** The requests a route makes that move no money: they are not counted as sends, and nothing else is let past unclassified. */
const FREE_WIRES: readonly { readonly kind: string; readonly is: (request: WireRequest) => boolean }[] = [
 { kind: "atlas calculate", is: (r) => r.method === "POST" && r.host === ATLAS && r.path === "/api/v1/model/calculate" },
 { kind: "gemini countTokens", is: (r) => r.method === "POST" && r.host === GEMINI && /^\/v1beta\/models\/[^/:]+:countTokens$/.test(r.path) },
 { kind: "gemini upload", is: (r) => r.method === "POST" && r.host === GEMINI && /^\/upload\/v1beta\/files(\/[^/]+)?$/.test(r.path) },
 { kind: "gemini delete file", is: (r) => r.method === "DELETE" && r.host === GEMINI && /^\/v1beta\/files\/[^/]+$/.test(r.path) },
];

/** What the watcher reads of the studio's ledger: the row of the request that is being sent is the one in dispatching. */
type ReceiptRow = Pick<LedgerRow, "state" | "model" | "maximumMicros">;

/** One non-GET request as it arrived at the vendor's endpoint, with the run's state at that moment. */
interface Arrival {
 readonly method: string;
 readonly url: string;
 readonly rawBody: string;
 /** The step the run had armed when the request arrived: the run arms each step's authorization before the step can send. */
 readonly armedStep: string | null;
 /** The studio's ledger when the request arrived. */
 readonly rows: readonly ReceiptRow[];
}

/**
 * At receipt. A request is told from its route by its endpoint and the model on the wire, and one that is neither a known send nor a
 * known free request fails. A send must arrive under the step the run armed, and for a model that step sends; the studio must already
 * have admitted it; and the latest settlement summary must already hold it on top of the one the previous step ended with, at the
 * lower of its reviewed ceiling and twice the quote the studio bound for it, and below its ceiling where twice the quote is below it.
 * A route that drops its write-ahead hold, holds less than its bound, or leaves the table's estimate standing over a smaller quote
 * fails here, whatever the final totals say.
 */
function classifyReceipt(plan: PaidQuotePlan, memory: Pick<MemorySink, "settlements" | "stepEnds">, arrival: Arrival, receipts: Receipts): void {
 const target = new URL(arrival.url);
 const request: WireRequest = { method: arrival.method, host: target.hostname, path: target.pathname, body: bodyOf(arrival.rawBody) };
 const where = `${arrival.method} ${target.hostname}${target.pathname}`;
 const paid = PAID_WIRES.filter((candidate) => candidate.is(request));
 const free = FREE_WIRES.filter((candidate) => candidate.is(request));
 if (paid.length + free.length !== 1) {
  receipts.violations.push(paid.length + free.length === 0 ? `an unclassified request arrived: ${where}` : `an ambiguous request arrived: ${where} is ${[...paid.map((wire) => wire.wire), ...free.map((wire) => wire.kind)].join(" and ")}`);
  return;
 }
 if (free[0] !== undefined) {
  receipts.free[free[0].kind] = (receipts.free[free[0].kind] ?? 0) + 1;
  return;
 }
 const wire = paid[0]!;
 const step = arrival.armedStep;
 const line = plan.lines.find((candidate) => candidate.step === step);
 if (step === null || line === undefined) {
  receipts.violations.push(`${where} arrived with no armed step to pay for it`);
  return;
 }
 const own = catalogModel(line.model) === wire.model;
 const still = line.still !== null && catalogModel(line.still.model) === wire.model;
 receipts.paid.push(`${step}: ${wire.wire}`);
 if (own === still) {
  receipts.violations.push(`${where} arrived under ${step}, which does not send ${wire.model}`);
  return;
 }
 const cap = own ? line.capMicros : line.still?.capMicros ?? 0;
 // The request the studio is sending has its own ledger row, in dispatching, before the request can leave: its quote is what the hold is bound to.
 const sending = arrival.rows.find((row) => row.state === "dispatching" && catalogModel(row.model) === wire.model);
 if (sending === undefined) {
  receipts.violations.push(`${where} arrived before the studio had admitted it`);
  return;
 }
 const bound = Math.min(cap, 2 * sending.maximumMicros);
 const zero = { spentMicros: 0, heldMicros: 0 };
 const latest = memory.settlements.at(-1) ?? zero;
 const endIndex = memory.stepEnds.at(-1);
 const before = endIndex === undefined ? zero : memory.settlements[endIndex] ?? zero;
 const raised = latest.spentMicros + latest.heldMicros - (before.spentMicros + before.heldMicros);
 if (raised < bound) receipts.violations.push(`${where} arrived under ${step} with ${raised} held on top of the last step, below its bound ${bound}`);
 if (bound < cap && raised >= cap) receipts.violations.push(`${where} arrived under ${step} with ${raised} held, not bound below its ceiling ${cap} to twice its quote ${sending.maximumMicros}`);
}

interface Run {
 readonly fakes: PaidFakes;
 readonly world: PaidWorld;
 readonly plan: PaidQuotePlan;
 readonly memory: MemorySink;
 readonly receipts: Receipts;
 report: PaidRunReport | null;
}
interface OpenOptions { readonly video?: "matching" | "black"; readonly runCapMicros?: number; readonly kieCredits?: number; readonly geminiThoughtsTokens?: number }
async function open(options: OpenOptions = {}): Promise<Run> {
 const fakes = await createPaidFakes({ ...(options.video === undefined ? {} : { video: options.video }), ...(options.kieCredits === undefined ? {} : { kieCredits: options.kieCredits }), ...(options.geminiThoughtsTokens === undefined ? {} : { geminiThoughtsTokens: options.geminiThoughtsTokens }) });
 const plan = buildPaidQuotePlan(options.runCapMicros);
 const memory = memorySink();
 const receipts: Receipts = { paid: [], free: {}, violations: [] };
 const holder: { world: PaidWorld | null } = { world: null };
 const network: VendorFetch = async (input, init) => {
  const method = (init?.method ?? "GET").toUpperCase();
  if (method !== "GET") {
   const at = holder.world;
   classifyReceipt(plan, memory, {
    method, url: String(input), rawBody: typeof init?.body === "string" ? init.body : "",
    armedStep: at?.gate.current()?.step ?? null, rows: at === null ? [] : (await readStudioLedger(at.db, at.address)).rows,
   }, receipts);
  }
  return fakes.network(input, init);
 };
 // A world that cannot be built must not leave the fakes behind.
 const world = await createPaidWorld({ clock: steppedPaidClock(START), network, keys: FAKE_KEYS, ...(options.runCapMicros === undefined ? {} : { runCapMicros: options.runCapMicros }) })
  .catch(async (error: unknown) => { await fakes.close(); throw error; });
 holder.world = world;
 return { fakes, world, plan, memory, receipts, report: null };
}
/** Puts the process's own fetch back and removes the fakes, and removes the fakes even when putting the fetch back throws. */
const close = async (run: Run): Promise<void> => {
 try { await run.world.dispose(); } finally { await run.fakes.close(); }
};
/**
 * Opens a run over the result rows the fakes need and gives it to the body. The rows are taken out again and the run closed whatever
 * the opening or the body does, so a test that fails, or a world that cannot be built, leaves the shared fetch-policy table, the
 * process's own fetch and the fakes as they were, and no later test in the same process sees any of it.
 */
async function withRun<T>(options: OpenOptions, body: (run: Run) => Promise<T>): Promise<T> {
 const restore = injectPaidFetchPolicies();
 try {
  const run = await open(options);
  try { return await body(run); } finally { await close(run); }
 } finally { restore(); }
}
/** The same for a test that builds its own world over the fakes: the result rows go in before the fakes are made and come out after they are removed. */
async function withFakes<T>(body: (fakes: PaidFakes) => Promise<T>): Promise<T> {
 const restore = injectPaidFetchPolicies();
 try {
  const fakes = await createPaidFakes({});
  try { return await body(fakes); } finally { await fakes.close(); }
 } finally { restore(); }
}
const posts = (run: Run): number => run.fakes.fal.requests.length + run.fakes.kie.requests.length + run.fakes.atlas.requests.length;

describe("the whole composition on fakes", () => {
 let restore: () => void = () => { };
 let run: Run;
 const reportOf = (): PaidRunReport => { if (run.report === null) throw new Error("the run did not finish"); return run.report; };

 beforeAll(async () => {
  restore = injectPaidFetchPolicies();
  run = await open();
  run.report = await runPaidRoutes({ world: run.world, plan: run.plan, a1: A1, headSha: HEAD, sink: run.memory.sink, settleWaitMs: 300_000 });
 }, 600_000);
 // The rows come out even when there is no run to close (the opening failed) or closing it throws: a leak here reaches every later file in the process.
 afterAll(async () => { try { if (run !== undefined) await close(run); } finally { restore(); } });

 test("runs every launch route once, in process: the sendable ones are sent, the held ones are refused before any send, Oxen.ai is only listed", () => {
  const report = reportOf();
  expect(report.outcomes.map((outcome) => outcome.step)).toEqual(["fal-still", "atlas-still", "openai-image-read", "gemini-image-read", "kie-shot", "atlas-shot", "oxen-shot", "fal-still-edit", "atlas-still-edit", "gemini-video-read", "kie-shot-edit", "atlas-shot-edit", "elevenlabs-speech", "atlas-speech", "gemini-audio-read", "kie-lip-sync", "elevenlabs-sound", "kie-music", "atlas-music", "fal-mesh", "atlas-mesh"]);
  const held = new Map(report.outcomes.flatMap((outcome) => "reason" in outcome && outcome.status === "refused" ? [[outcome.step, outcome.reason] as const] : []));
  expect([...held.keys()].sort()).toEqual(["atlas-mesh", "elevenlabs-sound", "fal-mesh", "kie-shot-edit", "openai-image-read"]);
  expect(held.get("openai-image-read")).toContain("no model on your keys can read pictures");
  expect(held.get("kie-shot-edit")).toContain("quote_unavailable");
  expect(held.get("elevenlabs-sound")).toContain("quote_unavailable");
  expect(held.get("fal-mesh")).toBe("mesh_delivery");
  expect(report.outcomes.find((outcome) => outcome.step === "oxen-shot")).toMatchObject({ status: "deferred" });
  expect(report.outcomes.filter((outcome) => "evidence" in outcome)).toHaveLength(15);
  expect(report.complete).toBe(true);
  expect(run.plan.lines.filter((line) => line.status === "held").map((line) => line.step).sort()).toEqual([...held.keys()].sort());
  expect(run.fakes.kie.jobs().every((job) => job.model !== "kling-video-v4-0-image-to-video")).toBe(true);
 });

 test("each media send has its own finite stand-in confirmation, including the shot stills and takes", async () => {
  const { db, address } = run.world;
  const ledger = await readStudioLedger(db, address);
  const actions = new Map((await db.listActions(hostedAccountKey(address.accountId), address.productionId)).map((action) => [action.id, action]));
  const budgetIds = new Set<string>();
  for (const row of ledger.rows) {
   const definition = OPERATION_CLASSES[row.operationClass as OperationClass];
   if (definition === undefined) throw new Error(`unknown operation class ${row.operationClass}`);
   if (definition.spendClass === "analysis") continue;
   const operation = ledger.operations.get(row.operationId)?.op;
   const budgetId = operation === undefined ? undefined : actions.get(operation.parentActionId)?.spendBudgetId;
   if (budgetId === undefined) throw new Error(`${row.operationId} has no confirmed budget`);
   expect(budgetId).toMatch(/^decision:paid-(route|shot)-/);
   expect(budgetIds.has(budgetId)).toBe(false);
   budgetIds.add(budgetId);
   const budget = await readStudioCallBudget(db, address, budgetId);
   expect(budget).toMatchObject({ budgetId, committedMicros: row.maximumMicros });
   if (budget?.ceilingMicros === null || budget === null) throw new Error(`${budgetId} has no finite ceiling`);
   expect(budget.ceilingMicros).toBeGreaterThanOrEqual(row.maximumMicros);
  }
  expect(budgetIds.size).toBeGreaterThan(0);
 });

 test("authorizes each request at the lower of its reviewed ceiling and twice the quote the studio bound for it, the take at twice the tier it is sent at, and holds the run to its cap, whose plan worst case fits", () => {
  const report = reportOf();
  expect(run.plan.maxHeldMicros).toBeLessThanOrEqual(run.world.runCapMicros);
  const authorized = new Map(report.evidence.ledger.map((row) => [row.operationId, row.authorizedMicros] as const));
  const stillOf = (step: string): { readonly operationId: string; readonly capMicros: number; readonly maximumMicros: number } | null => {
   const outcome = report.outcomes.find((candidate) => candidate.step === step);
   const companion = outcome !== undefined && "evidence" in outcome ? outcome.evidence.companions?.[0] : undefined;
   const line = paidCapOf(run.plan, step);
   const row = companion === undefined ? undefined : report.evidence.ledger.find((entry) => entry.operationId === companion.operationId);
   return companion === undefined || row === undefined || line.still === null ? null : { operationId: companion.operationId, capMicros: line.still.capMicros, maximumMicros: row.maximumMicros };
  };
  for (const outcome of report.outcomes) {
   if (!("evidence" in outcome)) continue;
   const line = paidCapOf(run.plan, outcome.step);
   const bound = authorized.get(outcome.evidence.operationId);
   // The ceiling is the offline table's; the bound is what the run reads off the studio's own quote, and it is never above the ceiling.
   expect({ step: outcome.step, bound }).toEqual({ step: outcome.step, bound: Math.min(line.capMicros, 2 * outcome.evidence.maximumMicros) });
   // What the studio reserved is its own quote, under the class cap the run gave it; what settled is under what the run authorized.
   expect({ step: outcome.step, reserved: outcome.evidence.maximumMicros <= line.studioCapMicros }).toEqual({ step: outcome.step, reserved: true });
   if (outcome.evidence.settledMicros !== null) expect({ step: outcome.step, settled: outcome.evidence.settledMicros <= (bound ?? 0) }).toEqual({ step: outcome.step, settled: true });
  }
  // A shot's own still is bound the same way.
  for (const step of ["kie-shot", "atlas-shot"]) {
   const still = stillOf(step);
   if (still === null) throw new Error(`${step} made no still`);
   expect({ step, bound: authorized.get(still.operationId) }).toEqual({ step, bound: Math.min(still.capMicros, 2 * still.maximumMicros) });
  }
  // The Gemini read of the take is quoted at $0.0007 by the studio and is authorized at twice that, not at the table's $0.02.
  const read = report.outcomes.find((outcome) => outcome.step === "gemini-video-read");
  if (read === undefined || !("evidence" in read)) throw new Error("the video read was not sent");
  expect(authorized.get(read.evidence.operationId)).toBe(2 * read.evidence.maximumMicros);
  expect(authorized.get(read.evidence.operationId) ?? Number.POSITIVE_INFINITY).toBeLessThan(paidCapOf(run.plan, "gemini-video-read").capMicros);
  // The Kling take keeps its lower-tier cap: twice the quote would be $3.775.
  const take = report.outcomes.find((outcome) => outcome.step === "kie-shot");
  if (take === undefined || !("evidence" in take)) throw new Error("the Kling take was not sent");
  expect(authorized.get(take.evidence.operationId)).toBe(755_000);
  for (const row of report.evidence.ledger) expect(row.maximumMicros).toBeLessThanOrEqual(run.plan.lines.reduce((most, line) => Math.max(most, line.studioCapMicros, line.still?.capMicros ?? 0), 0));
  expect(report.evidence.spentMicros + report.evidence.heldMicros).toBeLessThanOrEqual(run.world.runCapMicros);
  expect(report.evidence.ledger.length).toBeGreaterThanOrEqual(17);
  expect(report.evidence.ledger.every((row) => row.authorizedMicros !== null)).toBe(true);
 });

 test("sends KIE's Kling take at the standard tier without sound for five seconds, the tier the plan priced it at, and the studio reserves its own bound above the authorized cap", () => {
  const sent = run.fakes.kie.jobs().filter((job) => job.model === "kling-3.0/video");
  expect(sent).toHaveLength(1);
  expect(sent[0]?.input).toMatchObject({ mode: "std", sound: false, duration: "5" });
  const kie = paidCapOf(run.plan, "kie-shot");
  expect(kie).toMatchObject({ capMicros: 755_000, studioCapMicros: 1_887_500 });
  const take = reportOf().outcomes.find((outcome) => outcome.step === "kie-shot");
  if (take === undefined || !("evidence" in take)) throw new Error("the Kling take was not sent");
  expect(take.evidence.maximumMicros).toBe(1_887_500);
  expect(take.evidence.settledMicros).not.toBeNull();
  expect(take.evidence.settledMicros ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(755_000);
  expect(run.world.egress.refused()).toBe(0);
 });

 test("prints each run's quote and settlement, its result host and the first-frame match of each take", () => {
  const lines = reportOf().lines;
  expect(lines.some((line) => /^STUDIO PAID ROUTE 7 kie shot-video: kling-3\.0\/video quoted \$1\.8875, authorized \$0\.7550, settled \$/.test(line))).toBe(true);
  expect(lines).toContain("STUDIO PAID ROUTE 10 gemini model-review: gemini-3.5-flash-lite quoted $0.0007, authorized $0.0013, settled $0.0001 (provisional)");
  expect(lines.some((line) => /^STUDIO PAID ROUTE 7 still fal fal-ai\/flux\/schnell: quoted \$0\.0028, authorized \$0\.0055, settled /.test(line))).toBe(true);
  expect(lines.some((line) => /^STUDIO PAID ROUTE 5 fal still-edit: fal-ai\/flux-pro\/kontext quoted .*settled \$0\.0120 \(actual\)$/.test(line))).toBe(true);
  expect(lines).toContain("STUDIO PAID ROUTE 7 result host tempfile.aiquickdraw.com");
  expect(lines.filter((line) => /first frame: ssim .*matches the approved still$/.test(line))).toHaveLength(2);
  expect(lines.some((line) => /^STUDIO PAID ROUTE 9 oxen shot-video: .* deferred: decision D5 \(a\)/.test(line))).toBe(true);
  expect(lines.filter((line) => line.startsWith("STUDIO PAID ROUTES STAND-IN "))).toHaveLength(3);
  expect(lines.some((line) => line.startsWith("STUDIO PAID ROUTES STAND-IN ") && line.includes("owner price confirmations"))).toBe(true);
  expect(lines.some((line) => /^STUDIO PAID ROUTES TOTAL settled \$.*of the \$15\.00 cap: 15 sent, 5 refused, 1 deferred, 0 stopped$/.test(line))).toBe(true);
 });

 test("sends only to the vendors' own hosts, fetches results only from sourced result hosts, and feeds a later route only a vendor's own result URL", () => {
  const { evidence } = reportOf();
  expect(run.world.egress.refused()).toBe(0);
  const allowed = new Set([...paidApiHosts(), ...paidResultHosts()]);
  for (const request of run.world.egress.requests) expect(allowed.has(request.host)).toBe(true);
  expect(evidence.resultHosts.length).toBeGreaterThan(0);
  for (const host of evidence.resultHosts) expect(paidResultHosts()).toContain(host);
  expect(run.world.deps.providerInputHosts).toEqual(paidResultHosts());
  expect(new Set([...run.world.results.values()].map((record) => record.host)).size).toBeGreaterThan(1);
  for (const record of run.world.results.values()) expect(record.url.startsWith(`https://${record.host}/`)).toBe(true);
  expect(run.fakes.kie.jobs().some((job) => JSON.stringify(job.input).includes("v3.fal.media"))).toBe(true);
 });

 test("writes its settlement summary ahead of every send, never over the cap, and ends it at what the ledger says", () => {
  expect(run.receipts.violations).toEqual([]);
  const { settlements } = run.memory;
  const { evidence } = reportOf();
  // Every request that spends arrived under the step that sends it, once for each ledger row: the 15 routes the plan sends and the two stills its shots send first.
  expect([...run.receipts.paid].sort()).toEqual([
   "atlas-shot-edit: atlas generateVideo alibaba/wan-2.7/video-edit",
   "atlas-shot: atlas generateImage black-forest-labs/flux-dev",
   "atlas-shot: atlas generateVideo kwaivgi/kling-v3.0-pro/image-to-video",
   "atlas-speech: atlas generateAudio elevenlabs/v3/text-to-speech",
   "atlas-still-edit: atlas generateImage black-forest-labs/flux-2-pro/edit",
   "atlas-still: atlas generateImage black-forest-labs/flux-dev",
   "atlas-music: atlas generateAudio suno/chirp-v6",
   "elevenlabs-speech: elevenlabs text-to-speech eleven_flash_v2_5",
   "fal-still-edit: queue.fal.run /fal-ai/flux-pro/kontext",
   "fal-still: fal.run /fal-ai/flux/schnell",
   "gemini-audio-read: gemini generateContent gemini-3.5-flash-lite",
   "gemini-image-read: gemini generateContent gemini-3.5-flash-lite",
   "gemini-video-read: gemini generateContent gemini-3.5-flash-lite",
   "kie-lip-sync: kie createTask volcengine/video-to-video-lip-sync",
   "kie-music: kie createTask ai-music-api/generate V6",
   "kie-shot: fal.run /fal-ai/flux/schnell",
   "kie-shot: kie createTask kling-3.0/video",
  ].sort());
  expect(run.receipts.paid).toHaveLength(evidence.ledger.length);
  // A price quote, a token count, an upload and a delete are classified as free and are not counted as sends; nothing else reached a vendor unclassified.
  expect(Object.keys(run.receipts.free).sort()).toEqual(["atlas calculate", "gemini countTokens", "gemini delete file", "gemini upload"]);
  for (const count of Object.values(run.receipts.free)) expect(count).toBeGreaterThan(0);
  const free = Object.values(run.receipts.free).reduce((sum, count) => sum + count, 0);
  expect(run.world.egress.requests.filter((request) => request.method !== "GET")).toHaveLength(run.receipts.paid.length + free);
  expect(settlements[0]).toEqual({ spentMicros: 0, heldMicros: 0 });
  for (const total of settlements) expect(total.spentMicros + total.heldMicros).toBeLessThanOrEqual(run.world.runCapMicros);
  expect(settlements.some((total) => total.heldMicros >= paidCapOf(run.plan, "kie-shot").capMicros)).toBe(true);
  expect(settlements.at(-1)).toEqual({ spentMicros: evidence.spentMicros, heldMicros: evidence.heldMicros });
  expect(run.memory.evidence()?.planDigest).toBe(evidence.planDigest);
 });

 test("keeps every result as an output; a still the fakes draw twice is kept once, under its first name", () => {
  const names = [...run.memory.outputs.keys()];
  for (const expected of ["01-fal-still.png", "02-atlas-still.png", "07-kie-shot-take.mp4", "08-atlas-shot-take.mp4", "05-fal-still-edit.png", "13-elevenlabs-speech.mp3", "14-atlas-speech.mp3", "18-kie-music.mp3"]) expect(names).toContain(expected);
 });

 test("sends nothing once the last step has disarmed the gate: a request that can cost money is refused before the network, with the reason recorded", async () => {
  expect(run.world.gate.current()).toBeNull();
  const before = run.fakes.sent();
  const refusals = run.world.egress.refusals.length;
  const sends = [
   ["https://fal.run/fal-ai/flux/schnell", { prompt: "p" }],
   ["https://api.kie.ai/api/v1/jobs/createTask", { model: "volcengine/video-to-video-lip-sync", input: {} }],
   ["https://api.atlascloud.ai/api/v1/model/generateImage", { model: "black-forest-labs/flux-dev", prompt: "p" }],
  ] as const;
  for (const [url, body] of sends) await expect(run.world.egress.fetch(url, { method: "POST", body: JSON.stringify(body) })).rejects.toBeInstanceOf(PaidSendRefused);
  expect(run.fakes.sent()).toBe(before);
  expect(run.world.egress.refusals.slice(refusals)).toEqual(sends.map(([url]) => `${new URL(url).hostname}${new URL(url).pathname}: no step is armed, so a request that can cost money is not sent`));
 });

 test("an input URL on a host no policy names is refused by the studio with nothing sent", async () => {
  const kieShot = reportOf().outcomes.find((outcome) => outcome.step === "kie-shot");
  if (kieShot === undefined || !("evidence" in kieShot) || kieShot.evidence.still === undefined) throw new Error("the shot made no still");
  const still = kieShot.evidence.still;
  run.world.results.set(still.digest, { url: "https://evil.example/still.png", host: "evil.example", mediaType: "image/png", bytes: 1 });
  const before = posts(run);
  const base = paidJobOf(paidStep("fal-still-edit"), { "kie-shot#still": still });
  const job = { ...base, unit: { kind: "proof", id: "tamper" }, result: { ...base.result, artifactId: "poc-study/paid-routes-tamper/1" } };
  await setPaidClassCap(run.world.db, run.world.address.accountId, "still-edit", 100_000);
  const queued = await enqueueStudioMediaJob(run.world.db, run.world.address, job, { clock: () => run.world.clock.now() });
  for (let sweep = 0; sweep < 6; sweep++) await nudgeStudioWork(run.world.work, run.world.address, { budgetMs: 45_000 });
  const view = await readStudioMediaJob(run.world.db, run.world.address, queued.actionId);
  expect(view.outcome?.outcome).not.toBe("result");
  expect(posts(run)).toBe(before);
 });
});

describe("a run that would pass its limit is refused by the run, before any send", () => {
 test("A1 had less room than the run's cap, reserved another amount, or reserved nothing: nothing is sent, held or written", async () => {
  const run = await open();
  try {
   const refusals = [
    [{ ...A1, remainingBeforeMicros: 14_999_999 }, /A1 had .* left, which is less than the run's cap/],
    [{ ...A1, reservedMicros: 14_000_000 }, /A1 reserved .* but the run's cap is/],
    [{ ...A1, reservationId: "" }, /no A1 reservation/],
   ] as const;
   for (const [a1, message] of refusals) {
    await expect(runPaidRoutes({ world: run.world, plan: run.plan, a1, headSha: HEAD, sink: run.memory.sink })).rejects.toThrow(message);
   }
   expect(run.fakes.sent()).toBe(0);
   expect((await run.world.db.listActions("hostedAccounts/placeholder", "none")).length).toBe(0);
   expect(run.memory.settlements).toEqual([]);
   expect(run.memory.outputs.size).toBe(0);
  } finally {
   await close(run);
  }
 });

 test("a plan whose requests could hold more than the run's cap is refused before the studio is even locked", async () => {
  const run = await open({ runCapMicros: 1_000_000 });
  try {
   expect(run.plan.maxHeldMicros).toBeGreaterThan(1_000_000);
   await expect(runPaidRoutes({ world: run.world, plan: run.plan, a1: { ...A1, reservedMicros: 1_000_000 }, headSha: HEAD, sink: run.memory.sink })).rejects.toThrow(/could hold .* more than the run's cap/);
   expect(run.fakes.sent()).toBe(0);
   expect(run.memory.settlements).toEqual([]);
  } finally {
   await close(run);
  }
 });
});

describe("the checked-in fetch-policy table", () => {
 test("refuses the whole run before any send, because ten of its routes and the two stills its shots send first have no result route, and pays for nothing", async () => {
  const run = await open();
  try {
   expect(run.plan.lines.filter((line) => line.status === "send" && line.resultRoute === "no_row")).toHaveLength(10);
   await expect(runPaidRoutes({ world: run.world, plan: run.plan, a1: A1, headSha: HEAD, sink: run.memory.sink })).rejects.toThrow(/would refuse 12 of the routes the plan sends before any send, for want of a result route .*kie-shot.*; nothing was sent/);
   expect(run.fakes.sent()).toBe(0);
   expect(run.memory.settlements).toEqual([]);
   expect(run.memory.outputs.size).toBe(0);
   expect(run.receipts).toEqual({ paid: [], free: {}, violations: [] });
  } finally {
   await close(run);
  }
 }, 300_000);
});

describe("the first-frame measurement", () => {
 test("reports a take that does not open on its still, and the run still finishes the shot", () => withRun({ video: "black" }, async (run) => {
  const report = await runPaidRoutes({ world: run.world, plan: run.plan, a1: A1, headSha: HEAD, sink: run.memory.sink, selected: ["kie-shot"] });
  expect(report.outcomes).toHaveLength(1);
  expect(report.outcomes[0]).toMatchObject({ step: "kie-shot" });
  expect(report.lines.some((line) => /first frame: ssim .*does not match the approved still$/.test(line))).toBe(true);
 }), 300_000);
});

describe("the send rule, end to end", () => {
 test("a take authorized for less than twice its sent tier is refused before KIE receives anything, and the run says so", () => withRun({}, async (run) => {
  const doctored: PaidQuotePlan = { ...run.plan, lines: run.plan.lines.map((line) => line.step === "kie-shot" ? { ...line, capMicros: 700_000 } : line) };
  const report = await runPaidRoutes({ world: run.world, plan: doctored, a1: A1, headSha: HEAD, sink: run.memory.sink, selected: ["kie-shot"] });
  expect(report.outcomes).toHaveLength(1);
  expect(report.outcomes[0]).toMatchObject({ step: "kie-shot", status: "refused" });
  expect(run.fakes.kie.requests).toHaveLength(0);
  expect(run.fakes.kie.jobs()).toHaveLength(0);
  expect(run.world.egress.refused()).toBe(1);
  expect(report.lines.some((line) => /^STUDIO PAID ROUTES GUARD REFUSED api\.kie\.ai\/api\/v1\/jobs\/createTask: twice the 5 s Kling estimate at mode std is more than the request's authorized cap, so it is not sent$/.test(line))).toBe(true);
  expect(report.evidence.guardRefusals).toHaveLength(1);
  expect(report.complete).toBe(false);
 }), 300_000);

 test("a settlement above what the run authorized is reported on its line, and the run is not complete", () => withRun({ kieCredits: 200 }, async (run) => {
  const report = await runPaidRoutes({ world: run.world, plan: run.plan, a1: A1, headSha: HEAD, sink: run.memory.sink, selected: ["kie-shot"] });
  const take = report.outcomes[0];
  if (take === undefined || !("evidence" in take)) throw new Error("the take was not sent");
  expect(take.evidence.settledMicros ?? 0).toBeGreaterThan(755_000);
  expect(take.evidence.settledMicros ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(take.evidence.maximumMicros);
  expect(report.lines.some((line) => /^STUDIO PAID ROUTE 7 kie shot-video: .*, OVER ITS AUTHORIZED CAP$/.test(line))).toBe(true);
  expect(report.complete).toBe(false);
 }), 300_000);

 test("a read that settles above twice its quote is reported over its bound, not judged against the table's ceiling that it is still under", () => withRun({ geminiThoughtsTokens: 3_000 }, async (run) => {
  const report = await runPaidRoutes({ world: run.world, plan: run.plan, a1: A1, headSha: HEAD, sink: run.memory.sink, selected: ["fal-still", "gemini-image-read"] });
  const read = report.outcomes.find((outcome) => outcome.step === "gemini-image-read");
  if (read === undefined || !("evidence" in read)) throw new Error("the read was not sent");
  const bound = 2 * read.evidence.maximumMicros;
  expect(read.evidence.settledMicros ?? 0).toBeGreaterThan(bound);
  expect(read.evidence.settledMicros ?? Number.POSITIVE_INFINITY).toBeLessThan(paidCapOf(run.plan, "gemini-image-read").capMicros);
  expect(report.evidence.ledger.find((row) => row.operationId === read.evidence.operationId)?.authorizedMicros).toBe(bound);
  expect(report.lines.filter((line) => line.endsWith("OVER ITS AUTHORIZED CAP"))).toEqual([expect.stringMatching(/^STUDIO PAID ROUTE 4 gemini model-review: gemini-3\.5-flash-lite quoted \$0\.0047, authorized \$0\.0093, settled \$/)]);
 }), 300_000);
});

describe("A1's hold, end to end", () => {
 test("a lost acknowledgement keeps the request's whole authorized cap in the settlement summary, not the studio's smaller quote, to the end", () => withFakes(async (fakes) => {
  const lost: VendorFetch = async (input, init) => {
   const response = await fakes.network(input, init);
   if ((init?.method ?? "GET") === "POST" && new URL(String(input)).hostname === "fal.run") throw new Error("the acknowledgement was lost after the vendor accepted the request");
   return response;
  };
  const world = await createPaidWorld({ clock: steppedPaidClock(START), network: lost, keys: FAKE_KEYS });
  const memory = memorySink();
  try {
   const plan = buildPaidQuotePlan();
   const report = await runPaidRoutes({ world, plan, a1: A1, headSha: HEAD, sink: memory.sink, selected: ["fal-still"] });
   expect(report.outcomes[0]).toMatchObject({ step: "fal-still" });
   expect(report.outcomes[0]?.status === "unknown" || report.outcomes[0]?.status === "pending").toBe(true);
   const line = paidCapOf(plan, "fal-still");
   const row = report.evidence.ledger.find((entry) => entry.provider === "fal");
   expect(row?.maximumMicros).toBe(line.quoteMicros ?? undefined);
   expect(line.capMicros).toBe(2 * (line.quoteMicros ?? 0));
   expect(memory.settlements.at(-1)).toEqual({ spentMicros: 0, heldMicros: line.capMicros });
   expect(report.evidence).toMatchObject({ spentMicros: 0, heldMicros: line.capMicros });
   // Not only the last write: the one afterStep makes, and each between, keeps the whole cap while the cost is unknown.
   for (const total of memory.settlements.slice(1)) expect(total.heldMicros).toBeGreaterThanOrEqual(line.capMicros);
  } finally {
   await world.dispose();
  }
 }), 300_000);

 test("the settlement wait admits and sends nothing: a request still queued after the last step stays queued, and no vendor receives it", () => withFakes(async (fakes) => {
  const lost: VendorFetch = async (input, init) => {
   const response = await fakes.network(input, init);
   if ((init?.method ?? "GET") === "POST" && new URL(String(input)).hostname === "fal.run") throw new Error("the acknowledgement was lost after the vendor accepted the request");
   return response;
  };
  const stepped = steppedPaidClock(START);
  const queued: { world: PaidWorld | null; actionId: string | null } = { world: null, actionId: null };
  // The first pause of 30 s is the settlement wait's own. A request is queued then, as one that was still queued when its step timed out.
  const clock: PaidClock = {
   now: () => stepped.now(),
   async pause(ms) {
    if (ms === 30_000 && queued.actionId === null && queued.world !== null) {
     const music = paidStep("kie-music");
     const base = paidJobOf(music, {});
     await setPaidClassCap(queued.world.db, queued.world.address.accountId, music.route.operationClass, 200_000);
     queued.actionId = (await enqueueStudioMediaJob(queued.world.db, queued.world.address, { ...base, unit: { kind: "proof", id: "stray" }, result: { ...base.result, artifactId: "temp-score/paid-routes-stray/1" } }, { clock: () => stepped.now() })).actionId;
    }
    await stepped.pause(ms);
   },
  };
  const world = await createPaidWorld({ clock, network: lost, keys: FAKE_KEYS });
  queued.world = world;
  const memory = memorySink();
  try {
   const report = await runPaidRoutes({ world, plan: buildPaidQuotePlan(), a1: A1, headSha: HEAD, sink: memory.sink, selected: ["fal-still"], settleWaitMs: 300_000 });
   expect(report.outcomes[0]?.status === "unknown" || report.outcomes[0]?.status === "pending").toBe(true);
   const actionId = queued.actionId;
   if (actionId === null) throw new Error("the settlement wait never ran, so nothing was queued");
   // The wait ran with a request queued and admitted nothing: the ledger holds the one request the step sent, and no other vendor was reached.
   expect(report.evidence.ledger).toHaveLength(1);
   expect(fakes.kie.requests).toHaveLength(0);
   expect(world.egress.refused()).toBe(0);
   expect((await readStudioMediaJob(world.db, world.address, actionId)).state).toBe("queued");
  } finally {
   await world.dispose();
  }
 }), 300_000);

 test("a request to another vendor, made while a step's own request is in dispatch, is refused by the guard, and the step's own request still goes", () => withFakes(async (fakes) => {
  const stray: { world: PaidWorld | null; outcome: string | null } = { world: null, outcome: null };
  const network: VendorFetch = async (input, init) => {
   // The fal still has passed the guard and is on its way. Another request now tries to leave for KIE, though the one operation in dispatch goes to fal.run.
   if ((init?.method ?? "GET") === "POST" && new URL(String(input)).hostname === "fal.run" && stray.world !== null && stray.outcome === null) {
    stray.outcome = await stray.world.egress.fetch("https://api.kie.ai/api/v1/jobs/createTask", { method: "POST", body: JSON.stringify({ model: "volcengine/video-to-video-lip-sync", input: {} }) })
     .then(() => "sent", (error: unknown) => error instanceof PaidSendRefused ? error.message : "failed");
   }
   return fakes.network(input, init);
  };
  const world = await createPaidWorld({ clock: steppedPaidClock(START), network, keys: FAKE_KEYS });
  stray.world = world;
  const memory = memorySink();
  try {
   const report = await runPaidRoutes({ world, plan: buildPaidQuotePlan(), a1: A1, headSha: HEAD, sink: memory.sink, selected: ["fal-still"] });
   expect(stray.outcome).toMatch(/^paid send refused: a request to api\.kie\.ai is not the one .* sends: its route goes to fal\.run$/);
   expect(fakes.kie.requests).toHaveLength(0);
   expect(world.egress.refusals).toEqual([expect.stringMatching(/^api\.kie\.ai\/api\/v1\/jobs\/createTask: a request to api\.kie\.ai is not the one .* sends: its route goes to fal\.run$/)]);
   expect(report.outcomes[0]).toMatchObject({ step: "fal-still" });
   expect(report.outcomes[0] !== undefined && "evidence" in report.outcomes[0]).toBe(true);
   expect(report.evidence.ledger).toHaveLength(1);
  } finally {
   await world.dispose();
  }
 }), 300_000);
});

describe("the receipts watcher fails on what it exists to catch", () => {
 const plan = buildPaidQuotePlan();
 const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent";
 const KIE_URL = "https://api.kie.ai/api/v1/jobs/createTask";
 const arrival = (overrides: Partial<Arrival> = {}): Arrival => ({
  method: "POST", url: GEMINI_URL, rawBody: "{}", armedStep: "gemini-video-read", rows: [{ state: "dispatching", model: "gemini-3.5-flash-lite", maximumMicros: 651 }], ...overrides,
 });
 /** A summary the previous step ended at, and the write-ahead summary that adds `held` to it. */
 const summaries = (held: number): Pick<MemorySink, "settlements" | "stepEnds"> => ({ settlements: [{ spentMicros: 100, heldMicros: 200 }, { spentMicros: 100, heldMicros: 200 + held }], stepEnds: [0] });
 const watched = (input: Arrival, memory: Pick<MemorySink, "settlements" | "stepEnds">): Receipts => {
  const receipts: Receipts = { paid: [], free: {}, violations: [] };
  classifyReceipt(plan, memory, input, receipts);
  return receipts;
 };
 const read = paidCapOf(plan, "gemini-video-read");

 test("accepts a send that arrives under its step, admitted, and held at the lower of its ceiling and twice its quote", () => {
  expect(read.capMicros).toBe(20_000);
  expect(watched(arrival(), summaries(1_302))).toEqual({ paid: ["gemini-video-read: gemini generateContent gemini-3.5-flash-lite"], free: {}, violations: [] });
  // A quote that is above the ceiling is held at the ceiling.
  expect(watched(arrival({ rows: [{ state: "dispatching", model: "gemini-3.5-flash-lite", maximumMicros: 30_000 }] }), summaries(20_000)).violations).toEqual([]);
 });

 test("fails a hold below its bound by one micro-USD, and one left at the table's ceiling over a smaller quote", () => {
  expect(watched(arrival(), summaries(1_301)).violations).toEqual([expect.stringContaining("with 1301 held on top of the last step, below its bound 1302")]);
  expect(watched(arrival(), summaries(0)).violations).toHaveLength(1);
  expect(watched(arrival(), summaries(20_000)).violations).toEqual([expect.stringContaining("not bound below its ceiling 20000 to twice its quote 651")]);
 });

 test("fails a send no step had armed, one the armed step does not send, and one the studio had not admitted", () => {
  expect(watched(arrival({ armedStep: null }), summaries(1_302)).violations).toEqual([expect.stringContaining("no armed step")]);
  expect(watched(arrival({ armedStep: "not-a-step" }), summaries(1_302)).violations).toEqual([expect.stringContaining("no armed step")]);
  expect(watched(arrival({ armedStep: "fal-still" }), summaries(1_302)).violations).toEqual([expect.stringContaining("under fal-still, which does not send gemini-3.5-flash-lite")]);
  expect(watched(arrival({ rows: [] }), summaries(1_302)).violations).toEqual([expect.stringContaining("before the studio had admitted it")]);
  expect(watched(arrival({ rows: [{ state: "settled", model: "gemini-3.5-flash-lite", maximumMicros: 651 }] }), summaries(1_302)).violations).toEqual([expect.stringContaining("before the studio had admitted it")]);
 });

 test("tells KIE's music by its wire, ai-music-api/generate with the model V6, and fails one it cannot place", () => {
  const music = (input: unknown): Arrival => arrival({ url: KIE_URL, armedStep: "kie-music", rawBody: JSON.stringify(input), rows: [{ state: "dispatching", model: "suno/v6", maximumMicros: 60_000 }] });
  const sent = watched(music({ model: "ai-music-api/generate", input: { model: "V6" } }), summaries(120_000));
  expect(sent).toEqual({ paid: ["kie-music: kie createTask ai-music-api/generate V6"], free: {}, violations: [] });
  // What the catalog calls it is not what it sends, and another model of the same endpoint is not this route.
  for (const body of [{ model: "suno/v6", input: { model: "V6" } }, { model: "ai-music-api/generate", input: { model: "V5" } }, { model: "ai-music-api/generate" }, "not json"]) {
   const other = watched(music(body), summaries(120_000));
   expect({ body, paid: other.paid, violations: other.violations.length }).toEqual({ body, paid: [], violations: 1 });
  }
 });

 test("counts a price quote, a token count, an upload and a delete as free, and fails any other non-GET request, and a model it does not know", () => {
  const free = (method: string, url: string): Receipts => watched(arrival({ method, url, armedStep: null, rows: [] }), summaries(0));
  const quoted = free("POST", "https://api.atlascloud.ai/api/v1/model/calculate");
  expect(quoted).toEqual({ paid: [], free: { "atlas calculate": 1 }, violations: [] });
  expect(free("POST", "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:countTokens").free).toEqual({ "gemini countTokens": 1 });
  expect(free("POST", "https://generativelanguage.googleapis.com/upload/v1beta/files").free).toEqual({ "gemini upload": 1 });
  expect(free("DELETE", "https://generativelanguage.googleapis.com/v1beta/files/fake-1").free).toEqual({ "gemini delete file": 1 });
  for (const [method, url] of [
   ["POST", "https://api.kie.ai/api/v1/jobs/recordInfo"], ["DELETE", "https://api.atlascloud.ai/api/v1/model/generateImage"], ["PUT", "https://fal.run/fal-ai/flux/schnell"],
   ["POST", "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent"],
   ["POST", "https://api.atlascloud.ai/api/v1/model/generateImage"],
  ] as const) {
   const unknown = free(method, url);
   expect({ method, url, paid: unknown.paid, violations: unknown.violations.length }).toEqual({ method, url, paid: [], violations: 1 });
  }
 });
});

describe("what the composition leaves behind", () => {
 test("the process's own fetch and the fetch-policy table are as this file found them, so no later test in the process sees a run's guard or its result rows", () => {
  expect(globalThis.fetch).toBe(fetchAtStart);
  expect(fetchPolicies).toEqual(policiesAtStart);
 });
});
