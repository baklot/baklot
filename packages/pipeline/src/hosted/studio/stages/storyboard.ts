import { STUDIO_AGENT_ROLES } from "../../../../../core/src/studio/agent-roles.ts";
import { validateConstraints } from "../../../../../core/src/studio/documents/constraints.ts";
import { validateScript } from "../../../../../core/src/studio/documents/script.ts";
import { validateShotContract } from "../../../../../core/src/studio/documents/shot-contract.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { boardExclusion } from "../board-exclusion.ts";
import { loadStudioArtifacts, readStudioArtifact } from "../artifact-store.ts";
import { studioDigest, studioReviewConsumedPath } from "../contract.ts";
import { nowOf } from "../controller-core.ts";
import type { StudioRuntime as StudioFacadeRuntime } from "../front-door.ts";
import { prepareStudioGreenlight, readStudioGreenlightView, recordStudioGreenlight, studioGreenlightStage } from "../greenlight.ts";
import { readStudioCommission } from "../commission-store.ts";
import { studioArtifactCurrency } from "../graph.ts";
import { studioMediaRef } from "../media-store.ts";
import { readStudioPolicy } from "../production.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { loadStudioReviewState, readStudioReviewChallenge, studioCurrentVersion, studioEligibility } from "../review.ts";
import { HUMAN_CURRENCY_KEYS } from "../human-currency.ts";
import type { StudioStageDecisionHandler } from "../stage-calls.ts";
import { generationNames, studioNothingMade, type StudioMadeBy } from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

export const decision: StudioStageDecisionHandler = {
 id: "greenlight",
 async view(rt, address, person, reads) {
  const [view, policy, review, commission] = await Promise.all([
   readStudioGreenlightView(rt.db, address, reads.release),
   readStudioPolicy(rt.db, address),
   loadStudioReviewState(rt.db, address),
   readStudioCommission(rt.db, address),
  ]);
  const medium = commission?.medium ?? "picture";
  const stage = studioGreenlightStage(medium);
  const eligible = studioEligibility(policy, person, stage, address.accountId) !== null;
  const currentVersion = studioCurrentVersion(review, stage, { kind: "production" });
  const binding = view.ok ? view.view.greenlight : null;
  const latest = currentVersion?.decisions.filter((item) => item.decision !== undefined
   && binding !== null && HUMAN_CURRENCY_KEYS.every((key) => item.digests[key] === binding[key]))
   .sort((a, b) => b.committedSequence - a.committedSequence)[0];
  return {
   ready: view.ok && eligible,
   why: !eligible ? "You cannot make this call." : view.ok ? null : medium === "audio" ? "The plan checks must finish before you can make this call." : "The plan and board checks must finish before you can make this call.",
   viewDigest: view.ok ? view.digest : studioDigest(view),
   current: latest === undefined ? null : {
    outcome: latest.decision === "approve" ? "accepted" : "sent_back",
    by: latest.actor.accountId === person.accountId ? "you" : "a person",
    at: latest.createdAt,
   },
  };
 },
 async prepare(rt, address, input) {
  return prepareStudioGreenlight(rt.db, address, {
   actor: input.person, release: (rt as StudioFacadeRuntime).release ?? STUDIO_GATE_RELEASE(), viewingDigest: input.viewDigest,
   decision: input.call === "accept" ? { value: "approve" } : { value: "reject", ...(input.reason === null ? {} : { reason: input.reason }) },
   ...(input.candidateBinding === undefined ? {} : { candidateBinding: input.candidateBinding }),
  }, rt.clock === undefined ? {} : { clock: rt.clock });
 },
 async prepared(rt, address, challengeId) {
  const challenge = await readStudioReviewChallenge(rt.db, address, challengeId);
  const expires = challenge === null ? NaN : Date.parse(challenge.expiresAt);
  const stage = studioGreenlightStage((await readStudioCommission(rt.db, address))?.medium ?? "picture");
  if (challenge === null || challenge.challenge.stage !== stage
   || (challenge.challenge.decision !== "approve" && challenge.challenge.decision !== "reject")
   || !Number.isFinite(expires) || nowOf(rt) >= expires
   || await rt.db.get(studioReviewConsumedPath(address.accountId, address.productionId, challengeId)) !== null) return null;
  return { call: challenge.challenge.decision === "approve" ? "accept" : "send_back" };
 },
 async record(rt, address, input, options) {
  const decisions = await recordStudioGreenlight(rt.db, address, {
   challengeId: input.challengeId, actor: input.person, response: input.response,
  }, { verifier: options.verifier, release: (rt as StudioFacadeRuntime).release ?? STUDIO_GATE_RELEASE(), ...(rt.clock === undefined ? {} : { clock: rt.clock }), ...(options.prepareWrites === undefined ? {} : { prepareWrites: options.prepareWrites }) });
  return { decisionIds: decisions.map((item) => item.id) };
 },
};

