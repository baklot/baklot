import { expect, test } from "bun:test";
import { acceptStudioProposal, loadStudioProposal, requestStudioChange } from "../../src/hosted/studio/change.ts";
import { quoteStudioChange } from "../../src/hosted/studio/change-quote.ts";
import type { StudioChangeContext } from "../../src/hosted/studio/contract.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioShotElementOffer } from "../../src/hosted/studio/shot-elements.ts";
import { ACCOUNT, ADDRESS, seedWorld } from "./fixtures/produce-flow.ts";
import { setOperationCaps, studioRuntime } from "./fixtures/l-prod-world.ts";
import { answer, scriptedInterpreter } from "./fixtures/scripted-interpreter.ts";

const owner = { kind: "person", accountId: ACCOUNT } as const;
const camera = { size: "close", angle: "eye", lensMm: 50, move: { kind: "dolly", direction: "in", speed: "slow" } };

async function propose(element: string, params: object) {
 const world = await seedWorld({ ownerAccountId: ACCOUNT });
 const base = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "shot-contract/SH02" });
 if (!base) throw new Error("missing shot");
 const interpreter = scriptedInterpreter(() => answer({ operations: [{ op: "set", path: "/design", value: { elements: [{ element, reason: "Plan the reveal.", params }] } }] }));
 const rt = { ...studioRuntime(world.db, world.release), interpreter };
 const request = await requestStudioChange(rt, ADDRESS, { person: owner, artifactId: base.pointer.artifactId, baseRevision: base.revision.revision, text: "Add the design phase." });
 if (request.kind !== "proposal") throw new Error("change was held");
 return { world, base, rt, interpreter, proposalId: request.proposalId };
}

test("Change gets the priced offer and accepts the first design on a legacy shot", async () => {
 const { world, base, rt, interpreter, proposalId } = await propose("camera", camera);
 const material = interpreter.calls[0]?.context.items.find((item) => item.kind === "elements" && item.id === "shot-design");
 expect(material?.digest).toBe((await studioShotElementOffer(rt, ADDRESS)).digest);
 expect(JSON.stringify(material?.value)).toContain('"id":"camera"');
 expect(JSON.stringify(material?.value)).toContain('"lensMm"');
 expect((await loadStudioProposal(world.db, ADDRESS, proposalId))?.validation.ok).toBe(true);
 const result = await acceptStudioProposal(rt, ADDRESS, { person: owner, proposalId });
 expect(result.revision).toBe(base.revision.revision + 1);
 const updated = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: base.pointer.artifactId });
 expect(updated?.content).toMatchObject({ design: { elements: [{ element: "camera", params: camera }] } });
});

test("Change refuses an unavailable element or an offer that moved before acceptance", async () => {
 const blocked = await propose("end-frame", { shows: "A light", from: "edit-of-start" });
 expect((await loadStudioProposal(blocked.world.db, ADDRESS, blocked.proposalId))?.validation).toMatchObject({ ok: false, refusal: { code: "missing_requirements" } });
 await expect(acceptStudioProposal(blocked.rt, ADDRESS, { person: owner, proposalId: blocked.proposalId })).rejects.toMatchObject({ code: "missing_requirements" });
 expect((await readStudioArtifact(blocked.world.db, { ...ADDRESS, artifactId: blocked.base.pointer.artifactId }))?.revision.revision).toBe(blocked.base.revision.revision);
 const stale = await propose("camera", camera);
 await setOperationCaps(stale.world.db, { "shot-still": 555555 }, 88);
 await expect(acceptStudioProposal(stale.rt, ADDRESS, { person: owner, proposalId: stale.proposalId })).rejects.toMatchObject({ code: "expired" });
 expect((await readStudioArtifact(stale.world.db, { ...ADDRESS, artifactId: stale.base.pointer.artifactId }))?.revision.revision).toBe(stale.base.revision.revision);
});

test("the quoted Change entry receives the same offer without starting work", async () => {
 const world = await seedWorld({ ownerAccountId: ACCOUNT });
 await world.db.transaction(async (tx) => {
  tx.set(`studioAccounts/${ACCOUNT}`, { format: "studio-account-v1", email: "owner@example.test" });
  tx.set(studioTitlePath(ACCOUNT, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Studio fixture" });
 });
 const base = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "shot-contract/SH02" });
 if (!base) throw new Error("missing shot");
 let shown: StudioChangeContext | null = null;
 const interpreter = {
  ...scriptedInterpreter(() => answer({ operations: [] })),
  quote: async (input: { readonly context: StudioChangeContext }) => {
   shown = input.context;
   return { kind: "quoted" as const, provider: "fixture", model: "fixture", maximumMicros: 1, capMicros: 10, quotedCandidates: 1, quoteDigest: "fixture-price" };
  },
 };
 const rt = { ...studioRuntime(world.db, world.release), interpreter };
 const before = await world.db.listActions(ACCOUNT, ADDRESS.productionId);
 const result = await quoteStudioChange(rt, ADDRESS, { person: owner, stageId: "shot-plan", artifactId: base.pointer.artifactId, baseRevision: base.revision.revision, text: "Add camera." });
 expect(result.kind).toBe("quoted");
 const context = shown as StudioChangeContext | null;
 expect(context?.items.find((item) => item.kind === "elements")?.digest).toBe((await studioShotElementOffer(rt, ADDRESS)).digest);
 expect(await world.db.listActions(ACCOUNT, ADDRESS.productionId)).toEqual(before);
});
