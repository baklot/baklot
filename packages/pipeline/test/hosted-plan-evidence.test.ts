import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { hostedContentDigest } from "../src/hosted/intent.ts";
import { derivePlanReviewInventory, finalizeHostedPlanEvidence, hostedPlanEvidenceV1Schema, planSourceRequestDigest, validateHostedPlanEvidence, type HostedPlanEvidenceV1, type PlanCapturedSource } from "../src/hosted/plan-evidence.ts";

const hash = (s: string | Uint8Array) => `sha256:${createHash("sha256").update(s).digest("hex")}`;
const readout = "# Film\n\n## Script\n\n### s1\n\n**NARRATOR**\n\nCafé opens.\n";
const plan = {
 schemaVersion: 2, title: "Film", brief: "A film", canonVersion: "1", rubricVersion: "1", rubricPack: "film", aspectRatio: "16:9", resolution: { width: 1920, height: 1080 }, fps: 24, durationEnvelope: { minFrames: 96, maxFrames: 144 },
 cast: [{ id: "n", role: "narrator", voiceId: "voice" }], narration: [{ id: "cue", kind: "narration", speakerId: "n", text: "Café opens.", placement: { shotId: "s1", offsetFrames: 0 } }],
 shots: [{ id: "s1", sceneId: "scene", ordinal: 0, narrativePurpose: "Establish", prompt: "A room", targetFrames: 120, handleFrames: 0, requiredVisible: ["A storefront"], prohibited: [], canonRefs: [], requiredDepartments: [], waivedDepartments: [], permittedSubstitutions: [], narrationCueId: "cue", generator: { provider: "provider", model: "model", negativePrompt: null, referenceImages: [], seed: null, settings: {} }, performance: { source: { kind: "generated" }, characters: { kind: "none" }, audio: { mode: "none" } }, measures: { medium: "photoreal", renderStyle: "naturalistic", forbidText: false, tracks: [], clauses: [{ clause: "A storefront", kind: "presence", measuredBy: [{ gate: "semantic", department: "scene" }] }] } }],
 readout: { path: "script.md", digest: hash(readout), form: "shot_readout", speakers: [{ cue: "NARRATOR", narratorId: "n" }], presence: [], shots: [{ shotId: "s1", anchor: "s1", blocks: [0, 0] }], external: [] },
};
const policyDigest = hash("policy");
function fixture() {
 const inventory = derivePlanReviewInventory(plan, readout);
 const inventoryDigest = hostedContentDigest(inventory.map(({ id, location, textDigest, byteLength }) => ({ id, location, textDigest, byteLength })));
 const declaration: HostedPlanEvidenceV1 = { schemaVersion: 1, planDigest: hostedContentDigest(plan), readoutDigest: hash(readout), inventoryDigest, sources: [], coverage: inventory.map((u) => ({ unitId: u.id, start: 0, end: u.byteLength, classification: "creative", reason: "fictional staging" })), claims: [], episode: { kind: "standalone" } };
 return { accountId: "owner", productionId: "film", policyDigest, plan, readout, declaration, captures: [] as PlanCapturedSource[], episodeScope: { kind: "standalone" as const } };
}
describe("plan evidence structural preflight", () => {
 test("covers every inventory unit without claiming semantic correctness", () => {
  const input = fixture(); const result = validateHostedPlanEvidence(input);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error("fixture invalid");
  expect(result.inventory.map((u) => u.id)).toEqual(["readout", "narration:cue", "visible:s1:0"]);
 });
 test("does not impose the old nine-source delivery cap at admission", () => {
  const input = fixture();
  input.declaration.sources = Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, url: `https://example.org/${i}` }));
  expect(hostedPlanEvidenceV1Schema.safeParse(input.declaration).success).toBe(true);
  input.declaration.sources = [{ id: "x".repeat(500), url: "https://example.org/long" }];
  expect(hostedPlanEvidenceV1Schema.safeParse(input.declaration).success).toBe(false);
 });
 test("rejects uncovered, overlapping and split UTF-8 spans", () => {
  for (const mode of ["gap", "overlap", "utf8"] as const) {
   const input = fixture(); const cue = input.declaration.coverage.find((e) => e.unitId === "narration:cue")!;
   if (mode === "gap") cue.start = 1;
   if (mode === "overlap") input.declaration.coverage.push({ ...cue, start: 0, end: 1 });
   if (mode === "utf8") { cue.end = 4; input.declaration.coverage.push({ ...cue, start: 4, end: Buffer.byteLength("Café opens.") }); }
   expect(validateHostedPlanEvidence(input).ok).toBe(false);
  }
 });
 test("checks captured passage and receipt binding but makes no entailment judgment", async () => {
  const input = fixture(); const source = { id: "source", url: "https://example.org/source" }; const text = new TextEncoder().encode("Café opened in 2020.");
  const receiptDigest = hash("serialized acquisition receipt");
  input.declaration.sources.push(source);
  const cue = input.declaration.coverage.find((e) => e.unitId === "narration:cue")!;
  cue.classification = "factual"; cue.claimId = "claim"; delete cue.reason;
  input.declaration.claims.push({ id: "claim", text: "Café opens.", spans: [{ unitId: cue.unitId, start: cue.start, end: cue.end }], citations: [{ sourceId: source.id, receiptDigest, textDigest: hash(text), start: 0, end: text.length, passageDigest: hash(text) }], useLimit: "Only the opening is asserted." });
  input.captures.push({ sourceId: source.id, receiptDigest, text, receipt: { schemaVersion: 1, accountId: input.accountId, productionId: input.productionId, actionId: "acquisition", requestDigest: planSourceRequestDigest({ accountId: input.accountId, productionId: input.productionId, planDigest: input.declaration.planDigest, policyDigest, source }), policyDigest, requestedUrl: source.url, finalUrl: source.url, redirects: [], acquiredAt: "2026-11-05T00:00:00Z", responseStatus: 200, mediaType: "text/plain", rawDigest: hash(text), rawBytes: text.length, textDigest: hash(text), textBytes: text.length, extractorVersion: "1" } });
  const initial = structuredClone(input.declaration); initial.claims[0]!.citations = [];
  expect((await finalizeHostedPlanEvidence({ ...input, initialDeclaration: initial, verifyCapture: async () => true })).ok).toBe(true);
  expect((await finalizeHostedPlanEvidence({ ...input, initialDeclaration: initial, verifyCapture: async () => false })).ok).toBe(false);
  const altered = structuredClone(input.declaration); altered.claims[0]!.text = "different claim";
  expect((await finalizeHostedPlanEvidence({ ...input, declaration: altered, initialDeclaration: initial, verifyCapture: async () => true })).ok).toBe(false);
  expect(validateHostedPlanEvidence(input).ok).toBe(true);
  input.captures[0]!.text = new TextEncoder().encode("different");
  expect(validateHostedPlanEvidence(input).ok).toBe(false);
 });
 test("requires independently resolved episode scope and exact plan/readout", () => {
  const input = fixture();
  expect(validateHostedPlanEvidence({ ...input, episodeScope: null }).ok).toBe(false);
  expect(validateHostedPlanEvidence({ ...input, readout: `${readout}changed` }).ok).toBe(false);
 });
 test("preserves earlier episode reuse across unrelated series revisions", () => {
  const input = fixture(); const scopeDigest = hash("episode-1-scope");
  input.declaration.episode = { kind: "series", seriesDigest: hash("old series"), episodeId: "one", episodeScopeDigest: scopeDigest };
  const current = { kind: "series" as const, seriesDigest: hash("series with later episode"), episodeId: "one", episodeScopeDigest: scopeDigest };
  expect(validateHostedPlanEvidence({ ...input, episodeScope: current }).ok).toBe(true);
  expect(validateHostedPlanEvidence({ ...input, episodeScope: { ...current, episodeScopeDigest: hash("different scope") } }).ok).toBe(false);
 });
});
