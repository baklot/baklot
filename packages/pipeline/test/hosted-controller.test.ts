import { describe, expect, test } from "bun:test";
import { deriveHostedWorkUnit, type HostedControllerSnapshot, type HostedUnitEvent } from "../src/hosted/controller.ts";
import { hostedContentDigest } from "../src/hosted/intent.ts";
import type { WorkflowGraphView } from "../src/hosted/workflow-graph.ts";

const d = (character: string) => `sha256:${character.repeat(64)}`;
const shot = (id: string, ordinal: number) => ({
 id, sceneId: "scene-a", ordinal, narrativePurpose: "Show the scene", prompt: `Prompt ${id}`,
 targetFrames: 48, handleFrames: 4, requiredVisible: [], prohibited: [], canonRefs: [],
 requiredDepartments: [], waivedDepartments: [], permittedSubstitutions: [], narrationCueId: null,
 generator: { provider: "fal-video", model: "kling", negativePrompt: null, referenceImages: [d("a"), d("b")], seed: null, settings: {} },
 performance: { source: { kind: "generated" }, characters: { kind: "none" }, audio: { mode: "none" } },
});
function fixture(): HostedControllerSnapshot {
 const plan = { schemaVersion: 2, title: "Film", brief: "A film", canonVersion: "c1", rubricVersion: "r1", rubricPack: "film", fps: 24, durationEnvelope: { minFrames: 90, maxFrames: 100 }, resolution: { width: 1920, height: 1080 }, aspectRatio: "16:9", cast: [], narration: [], shots: [shot("one", 0), shot("two", 1)], readout: { path: "readout.md", digest: d("c"), form: "shot_readout", speakers: [], presence: [], shots: [{ shotId: "one", anchor: "a", blocks: [0, 0] }, { shotId: "two", anchor: "b", blocks: [0, 0] }], external: [] } };
 const stations = ([
  ["intent", ["plan", "board", "greenlight", "animatic", "screening"]],
  ["produce", ["technical", "review", "assembly"]],
  ["deliver", ["package"]],
 ] as const).map(([id, gates]) => ({ id, label: id, lockedArtifact: "manifest", status: "pending" as const, missingGates: [], units: [{ id: "unit", status: "pending" as const, reason: "pending", gates: gates.map((gate) => ({ id: gate, status: "pending" as const, reason: "pending" })) }] }));
 return { production: { id: "film-1", revision: 7, status: "active" }, accountId: "owner@example.com", planDigest: hostedContentDigest(plan), plan, graph: { productionId: "film-1", runId: "separate-run", pipelineId: "film", status: "pending", stations } as WorkflowGraphView, events: [], humanReviews: {}, sound: { music: { prompt: "instrumental" }, effects: [{ shotId: "one", offsetFrames: 3, sound: "door" }], ambientBeds: [] }, implementationDigest: d("d"), controlDigest: d("e"), policy: { version: "p1", digest: d("1"), rubricDigest: d("2"), configDigest: d("3"), implementationDigest: d("d"), approvers: ["owner@example.com"], screeners: ["screener@example.com"], minimumScreeners: 1, independentScreeners: true, reviewMode: "connected-agent" } };
}
function markGate(snapshot: HostedControllerSnapshot, gate: string, artifactDigest: string, inputDigest: string): void {
 const binding = { artifactDigest, inputDigest, rubricDigest: snapshot.policy!.rubricDigest, configDigest: snapshot.policy!.configDigest, controlDigest: snapshot.controlDigest, implementationDigest: snapshot.implementationDigest };
 for (const station of snapshot.graph.stations) {
  for (const unit of station.units) for (const view of unit.gates) if (view.id === gate) Object.assign(view, { status: "passed", binding });
  if (station.units.every((unit) => unit.gates.every((view) => view.status === "passed"))) Object.assign(station, { status: "passed" });
 }
}
function progress(snapshot: HostedControllerSnapshot, allowReviews = true): string[] {
 const types: string[] = [];
 for (let i = 0; i < 50; i++) {
  const next = deriveHostedWorkUnit(snapshot);
  if (next.kind !== "action") break;
  expect(next.action.paid).toBe(false);
  types.push(next.payload.unit.type);
  if (next.payload.unit.type === "review") {
   if (!allowReviews) break;
   snapshot.humanReviews[next.payload.unit.gate] = next.humanReview!;
   markGate(snapshot, next.payload.unit.gate, next.humanReview!.artifactDigest, next.humanReview!.inputDigest);
  }
  if (next.payload.unit.type === "gate") {
   const inputs = next.payload.unit.inputs;
   const artifact = inputs !== null && typeof inputs === "object" && !Array.isArray(inputs) && typeof inputs.artifactDigest === "string" ? inputs.artifactDigest : hostedContentDigest(inputs);
   markGate(snapshot, next.payload.unit.gate, artifact, hostedContentDigest(inputs));
  }
  (snapshot.events as HostedUnitEvent[]).push({ logicalStepId: next.payload.logicalStepId, inputDigest: next.payload.inputDigest, status: "succeeded", outputDigest: d("f"), ...(next.payload.unit.type === "animatic" ? { timelineDigest: d("4"), animaticEvidenceDigest: d("7") } : {}), ...(next.payload.unit.type === "assembly" ? { assemblyEvidenceDigest: d("8") } : {}), ...(next.payload.unit.type === "delivery-package" ? { packageDigest: d("5") } : {}), ...(next.payload.unit.type === "board-assembly" ? { boardIndexDigest: d("6") } : {}) });
 }
 return types;
}

