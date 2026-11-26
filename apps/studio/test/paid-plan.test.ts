import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactDigest } from "../../../packages/core/src/domain.ts";
import type { ArtifactStore } from "../../../packages/core/src/ports.ts";
import { EgressRefused, type VendorFetch } from "../server/deps.ts";
import type { StudioWorkRuntime, StudioWorkStep } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";
import { A1_SETTLEMENT_FORMAT, parseA1Settlement } from "../proof/a1-ledger.ts";
import {
 buildPaidQuotePlan, PAID_DRY_RUN_FORMAT, PAID_ROUTE_PLAN, PAID_ROUTE_PLAN_MAX_MICROS, paidCapOf, paidDryRunArtifact, paidPlanDigest,
 paidRequestCapMicros, PaidRoutesRefused, paidStep, renderPaidQuotePlan, verifyPaidDryRun, type PaidQuotePlan,
} from "../proof/paid-plan.ts";
import { paidAdmissionBlockers } from "../proof/paid-plan.ts";
import { PAID_KEY_ENV_NAMES, paidOverruns, paidRoutesMain, paidRunAdmission, paidRunComplete, type PaidRouteEvidence, type PaidRouteOutcome, type PaidRunLedgerEvidence } from "../proof/paid-routes.ts";
import { createPaidWorld, installGlobalVendorFetch, paidApiHosts, paidDrainRuntime, paidEgress, paidEndpointHost, PaidFetchGuardExpired, paidFreeWire, paidProviderIo, paidResultHosts, PaidSendRefused, steppedPaidClock, type PaidResultRecord, type PaidSendControls } from "../proof/paid-world.ts";
import { createPaidFakes, FAKE_KEYS, injectPaidFetchPolicies } from "./paid-fakes.ts";
import fetchPolicies from "../server/media-fetch-policies.json";

const SHA = "b".repeat(40);
const A1 = { reservationId: "paid-routes-1-1", reservedMicros: PAID_ROUTE_PLAN_MAX_MICROS, remainingBeforeMicros: 100_000_000 } as const;

/** What the process held when this file began. Every test here puts back what it takes, and the last test in the file proves it. */
let fetchAtStart: typeof fetch;
let policiesAtStart: typeof fetchPolicies;
beforeAll(() => { fetchAtStart = globalThis.fetch; policiesAtStart = structuredClone(fetchPolicies); });

