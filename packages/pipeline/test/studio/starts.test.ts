import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { STUDIO_NO_CAP, STUDIO_UNCAPPED_ONLY_ACCEPT, STUDIO_UNCAPPED_ONLY_SEND_BACK, STUDIO_UNCAPPED_REVIEWS, STUDIO_PRICE_COVERS, STUDIO_PRICE_EXCLUDES, STUDIO_PRICE_SCOPE, studioStageStarts, studioStageStartsDetailed, studioStartLine } from "../../src/hosted/studio/starts.ts";
import { seedF3 } from "./fixtures/produce-production.ts";

const input = { call: "accept" as const, labels: ["Takes"], budgetMicros: 20_000_000, spentMicros: 0 };

describe("call start ceilings", () => {
 test("shows the maximum to the microdollar, never rounded up past the cap that is set", () => {
  expect(studioStartLine({ ...input, ceilings: [{ kind: "priced", maximumMicros: 1_234_551, withinLimits: true }] })).toEqual({
   line: `Accepting starts Takes: at most $1.234551 on the production owner's keys. ${STUDIO_PRICE_SCOPE}`, links: [],
  });
  // A $0.040001 cap printed as $0.0401 before: the printed price was above the cap admission enforces.
  expect(studioStartLine({ ...input, ceilings: [{ kind: "priced", maximumMicros: 40_001, withinLimits: true }] })?.line).toBe(`Accepting starts Takes: at most $0.040001 on the production owner's keys. ${STUDIO_PRICE_SCOPE}`);
 });
 test("a call with work that cannot be bounded prints no number, whatever else it can price", () => {
  const withheld = ["a read of the plan, priced when it runs"];
  expect(studioStartLine({ ...input, withheld, ceilings: [{ kind: "priced", maximumMicros: 100_000, withinLimits: true }] })?.line)
   .toBe(`Accepting starts Takes. The most it can cost is not known in advance. Also starts a read of the plan, priced when it runs. ${STUDIO_NO_CAP}`);
  expect(studioStartLine({ ...input, withheld, ceilings: [] })?.line).toContain("not known in advance");
  expect(studioStartLine({ ...input, withheld: [], ceilings: [] })).toBeNull();
 });
 test("never shows more than the production's room, however many ceilings add up", () => {
  const line = studioStartLine({ ...input, spentMicros: 19_000_000, ceilings: [{ kind: "priced", maximumMicros: 800_000, withinLimits: true }, { kind: "priced", maximumMicros: 800_000, withinLimits: true }] });
  expect(line?.line).toBe(`Accepting starts Takes: at most $1.00 on the production owner's keys. ${STUDIO_PRICE_SCOPE}`);
 });
 test("does not show a held or absent cap as free", () => {
  expect(studioStartLine({ ...input, budgetMicros: null, ceilings: [{ kind: "held", reason: "spend_refused" }] })).toEqual({
   line: "Accepting starts Takes. Nothing can be spent until you set a spending limit.", links: [{ text: "Spending limits", path: "/account/limits" }],
  });
  expect(studioStartLine({ ...input, ceilings: [{ kind: "held", reason: "credential_unavailable" }] })).toEqual({
   line: "Accepting starts Takes. It cannot start yet: A key this needs is missing or was changed.", links: [{ text: "Keys", path: "/account/providers" }],
  });
 });
 test("connected-only work is free and mixed priced and held work is not represented as entirely held", () => {
  expect(studioStartLine({ ...input, budgetMicros: null, ceilings: [{ kind: "connected" }] })?.line).toBe("Accepting starts Takes. Your connected assistant makes them, so the studio charges nothing.");
  const mixed = studioStartLine({ ...input, ceilings: [{ kind: "priced", maximumMicros: 100_000, withinLimits: true }, { kind: "held", reason: "route_unavailable" }] });
  expect(mixed?.line).toBe(`Accepting starts Takes: at most $0.10 on the production owner's keys. Some work cannot start yet: No allowed model can do this with the keys saved. ${STUDIO_PRICE_SCOPE}`);
 });
 test("includes the existing shot-video cap and budget when pricing a real F3 production", async () => {
  const db = new MemoryStateDatabase();
  const clock = () => Date.UTC(2026, 10, 12);
  const { address } = await seedF3(db, { clock });
  const rt = { db, clock } as unknown as StudioRuntime;
  const starts = await studioStageStarts(rt, address, {
   accept: { stages: ["takes"], operations: [{ stageId: "takes", operationClass: "shot-video", quantity: 1, attempts: 2 }], agentCeilings: [], uncapped: [], withheld: [] },
   sendBack: { stages: [], operations: [], agentCeilings: [], uncapped: [], withheld: [] },
  }, { budgetMicros: 20_000_000, spentMicros: 0 });
  expect(starts?.accept?.line).toBe(`Accepting starts Takes: at most $16.00 on the production owner's keys. ${STUDIO_PRICE_SCOPE}`);
  expect(starts?.sendBack).toBeNull();
  const mixed = await studioStageStarts(rt, address, {
   accept: { stages: ["takes", "sources"], operations: [
    { stageId: "takes", operationClass: "shot-video", quantity: 1, attempts: 2 },
    { stageId: "sources", operationClass: "still-edit", quantity: 1, attempts: 1 },
   ], agentCeilings: [], uncapped: [], withheld: [] },
   sendBack: { stages: [], operations: [], agentCeilings: [], uncapped: [], withheld: [] },
  }, { budgetMicros: 20_000_000, spentMicros: 0 });
  expect(mixed?.accept?.line).toContain("at most $16.00 on the production owner's keys");
  expect(mixed?.accept?.line).toContain("Some work cannot start yet");
 });
 test("keeps main's analysis ceiling while adding the media item to the same owner price", async () => {
  const db = new MemoryStateDatabase();
  const clock = () => Date.UTC(2026, 10, 12);
  const { address } = await seedF3(db, { clock });
  await db.transaction(async (tx) => {
   tx.set(operationClassSettingsPath(address.accountId), { schemaVersion: 1, revision: 2, classes: {
    "agent-authoring": { maxOperationMicroUsd: 100_000 }, "shot-video": { maxOperationMicroUsd: 8_000_000 },
   } });
   for (const provider of ["gemini", "openai"]) tx.set(`providerCredentials/${hostedCredentialDocumentId(address.accountId, provider)}`, { schema: 1, state: "active", revision: 1 });
  });
  const rt = { db, clock } as unknown as StudioRuntime;
  const analysis = { stageId: "pages", operationClass: "agent-authoring", quantity: 1, attempts: 2 } as const;
  const media = { stageId: "takes", operationClass: "shot-video", subject: "SH02", quantity: 1, attempts: 1 } as const;
  const none = { stages: [], agentCeilings: [], uncapped: [], withheld: [] } as const;
  const budget = { budgetMicros: 20_000_000, spentMicros: 0 };
  const analysisOnly = await studioStageStartsDetailed(rt, address, { accept: { ...none, operations: [analysis] }, sendBack: { ...none, operations: [] } }, budget);
  expect(analysisOnly?.ceilings.accept).toBe(200_000);
  expect(analysisOnly?.starts.accept?.line).toContain("at most $0.20 on the production owner's keys");
  const mixed = await studioStageStartsDetailed(rt, address, { accept: { ...none, operations: [analysis, media] }, sendBack: { ...none, operations: [] } }, budget);
  expect(mixed?.ceilings.accept).toBe(8_200_000);
  expect(mixed?.starts.accept?.line).toContain("at most $8.20 on the production owner's keys");
  expect(mixed?.pricedWork?.accept.items).toContainEqual({ ...media, state: "priced", maximumMicros: 8_000_000 });
 });
});

