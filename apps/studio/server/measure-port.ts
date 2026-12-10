import { createHash } from "node:crypto";
import { IsolatedMeasureError, type IsolatedMeasurePort } from "../../../packages/bridge/src/isolated-media.ts";
import { DECODER_TIMEOUT_MS } from "../../../packages/bridge/src/sandbox-launch.ts";
import { withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import type { GcsSendBoundary } from "../../../packages/core/src/gcs-driver.ts";
import { creativeStationSchema, type StatusReasonCode } from "../../../packages/core/src/studio/common.ts";
import type { StudioGateRelease } from "../../../packages/core/src/studio/gate-release.ts";
import { validateStudioPointer, validateStudioRevision, type StudioPointer, type StudioRevision } from "../../../packages/core/src/studio/revision.ts";
import { hostedActionPath, StateConflict, type Action, type StateDatabase, type StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath } from "../../../packages/pipeline/src/hosted/operation-state.ts";
import { captureStudioAudioConsent, studioAudioReviewConsent, type StudioAudioConsentSnapshot } from "../../../packages/pipeline/src/hosted/studio/audio/consent.ts";
import { loadStudioAdmissionFacts, StudioAdmissionHeld } from "../../../packages/pipeline/src/hosted/studio/admission.ts";
import { assertStudioLease, sameStudioCommitFence, studioCommitFence, type StudioAddress } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { readStudioCheckArming, type StudioJudgeCatalogOffer } from "../../../packages/pipeline/src/hosted/studio/control-standing.ts";
import { assertStudioGateInstrumentAuthority, studioShotInstrumentStep, type StudioGateInstrumentAuthority } from "../../../packages/pipeline/src/hosted/studio/call-budget.ts";
import { studioArtifactPointerPath, studioArtifactRevisionPath, studioDigest, type StudioInputRef } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioPointerRemoved } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { STUDIO_INSTRUMENTS, type StudioInstrumentRegistry } from "../../../packages/pipeline/src/hosted/studio/instruments/index.ts";
import { studioJudgedReadDigest, studioJudgedReadValid, studioJudgedVerdicts } from "../../../packages/pipeline/src/hosted/studio/instruments/media/judged.ts";
import { studioJudgedChecksUsable } from "../../../packages/pipeline/src/hosted/studio/judged-read-record.ts";
import { boundStudioJudgedRequest, buildStudioJudgedRequest, type StudioJudgedQuote, type StudioJudgedQuoteInput, type StudioMeasured, type StudioMeasureFile, type StudioMeasurePort, type StudioMeasureRequest, type StudioMediaSubject } from "../../../packages/pipeline/src/hosted/studio/instruments/media/port.ts";
import { MEASURE_MEDIA_TYPES, type MeasureFile } from "../../../packages/pipeline/src/hosted/studio/instruments/media/wire.ts";
import type { StudioMediaStore, StudioStoredMedia } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import { studioGrantedMediaFrom } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import { selectStudioModelCandidates } from "../../../packages/pipeline/src/hosted/studio/model-routing.ts";
import { loadProviderCatalog } from "../../../packages/pipeline/src/hosted/provider-catalog.ts";
import { callStudioModel, StudioModelCallRefused, type StudioModelCallOptions, type StudioModelPort } from "../../../packages/pipeline/src/hosted/studio/model-call.ts";
import { prepareStudioConsentFence } from "../../../packages/pipeline/src/hosted/studio/audio/consent-fence.ts";
import { readStudioPolicy } from "../../../packages/pipeline/src/hosted/studio/production.ts";
import { assertStudioWorkActive, StudioWorkStopped } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { admitStudioSend, assertStudioSendCutoff, StudioSendCutoff } from "../../../packages/pipeline/src/hosted/studio/send-cutoff.ts";
import { STUDIO_GATE_RELEASE } from "../../../packages/pipeline/src/hosted/studio/release-data.ts";