describe("hosted work controller", () => {
 test("derives bounded ordered work and retains native human review", () => {
  const snapshot = fixture();
  const beforeReview = progress(snapshot, false);
  expect(beforeReview).toEqual(["gate", "board-study", "board-study", "board-assembly", "gate", "review"]);
  const next = deriveHostedWorkUnit(snapshot);
  expect(next.kind).toBe("action");
  if (next.kind !== "action") throw new Error("expected review");
  expect(next.humanReview?.stageId).toBe("board");
  expect(next.nextStatus).toBe("awaiting_review");
  const rest = progress(snapshot);
  expect(rest).toContain("shot-generation");
  expect(rest).toContain("shot-inspection");
  expect(rest).toContain("assembly");
  expect(rest).toContain("delivery-package");
  expect(deriveHostedWorkUnit(snapshot).kind).toBe("completed");
 });
 test("new admissions schedule measurement and assessment before signed gates", () => {
  const snapshot = fixture();
  snapshot.semanticReviewContract = "media-assessment-v1";
  const kinds = progress(snapshot);
  const firstMeasurement = kinds.indexOf("shot-measurement");
  expect(firstMeasurement).toBeGreaterThan(kinds.indexOf("shot-generation"));
  expect(kinds.indexOf("shot-inspection")).toBeGreaterThan(firstMeasurement);
  expect(kinds.indexOf("produce-assessment")).toBeGreaterThan(kinds.lastIndexOf("shot-inspection"));
 });
 test("missing evidence, terminal cancellation and changing unrelated revision", () => {
  const snapshot = fixture();
  const first = deriveHostedWorkUnit(snapshot);
  snapshot.production.revision++;
  const same = deriveHostedWorkUnit(snapshot);
  expect(first.kind === "action" && same.kind === "action" && first.action.id === same.action.id).toBe(true);
  snapshot.production.status = "cancelled";
  expect(deriveHostedWorkUnit(snapshot).kind).toBe("cancelled");
 });
 test("holds missing required gates and waits for an already running unit", () => {
  const snapshot = fixture();
  const first = deriveHostedWorkUnit(snapshot);
  if (first.kind !== "action") throw new Error("expected plan gate");
  (snapshot.events as HostedUnitEvent[]).push({ logicalStepId: first.payload.logicalStepId, inputDigest: first.payload.inputDigest, status: "running" });
  expect(deriveHostedWorkUnit(snapshot).kind).toBe("waiting");
  const intent = snapshot.graph.stations[0];
  if (!intent) throw new Error("missing intent station");
  Object.assign(intent, { missingGates: ["board"] });
  expect(deriveHostedWorkUnit(snapshot).kind).toBe("held");
 });
 test("produces an explicit source ingestion unit for a retained capture", () => {
  const snapshot = fixture();
  const plan = snapshot.plan as { shots: { performance: { source: unknown } }[] };
  plan.shots[0]!.performance.source = { kind: "ui_capture", artifactDigest: d("5"), captureReceiptDigest: d("6") };
  snapshot.planDigest = hostedContentDigest(snapshot.plan);
  const types = progress(snapshot);
  expect(types).toContain("source-ingest");
  expect(types.filter((type) => type === "shot-generation")).toHaveLength(1);
 });
 test("shot inputs preserve generator references and consume the repair budget across edits", () => {
  const snapshot = fixture();
  progress(snapshot);
  const existing = snapshot.events.filter((event) => event.logicalStepId.includes("/generation/"));
  expect(existing.length).toBe(2);
  const plan = snapshot.plan as { shots: { prompt: string }[] };
  plan.shots[0]!.prompt = "Revised prompt";
  snapshot.planDigest = hostedContentDigest(snapshot.plan);
  // Fresh board and review evidence are deliberately required before production resumes.
  let next = deriveHostedWorkUnit(snapshot);
  expect(next.kind).toBe("action");
  if (next.kind !== "action" || next.payload.unit.type !== "gate") throw new Error("expected new plan gate");
  markGate(snapshot, "plan", hostedContentDigest(next.payload.unit.inputs), hostedContentDigest(next.payload.unit.inputs));
  next = deriveHostedWorkUnit(snapshot);
  expect(next.kind).toBe("action");
  if (next.kind !== "action") throw new Error("expected action");
  expect(next.payload.unit.type).toBe("board-study");
  if (next.payload.unit.type === "board-study") expect(next.payload.unit.shot.generator.referenceImages).toEqual([d("a"), d("b")]);
  progress(snapshot);
  expect(snapshot.events.filter((event) => event.logicalStepId.endsWith("/generation/1")).length).toBe(1);
  expect(snapshot.events.filter((event) => event.logicalStepId.includes("/generation/")).length).toBe(3);
  plan.shots[0]!.prompt = "Third prompt";
  snapshot.planDigest = hostedContentDigest(snapshot.plan);
  progress(snapshot);
  const exhausted = deriveHostedWorkUnit(snapshot);
  expect(exhausted.kind).toBe("held");
  if (exhausted.kind === "held") expect(exhausted.reason).toContain("Repair budget exhausted");
 });
 test("derives source acquisition from immutable declaration before the plan gate", () => {
  const snapshot = fixture();
  const evidence = { schemaVersion: 1 as const, planDigest: snapshot.planDigest, readoutDigest: d("c"), inventoryDigest: d("9"), sources: [{ id: "source-a", url: "https://example.com/a" }, { id: "source-b", url: "https://example.com/b" }], coverage: [{ unitId: "readout", start: 0, end: 1, classification: "creative" as const, reason: "fixture" }], claims: [], episode: { kind: "standalone" as const } };
  snapshot.planEvidence = evidence; snapshot.planEvidenceDigest = hostedContentDigest(evidence); snapshot.episodeScope = { kind: "standalone" };
  const first = deriveHostedWorkUnit(snapshot);
  if (first.kind !== "action" || first.payload.unit.type !== "source-acquisition") throw new Error("expected first source");
  expect(first.payload.unit.source.id).toBe("source-a");
  (snapshot.events as HostedUnitEvent[]).push({ logicalStepId: first.payload.logicalStepId, inputDigest: first.payload.inputDigest, status: "succeeded", outputDigest: d("a"), sourceCapture: { sourceId: "source-a", receiptDigest: d("a"), textDigest: d("d"), requestDigest: first.payload.unit.requestDigest } });
  const second = deriveHostedWorkUnit(snapshot);
  if (second.kind !== "action" || second.payload.unit.type !== "source-acquisition") throw new Error("expected second source");
  expect(second.payload.unit.source.id).toBe("source-b");
  (snapshot.events as HostedUnitEvent[]).push({ logicalStepId: second.payload.logicalStepId, inputDigest: second.payload.inputDigest, status: "succeeded", outputDigest: d("b"), sourceCapture: { sourceId: "source-b", receiptDigest: d("b"), textDigest: d("e"), requestDigest: second.payload.unit.requestDigest } });
  const assessment = deriveHostedWorkUnit(snapshot);
  if (assessment.kind !== "action" || assessment.payload.unit.type !== "plan-assessment") throw new Error("expected plan assessment");
  expect(assessment.payload.unit.sourceCaptures).toHaveLength(2);
  (snapshot.events as HostedUnitEvent[]).push({ logicalStepId: assessment.payload.logicalStepId, inputDigest: assessment.payload.inputDigest, status: "succeeded", outputDigest: d("f") });
  const gate = deriveHostedWorkUnit(snapshot);
  expect(gate.kind === "action" && gate.payload.unit.type === "gate" && gate.payload.unit.gate === "plan" && typeof gate.payload.unit.inputs === "object" && gate.payload.unit.inputs !== null && !Array.isArray(gate.payload.unit.inputs) && gate.payload.unit.inputs.assessmentDigest === d("f")).toBe(true);
 });
});

