import { createHash } from "node:crypto";
import { STUDIO_AGENT_ROLES } from "../../../packages/core/src/studio/agent-roles.ts";
import { studioAgentWorkIdSchema, type StudioAgentWorkRecord } from "../../../packages/core/src/studio/agent-work.ts";
import { hostedActionPath, ProductionRepository, StateConflict, type Action, type Lease } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { canonicalStateJson, StateValueIntegrityError } from "../../../packages/pipeline/src/hosted/state-values.ts";
import type { StudioAgentTaskLookup } from "../../../packages/pipeline/src/hosted/studio/agent-availability.ts";
import { assembleAgentContext, STUDIO_AGENT_REVIEW_NOT_READY, studioAgentStageScope } from "../../../packages/pipeline/src/hosted/studio/agent-context.ts";
import { StudioConsentHeld, studioConsentWorkHeldDetail } from "../../../packages/pipeline/src/hosted/studio/audio/consent-fence.ts";
import { listAgentWorkForExecutor } from "../../../packages/pipeline/src/hosted/studio/agent-executor.ts";
import { instructionsFor } from "../../../packages/pipeline/src/hosted/studio/agent-instructions.ts";
import type { StudioAgentOutput, StudioAgentReviewSourcePort } from "../../../packages/pipeline/src/hosted/studio/agent-ports.ts";
import { readAgentWork, readAgentWorkOpen } from "../../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { completeStudioAgentOutput, readStudioAgentRead } from "../../../packages/pipeline/src/hosted/studio/agent-reads.ts";
import { validateAgentGeneration, validateAgentMade, validateAgentRead } from "../../../packages/pipeline/src/hosted/studio/agent-validate.ts";
import { AGENT_STUDIO_LEASE_MS, agentWorkChallenge, assertAgentWorkFenceInTransaction, claimAgentWork, fenceAgentReviewMedia, holdAgentWork, prepareAgentWorkFence, recordAgentWorkSend, recordConnectedAgentFailure, releaseAgentWorkClaim, supersedeAgentWork, workTaskEnabled, type AgentWorkLease, type StudioAgentInputFence } from "../../../packages/pipeline/src/hosted/studio/agent-work.ts";
import { productionMedium, readStudioCommission } from "../../../packages/pipeline/src/hosted/studio/commission-store.ts";
import { studioDigest, type StudioGateActionPayload, type StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioProduction, type StudioAddress } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { StudioMediaRefused } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import type { StudioMediaStore, StudioStoredMedia } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import { loadStageBindingSource } from "../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { effectiveStageDefinition, loadStudioStageRegistry, type StudioStageScope } from "../../../packages/pipeline/src/hosted/studio/stage-registry.ts";
import { readStudioTitle } from "../../../packages/pipeline/src/hosted/studio/views.ts";
import { readStudioWorkFence, StudioWorkStopped } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { logRequestFailure } from "./http.ts";
import { StudioAgentWorkRefused, type StudioAgentAuthorityFence, type StudioAgentPrincipal, type StudioAgentWorkPort, type StudioReadAnswer, type StudioReadSubmitted, type StudioWorkAnswer, type StudioWorkMedia, type StudioWorkRead, type StudioWorkSubmitted } from "./agent-work-port.ts";

const MAX_MEDIA_BYTES = 2 * 1024 * 1024;
const SUBJECT_MAKER = { kind: "person" } as const;
type MaterialItem = { readonly kind: string; readonly id: string; readonly digest: string; readonly value: unknown };
type Material = { readonly items: readonly MaterialItem[]; readonly digest: string };