describe("the offline quote plan", () => {
 test("lists the 21 routes in the order the run sends them, each once, numbered as L-PROV 12 numbers them", () => {
  const plan = buildPaidQuotePlan();
  expect(plan.format).toBe("studio-paid-routes-plan-v1");
  expect(plan.lines.map((line) => line.step)).toEqual(PAID_ROUTE_PLAN.map((step) => step.id));
  expect(plan.lines.map((line) => line.n).sort((a, b) => a - b)).toEqual(Array.from({ length: 21 }, (_, index) => index + 1));
  expect(plan.runCapMicros).toBe(PAID_ROUTE_PLAN_MAX_MICROS);
 });

 test("holds each request to exactly twice its quote, or twice its sent tier's cost where that is lower, a shot's own still included, with no floor under a small quote", () => {
  const plan = buildPaidQuotePlan();
  for (const line of plan.lines) {
   const basis = Math.min(line.quoteMicros ?? line.expectedMicros, line.tierEstimateMicros ?? Number.POSITIVE_INFINITY);
   expect({ step: line.step, cap: line.capMicros }).toEqual({ step: line.step, cap: 2 * basis });
   if (line.still !== null) {
    const listed = paidStep(line.still.provider === "fal" ? "fal-still" : "atlas-still").expectedMicros;
    expect({ step: line.step, cap: line.still.capMicros }).toEqual({ step: line.step, cap: 2 * (line.still.quoteMicros ?? listed) });
   }
  }
  const kie = paidCapOf(plan, "kie-shot");
  expect(kie.quoteMicros).not.toBeNull();
  expect(kie.quoteSource).toBe("sourced_rate");
  expect(kie.capMicros).toBeLessThan(2 * (kie.quoteMicros ?? 0));
  expect(paidRequestCapMicros(40_000)).toBe(80_000);
  expect(paidRequestCapMicros(60_000)).toBe(120_000);
  expect(paidRequestCapMicros(1)).toBe(2);
  expect(plan.maxHeldMicros).toBeLessThanOrEqual(PAID_ROUTE_PLAN_MAX_MICROS);
  expect(plan).not.toHaveProperty("requestCapFloorMicros");
 });

 test("caps ElevenLabs' speech at twice its $0.00664 quote, $0.01328, and not at ten cents", () => {
  const speech = paidCapOf(buildPaidQuotePlan(), "elevenlabs-speech");
  expect(speech.quoteMicros).toBe(6_640);
  expect(speech.capMicros).toBe(13_280);
  expect(speech.capMicros).toBeLessThan(100_000);
 });

 test("sends fifteen routes, holds five the studio cannot send, and only lists Oxen.ai", () => {
  const plan = buildPaidQuotePlan();
  const stepsOf = (status: string): string[] => plan.lines.filter((line) => line.status === status).map((line) => line.step).sort();
  expect(stepsOf("deferred")).toEqual(["oxen-shot"]);
  expect(stepsOf("held")).toEqual(["atlas-mesh", "elevenlabs-sound", "fal-mesh", "kie-shot-edit", "openai-image-read"]);
  expect(stepsOf("send")).toHaveLength(15);
  expect(paidCapOf(plan, "openai-image-read").reason).toContain("no sourced image input rate");
  expect(paidCapOf(plan, "kie-shot-edit").reason).toContain("no sourced rate");
  expect(paidCapOf(plan, "fal-mesh").reason).toBe("mesh_delivery");
  expect(paidCapOf(plan, "oxen-shot").reason).toContain("D5");
  for (const line of plan.lines.filter((candidate) => candidate.status === "send")) expect(line.reason).toBeNull();
 });

 test("names the routes whose result has no fetch-policy row, which the studio refuses before any send", () => {
  const plan = buildPaidQuotePlan();
  const lacking = plan.lines.filter((line) => line.resultRoute === "no_row").map((line) => line.step);
  expect(lacking).toContain("kie-shot");
  expect(lacking).toContain("atlas-still");
  expect(plan.lines.find((line) => line.step === "elevenlabs-speech")?.resultRoute).toBe("direct");
  expect(plan.lines.find((line) => line.step === "gemini-image-read")?.resultRoute).toBe("model");
  const restore = injectPaidFetchPolicies();
  try {
   const injected = buildPaidQuotePlan();
   expect(injected.lines.find((line) => line.step === "kie-shot")?.resultRoute).toBe("row");
   expect(paidPlanDigest(injected)).not.toBe(paidPlanDigest(plan));
  } finally {
   restore();
  }
  expect(buildPaidQuotePlan().lines.find((line) => line.step === "kie-shot")?.resultRoute).toBe("no_row");
 });

 test("the digest names the plan: another run cap or another line is another digest", () => {
  const plan = buildPaidQuotePlan();
  expect(paidPlanDigest(plan)).toBe(paidPlanDigest(buildPaidQuotePlan()));
  expect(paidPlanDigest(buildPaidQuotePlan(14_000_000))).not.toBe(paidPlanDigest(plan));
  const changed: PaidQuotePlan = { ...plan, lines: plan.lines.map((line, index) => index === 0 ? { ...line, capMicros: line.capMicros + 1 } : line) };
  expect(paidPlanDigest(changed)).not.toBe(paidPlanDigest(plan));
 });

 test("a run cap outside one micro-USD to $15.00, or not a whole number, is refused", () => {
  for (const cap of [0, -1, 1.5, PAID_ROUTE_PLAN_MAX_MICROS + 1, Number.NaN]) expect(() => buildPaidQuotePlan(cap)).toThrow(PaidRoutesRefused);
 });

 test("prints one header and one line per route", () => {
  const rendered = renderPaidQuotePlan(buildPaidQuotePlan());
  expect(rendered).toHaveLength(22);
  expect(rendered[0]).toMatch(/^STUDIO PAID ROUTES PLAN 21 routes: expected \$.* at list prices, authorized at most \$.*, held at most \$.*, run cap \$15\.00, each request capped at twice its quote, or twice its sent tier's list cost where that is lower$/);
  expect(rendered.filter((line) => line.includes("its result route has no fetch-policy row"))).not.toHaveLength(0);
  expect(rendered.some((line) => line.includes("deferred: decision D5 (a)"))).toBe(true);
 });
});

describe("the dry run's artifact", () => {
 test("names the revision and the plan it planned, and a run accepts only its own", () => {
  const plan = buildPaidQuotePlan();
  const artifact = paidDryRunArtifact(SHA, plan);
  expect(artifact).toMatchObject({ format: PAID_DRY_RUN_FORMAT, headSha: SHA, planDigest: paidPlanDigest(plan) });
  expect(verifyPaidDryRun(JSON.parse(JSON.stringify(artifact)) as unknown, { headSha: SHA, plan })).toEqual(artifact);
 });

 test("is refused for another revision, another plan, a doctored digest or plan, another format, a missing or extra field, and anything that is not a document", () => {
  const plan = buildPaidQuotePlan();
  const good = JSON.parse(JSON.stringify(paidDryRunArtifact(SHA, plan))) as Record<string, unknown>;
  const { planDigest: _digest, ...withoutDigest } = good;
  const own = { headSha: SHA, plan };
  const cases: readonly (readonly [string, unknown, { readonly headSha: string; readonly plan: PaidQuotePlan }])[] = [
   ["another revision", good, { headSha: "c".repeat(40), plan }],
   ["a run that would plan differently", good, { headSha: SHA, plan: buildPaidQuotePlan(14_000_000) }],
   ["a doctored digest", { ...good, planDigest: `sha256:${"0".repeat(64)}` }, own],
   ["a doctored plan under the honest digest", { ...good, plan: { ...plan, lines: plan.lines.slice(1) } }, own],
   ["another format", { ...good, format: "studio-paid-routes-dry-run-v0" }, own],
   ["an extra field", { ...good, approved: true }, own],
   ["a missing field", withoutDigest, own],
   ["a string", "dry-run", own],
   ["null", null, own],
   ["an array", [good], own],
  ];
  for (const [name, raw, expected] of cases) {
   let refused = false;
   try { verifyPaidDryRun(raw, expected); } catch (error) { refused = error instanceof PaidRoutesRefused; }
   expect({ name, refused }).toEqual({ name, refused: true });
  }
 });

 test("is never written for a revision that is not a 40-character lowercase commit", () => {
  for (const bad of ["", "abc", "B".repeat(40), "g".repeat(40), "b".repeat(41)]) expect(() => paidDryRunArtifact(bad, buildPaidQuotePlan())).toThrow(PaidRoutesRefused);
 });
});

describe("the run's own admission", () => {
 // A plan is admitted only when every route it sends has its result route, so these cases run on the table the sourced rows will make.
 let restore: () => void = () => { };
 let plan: PaidQuotePlan = buildPaidQuotePlan();
 let own: Parameters<typeof paidRunAdmission>[0] = { plan, runCapMicros: PAID_ROUTE_PLAN_MAX_MICROS, a1: A1 };
 beforeAll(() => {
  restore = injectPaidFetchPolicies();
  plan = buildPaidQuotePlan();
  own = { plan, runCapMicros: PAID_ROUTE_PLAN_MAX_MICROS, a1: A1 };
 });
 afterAll(() => restore());

 test("admits a plan whose worst case fits the cap, under the reservation A1 made with room to spare", () => {
  expect(() => paidRunAdmission(own)).not.toThrow();
  expect(() => paidRunAdmission({ ...own, a1: { ...A1, remainingBeforeMicros: PAID_ROUTE_PLAN_MAX_MICROS } })).not.toThrow();
 });

 test("refuses a cap that is not the plan's or is above $15.00, a plan that could hold more than the cap, and every way A1 fails to cover it", () => {
  const small = buildPaidQuotePlan(1_000_000);
  const cases: readonly (readonly [string, Parameters<typeof paidRunAdmission>[0], RegExp])[] = [
   ["a cap above $15.00", { ...own, runCapMicros: PAID_ROUTE_PLAN_MAX_MICROS + 1 }, /not the plan's cap, or is above \$15\.00/],
   ["a cap that is not the plan's", { ...own, runCapMicros: 14_000_000, a1: { ...A1, reservedMicros: 14_000_000 } }, /not the plan's cap, or is above \$15\.00/],
   ["a cap of nothing", { ...own, runCapMicros: 0 }, /not the plan's cap/],
   ["a plan that could hold more than the cap", { plan: small, runCapMicros: 1_000_000, a1: { ...A1, reservedMicros: 1_000_000 } }, /could hold .* more than the run's cap of \$1\.00; nothing was sent/],
   ["no reservation", { ...own, a1: { ...A1, reservationId: "" } }, /no A1 reservation/],
   ["a reservation that is not an id", { ...own, a1: { ...A1, reservationId: "a b" } }, /no A1 reservation/],
   ["a reservation of another amount", { ...own, a1: { ...A1, reservedMicros: 14_999_999 } }, /A1 reserved \$14\.99.* but the run's cap is \$15\.00/],
   ["a reservation that is not a whole amount", { ...own, a1: { ...A1, reservedMicros: 1.5 } }, /A1 reserved an invalid amount/],
   ["less room than the cap", { ...own, a1: { ...A1, remainingBeforeMicros: 14_999_999 } }, /A1 had \$14\.99.* left, which is less than the run's cap of \$15\.00; nothing was sent/],
   ["a negative room", { ...own, a1: { ...A1, remainingBeforeMicros: -5 } }, /A1 had \$0\.00 left/],
   ["room that is not a number", { ...own, a1: { ...A1, remainingBeforeMicros: Number.NaN } }, /A1 had \$0\.00 left/],
  ];
  for (const [name, input, message] of cases) {
   let caught: unknown = null;
   try { paidRunAdmission(input); } catch (error) { caught = error; }
   expect({ name, refused: caught instanceof PaidRoutesRefused }).toEqual({ name, refused: true });
   expect({ name, message: caught instanceof Error ? message.test(caught.message) : false }).toEqual({ name, message: true });
  }
 });

 test("refuses a run cap the authorized caps fit but the most that can be held at once does not, down to one micro-USD", () => {
  const between = buildPaidQuotePlan(5_000_000);
  expect(between.totalCapMicros).toBeLessThanOrEqual(5_000_000);
  expect(between.maxHeldMicros).toBeGreaterThan(5_000_000);
  expect(() => paidRunAdmission({ plan: between, runCapMicros: 5_000_000, a1: { ...A1, reservedMicros: 5_000_000 } })).toThrow(/could hold \$5\.85184 at once .* more than the run's cap of \$5\.00; nothing was sent/);
  const exact = between.maxHeldMicros;
  expect(() => paidRunAdmission({ plan: buildPaidQuotePlan(exact), runCapMicros: exact, a1: { ...A1, reservedMicros: exact } })).not.toThrow();
  expect(() => paidRunAdmission({ plan: buildPaidQuotePlan(exact - 1), runCapMicros: exact - 1, a1: { ...A1, reservedMicros: exact - 1 } })).toThrow(PaidRoutesRefused);
 });
});

describe("admission and the result routes", () => {
 const SENDS_WITHOUT_ROWS = ["fal-still", "atlas-still", "kie-shot", "atlas-shot", "atlas-still-edit", "atlas-shot-edit", "atlas-speech", "kie-lip-sync", "kie-music", "atlas-music"];
 const STILLS_WITHOUT_ROWS = ["kie-shot", "atlas-shot"];
 const directories: string[] = [];
 afterAll(() => { for (const made of directories) rmSync(made, { recursive: true, force: true }); });
 const entry = async (mode: string) => {
  const dir = mkdtempSync(join(tmpdir(), "paid-admit-"));
  directories.push(dir);
  const lines: string[] = [];
  const code = await paidRoutesMain({ PAID_MODE: mode, PAID_OUT: dir, GITHUB_SHA: "b".repeat(40) }, { out: (line) => { lines.push(line); }, network: async (): Promise<Response> => { throw new Error("the network was reached"); } });
  return { code, lines, dir };
 };

 test("the checked-in policy table leaves ten sends and the two stills the shots send first without a result route, which admission refuses by name", () => {
  const plan = buildPaidQuotePlan();
  const blockers = paidAdmissionBlockers(plan);
  expect(blockers).toHaveLength(SENDS_WITHOUT_ROWS.length + STILLS_WITHOUT_ROWS.length);
  for (const step of SENDS_WITHOUT_ROWS) expect(blockers.some((item) => item.startsWith(`${step} (`))).toBe(true);
  for (const step of STILLS_WITHOUT_ROWS) expect(blockers.some((item) => item.startsWith(`${step} still (`))).toBe(true);
  expect(() => paidRunAdmission({ plan, runCapMicros: PAID_ROUTE_PLAN_MAX_MICROS, a1: A1 })).toThrow(/would refuse 12 of the routes the plan sends before any send, for want of a result route .*kie-shot.*; nothing was sent/);
  for (const line of plan.lines) if (line.status !== "send" || line.resultRoute !== "no_row") expect(blockers.some((item) => item.startsWith(`${line.step} (`))).toBe(false);
 });

 test("every primary route having its row is not enough: a shot whose own still has none is refused, naming the still, and no other route blocks", () => {
  const restore = injectPaidFetchPolicies();
  try {
   const table = fetchPolicies as unknown as { readonly routes: { readonly operationClass: string }[] };
   const kept = table.routes.filter((route) => route.operationClass !== "shot-still");
   table.routes.length = 0;
   table.routes.push(...kept);
   const plan = buildPaidQuotePlan();
   expect(plan.lines.filter((line) => line.status === "send" && line.resultRoute === "no_row")).toEqual([]);
   const blockers = paidAdmissionBlockers(plan);
   expect(blockers).toHaveLength(2);
   expect(blockers[0]).toMatch(/^kie-shot still \(fal shot-still on [a-z.]+\)$/);
   expect(blockers[1]).toMatch(/^atlas-shot still \(atlasCloud shot-still on [a-z.]+\)$/);
   expect(() => paidRunAdmission({ plan, runCapMicros: PAID_ROUTE_PLAN_MAX_MICROS, a1: A1 })).toThrow(/would refuse 2 of the routes the plan sends before any send, for want of a result route \(kie-shot still .*; atlas-shot still .*\); nothing was sent/);
  } finally {
   restore();
  }
 });

 test("once every route has its row nothing blocks and a run is admitted", () => {
  const restore = injectPaidFetchPolicies();
  try {
   const plan = buildPaidQuotePlan();
   expect(paidAdmissionBlockers(plan)).toEqual([]);
   expect(() => paidRunAdmission({ plan, runCapMicros: PAID_ROUTE_PLAN_MAX_MICROS, a1: A1 })).not.toThrow();
  } finally {
   restore();
  }
 });

 test("the dry run still succeeds and lists the blocked routes, while the admit mode fails where a run would be refused and writes nothing", async () => {
  const dry = await entry("dry-run");
  expect(dry.code).toBe(0);
  expect(existsSync(join(dry.dir, "dry-run.json"))).toBe(true);
  const line = dry.lines.find((item) => item.startsWith("STUDIO PAID ROUTES ADMISSION REFUSED 12 of the routes"));
  for (const step of SENDS_WITHOUT_ROWS) expect(line).toContain(`${step} (`);
  for (const step of STILLS_WITHOUT_ROWS) expect(line).toContain(`${step} still (`);
  const admit = await entry("admit");
  expect(admit.code).toBe(1);
  expect(admit.lines.some((item) => item.startsWith("STUDIO PAID ROUTES ADMISSION REFUSED 12"))).toBe(true);
  expect(existsSync(join(admit.dir, "dry-run.json"))).toBe(false);
  const restore = injectPaidFetchPolicies();
  try {
   const open = await entry("admit");
   expect(open.code).toBe(0);
   expect(open.lines.at(-1)).toContain("a run would be admitted");
  } finally {
   restore();
  }
 });
});

describe("the egress guard", () => {
 const hosts = { api: new Set(["api.kie.ai", "api.fal.ai", "api.elevenlabs.io", "api.atlascloud.ai", "generativelanguage.googleapis.com"]), result: ["v3.fal.media", "tempfile.aiquickdraw.com"] };
 function guarded(send?: PaidSendControls) {
  const calls: { readonly url: string; readonly init: RequestInit | undefined }[] = [];
  const egress = paidEgress(async (input, init) => { calls.push({ url: String(input), init }); return new Response("ok", { status: 200 }); }, hosts, send);
  return { egress, calls };
 }

 test("lets an exact vendor or result host through over https, records it without its query, and forbids a redirect", async () => {
  const { egress, calls } = guarded({ authorize: async () => null });
  await egress.fetch("https://api.kie.ai/api/v1/jobs/createTask?secret=1", { method: "POST" });
  await egress.fetch("https://v3.fal.media/files/out.png");
  expect(egress.requests).toEqual([
   { method: "POST", host: "api.kie.ai", path: "/api/v1/jobs/createTask", status: 200 },
   { method: "GET", host: "v3.fal.media", path: "/files/out.png", status: 200 },
  ]);
  for (const call of calls) expect(call.init?.redirect).toBe("error");
  expect(egress.refused()).toBe(0);
 });

 test("refuses everything else before the network: another host, a lookalike, a subdomain, http, a port, credentials, no URL, loopback, signed storage", async () => {
  for (const url of [
   "https://evil.example/x", "https://api.kie.ai.evil.example/x", "https://x.api.kie.ai/x", "https://v3.fal.media.evil.example/x", "http://api.kie.ai/x",
   "https://api.kie.ai:8443/x", "https://user:pw@api.kie.ai/x", "not a url", "https://localhost/x", "https://127.0.0.1/x", "https://169.254.169.254/latest/meta-data",
   "https://storage.googleapis.com/x",
  ]) {
   const { egress, calls } = guarded();
   await expect(egress.fetch(url)).rejects.toBeInstanceOf(EgressRefused);
   expect({ url, calls: calls.length, refused: egress.refused() }).toEqual({ url, calls: 0, refused: 1 });
  }
 });

 test("fal's own API host answers only the two billing reads, by GET", async () => {
  const { egress, calls } = guarded();
  await egress.fetch("https://api.fal.ai/v1/models/billing-events?request_id=r1", { method: "GET" });
  await egress.fetch("https://api.fal.ai/v1/models/pricing?endpoint_id=e");
  expect(calls).toHaveLength(2);
  for (const [url, method] of [
   ["https://api.fal.ai/v1/models/billing-events", "POST"], ["https://api.fal.ai/v1/keys", "GET"], ["https://api.fal.ai/v1/models/pricing/x", "GET"], ["https://api.fal.ai/", "DELETE"],
  ] as const) {
   await expect(egress.fetch(url, { method })).rejects.toBeInstanceOf(EgressRefused);
  }
  expect(calls).toHaveLength(2);
  expect(egress.refused()).toBe(4);
 });

 test("a guard built with no authorization is closed: any request that is not a read and not a listed free wire is refused before the network, and a read still passes", async () => {
  const { egress, calls } = guarded();
  const sends = [
   ["https://api.kie.ai/api/v1/jobs/createTask", "POST"], ["https://api.elevenlabs.io/v1/text-to-speech/v", "POST"], ["https://api.elevenlabs.io/v1/history/x", "DELETE"],
   ["https://api.kie.ai/api/v1/jobs/createTask", "PUT"], ["https://api.kie.ai/api/v1/jobs/recordInfo", "HEAD"], ["https://api.atlascloud.ai/api/v1/model/generateImage", "POST"],
   ["https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent", "POST"],
  ] as const;
  for (const [url, method] of sends) await expect(egress.fetch(url, { method, body: "{}" })).rejects.toBeInstanceOf(PaidSendRefused);
  expect(calls).toHaveLength(0);
  expect(egress.refused()).toBe(sends.length);
  expect(egress.refusals).toHaveLength(sends.length);
  expect(egress.refusals[0]).toBe("api.kie.ai/api/v1/jobs/createTask: no authorization is wired, so a request that can cost money is not sent");
  await egress.fetch("https://api.kie.ai/api/v1/jobs/recordInfo?taskId=1");
  await egress.fetch("https://v3.fal.media/files/out.png");
  expect(calls).toHaveLength(2);
 });

 test("sends the listed free wires with nothing armed, and none of their lookalikes: another path, method, vendor or file route can cost money", async () => {
  const free = [
   ["https://api.atlascloud.ai/api/v1/model/calculate", "POST", "atlas price quote"], ["https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:countTokens", "POST", "gemini token count"],
   ["https://generativelanguage.googleapis.com/upload/v1beta/files", "POST", "gemini file upload"], ["https://generativelanguage.googleapis.com/upload/v1beta/files/fake-1?upload_id=u", "POST", "gemini file upload"],
   ["https://generativelanguage.googleapis.com/v1beta/files/fake-1", "DELETE", "gemini file delete"],
  ] as const;
  const { egress, calls } = guarded();
  for (const [url, method, kind] of free) {
   const target = new URL(url);
   expect({ url, kind: paidFreeWire({ method, host: target.hostname, path: target.pathname, body: null }) }).toEqual({ url, kind });
   await egress.fetch(url, { method, body: "{}" });
  }
  expect(calls).toHaveLength(free.length);
  expect(egress.refused()).toBe(0);
  const lookalikes = [
   ["https://api.atlascloud.ai/api/v1/model/generateImage", "POST"], ["https://api.atlascloud.ai/api/v1/model/calculate", "DELETE"], ["https://api.atlascloud.ai/api/v1/model/calculate/x", "POST"],
   ["https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent", "POST"], ["https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:countTokens", "DELETE"],
   ["https://generativelanguage.googleapis.com/v1beta/files/fake-1", "POST"], ["https://generativelanguage.googleapis.com/v1beta/files/a/b", "DELETE"], ["https://generativelanguage.googleapis.com/upload/v1beta/files/a/b", "POST"],
   ["https://api.kie.ai/api/v1/model/calculate", "POST"], ["https://api.elevenlabs.io/v1beta/models/x:countTokens", "POST"], ["https://api.elevenlabs.io/upload/v1beta/files", "POST"],
  ] as const;
  for (const [url, method] of lookalikes) {
   const target = new URL(url);
   expect({ url, method, kind: paidFreeWire({ method, host: target.hostname, path: target.pathname, body: null }) }).toEqual({ url, method, kind: null });
   await expect(egress.fetch(url, { method, body: "{}" })).rejects.toBeInstanceOf(PaidSendRefused);
  }
  expect(calls).toHaveLength(free.length);
 });

 test("sends a request that can cost money only when the authorization covers it: after the send rule, awaited first, and nothing leaves when it refuses or throws", async () => {
  const order: string[] = [];
  const egress = paidEgress(async () => { order.push("network"); return new Response("ok", { status: 200 }); }, hosts, {
   rule: (request) => request.path === "/api/v1/jobs/ruled" ? "the rule refuses it" : null,
   authorize: async (request) => { order.push(`authorize ${request.method} ${request.path}`); await Promise.resolve(); return request.path.endsWith("/no") ? "the authorization refuses it" : null; },
  });
  await egress.fetch("https://api.kie.ai/api/v1/jobs/createTask", { method: "POST", body: "{}" });
  await egress.fetch("https://v3.fal.media/files/out.png");
  await egress.fetch("https://api.atlascloud.ai/api/v1/model/calculate", { method: "POST", body: "{}" });
  await expect(egress.fetch("https://evil.example/x", { method: "POST" })).rejects.toBeInstanceOf(EgressRefused);
  await expect(egress.fetch("https://api.kie.ai/api/v1/jobs/ruled", { method: "POST" })).rejects.toBeInstanceOf(PaidSendRefused);
  await expect(egress.fetch("https://api.kie.ai/api/v1/jobs/no", { method: "POST" })).rejects.toBeInstanceOf(PaidSendRefused);
  await egress.fetch("https://api.elevenlabs.io/v1/history/x", { method: "DELETE" });
  expect(order).toEqual(["authorize POST /api/v1/jobs/createTask", "network", "network", "network", "authorize POST /api/v1/jobs/no", "authorize DELETE /v1/history/x", "network"]);
  expect(egress.refusals).toEqual(["api.kie.ai/api/v1/jobs/ruled: the rule refuses it", "api.kie.ai/api/v1/jobs/no: the authorization refuses it"]);
  expect(egress.refused()).toBe(3);
  const failing = paidEgress(async () => { order.push("leaked"); return new Response("ok"); }, hosts, { authorize: async () => { throw new Error("the settlement summary could not be written"); } });
  await expect(failing.fetch("https://api.kie.ai/api/v1/jobs/createTask", { method: "POST" })).rejects.toThrow("the settlement summary could not be written");
  expect(order).not.toContain("leaked");
  expect(failing.requests).toEqual([]);
 });

 test("a run's world sends a request that can cost money only inside an armed step, and only when the armed authorization covers it: not before one is armed, not when it refuses, and not after it is disarmed", async () => {
  const events: string[] = [];
  const world = await createPaidWorld({ clock: steppedPaidClock(Date.now() + 3_600_000), network: async () => { events.push("network"); return new Response("ok"); }, keys: {} });
  try {
   const post = () => world.egress.fetch("https://api.kie.ai/x", { method: "POST" });
   await expect(post()).rejects.toThrow("no step is armed, so a request that can cost money is not sent");
   world.gate.arm({ step: "fal-still", capMicros: 5_530, authorize: async () => { await Promise.resolve(); events.push("authorize"); return null; } });
   await post();
   await world.egress.fetch("https://api.kie.ai/x");
   world.gate.arm({ step: "fal-still", capMicros: 5_530, authorize: async () => "the armed authorization refuses it" });
   await expect(post()).rejects.toThrow("the armed authorization refuses it");
   world.gate.arm(null);
   await expect(post()).rejects.toBeInstanceOf(PaidSendRefused);
   // A quote is not a send: it needs no armed step.
   await world.egress.fetch("https://api.atlascloud.ai/api/v1/model/calculate", { method: "POST", body: "{}" });
   expect(events).toEqual(["authorize", "network", "network", "network"]);
   expect(world.egress.refusals).toEqual([
    "api.kie.ai/x: no step is armed, so a request that can cost money is not sent",
    "api.kie.ai/x: the armed authorization refuses it",
    "api.kie.ai/x: no step is armed, so a request that can cost money is not sent",
   ]);
  } finally {
   await world.dispose();
  }
 }, 120_000);

 test("the drain runtime steps no action and keeps everything else the work runtime reconciles and settles with", async () => {
  const world = await createPaidWorld({ clock: steppedPaidClock(Date.now() + 3_600_000), network: async () => new Response("ok"), keys: {} });
  try {
   const calls: string[] = [];
   const stepper = (name: string) => async (): Promise<StudioWorkStep> => { calls.push(name); return "finished"; };
   const stepped: StudioWorkRuntime = { ...world.work, stepMedia: stepper("media"), stepGeneration: stepper("generation") };
   const drain = paidDrainRuntime(stepped);
   expect(await drain.stepMedia(world.address, "an-action", Date.now() + 60_000, null)).toBe("nothing");
   expect(await drain.stepGeneration(world.address, "an-action", Date.now() + 60_000, null)).toBe("nothing");
   expect(calls).toEqual([]);
   for (const key of ["db", "clock", "maxClockSkewMs", "workerId", "leaseMs", "releaseKey", "settle", "reconcileUnknown", "afterWork", "productions", "log"] as const) expect({ key, same: drain[key] === stepped[key] }).toEqual({ key, same: true });
   // The world's own drain is that construction over its own work runtime, so it steps nothing where its work runtime steps.
   expect(await world.drain.stepMedia(world.address, "an-action", Date.now() + 60_000, null)).toBe("nothing");
   expect(await world.drain.stepGeneration(world.address, "an-action", Date.now() + 60_000, null)).toBe("nothing");
   expect(world.drain.settle).toBe(world.work.settle);
   expect(world.drain.stepMedia).not.toBe(world.work.stepMedia);
   expect(world.drain.stepGeneration).not.toBe(world.work.stepGeneration);
  } finally {
   await world.dispose();
  }
 }, 120_000);

 test("names the vendor host of a route by the endpoint table, and no host for a route it does not know", () => {
  expect(paidEndpointHost("fal.flux")).toBe("fal.run");
  expect(paidEndpointHost("fal.queue")).toBe("queue.fal.run");
  expect(paidEndpointHost("kie.music")).toBe("api.kie.ai");
  expect(paidEndpointHost("atlas.image")).toBe("api.atlascloud.ai");
  expect(paidEndpointHost("gemini.generateContent")).toBe("generativelanguage.googleapis.com");
  expect(paidEndpointHost("elevenlabs.tts")).toBe("api.elevenlabs.io");
  for (const unknown of ["", "fal", "fal.unheard-of", "FAL.FLUX"]) expect({ unknown, host: paidEndpointHost(unknown) }).toEqual({ unknown, host: null });
  // Every route a sendable step is admitted on has a host, and it is one the guard lets a request go to.
  const allowed = paidApiHosts();
  for (const line of buildPaidQuotePlan().lines) {
   if (line.status !== "send") continue;
   for (const id of [line.endpointId, ...(line.still === null ? [] : [line.still.endpointId])]) expect({ id, allowed: allowed.has(paidEndpointHost(id) ?? "") }).toEqual({ id, allowed: true });
  }
 });

 test("points the process's own fetch at the guard for the run, and puts it back", async () => {
  const original = globalThis.fetch;
  const { egress, calls } = guarded();
  const restore = installGlobalVendorFetch(egress.fetch);
  try {
   expect(globalThis.fetch).not.toBe(original);
   await expect(fetch("https://evil.example/")).rejects.toBeInstanceOf(EgressRefused);
   expect((await fetch("https://api.kie.ai/x")).status).toBe(200);
   expect(calls).toHaveLength(1);
  } finally {
   restore();
  }
  expect(globalThis.fetch).toBe(original);
 });

 /** The process's own fetch, replaced for one test as a test suite's preload replaces it. The function this returns puts back what was there. */
 function replaceProcessFetch(next: typeof fetch): () => void {
  const before = globalThis.fetch;
  globalThis.fetch = next;
  return () => { globalThis.fetch = before; };
 }

 /** What a request through a kept reference came to: "sent" when it resolved, else the name of what refused it. A throw before any promise counts the same. */
 const sentThrough = (reference: typeof fetch, url: string): Promise<string> =>
  Promise.resolve().then(() => reference(url)).then(() => "sent", (error: unknown) => error instanceof Error ? error.name : "thrown");
 /** A stand-in for the platform's fetch that sends nowhere and records what it was asked: what a guard sits on, and what a stale reference must not reach. */
 function recordingFetch(): { readonly platform: typeof fetch; readonly asked: string[] } {
  const asked: string[] = [];
  const platform = Object.assign((async (input: string | URL | Request) => { asked.push(String(input)); return new Response("platform"); }) as unknown as typeof fetch, { preconnect: (): void => { } });
  return { platform, asked };
 }

 test("puts back exactly the fetch it found, a bare function with no preconnect included, as the deterministic suite's preload leaves it", () => {
  const bare = (async () => new Response("the suite's own")) as unknown as typeof fetch;
  expect("preconnect" in bare).toBe(false);
  const put = replaceProcessFetch(bare);
  try {
   const restore = installGlobalVendorFetch(guarded().egress.fetch);
   expect(globalThis.fetch).not.toBe(bare);
   expect(typeof globalThis.fetch.preconnect).toBe("function");
   restore();
   expect(globalThis.fetch).toBe(bare);
  } finally {
   put();
  }
 });

 test("opens no connection of its own: the guard's preconnect takes none from the fetch it replaced, and that fetch's own is left alone", () => {
  const opened: unknown[] = [];
  const previous = Object.assign((async () => new Response("previous")) as unknown as typeof fetch, { preconnect: (...args: unknown[]): void => { opened.push(args); } });
  const put = replaceProcessFetch(previous);
  try {
   const restore = installGlobalVendorFetch(guarded().egress.fetch);
   globalThis.fetch.preconnect("https://api.kie.ai/");
   expect(opened).toEqual([]);
   restore();
   expect(globalThis.fetch).toBe(previous);
   // The recorder works: the fetch that was there records the call it is given.
   globalThis.fetch.preconnect("https://api.kie.ai/");
   expect(opened).toHaveLength(1);
  } finally {
   put();
  }
 });

 test("a reference kept past a guard's put-back rejects as expired, while another run's guard is in force and after both are put back, and sends nothing", async () => {
  const { platform, asked } = recordingFetch();
  const put = replaceProcessFetch(platform);
  try {
   const first = guarded();
   const restoreFirst = installGlobalVendorFetch(first.egress.fetch);
   const kept = globalThis.fetch;
   restoreFirst();
   expect(globalThis.fetch).toBe(platform);
   const second = guarded();
   const restoreSecond = installGlobalVendorFetch(second.egress.fetch);
   try {
    // The kept reference is neither the process's fetch nor the second run's guard, and it must not reach the platform's fetch beneath that one: the request would pass no authorization.
    expect(kept).not.toBe(globalThis.fetch);
    expect(await sentThrough(kept, "https://evil.invalid/")).toBe("PaidFetchGuardExpired");
    expect(await sentThrough(kept, "https://api.kie.ai/x")).toBe("PaidFetchGuardExpired");
    expect(asked).toEqual([]);
    expect(first.calls).toEqual([]);
    expect(second.calls).toEqual([]);
    expect(second.egress.requests).toEqual([]);
    expect(second.egress.refused()).toBe(0);
    // The second run's own guard is the one in force, and it sends.
    expect((await fetch("https://api.kie.ai/x")).status).toBe(200);
    expect(second.calls).toHaveLength(1);
   } finally {
    restoreSecond();
   }
   expect(globalThis.fetch).toBe(platform);
   expect(await sentThrough(kept, "https://evil.invalid/")).toBe("PaidFetchGuardExpired");
   expect(await sentThrough(kept, "https://api.kie.ai/x")).toBe("PaidFetchGuardExpired");
   expect(asked).toEqual([]);
   expect(first.calls).toEqual([]);
   expect(second.calls).toHaveLength(1);
  } finally {
   put();
  }
 });

 test("the error an expired guard answers with is named, so a caller can tell it from a refusal by the host rules or the send rule", async () => {
  const { platform } = recordingFetch();
  const put = replaceProcessFetch(platform);
  try {
   const restore = installGlobalVendorFetch(guarded().egress.fetch);
   const kept = globalThis.fetch;
   restore();
   const error = await kept("https://api.kie.ai/x").then(() => null, (thrown: unknown) => thrown);
   expect(error).toBeInstanceOf(PaidFetchGuardExpired);
   expect(error).not.toBeInstanceOf(EgressRefused);
   expect(error).not.toBeInstanceOf(PaidSendRefused);
   expect((error as Error).name).toBe("PaidFetchGuardExpired");
   expect((error as Error).message).toMatch(/^paid fetch guard expired: /);
  } finally {
   put();
  }
 });

 test("nested guards put back in the order they went in each put back the fetch they found, and each kept reference rejects once its guard is put back", async () => {
  const { platform, asked } = recordingFetch();
  const put = replaceProcessFetch(platform);
  const outer = guarded();
  const inner = guarded();
  const restoreOuter = installGlobalVendorFetch(outer.egress.fetch);
  const outerGuard = globalThis.fetch;
  const restoreInner = installGlobalVendorFetch(inner.egress.fetch);
  const innerGuard = globalThis.fetch;
  try {
   expect(innerGuard).not.toBe(outerGuard);
   restoreInner();
   // The outer run's own guard, exactly, is the process's fetch again: still in force, and sending.
   expect(globalThis.fetch).toBe(outerGuard);
   expect(await sentThrough(innerGuard, "https://api.kie.ai/x")).toBe("PaidFetchGuardExpired");
   expect((await fetch("https://api.kie.ai/x")).status).toBe(200);
   expect(outer.calls).toHaveLength(1);
   restoreOuter();
   expect(globalThis.fetch).toBe(platform);
   expect(await sentThrough(outerGuard, "https://api.kie.ai/x")).toBe("PaidFetchGuardExpired");
   expect(await sentThrough(innerGuard, "https://api.kie.ai/x")).toBe("PaidFetchGuardExpired");
   expect(asked).toEqual([]);
   expect(inner.calls).toEqual([]);
   expect(outer.calls).toHaveLength(1);
  } finally {
   restoreInner();
   restoreOuter();
   put();
  }
 });

 test("guards put back out of order leave the newer one in force until it is put back, then put back the fetch found beneath both, never an expired guard", async () => {
  const { platform, asked } = recordingFetch();
  const put = replaceProcessFetch(platform);
  const older = guarded();
  const newer = guarded();
  const restoreOlder = installGlobalVendorFetch(older.egress.fetch);
  const olderGuard = globalThis.fetch;
  const restoreNewer = installGlobalVendorFetch(newer.egress.fetch);
  const newerGuard = globalThis.fetch;
  try {
   restoreOlder();
   // The older run ended first. The newer run's guard is still the process's fetch and still sends; the older one's reference does not.
   expect(globalThis.fetch).toBe(newerGuard);
   expect((await fetch("https://api.kie.ai/x")).status).toBe(200);
   expect(newer.calls).toHaveLength(1);
   expect(await sentThrough(olderGuard, "https://api.kie.ai/x")).toBe("PaidFetchGuardExpired");
   restoreNewer();
   // What the older guard found, not the older guard.
   expect(globalThis.fetch).toBe(platform);
   expect(await sentThrough(olderGuard, "https://api.kie.ai/x")).toBe("PaidFetchGuardExpired");
   expect(await sentThrough(newerGuard, "https://api.kie.ai/x")).toBe("PaidFetchGuardExpired");
   expect(asked).toEqual([]);
   expect(older.calls).toEqual([]);
   expect(newer.calls).toHaveLength(1);
  } finally {
   restoreNewer();
   restoreOlder();
   put();
  }
 });

 test("putting it back twice puts it back once: the second does not undo a fetch someone has put there since", () => {
  const first = (async () => new Response("first")) as unknown as typeof fetch;
  const later = (async () => new Response("later")) as unknown as typeof fetch;
  const put = replaceProcessFetch(first);
  try {
   const restore = installGlobalVendorFetch(guarded().egress.fetch);
   restore();
   expect(globalThis.fetch).toBe(first);
   globalThis.fetch = later;
   restore();
   expect(globalThis.fetch).toBe(later);
  } finally {
   put();
  }
 });

 test("a world that cannot be built puts the process's own fetch back before it throws", async () => {
  const original = globalThis.fetch;
  let guardedWhenItFailed = false;
  // The world reads its log once the guard is in place and the rest of it is being built, so a log that throws is a world that fails there.
  const options = {
   clock: steppedPaidClock(Date.now() + 3_600_000), network: async () => new Response("ok"), keys: {},
   get log(): (line: string) => void { guardedWhenItFailed = globalThis.fetch !== original; throw new Error("the world could not be built"); },
  };
  try {
   await expect(createPaidWorld(options)).rejects.toThrow("the world could not be built");
   expect(guardedWhenItFailed).toBe(true);
   expect(globalThis.fetch).toBe(original);
  } finally {
   globalThis.fetch = original;
  }
 }, 120_000);

 test("a run's world points the process's own fetch at its guard until it is disposed", async () => {
  const original = globalThis.fetch;
  let reached = 0;
  const world = await createPaidWorld({ clock: steppedPaidClock(Date.now() + 3_600_000), network: async () => { reached++; return new Response("ok"); }, keys: {} });
  try {
   expect(globalThis.fetch).not.toBe(original);
   // An unresolvable name, so that a world that left the process's fetch alone would reach no real host.
   await expect(fetch("https://evil.invalid/")).rejects.toBeInstanceOf(EgressRefused);
   expect(reached).toBe(0);
   expect((await fetch("https://api.kie.ai/x")).status).toBe(200);
   expect(reached).toBe(1);
  } finally {
   await world.dispose();
  }
  expect(globalThis.fetch).toBe(original);
 }, 120_000);

 test("a fetch kept from one run's world rejects as expired in the next run's world and after it: it reaches neither the network nor that world", async () => {
  const original = globalThis.fetch;
  const reached = { first: 0, second: 0 };
  const first = await createPaidWorld({ clock: steppedPaidClock(Date.now() + 3_600_000), network: async () => { reached.first++; return new Response("ok"); }, keys: {} });
  const kept = globalThis.fetch;
  await first.dispose();
  expect(globalThis.fetch).toBe(original);
  const second = await createPaidWorld({ clock: steppedPaidClock(Date.now() + 3_600_000), network: async () => { reached.second++; return new Response("ok"); }, keys: {} });
  try {
   expect(kept).not.toBe(globalThis.fetch);
   // An unresolvable name, so that a stale reference that sent would reach no real host. It is refused as expired, before any guard or network.
   expect(await sentThrough(kept, "https://evil.invalid/")).toBe("PaidFetchGuardExpired");
   expect(reached).toEqual({ first: 0, second: 0 });
   expect(first.egress.requests).toEqual([]);
   expect(second.egress.requests).toEqual([]);
   expect((await fetch("https://api.kie.ai/x")).status).toBe(200);
   expect(reached).toEqual({ first: 0, second: 1 });
  } finally {
   await second.dispose();
  }
  expect(globalThis.fetch).toBe(original);
  expect(await sentThrough(kept, "https://evil.invalid/")).toBe("PaidFetchGuardExpired");
  expect(reached).toEqual({ first: 0, second: 1 });
 }, 120_000);

 test("the allowed hosts are the sendable routes' endpoint hosts and the sourced result hosts, and nothing for Oxen.ai", () => {
  const api = paidApiHosts();
  for (const host of ["fal.run", "queue.fal.run", "api.fal.ai", "api.kie.ai", "api.atlascloud.ai", "api.elevenlabs.io", "api.openai.com", "generativelanguage.googleapis.com"]) expect(api.has(host)).toBe(true);
  expect(api.has("hub.oxen.ai")).toBe(false);
  // The only hosts a result may come from, or be fed to a later route from, are the ones the sourced policies name: no host is added here.
  const policies: Readonly<Record<string, { readonly hosts: readonly string[] }>> = fetchPolicies.policies;
  expect(paidResultHosts()).toEqual([...new Set(Object.values(policies).flatMap((policy) => policy.hosts))].sort());
  expect(paidResultHosts()).toContain("v3.fal.media");
 });
});

describe("the provider I/O", () => {
 const clock = steppedPaidClock(1_000);
 const live = (): void => { };
 const content: ArtifactStore = { async put() { throw new Error("not used"); }, async get() { return null; }, async verify() { return false; } };
 function ioOver(base: VendorFetch) {
  const egress = paidEgress(base, { api: new Set(), result: paidResultHosts() });
  const results = new Map<string, PaidResultRecord>();
  return { io: paidProviderIo({ content, egress, results, clock }), results, egress };
 }
 const png = (body: Uint8Array = new Uint8Array([1, 2, 3]), headers: Record<string, string> = {}): Response => new Response(new Uint8Array(body), { status: 200, headers: { "content-type": "image/png", ...headers } });

 test("fetches a result only from a host its route's policy names, and remembers where it came from so a later route can be fed it", async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const { io, results } = ioOver(async () => png(bytes));
  const got = await io.fetch("studio.fal", "https://v3.fal.media/files/a.png", ["image/png"], live);
  expect([...got.bytes]).toEqual([1, 2, 3]);
  expect(got.mediaType).toBe("image/png");
  // The digest of the bytes just fetched, in the branded form the store's own records carry.
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;
  expect(results.get(digest)).toEqual({ url: "https://v3.fal.media/files/a.png", host: "v3.fal.media", mediaType: "image/png", bytes: 3 });
  expect(await io.sign({ digest, bytes: 3, mediaType: "image/png" }, 600_000, live)).toEqual({ url: "https://v3.fal.media/files/a.png", expiresAtMs: 1_000 + 600_000 });
 });

 test("signs nothing it did not fetch from a vendor: this run uploads nothing", async () => {
  const { io } = ioOver(async () => png());
  const unfetched = `sha256:${"1".repeat(64)}` as ArtifactDigest;
  await expect(io.sign({ digest: unfetched, bytes: 1, mediaType: "image/png" }, 600_000, live)).rejects.toThrow(PaidRoutesRefused);
 });

 test("refuses a result from a host the policy does not name, over http, from no policy, of another type, with a bad status, empty or declared too large, with no request made for the first three", async () => {
  const refusals: readonly (readonly [string, string, string, readonly string[], Response | null])[] = [
   ["a host the policy does not name", "studio.fal", "https://evil.example/a.png", ["image/png"], null],
   ["http", "studio.fal", "http://v3.fal.media/a.png", ["image/png"], null],
   ["no such policy", "studio.nope", "https://v3.fal.media/a.png", ["image/png"], null],
   ["a response of another type", "studio.fal", "https://v3.fal.media/a.png", ["image/png"], new Response("<html>", { status: 200, headers: { "content-type": "text/html" } })],
   ["a type the caller did not allow", "studio.fal", "https://v3.fal.media/a.png", ["image/jpeg"], png()],
   ["a bad status", "studio.fal", "https://v3.fal.media/a.png", ["image/png"], new Response("no", { status: 404, headers: { "content-type": "image/png" } })],
   ["an empty body", "studio.fal", "https://v3.fal.media/a.png", ["image/png"], png(new Uint8Array(0))],
   ["a result declared above the policy's size", "studio.fal", "https://v3.fal.media/a.png", ["image/png"], png(new Uint8Array(1), { "content-length": "536870913" })],
  ];
  for (const [name, policy, url, types, response] of refusals) {
   let requests = 0;
   const { io, results } = ioOver(async () => { requests++; return response ?? png(); });
   await expect(io.fetch(policy, url, types, live)).rejects.toThrow(PaidRoutesRefused);
   expect({ name, remembered: results.size }).toEqual({ name, remembered: 0 });
   if (response === null) expect({ name, requests }).toEqual({ name, requests: 0 });
  }
 });

 test("stops when the lease is no longer active, before and after the download", async () => {
  const { io } = ioOver(async () => png());
  await expect(io.fetch("studio.fal", "https://v3.fal.media/a.png", ["image/png"], () => { throw new Error("lease expired"); })).rejects.toThrow("lease expired");
  let calls = 0;
  await expect(io.fetch("studio.fal", "https://v3.fal.media/a.png", ["image/png"], () => { if (++calls === 2) throw new Error("lease expired after"); })).rejects.toThrow("lease expired after");
 });
});

describe("the entry", () => {
 const CI = { CI: "true", GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main", GITHUB_SHA: SHA };
 const directories: string[] = [];
 let dir: string;
 beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "paid-entry-")); directories.push(dir); });
 afterAll(() => { for (const made of directories) rmSync(made, { recursive: true, force: true }); });

 function io() {
  const lines: string[] = [];
  let network = 0;
  return { lines, reached: () => network, io: { out: (line: string) => { lines.push(line); }, network: async (): Promise<Response> => { network++; throw new Error("the network was reached"); } } };
 }
 const reviewed = (name: string, sha: string = SHA, plan: PaidQuotePlan = buildPaidQuotePlan()): string => {
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify(paidDryRunArtifact(sha, plan)));
  return file;
 };

 test("a dry run is offline: it prints the plan, writes its artifact for the revision, reads no key and makes no request", async () => {
  const probe = io();
  const code = await paidRoutesMain({ PAID_MODE: "dry-run", GITHUB_SHA: SHA, PAID_OUT: dir, STUDIO_PROOF_FAL_KEY: "must-not-be-read" }, probe.io);
  expect(code).toBe(0);
  expect(probe.lines[0]).toMatch(/^STUDIO PAID ROUTES PLAN 21 routes: /);
  expect(probe.lines.at(-1)).toBe(`STUDIO PAID ROUTES DRY RUN wrote dry-run.json for ${SHA}; no key was read and no request was made`);
  expect(verifyPaidDryRun(JSON.parse(readFileSync(join(dir, "dry-run.json"), "utf8")) as unknown, { headSha: SHA, plan: buildPaidQuotePlan() }).headSha).toBe(SHA);
  expect(probe.reached()).toBe(0);
  expect(probe.lines.join("\n")).not.toContain("must-not-be-read");
  expect(readFileSync(join(dir, "dry-run.json"), "utf8")).not.toContain("must-not-be-read");
 });

 test("a dry run that names no revision writes no artifact and says so", async () => {
  const probe = io();
  expect(await paidRoutesMain({ PAID_MODE: "dry-run", PAID_OUT: dir }, probe.io)).toBe(0);
  expect(existsSync(join(dir, "dry-run.json"))).toBe(false);
  expect(probe.lines.at(-1)).toContain("named no revision, so no artifact was written");
 });

 test("a mode that is not dry-run or run is refused", async () => {
  for (const env of [{}, { PAID_MODE: "" }, { PAID_MODE: "RUN" }, { PAID_MODE: "apply" }]) await expect(paidRoutesMain({ ...env, PAID_OUT: dir }, io().io)).rejects.toThrow("PAID_MODE must be dry-run, admit or run");
 });

 test("a run is refused before any request unless it is the protected dispatch, at a revision, with a reviewed dry run of this plan and A1's facts", async () => {
  const facts = { A1_RESERVATION_ID: "paid-routes-1-1", A1_CAP_MICROS: "15000000", A1_REMAINING_MICROS: "100000000" };
  const ok = { ...CI, PAID_MODE: "run", PAID_OUT: dir, PAID_DRY_RUN_FILE: reviewed("reviewed.json"), ...facts };
  const other = join(dir, "doctored.json");
  const doctored = { ...paidDryRunArtifact(SHA, buildPaidQuotePlan()), planDigest: `sha256:${"0".repeat(64)}` };
  writeFileSync(other, JSON.stringify(doctored));
  const notJson = join(dir, "not-json.json");
  writeFileSync(notJson, "{");
  const cases: readonly (readonly [string, Record<string, string | undefined>, RegExp | null])[] = [
   ["outside CI", { ...ok, CI: undefined }, /only in the protected/],
   ["a push", { ...ok, GITHUB_EVENT_NAME: "push" }, /only in the protected/],
   ["another branch", { ...ok, GITHUB_REF: "refs/heads/feature" }, /only in the protected/],
   ["no revision", { ...ok, GITHUB_SHA: "" }, /40-character revision/],
   ["no reviewed dry run named", { ...ok, PAID_DRY_RUN_FILE: undefined }, /needs the reviewed dry run's artifact/],
   ["a reviewed dry run of another revision", { ...ok, PAID_DRY_RUN_FILE: reviewed("other-revision.json", "e".repeat(40)) }, /another revision/],
   ["a reviewed dry run with a doctored digest", { ...ok, PAID_DRY_RUN_FILE: other }, /not the plan this run would make/],
   ["a reviewed dry run that is not there", { ...ok, PAID_DRY_RUN_FILE: join(dir, "missing.json") }, null],
   ["a reviewed dry run that is not JSON", { ...ok, PAID_DRY_RUN_FILE: notJson }, null],
   ["no cap from A1", { ...ok, A1_CAP_MICROS: undefined }, /A1_CAP_MICROS is not set to a whole number/],
   ["a cap that is not a number", { ...ok, A1_CAP_MICROS: "15e6" }, /A1_CAP_MICROS is not set to a whole number/],
   ["no room reading from A1", { ...ok, A1_REMAINING_MICROS: undefined }, /A1_REMAINING_MICROS is not set to a whole number/],
  ];
  for (const [name, env, message] of cases) {
   const probe = io();
   const outcome = await paidRoutesMain(env, probe.io).then(() => "ran", (error: unknown) => error);
   expect({ name, ran: outcome === "ran" }).toEqual({ name, ran: false });
   if (message !== null) expect({ name, matched: outcome instanceof Error && message.test(outcome.message) }).toEqual({ name, matched: true });
   expect({ name, reached: probe.reached(), outputs: existsSync(join(dir, "outputs")), settlement: existsSync(join(dir, "a1-settlement.json")) }).toEqual({ name, reached: 0, outputs: false, settlement: false });
  }
 });

 test("a run that A1 did not leave room for is refused by the run itself, after the keys are scrubbed and before anything is sent or written", async () => {
  const original = globalThis.fetch;
  process.env["STUDIO_PROOF_FAL_KEY"] = "scrub-me";
  try {
   const probe = io();
   const env = { ...CI, PAID_MODE: "run", PAID_OUT: dir, PAID_DRY_RUN_FILE: reviewed("reviewed.json"), A1_RESERVATION_ID: "paid-routes-1-1", A1_CAP_MICROS: "15000000", A1_REMAINING_MICROS: "14999999", STUDIO_PROOF_FAL_KEY: "scrub-me" };
   await expect(paidRoutesMain(env, probe.io)).rejects.toThrow(/A1 had \$14\.99.* left, which is less than the run's cap of \$15\.00/);
   expect(probe.reached()).toBe(0);
   expect(process.env["STUDIO_PROOF_FAL_KEY"]).toBeUndefined();
   expect(globalThis.fetch).toBe(original);
   expect(existsSync(join(dir, "outputs"))).toBe(false);
   expect(existsSync(join(dir, "a1-settlement.json"))).toBe(false);
  } finally {
   delete process.env["STUDIO_PROOF_FAL_KEY"];
  }
 }, 120_000);

 describe("a whole run on the fakes", () => {
  let restore: () => void = () => { };
  beforeAll(() => { restore = injectPaidFetchPolicies(); });
  afterAll(() => { restore(); });
  afterEach(() => { for (const name of PAID_KEY_ENV_NAMES) delete process.env[name]; });

  test("is released by its own dry run, scrubs the keys, prints no key, and leaves a settlement summary A1 reads strictly, over the evidence it kept", async () => {
   const dryDirectory = mkdtempSync(join(tmpdir(), "paid-dry-"));
   directories.push(dryDirectory);
   await paidRoutesMain({ PAID_MODE: "dry-run", GITHUB_SHA: SHA, PAID_OUT: dryDirectory }, io().io);
   const keys: Record<string, string> = {
    STUDIO_PROOF_FAL_KEY: FAKE_KEYS.fal, STUDIO_PROOF_ATLAS_CLOUD_KEY: FAKE_KEYS.atlasCloud, STUDIO_PROOF_KIE_KEY: FAKE_KEYS.kie,
    STUDIO_PROOF_ELEVENLABS_KEY: FAKE_KEYS.elevenLabs, STUDIO_PROOF_OPENAI_KEY: FAKE_KEYS.openai, STUDIO_PROOF_GEMINI_KEY: FAKE_KEYS.gemini,
   };
   expect(Object.keys(keys).sort()).toEqual([...PAID_KEY_ENV_NAMES].sort());
   Object.assign(process.env, keys);
   const fakes = await createPaidFakes();
   try {
    const lines: string[] = [];
    const env = { ...CI, PAID_MODE: "run", PAID_OUT: dir, PAID_DRY_RUN_FILE: join(dryDirectory, "dry-run.json"), A1_RESERVATION_ID: "paid-routes-4410-1", A1_CAP_MICROS: "15000000", A1_REMAINING_MICROS: "100000000", ...keys };
    const code = await paidRoutesMain(env, { out: (line) => { lines.push(line); }, network: fakes.network, clock: steppedPaidClock(Date.now() + 3_600_000) });
    expect(code).toBe(0);
    for (const name of PAID_KEY_ENV_NAMES) expect(process.env[name]).toBeUndefined();

    expect(lines.filter((line) => line.startsWith("STUDIO PAID ROUTES PROGRESS step "))).toHaveLength(21);
    expect(lines.at(-2)).toMatch(/^STUDIO PAID ROUTES TOTAL settled \$.*, still held \$.*, of the \$15\.00 cap: 15 sent, 5 refused, 1 deferred, 0 stopped$/);

    const settlement = parseA1Settlement(JSON.parse(readFileSync(join(dir, "a1-settlement.json"), "utf8")) as unknown, "paid-routes-4410-1");
    expect(settlement.format).toBe(A1_SETTLEMENT_FORMAT);
    expect(settlement.spentMicros + settlement.heldMicros).toBeLessThanOrEqual(PAID_ROUTE_PLAN_MAX_MICROS);
    const evidenceBytes = readFileSync(join(dir, "paid-route-evidence.json"));
    expect(settlement.evidence).toBe(`sha256:${createHash("sha256").update(evidenceBytes).digest("hex")}`);
    const evidence = JSON.parse(evidenceBytes.toString("utf8")) as { readonly headSha: string; readonly planDigest: string; readonly spentMicros: number; readonly heldMicros: number; readonly refusedRequests: number };
    expect(evidence).toMatchObject({ headSha: SHA, spentMicros: settlement.spentMicros, heldMicros: settlement.heldMicros, refusedRequests: 0 });
    expect(evidence.planDigest).toBe((JSON.parse(readFileSync(join(dryDirectory, "dry-run.json"), "utf8")) as { readonly planDigest: string }).planDigest);

    const outputs = readdirSync(join(dir, "outputs"));
    for (const expected of ["07-kie-shot-take.mp4", "08-atlas-shot-take.mp4", "13-elevenlabs-speech.mp3", "18-kie-music.mp3"]) expect(outputs).toContain(expected);

    const everything = [lines.join("\n"), ...readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => readFileSync(join(entry.parentPath, entry.name)).toString("latin1"))].join("\n");
    for (const key of Object.values(keys)) expect({ key: key.slice(0, 4), printed: everything.includes(key) }).toEqual({ key: key.slice(0, 4), printed: false });
   } finally {
    await fakes.close();
   }
  }, 300_000);

  test("is refused when the dry run it was released by planned another fetch-policy table than the one it would run against", async () => {
   const dryDirectory = mkdtempSync(join(tmpdir(), "paid-dry-"));
   directories.push(dryDirectory);
   restore();
   await paidRoutesMain({ PAID_MODE: "dry-run", GITHUB_SHA: SHA, PAID_OUT: dryDirectory }, io().io);
   restore = injectPaidFetchPolicies();
   const probe = io();
   const env = { ...CI, PAID_MODE: "run", PAID_OUT: dir, PAID_DRY_RUN_FILE: join(dryDirectory, "dry-run.json"), A1_RESERVATION_ID: "paid-routes-1-1", A1_CAP_MICROS: "15000000", A1_REMAINING_MICROS: "100000000" };
   await expect(paidRoutesMain(env, probe.io)).rejects.toThrow(/not the plan this run would make/);
   expect(probe.reached()).toBe(0);
  });
 });
});

describe("when a run is complete", () => {
 const plan = buildPaidQuotePlan();
 const evidenceOf = (step: string): PaidRouteEvidence => ({ step, actionId: `a-${step}`, operationId: `op-${step}`, provider: "p", model: "m", endpointId: "e", quoteSource: "sourced_rate", quoteRef: "r", maximumMicros: 1_000, settledMicros: 100, basis: "provisional", artifact: null });
 const outcomes = (): PaidRouteOutcome[] => plan.lines.map((line): PaidRouteOutcome => line.status === "send" ? { step: line.step, status: "settled", evidence: evidenceOf(line.step) }
  : { step: line.step, status: line.status === "deferred" ? "deferred" : "refused", reason: line.reason ?? "held" });
 const row = (authorizedMicros: number | null, settledMicros: number | null, operationId = "op-1"): PaidRunLedgerEvidence => ({
  operationId, provider: "p", model: "m", endpointId: "e", state: "settled", quoteSource: "sourced_rate", quoteRef: "r", maximumMicros: 1_000, settledMicros, basis: "provisional", authorizedMicros,
 });

 test("when every sendable route was sent, every held one refused, none stopped, and nothing settled above what it was authorized to cost", () => {
  expect(paidRunComplete(plan, outcomes(), [])).toBe(true);
  expect(paidRunComplete(plan, outcomes(), [row(1_302, 1_302), row(1_302, 100), row(1_302, null), row(null, 9_999_999)])).toBe(true);
 });

 test("not when a request settled above its own bound, though it is under the table's ceiling that the plan reviewed", () => {
  const read = plan.lines.find((line) => line.step === "gemini-video-read");
  if (read === undefined) throw new Error("no video read in the plan");
  expect(read.capMicros).toBeGreaterThan(2_000);
  const over = row(1_302, 2_000);
  expect(paidOverruns([row(1_302, 1_302), over])).toEqual([over]);
  expect(paidRunComplete(plan, outcomes(), [over])).toBe(false);
  expect(paidRunComplete(plan, outcomes(), [row(1_302, 1_303)])).toBe(false);
 });

 test("not when a sendable route was not sent, a route was stopped, or a held route was not refused", () => {
  const all = outcomes();
  const sent = all.findIndex((outcome) => "evidence" in outcome);
  expect(paidRunComplete(plan, all.filter((_, index) => index !== sent), [])).toBe(false);
  expect(paidRunComplete(plan, [...all, { step: "gemini-image-read", status: "pending", reason: "waiting" }], [])).toBe(false);
  const refused = all.findIndex((outcome) => outcome.status === "refused");
  expect(paidRunComplete(plan, all.map((outcome, index) => index === refused ? { step: outcome.step, status: "deferred" as const, reason: "x" } : outcome), [])).toBe(false);
 });
});

describe("what these tests leave behind", () => {
 test("the process's own fetch and the fetch-policy table are as this file found them, so no later test in the process sees a run's guard or its result rows", () => {
  expect(globalThis.fetch).toBe(fetchAtStart);
  expect(fetchPolicies).toEqual(policiesAtStart);
 });
});