/**
 * The production measure port. A mechanical request is a tool measurement: each file is checked against the production's
 * grants, then the inspection worker measures it by digest. A judged request is a model read, and it is the only way a
 * measurement reaches a model: it runs through `callStudioModel` as a metered `gate-instrument` operation bound to the gate
 * action that asked for it, so it is quoted and reserved against the live limits before anything is sent, and every refusal
 * below happens before a provider is called (#279). It refuses, and nobody is asked, when the request is not metered, when
 * the confirmed judge, its instructions or its confirmation record are not what the release names, when the state the gate
 * was bound to moved, or when the lease, the work epoch or a budget no longer allows it.
 */

export interface StudioMeasurePortOptions {
 readonly db: StateDatabase;
 /** The production's media: the grant over each digest, and the bytes a model read cites. */
 readonly media: Pick<StudioMediaStore, "stat" | "readRange">;
 /** The inspection worker every mechanical measurement runs in. */
 readonly worker: IsolatedMeasurePort;
 /** The provider side of a judged read. */
 readonly model: {
  readonly port: StudioModelPort;
  readonly keys: StudioModelCallOptions["keys"];
  readonly catalog?: StudioModelCallOptions["catalog"];
 };
 /** The registry that says how each judged instrument is read. Absent: the production registry. */
 readonly registry?: StudioInstrumentRegistry;
 /** The release that names each confirmed judge. Absent: the generated release. */
 readonly release?: StudioGateRelease;
 /** The catalog offers a judge's model identity is checked against. Absent: none. */
 readonly offers?: () => readonly StudioJudgeCatalogOffer[];
 readonly clock: () => number;
 readonly maxClockSkewMs: number;
 /** The longest one measurement may run before it is stopped. Absent: the decoder's own deadline. */
 readonly deadlineMs?: number;
}

/** The state the gate's binding was read from moved, so a paid read of it would answer a binding nobody holds. */
class StudioGateMoved extends StateConflict {
 constructor() { super("the artifacts or the reviews moved since the gate was bound"); this.name = "StudioGateMoved"; }
}

/** The confirmation that armed this judge no longer verifies against the release. */
class StudioJudgeMoved extends StateConflict {
 constructor() { super("the confirmed judge of this check moved"); this.name = "StudioJudgeMoved"; }
}

/** A gate action retained under a reviewed release draws on that release's balance, which a model read has no way to reserve against yet. */
class StudioRetainedRead extends StateConflict {
 constructor() { super("this gate action is retained under a reviewed release that has no balance for a model read"); this.name = "StudioRetainedRead"; }
}

/** The measurement ran past its deadline and was stopped. */
class MeasureDeadline extends Error { constructor() { super("the measurement ran past its deadline"); this.name = "MeasureDeadline"; } }

const refusal = (code: StatusReasonCode, words: string): { readonly unavailable: string } => ({ unavailable: `${code}: ${words}` });

/** The digest every check of a subject carries: its one file's own, or the digest of the ordered role and digest pairs. */
function inputDigestOf(files: readonly Pick<MeasureFile, "role" | "digest">[]): string {
 if (files.length === 1) return files[0]!.digest;
 return `sha256:${createHash("sha256").update(JSON.stringify(files.map((file) => [file.role, file.digest]))).digest("hex")}`;
}

/**
 * What a model read cites of a file: the artifact revision the subject names, with the media type and duration the store holds for
 * the file's digest. A subject cannot say either, because the binding state holds neither, so the port that read the store adds them.
 * A file whose subject names no revision is a control example or an unplaced file, and is never shown to a model.
 */
export function citedInput(file: Pick<StudioMeasureFile, "digest" | "ref">, stored: Pick<StudioStoredMedia, "mediaType" | "durationSeconds">): StudioInputRef | null {
 return file.ref === undefined ? null : { artifactId: file.ref.artifactId, revision: file.ref.revision, digest: file.digest, mediaType: stored.mediaType, durationSeconds: stored.durationSeconds };
}
/** Verify the production's named revision without hydrating artifact content. */
async function citedRevisionExists(reader: Pick<StateTransaction, "get">, address: StudioAddress, ref: StudioInputRef): Promise<boolean> {
 if (!Number.isSafeInteger(ref.revision) || ref.revision < 1) return false;
 const [pointer, revision] = await Promise.all([
  reader.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, ref.artifactId)),
  reader.get<StudioRevision>(studioArtifactRevisionPath(address.accountId, address.productionId, ref.artifactId, ref.revision)),
 ]);
 return pointer !== null && revision !== null && validateStudioPointer(pointer).valid && validateStudioRevision(revision).valid
  && pointer.artifactId === ref.artifactId && revision.artifactId === ref.artifactId && revision.type === pointer.type
  && revision.revision === ref.revision && ref.revision <= pointer.revision && revision.digest === ref.digest
  && (ref.revision !== pointer.revision || pointer.digest === ref.digest) && !studioPointerRemoved(revision);
}