export const stage: StudioStageModule = {
 decision,
 async made(ctx) {
  const snapshots = await loadStudioArtifacts(ctx.rt.db, ctx.address);
  const shotIds = snapshots.filter((item) => item.type === "shot-contract" && item.content !== null).map((item) => item.artifactId);
  if (shotIds.length === 0) return studioNothingMade();
  const [scriptArtifact, constraintsArtifact, ...shots] = await Promise.all([
   readStudioArtifact(ctx.rt.db, { ...ctx.address, artifactId: "script" }),
   readStudioArtifact(ctx.rt.db, { ...ctx.address, artifactId: "constraints" }),
   ...shotIds.map((artifactId) => readStudioArtifact(ctx.rt.db, { ...ctx.address, artifactId })),
  ]);
  const script = scriptArtifact?.content == null ? null : validateScript(scriptArtifact.content);
  const constraints = constraintsArtifact?.content == null ? null : validateConstraints(constraintsArtifact.content);
  if (script !== null && !script.valid) throw new StateValueIntegrityError("the script does not match its document schema");
  if (constraints !== null && !constraints.valid) throw new StateValueIntegrityError("the constraints do not match their document schema");
  const order = new Map((ctx.binding.plan.ok ? ctx.binding.plan.plan.shots : []).map((shot, index) => [shot.id, index]));
  const records = shots.map((item) => {
   if (item === null) throw new StateValueIntegrityError("a shot contract has no current revision");
   const checked = validateShotContract(item.content);
   if (!checked.valid) throw new StateValueIntegrityError("a shot contract does not match its document schema");
   return { shot: checked.value, revision: item.revision };
  }).sort((a, b) => (order.get(a.shot.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.shot.id) ?? Number.MAX_SAFE_INTEGER) || a.shot.ordinal - b.shot.ordinal || a.shot.id.localeCompare(b.shot.id));
  let madeBy: StudioMadeBy | null = ctx.madeBy;
  if (madeBy === null) {
   const latest = records.reduce((a, b) => a.revision.createdAt >= b.revision.createdAt ? a : b).revision;
   if (latest.generator !== undefined) madeBy = { maker: { kind: "generation", provider: latest.generator.provider, model: latest.generator.model, technique: null, ...generationNames(latest.generator.provider, latest.generator.model), link: true }, at: latest.createdAt };
   else if (latest.author.kind === "person") {
    const account = latest.author.accountId === ctx.person.accountId ? null : await ctx.rt.db.get<{ format: string; email: string }>(`studioAccounts/${latest.author.accountId}`);
    madeBy = { maker: { kind: "person", name: latest.author.accountId === ctx.person.accountId ? "you" : account?.format === "studio-account-v1" ? account.email : "a person" }, at: latest.createdAt };
   } else if (latest.author.kind === "agent") {
    const role = ctx.definition.readers[0];
    const clientId = latest.author.clientId;
    const client = ctx.reads.agentGrants.find((grant) => grant.clientId === clientId)?.clientName ?? clientId;
    madeBy = { maker: { kind: "agent", role: role ?? "agent", label: role === undefined ? client : STUDIO_AGENT_ROLES[role].label, executor: "connected", model: null, client }, at: latest.createdAt };
   } else madeBy = { maker: { kind: "system", label: latest.author.component }, at: latest.createdAt };
  }
  const lines = script?.valid ? script.value.lines : [];
  const productionDetails = constraints?.valid === true ? constraints.value.prohibitions.filter((item) => item.kind === "generated_imagery").map((item) => item.detail) : [];
  const productionTextOnly = productionDetails.length > 0;
  const sketches = new Map(await Promise.all(records.map(async ({ shot }) => {
   const artifactId = `board-study/${shot.id}`;
   const snapshot = ctx.binding.artifacts.get(artifactId);
   const retired = snapshot !== undefined && ctx.binding.artifacts.get("board")?.boardIndex?.retiredStudies.some((item) =>
    item.study.artifactId === artifactId && item.study.revision === snapshot.revision && item.study.digest === snapshot.digest) === true;
   if (productionTextOnly || shot.prohibitions.some((item) => item.kind === "generated_imagery") || retired ||
    snapshot === undefined || !studioArtifactCurrency(ctx.binding, artifactId).current || ctx.rt.media === undefined) return [shot.id, null] as const;
   const media = await ctx.rt.media.store.stat(ctx.address, snapshot.digest);
   if (media === null || !media.mediaType.startsWith("image/")) return [shot.id, null] as const;
   return [shot.id, studioMediaRef({ productionId: ctx.address.productionId, stageId: "storyboard", artifactId, revision: snapshot.revision, digest: snapshot.digest, kind: "image" })] as const;
  })));
  return {
   kind: "board", madeBy,
   board: {
    cards: records.map(({ shot }) => {
     const source = shot.performance.source.kind;
     const label = [shot.grammarRequest?.shotType.replace(/_/g, " "), source === "composite" ? "composited" : source.replace(/_/g, " "), shot.visualStatus].filter((part) => part !== undefined).join(", ");
     const start = shot.narration?.start;
     const end = shot.narration?.end;
     const first = start === undefined || typeof start === "string" ? 0 : lines.findIndex((line) => line.beatId === start.beatId);
     const last = end === undefined || typeof end === "string" ? lines.length - 1 : lines.findLastIndex((line) => line.beatId === end.beatId);
     const line = shot.narration === undefined || first < 0 || last < first ? "" : lines.slice(first, last + 1).map((item) => item.text).join(" ");
     return { shotId: shot.id, label, frames: shot.targetFrames, textOnly: productionTextOnly || shot.prohibitions.some((item) => item.kind === "generated_imagery"), exclusion: boardExclusion(shot, productionDetails), clauses: shot.requiredVisible, line, sketch: sketches.get(shot.id) ?? null };
    })
   },
  };
 },
};