describe("what the printed price does not cover", () => {
 test("a line that shows a number says, in two plain sentences, what the number covers and what it does not", () => {
  const line = studioStartLine({ ...input, ceilings: [{ kind: "priced", maximumMicros: 100_000, withinLimits: true }] })?.line ?? "";
  expect(line).toEndWith(`${STUDIO_PRICE_COVERS} ${STUDIO_PRICE_EXCLUDES}`);
  expect(STUDIO_PRICE_COVERS).toBe("This price covers the studies and agent reads this call starts.");
  expect(STUDIO_PRICE_EXCLUDES).toBe("It does not cap work you authorize separately, such as accepting or sending back an agent's proposal, a new version of your own, the review of something you wrote yourself, or a decision recorded another way.");
  // A study a Resume releases keeps the budget of the call that requested it, so the sentence does not name Resume.
  expect(STUDIO_PRICE_SCOPE).not.toMatch(/resume/i);
  // Two sentences, no jargon a producer would not use.
  expect(`${STUDIO_PRICE_COVERS} ${STUDIO_PRICE_EXCLUDES}`.match(/\. /g)).toHaveLength(1);
  expect(STUDIO_PRICE_SCOPE).not.toMatch(/budget|passkey|epoch|origin|ceiling|candidate/i);
 });
 test("a line with no number does not claim a cap, and a call whose most cannot be shown says nothing caps it", () => {
  const withheld = studioStartLine({ ...input, withheld: ["a read of the plan, priced when it runs"], ceilings: [] })?.line ?? "";
  expect(withheld).toEndWith(STUDIO_NO_CAP);
  // The production's spending limits still bind it: the line must not say nothing does.
  expect(STUDIO_NO_CAP).toBe("No extra limit is set for this call; your production's spending limits still apply.");
  expect(STUDIO_NO_CAP).not.toMatch(/nothing caps/i);
  expect(withheld).not.toContain(STUDIO_PRICE_COVERS);
  expect(studioStartLine({ ...input, budgetMicros: null, ceilings: [{ kind: "held", reason: "spend_refused" }] })?.line).not.toContain(STUDIO_PRICE_COVERS);
  expect(studioStartLine({ ...input, budgetMicros: null, ceilings: [{ kind: "connected" }] })?.line).not.toContain(STUDIO_PRICE_COVERS);
 });
 test("a call that also starts reviews of something the owner wrote names them outside the price in their own sentence, without saying who wrote the work", () => {
  // True for both kinds of review it covers (the owner's own work, and work an earlier call's price covers): it names no author.
  expect(`${STUDIO_UNCAPPED_REVIEWS} ${STUDIO_UNCAPPED_ONLY_ACCEPT} ${STUDIO_UNCAPPED_ONLY_SEND_BACK}`).not.toMatch(/you wrote|wrote|your own|author/i);
  expect(STUDIO_UNCAPPED_REVIEWS).toBe("Other reviews this action starts are not included in this price: they draw on your production's spending limits or on a price already set earlier.");
  const priced = studioStartLine({ ...input, uncapped: true, ceilings: [{ kind: "priced", maximumMicros: 100_000, withinLimits: true }] })?.line ?? "";
  expect(priced).toBe(`Accepting starts Takes: at most $0.10 on the production owner's keys. ${STUDIO_PRICE_SCOPE} ${STUDIO_UNCAPPED_REVIEWS}`);
  expect(studioStartLine({ ...input, call: "send_back", uncapped: true, ceilings: [{ kind: "priced", maximumMicros: 100_000, withinLimits: true }] })?.line).toEndWith(STUDIO_UNCAPPED_REVIEWS);
  // Only such reviews start: no price, and no headline that names a station the price does not cover.
  expect(STUDIO_UNCAPPED_ONLY_ACCEPT).toBe("Accepting starts reviews that no price here covers. They draw on your production's spending limits or on a price already set earlier.");
  expect(studioStartLine({ ...input, uncapped: true, ceilings: [] })).toEqual({ line: STUDIO_UNCAPPED_ONLY_ACCEPT, links: [] });
  expect(studioStartLine({ ...input, call: "send_back", uncapped: true, ceilings: [] })).toEqual({ line: STUDIO_UNCAPPED_ONLY_SEND_BACK, links: [] });
  expect(studioStartLine({ ...input, uncapped: true, ceilings: [] })?.line).not.toContain("Takes");
  expect(studioStartLine({ ...input, uncapped: true, budgetMicros: null, ceilings: [] })?.line).toBe("Accepting starts reviews that no price here covers. Nothing can be spent until you set a spending limit.");
  // No such reviews: no sentence.
  expect(studioStartLine({ ...input, ceilings: [{ kind: "priced", maximumMicros: 100_000, withinLimits: true }] })?.line).not.toContain("Other reviews this action starts");
 });
});