/** The budget refusals a reservation or an admission raises as conflicts, which a gate reports as a spend hold. */
const SPEND_CONFLICTS: Readonly<Record<string, StatusReasonCode>> = {
 "budget breached": "budget_breached",
 "station budget breached": "budget_breached",
 "budget cap exceeded": "spend_refused",
 "station budget cap exceeded": "spend_refused",
 "the original request ceiling is exceeded": "spend_refused",
 "operation cap unavailable or changed": "spend_refused",
};

/** The conflicts that say the gate, the lease or what the read cites moved while the call was being admitted. */
const MOVED_CONFLICTS: Readonly<Record<string, true>> = {
 "production revision or status conflict": true,
 "stale or expired lease": true,
 "studio artifacts or reviews moved during admission": true,
 "studio artifacts or reviews moved after admission": true,
 "the review rendition is no longer current": true,
 "the model input is missing or does not match its digest": true,
 "the model step request changed after its first admission": true,
};

export function studioMeasurePortOf(options: StudioMeasurePortOptions): StudioMeasurePort {
 const registry = options.registry ?? STUDIO_INSTRUMENTS();
 const release = options.release ?? STUDIO_GATE_RELEASE();
 const offers = options.offers ?? (() => []);
 const deadlineMs = options.deadlineMs ?? DECODER_TIMEOUT_MS;

 const consentScope = (subject: StudioMediaSubject) => ({
  refs: subject.files.flatMap((file) => file.ref === undefined ? [] : [{ ...file.ref, digest: file.digest }]),
  digests: subject.files.map((file) => file.digest),
 });
 const assertConsent = async (tx: StateTransaction, address: StudioAddress, snapshot: StudioAudioConsentSnapshot, subject: StudioMediaSubject) => {
  if (!(await studioAudioReviewConsent(tx, address, new Date(options.clock()).toISOString(), snapshot, consentScope(subject))).covered) throw new StateConflict("recording consent unavailable");
 };

 /** Every file of the subject, only if this production holds a grant over its digest, with the store's record of each. */
 async function granted(address: StudioAddress, subject: StudioMediaSubject): Promise<{ readonly files: readonly MeasureFile[]; readonly stored: readonly StudioStoredMedia[] } | { readonly unavailable: string }> {
  if (subject.files.length === 0) return refusal("instrument_unavailable", "the measurement has no file to read");
  const files: MeasureFile[] = [];
  const records: StudioStoredMedia[] = [];
  for (const file of subject.files) {
   const stored = await options.media.stat(address, file.digest);
   if (stored === null || stored.digest !== file.digest) return refusal("instrument_unavailable", `${file.label} is not stored for this production`);
   if (!Object.hasOwn(MEASURE_MEDIA_TYPES, stored.mediaType) || !Number.isSafeInteger(stored.bytes) || stored.bytes < 1) {
    return refusal("instrument_unavailable", `${file.label} is not a kind of file a check can read`);
   }
   files.push({ role: file.role, digest: file.digest, bytes: stored.bytes, mediaType: stored.mediaType, label: file.label });
   records.push(stored);
  }
  return { files, stored: records };
 }

 async function quoteJudged(input: StudioJudgedQuoteInput): Promise<StudioJudgedQuote> {
  const { db, address, node, request } = input;
  const entry = registry[node.instrument];
  const read = entry?.kind === "media" ? entry.reads?.[request.subject.medium] : undefined;
  if (entry?.kind !== "media" || entry.meter !== "gate-instrument" || read === undefined || request.judge === null) return { unavailable: "The judged instrument is unavailable." };
  const arming = await readStudioCheckArming(db, { node, medium: request.subject.medium, release, catalog: offers() });
  if (arming === null || arming.judge === null || studioDigest(arming.judge) !== studioDigest(request.judge) || request.checks.some((check) => !arming.checks.includes(check))) return { unavailable: "The judged instrument is not armed." };
  const refs: StudioInputRef[] = [];
  for (const file of request.subject.files) {
   const stored = await studioGrantedMediaFrom(db, address, file.digest, true);
   const ref = stored === null ? null : citedInput(file, stored);
   if (ref === null || !await citedRevisionExists(db, address, ref)) return { unavailable: "A judged file has no granted revision." };
   refs.push(ref);
  }
  const consent = await captureStudioAudioConsent(db, address);
  if (!(await studioAudioReviewConsent(db, address, new Date(options.clock()).toISOString(), consent, consentScope(request.subject))).covered) return { unavailable: "Recording consent is unavailable." };
  const built = buildStudioJudgedRequest({ instrument: node.instrument, station: node.station, measure: request, read, judgedChecks: entry.judged, refs });
  if (!built.ok) return { unavailable: built.reason };
  try {
   const catalog = options.model.catalog?.() ?? loadProviderCatalog();
   const facts = await loadStudioAdmissionFacts(db, address, "gate-instrument", options.clock, catalog, node.station);
   if (facts.cap.kind !== "set") return { unavailable: "The judged request has no operation cap." };
   const policy = await readStudioPolicy(db, address);
   const selection = await selectStudioModelCandidates({ db, address, request: built.request, facts, port: options.model.port, commercial: policy.nonCommercial !== true });
   if (selection.eligible.length === 0) return { unavailable: "The judged request has no eligible route." };
   const cap = facts.cap.maxOperationMicroUsd;
   const candidates = selection.eligible.map((item) => {
    const priced = options.model.port.factsOf(item.provider, item.model);
    const offer = offers().find((candidate) => candidate.provider === item.provider && candidate.model === item.model);
    const identity = offer?.identity !== undefined && "value" in offer.identity ? offer.identity.value.id : null;
    return { provider: item.provider, model: item.model, priced, identity };
   });
   const ceilings = candidates.map(({ priced, identity }) => priced === null ? null : boundStudioJudgedRequest(priced, built.request, facts.nowDate, cap, identity));
   if (ceilings.some((ceiling) => ceiling === null)) return { unavailable: "A judged route has no sourced bound." };
   return { identityDigest: built.identityDigest, requestDigest: built.requestDigest, armingDigest: studioDigest(arming),
    pricingDigest: studioDigest({ catalogRevision: catalog.revision, candidates, cap, date: facts.nowDate }), maxAdmissionMicros: Math.max(...ceilings as number[]) };
  } catch { return { unavailable: "The judged request has no available priced route." }; }
 }

 async function mechanical(request: StudioMeasureRequest): Promise<StudioMeasured> {
  const scope = request.scope;
  if (scope === undefined) return refusal("instrument_unavailable", "the measurement has no production to read its files through");
  // The deadline starts before the first grant is looked up, so a lookup that never answers holds the gate at the deadline and not
  // until its lease ends. The grants, the reads and the worker are all inside it: the gate action's lease was sized for it, and a
  // result that arrives after the lease could not commit.
  const stopped = new AbortController();
  let consent: StudioAudioConsentSnapshot | null = null;
  const boundary: GcsSendBoundary = { authorize: async () => {
   // The last boundary before a request is sent. A release refresh whose deadline has passed sends nothing.
   assertStudioSendCutoff();
   if (consent === null) throw new StateConflict("recording consent unavailable");
   // The consent read is the last await before the request. A refresh asks inside it whether a later deploy has superseded the process and whether its claim is still held,
   // so those reads are part of the transaction that admits the send.
   await options.db.transaction(async (tx) => {
     await assertConsent(tx, scope.address, consent!, request.subject);
     await admitStudioSend(tx);
   });
   // The deadline is read again after that await, immediately before the request starts.
   assertStudioSendCutoff();
 }, signal: () => stopped.signal };
  const timer = setTimeout(() => stopped.abort(), deadlineMs);
  const deadline = Promise.withResolvers<never>();
  stopped.signal.addEventListener("abort", () => deadline.reject(new MeasureDeadline()), { once: true });
  try {
   const running = (async (): Promise<StudioMeasured> => {
    consent = await captureStudioAudioConsent(options.db, scope.address);
    const files = await granted(scope.address, request.subject);
    if ("unavailable" in files) return files;
    // A grant that answers after the deadline does not start the worker.
    await boundary.authorize();
    if (stopped.signal.aborted) throw new MeasureDeadline();
    // The client reads each file through the cached media store, which a read only reaches inside an artifact scope.
    const outcome = await withArtifactScope({ untilMs: options.clock() + deadlineMs }, () =>
     options.worker.measure({ operation: request.operation, files: files.files, documents: request.subject.documents, input: request.subject.input, checks: request.checks }, boundary));
    return outcome.kind === "measure-unavailable" ? refusal("instrument_unavailable", outcome.reason) : { checks: outcome.checks };
   })();
   running.catch(() => undefined);
   return await Promise.race([running, deadline.promise]);
  } catch (error) {
   if (error instanceof StudioWorkStopped || error instanceof StudioSendCutoff) throw error;
   if (error instanceof MeasureDeadline) return refusal("instrument_unavailable", "the measurement did not finish in time and was stopped, so no result of it was used");
   console.warn(JSON.stringify({ event: "studio_measure_unavailable", operation: request.operation, error: error instanceof Error ? error.name : "unknown" }));
   return refusal("instrument_unavailable", error instanceof IsolatedMeasureError ? error.message : "the inspection worker did not answer");
  } finally { clearTimeout(timer); }
 }

 async function judged(request: StudioMeasureRequest): Promise<StudioMeasured> {
  const { judge, subject, scope } = request;
  if (judge === null) throw new Error("a judged read carries its judge");
  if (request.meter !== "gate-instrument") return refusal("instrument_unavailable", "the read is not metered as a gate-instrument operation, so no model was asked");
  if (scope === undefined || scope.claim === undefined || scope.node === undefined || scope.fence === undefined) {
   return refusal("instrument_unavailable", "the read has no gate action, node or bound state to be metered under, so no model was asked");
  }
  const { address, claim, node, fence } = scope;
  if (claim.lease.productionId !== address.productionId) return refusal("binding_moved", "the claim is not this production's, so no model was asked");
  const entry = registry[node.instrument];
  if (entry?.kind !== "media" || entry.meter !== "gate-instrument") return refusal("instrument_unavailable", `${node.instrument} is not a metered media instrument, so no model was asked`);
  const read = entry.reads?.[subject.medium];
  if (read === undefined || !studioJudgedReadValid(read)) return refusal("instrument_unavailable", `${node.instrument} has no model read for ${subject.medium}, so no model was asked`);
  if (request.checks.length === 0 || new Set(request.checks).size !== request.checks.length || request.checks.some((check) => !entry.judged.includes(check))) {
   return refusal("instrument_unavailable", `${node.instrument} was asked for a check that is not a model read, so no model was asked`);
  }
  if (studioJudgedReadDigest(read) !== judge.instructionsDigest) return refusal("unarmed", `the instructions of ${node.instrument} are not the ones its judge was confirmed on, so no model was asked`);
  const station = creativeStationSchema.safeParse(node.station);
  if (!station.success) return refusal("instrument_unavailable", `${node.instrument} is requested by no station, so no model was asked`);

  const consent = await captureStudioAudioConsent(options.db, address);

  const cited: { readonly file: MeasureFile; readonly ref: StudioInputRef; readonly kind: "image" | "video" | "audio" }[] = [];
  const files = await granted(address, subject);
  if ("unavailable" in files) return files;
  for (const [index, file] of subject.files.entries()) {
   const stored = files.files[index]!;
   const ref = citedInput(file, files.stored[index]!);
   const kind = stored.mediaType.startsWith("image/") ? "image" : stored.mediaType.startsWith("video/") ? "video" : stored.mediaType.startsWith("audio/") ? "audio" : null;
   if (ref === null || kind === null) return refusal("instrument_unavailable", `${file.label} cannot be shown to a model, so no model was asked`);
   cited.push({ file: stored, ref, kind });
  }

  const built = buildStudioJudgedRequest({ instrument: node.instrument, station: station.data, measure: request, read,
   judgedChecks: entry.judged, refs: cited.map(({ ref }) => ref) });
  if (!built.ok) return refusal("instrument_unavailable", `${built.reason} No model was asked.`);
  const call = built.request;
  const arming = await readStudioCheckArming(options.db, { node, medium: subject.medium, release, catalog: offers() });
  if (arming === null || arming.judge === null || studioDigest(arming.judge) !== studioDigest(judge) || request.checks.some((check) => !arming.checks.includes(check))) {
   return refusal("unarmed", "the confirmed judge changed, so no model was asked");
  }
  const authority: StudioGateInstrumentAuthority = {
   stationId: node.station, instrument: node.instrument, medium: subject.medium, operation: request.operation,
   checks: request.checks, armingDigest: studioDigest(arming), identityDigest: built.identityDigest, requestDigest: built.requestDigest,
  };
  const legacyStep = `gate-read/${studioDigest({ step: scope.step, operation: request.operation, checks: request.checks, files: subject.files.map((file) => file.digest), input: studioDigest(subject.input) })}`;
  const verify = async (tx: StateTransaction): Promise<void> => {
   await assertConsent(tx, address, consent, subject);
   if (!sameStudioCommitFence(await studioCommitFence(tx, address), fence)) throw new StudioGateMoved();
   const current = await readStudioCheckArming(tx, { node, medium: subject.medium, release, catalog: offers() });
   if (current === null || studioDigest(current) !== authority.armingDigest) throw new StudioJudgeMoved();
   for (const [index, item] of cited.entries()) {
    const stored = await studioGrantedMediaFrom(tx, address, item.ref.digest, true);
    if (!await citedRevisionExists(tx, address, item.ref) || stored === null || studioDigest(stored) !== studioDigest(files.stored[index])) {
     throw new StateConflict("the model input is missing or does not match its digest");
    }
   }
   await assertStudioGateInstrumentAuthority(tx, address, claim.lease.actionId, claim.lease, authority);
  };
  let logicalStepId: string;
  const skew = options.maxClockSkewMs;
  try {
   const match = await assertStudioGateInstrumentAuthority(options.db, address, claim.lease.actionId, claim.lease, authority);
   logicalStepId = match === null ? legacyStep : studioShotInstrumentStep(claim.lease.actionId, match.slot);
   // The action's operation index exists before its first admission, as the generation path creates it (operation-state.ts). It is the
   // one write this port makes itself, so its own transaction asserts the work fence first, with the claim's epoch: a production that is
   // paused or archived, or whose epoch moved since this action was claimed, starts no read and writes nothing. Everything after it that
   // moves money (the reservation, the send, the settlement and any cancellation) is written by callStudioModel, which fences each of
   // those in its own transaction (budget-state.ts reserveInTransaction and the model call's guards).
   await options.db.transaction(async (tx) => {
    const action = await tx.get<Action>(hostedActionPath(address.accountId, claim.lease.actionId));
    assertStudioLease(action, claim.lease, address.productionId, options.clock(), skew);
    if (action.releaseHoldId !== undefined && match === null) throw new StudioRetainedRead();
    await assertStudioWorkActive(tx, address, claim.lease.workEpoch ?? null);
    await verify(tx);
    const path = hostedActionOperationIndexPath(address.accountId, claim.lease.actionId);
    if ((await tx.get(path)) === null) tx.create(path, emptyActionOperationIndex(address.productionId, claim.lease.actionId));
   });
   const policy = await readStudioPolicy(options.db, address);
   const judgedRead: NonNullable<StudioModelCallOptions["judgedRead"]> = (answer, source) => {
    const measured = {
     command: [] as string[], input: [...subject.files.map((file) => file.label), ...subject.documents], sha256: inputDigestOf(cited.map(({ file }) => file)),
     values: { model: `${source.provider}/${source.model}`, operation: source.operationId }, ran: new Date(options.clock()).toISOString(), tool: "model read", toolVersion: source.model,
     read: { model: { provider: source.provider, model: source.model }, instructionsDigest: judge.instructionsDigest },
    };
    const held = (reason: string) => request.checks.map((check) => ({ check, result: "held" as const, reasons: [reason], measured }));
    let checks;
    if (read.classified !== undefined) {
     const classified = read.classified.classify(answer, subject.input, request.checks);
     checks = "unavailable" in classified
      ? held(`inconclusive: ${classified.unavailable}`)
      : classified.map((verdict) => ({ check: verdict.check, result: verdict.result, reasons: [...verdict.reasons], measured: { ...measured, values: { ...measured.values, ...verdict.values } } }));
    } else {
     const verdicts = studioJudgedVerdicts(answer, request.checks, read);
     checks = verdicts === null
      ? held("inconclusive: the read did not give a complete answer")
      : verdicts.map((verdict) => ({ check: verdict.check, result: verdict.result, reasons: [...verdict.reasons], measured }));
    }
    if (match !== null) {
     const identities = new Set(checks.map((check) => check.check));
     if (checks.length !== request.checks.length || identities.size !== request.checks.length || request.checks.some((check) => !identities.has(check))) {
      checks = held("inconclusive: the read did not give a complete answer");
     }
    }
    return { usable: studioJudgedChecksUsable(checks, request.checks), checks };
   };
   const result = await callStudioModel(options.db, address, claim, call, options.model.port, {
    logicalStepId, gateInstrument: authority, keys: options.model.keys, commercial: policy.nonCommercial !== true,
    consent: await prepareStudioConsentFence({ db: options.db }, address, consentScope(subject)),
    ...(options.model.catalog === undefined ? {} : { catalog: options.model.catalog }),
    ...(match === null ? {} : { judgedRead }),
    clock: options.clock, maxClockSkewMs: skew, callerGuard: verify,
    readInput: async (target, _claim, input) => {
     const stored = await options.media.stat(target, input.digest);
     if (stored === null || stored.digest !== input.digest || stored.mediaType !== input.mediaType) throw new StateConflict("the model input is missing or does not match its digest");
     const bytes = await options.media.readRange(target, input.digest, { start: 0, end: stored.bytes - 1 });
     if (bytes === null) throw new StateConflict("the model input is missing or does not match its digest");
     return bytes;
    },
   });
   return { checks: (result.judged ?? judgedRead(result.answer, result)).checks };
  } catch (error) {
   return heldRead(error);
  }
 }

 return { deadlineMs, quoteJudged, measure: (request) => request.judge === null ? mechanical(request) : judged(request) };
}

