import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { derivePlanCitationAction, applyPlanCitationProposal } from "../src/hosted/plan-citation-proposal.ts";
const d = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const declaration = { schemaVersion: 1, planDigest: d("plan"), readoutDigest: d("readout"), inventoryDigest: d("inventory"), sources: [], coverage: [{ unitId: "readout", start: 0, end: 1, classification: "factual", claimId: "claim" }], claims: [{ id: "claim", text: "x", spans: [{ unitId: "readout", start: 0, end: 1 }], citations: [], useLimit: "Only the stated fact." }], episode: { kind: "standalone" } };
describe("citation proposal challenge", () => {
 test("binds source and declaration while refusing supplied initial citations", () => {
  const action = derivePlanCitationAction({ accountId: "owner", productionId: "film", productionVersion: 4, initialDeclaration: declaration, captures: [] });
  expect(action.kind).toBe("plan-citation-proposal");
  expect(derivePlanCitationAction({ accountId: "owner", productionId: "film", productionVersion: 5, initialDeclaration: declaration, captures: [] }).id).toBe(action.id);
  const changed = { ...declaration, claims: [{ ...declaration.claims[0]!, citations: [{ sourceId: "fake", receiptDigest: d("r"), textDigest: d("t"), start: 0, end: 1, passageDigest: d("p") }] }] };
  expect(() => derivePlanCitationAction({ accountId: "owner", productionId: "film", productionVersion: 4, initialDeclaration: changed, captures: [] })).toThrow();
 });
 test("refuses unobserved source delivery, omitted claims and inconclusive output", async () => {
  const action = derivePlanCitationAction({ accountId: "owner", productionId: "film", productionVersion: 4, initialDeclaration: declaration, captures: [] });
  const base = { accountId: "owner", productionId: "film", expectedProductionVersion: 4, policyDigest: d("policy"), plan: {}, readout: "x", declaration, initialDeclaration: declaration, captures: [], episodeScope: { kind: "standalone" as const }, action, verifyCapture: async () => true };
  expect(await applyPlanCitationProposal({ ...base, delivered: [], proposal: { actionId: action.id, outcome: "proposed", claims: [] } })).toMatchObject({ ok: false, reason: "citation_inputs_not_delivered" });
  const delivered = [{ id: "declaration", digest: action.initialDeclarationDigest }];
  expect(await applyPlanCitationProposal({ ...base, delivered, proposal: { actionId: action.id, outcome: "proposed", claims: [] } })).toMatchObject({ ok: false, reason: "citation_claim_coverage_mismatch" });
  expect(await applyPlanCitationProposal({ ...base, delivered, proposal: { actionId: action.id, outcome: "inconclusive", claims: [] } })).toMatchObject({ ok: false, reason: "invalid_or_inconclusive_proposal" });
 });
});
