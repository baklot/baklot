import { studioDigest, studioSubjectKey } from "../contract.ts";
import type { StudioProductionView } from "../controller.ts";
import { nowOf } from "../controller-core.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import { studioDeliveryManifestFiles } from "../delivery/manifest-files.ts";
import { releaseDecision } from "../delivery/release.ts";
import { studioPackageCheckPassed } from "../delivery/package-check.ts";
import { readStudioRightsHold } from "../production-rights.ts";
import { studioRightsHoldDetail } from "../rights-ledger.ts";
import { studioDecisionBinding } from "../graph.ts";
import { HUMAN_CURRENCY_KEYS } from "../human-currency.ts";
import { readStudioProductionFrame, studioNothingMade, type StageId, type StudioStageMeasurement, type StudioStageStatus } from "../stage-view.ts";
import type { StudioStageContext, StudioStageDetails, StudioStageModule } from "./generic.ts";

/** The four stages Release depends on, in the order the page lists them, with the words the page prints for each. */
const GATES: readonly { readonly id: StageId; readonly label: string; readonly short: string }[] = [
 { id: "cut-review", label: "Picture locked (Cut review)", short: "Cut review" },
 { id: "mix", label: "Mix", short: "Mix" },
 { id: "qc", label: "Final checks", short: "Final checks" },
 { id: "package", label: "Handoff", short: "Handoff" },
];

async function gateRows(ctx: StudioStageContext) {
 const reads = ctx.reads;
 const frame = await readStudioProductionFrame(ctx.rt, ctx.address, { kind: "person", accountId: ctx.address.accountId }, { reads, hasPasskey: true, timeZone: "UTC" });
 const stages = new Map(frame.phases.flatMap((phase) => phase.stages.map((stage) => [stage.id as StageId, stage] as const)));
 return GATES.map((gate) => {
  const stage = stages.get(gate.id);
  return { id: gate.id, label: gate.label, short: gate.short, stamp: stage?.stamp ?? ("pending" as const), word: stage?.word ?? "Not started" };
 });
}

async function details(ctx: StudioStageContext): Promise<StudioStageDetails> {
 const rows = await gateRows(ctx);
 const notAccepted = rows.filter((row) => row.stamp !== "passed").length;
 const hold = await readStudioRightsHold(ctx.rt.db, ctx.address, new Date(nowOf(ctx.rt)).toISOString());
 const sha256 = studioDigest(rows.map((row) => ({ id: row.id, stamp: row.stamp, word: row.word })));
 const gate: StudioStageMeasurement = {
  lead: "Gate",
  value: notAccepted === 0 ? "All 4 stages it depends on are accepted." : `${notAccepted} of the 4 stages it depends on are not accepted yet.`,
  tool: "Counted from the stages Release depends on",
  status: notAccepted === 0 ? "passed" : "held",
  detail: {
   command: null, input: rows.map((row) => row.short), sha256, values: { notAccepted }, ran: null, ranWhen: null, note: null,
   record: { instrument: "release-gate", check: null, planRevision: null, notRequiredFor: null },
  },
 };
 const rights: StudioStageMeasurement = {
  lead: "Rights",
  value: hold === null ? "Every likeness, voice, licence and consent this film uses is on record." : `${hold.use.subject}: ${studioRightsHoldDetail(hold)}`,
  tool: "Checked against the rights record",
  status: hold === null ? "passed" : "held",
  detail: {
   command: null, input: [], sha256: studioDigest(hold === null ? null : { useId: hold.use.useId, reason: hold.reason }), values: null, ran: null, ranWhen: null, note: null,
   record: { instrument: "rights-record", check: null, planRevision: null, notRequiredFor: null },
  },
 };
 const manifest = await readStudioArtifact(ctx.rt.db, { ...ctx.address, artifactId: "delivery-manifest" });
 return { tools: [gate, rights], files: studioDeliveryManifestFiles(manifest?.content), delivery: null };
}

/**
 * A release made earlier whose binding no longer holds reads Out of date: a new master or manifest voided it, and the page says
 * so instead of offering a first release. Nothing is deleted. A release still in force, or none ever made, answers null.
 */
async function status(ctx: { readonly production: StudioProductionView }): Promise<StudioStageStatus | null> {
 const { review, state } = ctx.production;
 if (review.head === null) return null;
 const key = studioSubjectKey("package", { kind: "production" });
 const approvals = review.versions.flatMap((record) => record.decisions).filter((decision) => decision.stage === "package" && decision.decision === "approve" && studioSubjectKey(decision.stage, decision.subject) === key);
 if (approvals.length === 0) return null;
 const live = studioDecisionBinding(state, "package", { kind: "production" });
 const inForce = studioPackageCheckPassed(ctx.production) && live.ok && approvals.some((decision) => review.head!.current[key] === decision.version && HUMAN_CURRENCY_KEYS.every((digest) => live.binding[digest] === decision.digests[digest]));
 return inForce ? null : { stamp: "stale", word: "Out of date", line: "", links: [], engine: null };
}

export const stage: StudioStageModule = {
 get decision() { return releaseDecision; },
 status,
 details,
 async made(ctx) {
  if (ctx.artifacts.length === 0 || ctx.primary === null) return studioNothingMade();
  const rows = await gateRows(ctx);
  return {
   kind: "document",
   madeBy: { maker: { kind: "system", label: "the release gate" }, at: ctx.primary.revision.createdAt },
   blocks: [{ type: "release", gates: rows.map((row) => ({ id: row.id, label: row.label, stamp: row.stamp, word: row.word })) }],
  };
 },
};