function requirePrincipal(principal: StudioAgentPrincipal): void {
  if (!principal || principal.kind !== "agent" || typeof principal.clientId !== "string" || principal.clientId.length === 0 || typeof principal.onBehalfOf !== "string" || principal.onBehalfOf.length === 0) throw new StudioAgentWorkRefused("not_found");
}
function nowOf(rt: StudioRuntime): number {
  const now = (rt.clock ?? Date.now)();
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(rt.maxClockSkewMs) || rt.maxClockSkewMs < 0) throw new StateValueIntegrityError("invalid work clock");
  return now;
}
function refusal(error: unknown): never {
  if (error instanceof StudioAgentWorkRefused) throw error;
  if (error instanceof StudioWorkStopped) throw new StudioAgentWorkRefused("not_found");
  if (error instanceof StateConflict) {
    if (error.message === "stale or expired work lease") throw new StudioAgentWorkRefused("lease_expired");
    if (error.message === "executor does not match the work claim" || error.message === "stale_challenge") throw new StudioAgentWorkRefused("stale_challenge");
    throw new StudioAgentWorkRefused("binding_moved");
  }
  throw error;
}

export function createStudioAgentWorkAdapter(options: {
  readonly rt: StudioRuntime;
  readonly taskFor: StudioAgentTaskLookup;
  readonly reviewSource: StudioAgentReviewSourcePort;
}): StudioAgentWorkPort {
  const { rt, taskFor, reviewSource } = options;

  async function resolve(principal: StudioAgentPrincipal, workId: string): Promise<{ address: StudioAddress; work: StudioAgentWorkRecord; epoch: string | null }> {
    requirePrincipal(principal);
    if (!studioAgentWorkIdSchema.safeParse(workId).success) throw new StudioAgentWorkRefused("not_found");
    const open = await readAgentWorkOpen(rt.db, principal.onBehalfOf);
    const matches = open.items.filter((item) => item.workId === workId);
    if (matches.length !== 1) throw new StudioAgentWorkRefused("not_found");
    const address = { accountId: principal.onBehalfOf, productionId: matches[0]!.productionId };
    const fence = await readStudioWorkFence(rt.db, address);
    if (fence.state !== "active") throw new StudioAgentWorkRefused("not_found");
    const work = await readAgentWork(rt.db, address, workId);
    if (work === null) throw new StudioAgentWorkRefused("not_found");
    return { address, work, epoch: fence.epoch };
  }

  async function releaseWork(address: StudioAddress, workId: string, lease: AgentWorkLease, authority: StudioAgentAuthorityFence): Promise<void> {
    try { await releaseAgentWorkClaim(rt, address, { workId, lease, authority }); }
    catch (error) { if (!(error instanceof StateConflict)) logRequestFailure("POST", "/mcp work claim release", error); }
  }

  async function releaseGate(address: StudioAddress, repository: ProductionRepository, lease: Lease, authority: StudioAgentAuthorityFence): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const production = await studioProduction(rt.db, address);
        await repository.release(address.productionId, production.revision, lease, authority);
        return;
      } catch (error) {
        if (error instanceof StateConflict && error.message === "stale or expired lease") return;
        if (error instanceof StateConflict && error.message === "production revision conflict" && attempt < 2) continue;
        logRequestFailure("POST", "/mcp gate claim release", error);
        return;
      }
    }
  }

  async function claimGate(address: StudioAddress, work: StudioAgentWorkRecord, lease: AgentWorkLease, authority: StudioAgentAuthorityFence): Promise<{ repository: ProductionRepository; lease: Lease }> {
    const subject = work.subject;
    if (subject?.kind !== "gate") throw new StateConflict("binding_moved");
    const repository = new ProductionRepository(rt.db, address.accountId, { ...(rt.clock === undefined ? {} : { clock: rt.clock }), maxClockSkewMs: rt.maxClockSkewMs });
    for (let attempt = 0; attempt < 2; attempt++) {
      const [production, action] = await Promise.all([
        studioProduction(rt.db, address),
        rt.db.get<Action>(hostedActionPath(address.accountId, subject.actionId)),
      ]);
      const payload = action?.payload as unknown as StudioGateActionPayload | undefined;
      if (!action || action.id !== subject.actionId || action.productionId !== address.productionId || action.kind !== STUDIO_GATE_ACTION_KIND || action.paid || payload?.format !== STUDIO_GATE_ACTION_FORMAT || payload.authority !== "agent") throw new StateConflict("binding_moved");
      try {
        const claimed = await repository.claim(address.productionId, action.id, production.revision, lease.owner, lease.claimId, AGENT_STUDIO_LEASE_MS, lease.workEpoch ?? null, authority);
        if (claimed === null) {
          const fence = await readStudioWorkFence(rt.db, address);
          if (fence.state !== "active" || fence.epoch !== (lease.workEpoch ?? null)) throw new StudioWorkStopped(fence);
          throw new StudioAgentWorkRefused("busy");
        }
        return { repository, lease: claimed };
      } catch (error) {
        if (error instanceof StateConflict && error.message === "production revision conflict") {
          if (attempt === 0) continue;
          throw new StudioAgentWorkRefused("busy");
        }
        throw error;
      }
    }
    throw new StudioAgentWorkRefused("busy");
  }

  async function list(input: Parameters<StudioAgentWorkPort["list"]>[0]) {
    requirePrincipal(input.principal);
    const now = nowOf(rt);
    const work = (await listAgentWorkForExecutor(rt, input.principal.onBehalfOf, "assistant"))
      .filter((item) => input.productionId === undefined || item.productionId === input.productionId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.workId.localeCompare(b.workId));
    const registry = loadStudioStageRegistry();
    const productions = new Map<string, Promise<{ title: string | null; scope: StudioStageScope }>>();
    for (const item of work) if (!productions.has(item.productionId)) {
      const address = { accountId: input.principal.onBehalfOf, productionId: item.productionId };
      productions.set(item.productionId, (async () => {
        const [source, commission, title] = await Promise.all([loadStageBindingSource(rt.db, address, rt.release), readStudioCommission(rt.db, address), readStudioTitle(rt.db, address)]);
        return { title, scope: studioAgentStageScope(source, (await source.productionView()).state, commission) };
      })());
    }
    return {
      items: (await Promise.all(work.map(async (item) => {
        const production = await productions.get(item.productionId)!;
        if (!workTaskEnabled(taskFor, item, production.scope.medium)) return null;
        const stage = effectiveStageDefinition(registry, item.stageId, production.scope).definition;
        return { workId: item.workId, productionId: item.productionId, productionTitle: production.title, stageId: item.stageId, stageLabel: stage.label, role: item.role, roleLabel: STUDIO_AGENT_ROLES[item.role].label, kind: item.kind, startedBy: { kind: item.startedBy.kind, at: item.startedBy.at }, claimed: item.lease !== null && item.lease.expiresAtMs > now + rt.maxClockSkewMs };
      }))).filter((item) => item !== null).slice(0, 50)
    };
  }

  async function read(input: Parameters<StudioAgentWorkPort["read"]>[0]): Promise<StudioWorkRead> {
    const { address, epoch } = await resolve(input.principal, input.workId);
    const owner = `assistant:${input.principal.clientId}`;
    const claimed = await claimAgentWork(rt, address, { workId: input.workId, owner, taskFor, expectedWorkEpoch: epoch, authority: input.authority }).catch(refusal);
    if (!claimed?.lease) {
      const currentFence = await readStudioWorkFence(rt.db, address);
      if (currentFence.state !== "active" || currentFence.epoch !== epoch) throw new StudioAgentWorkRefused("not_found");
      const current = await readAgentWork(rt.db, address, input.workId);
      if (current?.state === "running" && current.executor === "assistant" && current.lease && current.lease.owner.startsWith("assistant:") && current.lease.owner !== owner && current.lease.expiresAtMs > nowOf(rt) + rt.maxClockSkewMs) throw new StudioAgentWorkRefused("claimed");
      throw new StudioAgentWorkRefused("not_found");
    }
    const lease = claimed.lease;
    let resolved = false;
    try {
      const instructions = instructionsFor(claimed, { subjectMaker: SUBJECT_MAKER, medium: await productionMedium(rt.db, address) });
      let fence: StudioAgentInputFence;
      try { fence = await prepareAgentWorkFence(rt, address, claimed.workId); }
      catch (error) {
        if (error instanceof StateConflict && error.message === "binding_moved") {
          await supersedeAgentWork(rt, address, { workId: claimed.workId, lease, authority: input.authority });
          resolved = true;
          throw new StudioAgentWorkRefused("binding_moved");
        }
        throw error;
      }
      let assembled;
      try { assembled = await assembleAgentContext(rt, address, claimed, { reviewSource }, { expectedEpoch: lease.workEpoch ?? null }); }
      catch (error) {
        if (!(error instanceof StudioMediaRefused)) throw error;
        await holdAgentWork(rt, address, { workId: claimed.workId, lease, authority: input.authority, reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY });
        resolved = true;
        throw new StudioAgentWorkRefused("review_not_ready");
      }
      if (assembled.kind === "held") {
        await holdAgentWork(rt, address, { workId: claimed.workId, lease, authority: input.authority, reason: assembled.reason, detail: assembled.detail, ...(assembled.media === undefined ? {} : { media: assembled.media }) });
        resolved = true;
        throw new StudioAgentWorkRefused(assembled.reason === "context_too_large" ? "context_too_large" : assembled.media?.failure ? "media_unusable" : "review_not_ready");
      }
      if (studioDigest(assembled.sourceFence) !== studioDigest(fence.source)) throw new StateConflict("binding_moved");
      const text = assembled.parts[0];
      if (!text || text.kind !== "text") throw new StateValueIntegrityError("agent context has no material");
      // The assembler itself produced this canonical JSON and its item structure.
      const envelope = JSON.parse(text.text) as { material: Material };
      const material = envelope.material;
      const mediaItems = material.items.filter((item) => item.kind === "media" || item.kind === "media-audio" || /^strip-(?:[1-9]|1[0-9]|2[0-4])$/.test(item.kind));
      const parts = assembled.parts.slice(1);
      if (parts.length !== mediaItems.length) throw new StateValueIntegrityError("agent media does not match its manifest");
      const media: StudioWorkMedia[] = [];
      // Media is a runtime extension also used by the shared context assembler.
      const mediaRuntime = rt as StudioRuntime & { readonly media?: { readonly store: StudioMediaStore } };
      const store = mediaRuntime.media?.store;
      for (const [index, part] of parts.entries()) {
        const manifest = mediaItems[index]!;
        if (part.kind === "text") throw new StateValueIntegrityError("unexpected agent media part");
        if (manifest.kind === "media-audio" && part.kind !== "audio") throw new StateValueIntegrityError("agent audio does not match its manifest");
        const ref = "input" in part ? part.input : part.rendition;
        if (ref.digest !== manifest.digest) throw new StateValueIntegrityError("agent media digest does not match its manifest");
        let metadata: StudioStoredMedia | null = null;
        if (store) {
          await rt.db.transaction(async (tx) => { await input.authority(tx); await assertAgentWorkFenceInTransaction(tx, rt, address, fence, lease); });
          try { metadata = await store.stat(address, ref.digest); }
          catch (error) { if (error instanceof StudioWorkStopped) throw error; /* A missing review copy is held. */ }
        }
        const bytesCount = "bytes" in ref ? ref.bytes : metadata?.bytes;
        if (part.kind === "video" || (part.kind === "audio" && ref.mediaType !== "audio/mp4") || !store || !metadata || metadata.digest !== ref.digest || metadata.mediaType !== ref.mediaType || typeof bytesCount !== "number" || metadata.bytes !== bytesCount || !Number.isSafeInteger(bytesCount) || bytesCount <= 0 || bytesCount > MAX_MEDIA_BYTES) {
          await holdAgentWork(rt, address, { workId: claimed.workId, lease, authority: input.authority, reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY });
          resolved = true;
          throw new StudioAgentWorkRefused("review_not_ready");
        }
        let bytes: Uint8Array | null = null;
        await rt.db.transaction(async (tx) => { await input.authority(tx); await assertAgentWorkFenceInTransaction(tx, rt, address, fence, lease); });
        try { bytes = await store.readRange(address, ref.digest, { start: 0, end: bytesCount - 1 }); }
        catch (error) { if (error instanceof StudioWorkStopped) throw error; /* A missing review copy is held, not presented as material. */ }
        if (!bytes || bytes.byteLength !== bytesCount || `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== ref.digest) {
          await holdAgentWork(rt, address, { workId: claimed.workId, lease, authority: input.authority, reason: "binding_unavailable", detail: STUDIO_AGENT_REVIEW_NOT_READY });
          resolved = true;
          throw new StudioAgentWorkRefused("review_not_ready");
        }
        media.push({ id: manifest.id, digest: manifest.digest, kind: part.kind, mimeType: ref.mediaType, block: index + 1, bytes });
      }
      const stageItem = material.items.find((item) => item.kind === "stage" && item.id === claimed.stageId);
      if (!stageItem || !stageItem.value || typeof stageItem.value !== "object" || Array.isArray(stageItem.value)) throw new StateValueIntegrityError("agent stage material is unavailable");
      const stageValue = stageItem.value as { label: string; purpose: string; question: string };
      const notes = material.items.filter((item) => item.kind === "note").map((item) => {
        const value = item.value as { noteId: string; body: string; anchor: unknown };
        return { noteId: value.noteId, body: value.body, anchor: value.anchor };
      });
      fence = await fenceAgentReviewMedia(rt, address, fence, assembled.parts, assembled.evidence, assembled.items, assembled.consent);
      const sent = await recordAgentWorkSend(rt, address, { workId: claimed.workId, lease, authority: input.authority, instructionsDigest: instructions.digest, context: assembled.context, fence });
      const challengeId = agentWorkChallenge(sent);
      if (challengeId === null) throw new StateValueIntegrityError("served work has no challenge");
      resolved = true;
      return { workId: claimed.workId, challengeId, kind: claimed.kind, stage: { id: stageItem.id, label: stageValue.label, purpose: stageValue.purpose, question: stageValue.question }, role: { id: claimed.role, ...STUDIO_AGENT_ROLES[claimed.role] }, rules: instructions.rules, charter: instructions.charter, task: instructions.task, answerSchema: instructions.answerSchema, material, notes, media };
    } catch (error) {
      if (error instanceof StudioConsentHeld) {
        await holdAgentWork(rt, address, { workId: claimed.workId, lease, authority: input.authority, reason: "binding_unavailable", detail: studioConsentWorkHeldDetail(error.reason, false) });
        resolved = true;
        throw new StudioAgentWorkRefused("review_not_ready");
      }
      if (!resolved) await releaseWork(address, claimed.workId, lease, input.authority);
      return refusal(error);
    }
  }

  async function submit(input: { readonly principal: StudioAgentPrincipal; readonly workId: string; readonly challengeId: string; readonly authority: StudioAgentAuthorityFence } & ({ readonly tool: "work"; readonly answer: StudioWorkAnswer } | { readonly tool: "read"; readonly answer: StudioReadAnswer })): Promise<StudioWorkSubmitted | StudioReadSubmitted> {
    const { address, work, epoch } = await resolve(input.principal, input.workId);
    const lease = work.lease;
    if (work.state !== "running" || work.executor !== "assistant" || !lease || lease.owner !== `assistant:${input.principal.clientId}`) throw new StudioAgentWorkRefused("not_claimed");
    if ((lease.workEpoch ?? null) !== epoch) throw new StudioAgentWorkRefused("not_found");
    if (lease.expiresAtMs <= nowOf(rt) + rt.maxClockSkewMs) throw new StudioAgentWorkRefused("lease_expired");
    if (agentWorkChallenge(work) !== input.challengeId) throw new StudioAgentWorkRefused("stale_challenge");
    const medium = await productionMedium(rt.db, address);
    const instructions = instructionsFor(work, { subjectMaker: SUBJECT_MAKER, medium });
    if (instructions.digest !== work.instructionsDigest) throw new StudioAgentWorkRefused("binding_moved");
    if ((input.tool === "read") !== (instructions.answerSchemaName === "agent_read")) throw new StudioAgentWorkRefused("wrong_tool");
    const answer = input.tool === "read"
      ? { outcome: input.answer.outcome, text: input.answer.text, evidence: input.answer.evidence }
      : input.answer.kind === "made"
        ? { documents: input.answer.documents, expectedEffects: input.answer.expectedEffects, answers: input.answer.answers }
        : { ...input.answer.generation, answers: input.answer.answers };
    const answerDigest = studioDigest(answer);
    let gate: { repository: ProductionRepository; lease: Lease } | null = null;
    try {
      let fence = await prepareAgentWorkFence(rt, address, work.workId);
      const assembled = await assembleAgentContext(rt, address, work, { reviewSource }, { expectedEpoch: lease.workEpoch ?? null });
      if (assembled.kind === "held" && assembled.refusal !== undefined) {
        await holdAgentWork(rt, address, { workId: work.workId, lease, authority: input.authority, reason: "binding_unavailable", detail: studioConsentWorkHeldDetail(assembled.refusal.reason, true) });
        throw new StudioAgentWorkRefused("review_not_ready");
      }
      if (assembled.kind !== "ready" || work.context === null || canonicalStateJson(assembled.context) !== canonicalStateJson(work.context) || studioDigest(assembled.sourceFence) !== studioDigest(fence.source)) throw new StateConflict("binding_moved");
      fence = await fenceAgentReviewMedia(rt, address, fence, assembled.parts, assembled.evidence, assembled.items, assembled.consent);
      const checked = instructions.answerSchemaName === "agent_read" ? validateAgentRead(work, answer, work.context, medium)
        : instructions.answerSchemaName === "agent_generation" ? validateAgentGeneration(work, answer, work.context, medium)
          : await validateAgentMade(rt, address, work, answer, work.context);
      if (!checked.valid) {
        const detail = checked.failures.map((failure) => `${failure.field}: ${failure.reason}`).join("; ").slice(0, 2000);
        const recorded = await recordConnectedAgentFailure(rt, address, { workId: work.workId, lease, challengeId: input.challengeId, fence, detail, authority: input.authority });
        return { workId: work.workId, result: "refused", refusal: { code: recorded.failures === 2 ? "work_unusable" : "invalid_answer", detail } };
      }
      const output = {
        workId: work.workId, kind: instructions.answerSchemaName === "agent_read" ? "read" as const : instructions.answerSchemaName === "agent_generation" ? "generation_request" as const : "made" as const,
        ...checked.value, answerDigest, executor: { kind: "connected" as const, provider: null, model: null, clientId: input.principal.clientId, promptDigest: input.challengeId },
      } satisfies StudioAgentOutput;
      if (work.subject?.kind === "gate") {
        await rt.db.transaction(async (tx) => {
          await input.authority(tx);
          await assertAgentWorkFenceInTransaction(tx, rt, address, fence, lease);
          const current = await readAgentWork(tx, address, work.workId);
          if (!current || agentWorkChallenge(current) !== input.challengeId) throw new StateConflict("stale_challenge");
        });
        gate = await claimGate(address, work, lease, input.authority);
      }
      await completeStudioAgentOutput(rt, address, work, output, { work: lease }, { reviewSource }, input.authority);
    } catch (error) {
      if (gate !== null) await releaseGate(address, gate.repository, gate.lease, input.authority);
      if (error instanceof StudioConsentHeld) {
        await holdAgentWork(rt, address, { workId: work.workId, lease, authority: input.authority, reason: "binding_unavailable", detail: studioConsentWorkHeldDetail(error.reason, true) });
        throw new StudioAgentWorkRefused("review_not_ready");
      }
      return refusal(error);
    }
    if (input.tool === "work") return { workId: work.workId, result: "candidate" };
    const finished = await readAgentWork(rt.db, address, work.workId);
    if (!finished?.resultId) throw new StateValueIntegrityError("completed read has no result");
    const read = await readStudioAgentRead(rt.db, address, finished.resultId);
    if (!read || read.workId !== work.workId) throw new StateValueIntegrityError("completed read is unavailable");
    return { workId: work.workId, result: read.gate === null ? "recorded" : read.gate.result === "pass" ? "pass" : read.gate.result === "fail" ? "fail" : "held" };
  }

  return {
    list,
    read,
    async submitWork(input) { return await submit({ ...input, tool: "work" }) as StudioWorkSubmitted; },
    async submitRead(input) { return await submit({ ...input, tool: "read" }) as StudioReadSubmitted; },
  };
}
