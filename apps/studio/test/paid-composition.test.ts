import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { enqueueStudioMediaJob, readStudioMediaJob } from "../../../packages/pipeline/src/hosted/studio/media-jobs.ts";
import type { VendorFetch } from "../server/deps.ts";
import { nudgeStudioWork } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";
import { buildPaidQuotePlan, paidCapOf, paidJobOf, paidStep, type PaidQuotePlan } from "../proof/paid-plan.ts";
import { runPaidRoutes, type PaidRunEvidence, type PaidRunReport, type PaidRunSink } from "../proof/paid-routes.ts";
import { createPaidWorld, paidApiHosts, paidResultHosts, setPaidClassCap, steppedPaidClock, type PaidWorld } from "../proof/paid-world.ts";
import { createPaidFakes, FAKE_KEYS, injectPaidFetchPolicies, type PaidFakes } from "./paid-fakes.ts";

/** Ahead of real time: the studio's direct-audio spool compares its deadline with the process clock, so a stepped clock in the past would expire it. */
const START = Date.now() + 3_600_000;
const HEAD = "a".repeat(40);
const A1 = { reservationId: "paid-routes-1-1", reservedMicros: 15_000_000, remainingBeforeMicros: 100_000_000 } as const;

interface MemorySink {
 readonly sink: PaidRunSink;
 readonly settlements: { readonly spentMicros: number; readonly heldMicros: number }[];
 readonly outputs: Map<string, number>;
 evidence(): PaidRunEvidence | null;
}
function memorySink(): MemorySink {
 const settlements: { spentMicros: number; heldMicros: number }[] = [];
 const outputs = new Map<string, number>();
 let evidence: PaidRunEvidence | null = null;
 return {
  settlements, outputs, evidence: () => evidence,
  sink: {
   async writeSettlement(totals) { settlements.push({ ...totals }); },
   async writeEvidence(next) { evidence = next; },
   async writeOutput(name, bytes) { outputs.set(name, bytes.byteLength); },
  },
 };
}

/** What the fakes saw of the hold: each non-GET request a plan route can be told from, checked against the summary written when it arrived. */
interface Receipts {
 matched: number;
 readonly violations: string[];
}

/**
 * Inside the vendor's endpoint, at receipt: the latest settlement summary must already hold this request's whole cap on top of the
 * one the previous step ended with. A route that drops its write-ahead hold, holds less than its cap, or moves it after the send
 * fails here, whatever the final totals say. A request is told from its route by the model its url or body names.
 */
function watchReceipt(plan: PaidQuotePlan, settlements: readonly { readonly spentMicros: number; readonly heldMicros: number }[], url: string, body: string, receipts: Receipts): void {
 const haystack = `${url} ${body}`;
 const caps = plan.lines.flatMap((line) => [{ model: line.model, cap: line.capMicros }, ...(line.still === null ? [] : [{ model: line.still.model, cap: line.still.capMicros }])])
  .filter((candidate) => haystack.includes(candidate.model.replace(/^atlas:/, "")));
 if (caps.length === 0) return;
 const cap = Math.min(...caps.map((candidate) => candidate.cap));
 const latest = settlements.at(-1) ?? { spentMicros: 0, heldMicros: 0 };
 const before = settlements.at(-2) ?? { spentMicros: 0, heldMicros: 0 };
 receipts.matched++;
 const raised = latest.spentMicros + latest.heldMicros - (before.spentMicros + before.heldMicros);
 if (raised < cap) receipts.violations.push(`${url.split("?")[0]} arrived with ${raised} held on top of the last step, below its cap ${cap}`);
}