test("changing package bytes invalidates the final review input", () => {
 const snapshot = fixture();
 progress(snapshot);
 const previous = snapshot.humanReviews.package;
 if (!previous) throw new Error("fixture did not reach package review");
 const event = snapshot.events.find((item) => item.logicalStepId === "delivery/package");
 if (!event) throw new Error("fixture did not produce package");
 event.packageDigest = d("9");
 const next = deriveHostedWorkUnit(snapshot);
 if (next.kind !== "action" || next.payload.unit.type !== "gate" || next.payload.unit.gate !== "package" || !next.payload.unit.reviewBinding) throw new Error("expected refreshed package instrument");
 expect(next.payload.unit.reviewBinding.inputDigest).not.toBe(previous.inputDigest);
});

test("changing animatic evidence invalidates screening approval", () => {
 const snapshot = fixture();
 progress(snapshot);
 const previous = snapshot.humanReviews.screening;
 if (!previous) throw new Error("fixture did not reach screening review");
 const event = snapshot.events.find((item) => item.logicalStepId === "animatic");
 if (!event) throw new Error("fixture did not produce animatic");
 event.animaticEvidenceDigest = d("9");
 const animatic = deriveHostedWorkUnit(snapshot);
 if (animatic.kind !== "action" || animatic.payload.unit.type !== "gate" || animatic.payload.unit.gate !== "animatic") throw new Error("expected refreshed animatic gate");
 const inputs = animatic.payload.unit.inputs;
 if (!inputs || typeof inputs !== "object" || Array.isArray(inputs) || typeof inputs.artifactDigest !== "string") throw new Error("animatic binding unavailable");
 markGate(snapshot, "animatic", inputs.artifactDigest, hostedContentDigest(inputs));
 const screening = deriveHostedWorkUnit(snapshot);
 if (screening.kind !== "action" || screening.payload.unit.type !== "gate" || screening.payload.unit.gate !== "screening" || !screening.payload.unit.reviewBinding) throw new Error("expected refreshed screening instrument");
 expect(screening.payload.unit.reviewBinding.inputDigest).not.toBe(previous.inputDigest);
});