/** What a refused read reports: nothing was sent, or what was sent is not sent again. Anything else is not this port's to explain. */
function heldRead(error: unknown): { readonly unavailable: string } {
 if (error instanceof StudioWorkStopped) throw error;
 if (error instanceof StudioAdmissionHeld) return refusal(error.reason, error.detail);
 if (error instanceof StudioModelCallRefused) {
  return error.code === "invalid_answer"
   ? refusal("inconclusive", "the read did not give a complete answer")
   : refusal("submission_unknown", error.message);
 }
 if (error instanceof StudioJudgeMoved) return refusal("unarmed", "the confirmation of this check's judge no longer verifies, so no model was asked");
 if (error instanceof StudioRetainedRead) return refusal("instrument_unavailable", `${error.message}, so no model was asked`);
 if (error instanceof StudioGateMoved) return refusal("binding_moved", `${error.message}, so no model was asked`);
 if (error instanceof StateConflict) {
  const spend = Object.hasOwn(SPEND_CONFLICTS, error.message) ? SPEND_CONFLICTS[error.message] : undefined;
  if (spend !== undefined) return refusal(spend, error.message);
  if (Object.hasOwn(MOVED_CONFLICTS, error.message)) return refusal("binding_moved", `${error.message}, so no model was asked`);
  if (error.message === "this model step already has an operation and is not sent again") return refusal("submission_unknown", "this read was already made for this gate action and is not sent again");
 }
 throw error;
}