interface Run {
 readonly fakes: PaidFakes;
 readonly world: PaidWorld;
 readonly plan: PaidQuotePlan;
 readonly memory: MemorySink;
 readonly receipts: Receipts;
 report: PaidRunReport | null;
}
async function open(options: { readonly video?: "matching" | "black"; readonly runCapMicros?: number; readonly kieCredits?: number } = {}): Promise<Run> {
 const fakes = await createPaidFakes({ ...(options.video === undefined ? {} : { video: options.video }), ...(options.kieCredits === undefined ? {} : { kieCredits: options.kieCredits }) });
 const plan = buildPaidQuotePlan(options.runCapMicros);
 const memory = memorySink();
 const receipts: Receipts = { matched: 0, violations: [] };
 const network: VendorFetch = async (input, init) => {
  if ((init?.method ?? "GET").toUpperCase() !== "GET") watchReceipt(plan, memory.settlements, String(input), typeof init?.body === "string" ? init.body : "", receipts);
  return fakes.network(input, init);
 };
 const world = await createPaidWorld({ clock: steppedPaidClock(START), network, keys: FAKE_KEYS, ...(options.runCapMicros === undefined ? {} : { runCapMicros: options.runCapMicros }) });
 return { fakes, world, plan, memory, receipts, report: null };
}
const close = async (run: Run): Promise<void> => { await run.world.dispose(); await run.fakes.close(); };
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
 afterAll(async () => { await close(run); restore(); });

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

 test("authorizes each request at twice its quote, the take at twice the tier it is sent at, and holds the run to its cap, whose plan worst case fits", () => {
  const report = reportOf();
  expect(run.plan.totalCapMicros).toBeLessThanOrEqual(run.world.runCapMicros);
  for (const outcome of report.outcomes) {
   if (!("evidence" in outcome)) continue;
   const line = paidCapOf(run.plan, outcome.step);
   // What the studio reserved is its own quote, under the class cap the run gave it; what settled is under what the run authorized.
   expect({ step: outcome.step, reserved: outcome.evidence.maximumMicros <= line.studioCapMicros }).toEqual({ step: outcome.step, reserved: true });
   if (outcome.evidence.settledMicros !== null) expect({ step: outcome.step, settled: outcome.evidence.settledMicros <= line.capMicros }).toEqual({ step: outcome.step, settled: true });
  }
  for (const row of report.evidence.ledger) expect(row.maximumMicros).toBeLessThanOrEqual(run.plan.lines.reduce((most, line) => Math.max(most, line.studioCapMicros, line.still?.capMicros ?? 0), 0));
  expect(report.evidence.spentMicros + report.evidence.heldMicros).toBeLessThanOrEqual(run.world.runCapMicros);
  expect(report.evidence.ledger.length).toBeGreaterThanOrEqual(17);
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
  expect(lines.some((line) => /^STUDIO PAID ROUTE 5 fal still-edit: fal-ai\/flux-pro\/kontext quoted .*settled \$0\.0120 \(actual\)$/.test(line))).toBe(true);
  expect(lines).toContain("STUDIO PAID ROUTE 7 result host tempfile.aiquickdraw.com");
  expect(lines.filter((line) => /first frame: ssim .*matches the approved still$/.test(line))).toHaveLength(2);
  expect(lines.some((line) => /^STUDIO PAID ROUTE 9 oxen shot-video: .* deferred: decision D5 \(a\)/.test(line))).toBe(true);
  expect(lines.filter((line) => line.startsWith("STUDIO PAID ROUTES STAND-IN "))).toHaveLength(3);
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
  // The fakes could tell most sends from their route: every model read, still, take, edit, voice and track the plan names.
  expect(run.receipts.matched).toBeGreaterThanOrEqual(14);
  const { settlements } = run.memory;
  const { evidence } = reportOf();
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
   expect(run.plan.totalCapMicros).toBeGreaterThan(1_000_000);
   await expect(runPaidRoutes({ world: run.world, plan: run.plan, a1: { ...A1, reservedMicros: 1_000_000 }, headSha: HEAD, sink: run.memory.sink })).rejects.toThrow(/could hold .* more than the run's cap/);
   expect(run.fakes.sent()).toBe(0);
   expect(run.memory.settlements).toEqual([]);
  } finally {
   await close(run);
  }
 });
});

describe("the checked-in fetch-policy table", () => {
 test("refuses every route with no result row before any send, and sends the routes that need none", async () => {
  const run = await open();
  try {
   const report = await runPaidRoutes({ world: run.world, plan: run.plan, a1: A1, headSha: HEAD, sink: run.memory.sink });
   expect(report.complete).toBe(false);
   expect(run.fakes.fal.jobs.length + run.fakes.kie.jobs().length + run.fakes.atlas.jobs.length).toBe(0);
   const refused = report.outcomes.filter((outcome) => outcome.status === "refused").map((outcome) => outcome.step);
   for (const step of ["fal-still", "atlas-still", "kie-shot", "atlas-shot", "kie-music", "atlas-music", "kie-lip-sync"]) expect(refused).toContain(step);
   expect(report.outcomes.find((outcome) => outcome.step === "elevenlabs-speech")).toMatchObject({ status: expect.stringMatching(/settled|awaiting_settlement/) });
   expect(run.plan.lines.filter((line) => line.resultRoute === "no_row").length).toBeGreaterThan(10);
  } finally {
   await close(run);
  }
 }, 300_000);
});

describe("the first-frame measurement", () => {
 test("reports a take that does not open on its still, and the run still finishes the shot", async () => {
  const restore = injectPaidFetchPolicies();
  const run = await open({ video: "black" });
  try {
   const report = await runPaidRoutes({ world: run.world, plan: run.plan, a1: A1, headSha: HEAD, sink: run.memory.sink, selected: ["kie-shot"] });
   expect(report.outcomes).toHaveLength(1);
   expect(report.outcomes[0]).toMatchObject({ step: "kie-shot" });
   expect(report.lines.some((line) => /first frame: ssim .*does not match the approved still$/.test(line))).toBe(true);
  } finally {
   await close(run);
   restore();
  }
 }, 300_000);
});

describe("the send rule, end to end", () => {
 test("a take authorized for less than twice its sent tier is refused before KIE receives anything, and the run says so", async () => {
  const restore = injectPaidFetchPolicies();
  const run = await open();
  try {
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
  } finally {
   await close(run);
   restore();
  }
 }, 300_000);

 test("a settlement above what the run authorized is reported on its line, and the run is not complete", async () => {
  const restore = injectPaidFetchPolicies();
  const run = await open({ kieCredits: 200 });
  try {
   const report = await runPaidRoutes({ world: run.world, plan: run.plan, a1: A1, headSha: HEAD, sink: run.memory.sink, selected: ["kie-shot"] });
   const take = report.outcomes[0];
   if (take === undefined || !("evidence" in take)) throw new Error("the take was not sent");
   expect(take.evidence.settledMicros ?? 0).toBeGreaterThan(755_000);
   expect(take.evidence.settledMicros ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(take.evidence.maximumMicros);
   expect(report.lines.some((line) => /^STUDIO PAID ROUTE 7 kie shot-video: .*, OVER ITS AUTHORIZED CAP$/.test(line))).toBe(true);
   expect(report.complete).toBe(false);
  } finally {
   await close(run);
   restore();
  }
 }, 300_000);
});

describe("A1's hold, end to end", () => {
 test("a lost acknowledgement keeps the request's whole authorized cap in the settlement summary, not the studio's smaller quote, to the end", async () => {
  const restore = injectPaidFetchPolicies();
  const fakes = await createPaidFakes({});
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
   expect(row?.maximumMicros).toBe(line.quoteMicros);
   expect(line.capMicros).toBe(2 * (line.quoteMicros ?? 0));
   expect(memory.settlements.at(-1)).toEqual({ spentMicros: 0, heldMicros: line.capMicros });
   expect(report.evidence).toMatchObject({ spentMicros: 0, heldMicros: line.capMicros });
   // Not only the last write: the one afterStep makes, and each between, keeps the whole cap while the cost is unknown.
   for (const total of memory.settlements.slice(1)) expect(total.heldMicros).toBeGreaterThanOrEqual(line.capMicros);
  } finally {
   await world.dispose();
   await fakes.close();
   restore();
  }
 }, 300_000);
});
