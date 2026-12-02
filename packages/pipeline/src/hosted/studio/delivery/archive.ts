import { createHash } from "node:crypto";
import { auditExportSchema, type AuditExport } from "../../../../../core/src/studio/audit-export.ts";
import { artifactTypeSchema, creativeStationSchema, type ArtifactType, type CreativeStation } from "../../../../../core/src/studio/common.ts";
import type { ExportOutputs } from "../../../../../core/src/studio/delivery-work.ts";
import { deliveryLinkHeadSchema } from "../../../../../core/src/studio/delivery-link.ts";
import { validateBrief } from "../../../../../core/src/studio/documents/brief.ts";
import { studioDocumentValidator } from "../../../../../core/src/studio/documents/index.ts";
import { validateReviewDecision } from "../../../../../core/src/studio/review.ts";
import { validateStudioPointer, validateStudioRevision, type StudioPointer, type StudioRevision } from "../../../../../core/src/studio/revision.ts";
import { hostedActionPath, hostedProductionPath, StateConflict, type Action, type Json, type StateDatabase } from "../../production-state.ts";
import { hostedActionId } from "../../controller.ts";
import { readOperationLedger } from "../../operation-ledger.ts";
import { hostedOperationPath } from "../../operation-paths.ts";
import type { ProviderOperation } from "../../operation-state.ts";
import { loadHistory, type HistoryEntry } from "../../state-history.ts";
import { canonicalStateJson, loadJsonValueByDigest, StateValueIntegrityError } from "../../state-values.ts";
import { readStageAgentState } from "../agent-records.ts";
import { STUDIO_REMOVED_DIGEST, studioArtifactFence } from "../artifact-store.ts";
import { readStudioHead, scopeOf, studioCommitFence } from "../controller-core.ts";
import { readStudioProductionView } from "../controller.ts";
import type { StudioAddress } from "../controller-core.ts";
import {
  studioArtifactIndexPath, studioArtifactPointerPath, studioArtifactRevisionPath, studioDigest, studioPolicyPath, studioProposalDecisionPath, studioProposalPath,
  studioReviewDecisionPath, studioReviewHeadPath, type StudioArtifactIndex,
} from "../contract.ts";
import { studioGrantedMediaFrom } from "../media-store.ts";
import { ledgerRights } from "../production-rights.ts";
import { readStudioPlacement } from "../projects.ts";
import type { StudioGateRelease } from "../../../../../core/src/studio/gate-release.ts";
import { readStudioReviewVersion } from "../review-records.ts";
import { studioReviewMediaFrom, studioReviewRecordFiles } from "../review-media.ts";
import { readCurrentStudioSharedFreeze } from "../shared-freeze.ts";
import {
  readStageCallsHead, readStageNotesHead, studioStageCallPath, studioStageNoteAnswerPath, studioStageNotePath, studioStageNoteWithdrawalPath,
} from "../stage-calls.ts";
import { StudioDeliveryFailure } from "./failure.ts";
import { studioDeliveryLinkHeadPath, studioDeliveryLinkRecordPath } from "./links.ts";
import type { DeliveryWork } from "../../../../../core/src/studio/delivery-work.ts";

/** An export above this many bytes is refused (`export_too_large`). */
export const STUDIO_AUDIT_EXPORT_MAX_BYTES = 512 * 1024 * 1024;
const ATTEMPTS = 5;
const PROBE_BATCH = 50;

export interface StudioArchiveFence {
  readonly history: { readonly sequence: number; readonly tailDigest: string | null };
  readonly review: { readonly sequence: number | null };
  readonly artifacts: string;
}
export interface StudioBuiltExport {
  readonly bytes: Uint8Array;
  readonly value: AuditExport;
  readonly digest: string;
  readonly counts: ExportOutputs["counts"];
  readonly request: ExportOutputs["check"]["request"];
  readonly fence: StudioArchiveFence;
  /** The production's title as the delivery files name it (the brief's title, else the production id). */
  readonly title: string;
}

/** The state an export is made at: the history head, the review head's sequence and the artifact indexes. */
export async function studioArchiveFence(db: StateDatabase, address: StudioAddress): Promise<StudioArchiveFence> {
  const head = await readStudioHead(db, address);
  const commit = await studioCommitFence(db, address);
  return { history: { sequence: head?.sequence ?? 0, tailDigest: head?.tailDigest ?? null }, review: { sequence: commit.reviewSequence }, artifacts: commit.artifacts };
}

const pad20 = (value: number): string => String(value).padStart(20, "0");
/** The JSON a value stands for: an absent (undefined) field is left out. */
const plain = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;
const bytesOf = (value: unknown): Uint8Array => new TextEncoder().encode(`${canonicalStateJson(value)}\n`);
const digestOf = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const unreadable = (error: unknown): boolean => error instanceof StateValueIntegrityError || error instanceof StateConflict;
const lessThan = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

/** What the heads name and what the export holds of it. A record that cannot be read is named, never skipped. */
class Tally {
  expected = 0;
  found = 0;
  readonly missing = new Set<string>();
  /** Names one record the heads promise and reads it; a record that is absent or invalid is named and null. */
  async record<T>(label: string, read: () => Promise<T | null>): Promise<T | null> {
    this.expected++;
    try {
      const value = await read();
      if (value === null) { this.missing.add(label); return null; }
      this.found++;
      return value;
    } catch (error) {
      if (!unreadable(error)) throw error;
      this.missing.add(label);
      return null;
    }
  }
  request(): ExportOutputs["check"]["request"] { return { expected: this.expected, found: this.found, missing: [...this.missing].sort(lessThan) }; }
}

interface Pass {
  readonly value: AuditExport;
  readonly request: ExportOutputs["check"]["request"];
  readonly title: string;
  readonly counts: ExportOutputs["counts"];
}

async function historyOf(db: StateDatabase, address: StudioAddress, head: StudioArchiveFence["history"], tally: Tally): Promise<HistoryEntry[]> {
  tally.expected += head.sequence;
  try {
    const entries = await loadHistory(db, scopeOf(address), head);
    tally.found += entries.length;
    return entries;
  } catch (error) {
    if (!(error instanceof StateValueIntegrityError)) throw error;
    // The chain is incomplete or damaged. Name every entry that is absent; a chain whose entries are all present but wrong is not an incomplete one.
    const base = `${hostedProductionPath(address.accountId, address.productionId)}/history`;
    const entries: HistoryEntry[] = [];
    let absent = 0;
    for (let sequence = 1; sequence <= head.sequence; sequence++) {
      const entry = await db.get<HistoryEntry>(`${base}/${pad20(sequence)}`);
      if (entry === null || entry.sequence !== sequence) { tally.missing.add(`history/${sequence}`); absent++; continue; }
      entries.push(entry);
    }
    if (absent === 0) throw error;
    tally.found += entries.length;
    return entries;
  }
}

async function artifactsOf(db: StateDatabase, address: StudioAddress, tally: Tally): Promise<{ readonly artifacts: AuditExport["artifacts"]; readonly revisions: StudioRevision[]; readonly maxRevision: number }> {
  const found: { artifactId: string; type: ArtifactType; revisions: { record: StudioRevision; content: Json }[] }[] = [];
  const records: StudioRevision[] = [];
  let maxRevision = 0;
  for (const type of artifactTypeSchema.options) {
    const index = await db.get<StudioArtifactIndex>(studioArtifactIndexPath(address.accountId, address.productionId, type));
    if (index === null) continue;
    for (const artifactId of Object.keys(index.entries).sort(lessThan)) {
      const pointer = await tally.record(`artifact/${artifactId}`, async () => {
        const stored = await db.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, artifactId));
        if (stored !== null && !validateStudioPointer(stored).valid) throw new StateValueIntegrityError("invalid artifact pointer");
        return stored;
      });
      if (pointer === null) continue;
      maxRevision = Math.max(maxRevision, pointer.revision);
      const revisions: { record: StudioRevision; content: Json }[] = [];
      for (let revision = 1; revision <= pointer.revision; revision++) {
        const read = await tally.record(`artifact/${artifactId}/${revision}`, async () => {
          const record = await db.get<StudioRevision>(studioArtifactRevisionPath(address.accountId, address.productionId, artifactId, revision));
          if (record === null) return null;
          if (!validateStudioRevision(record).valid || record.artifactId !== artifactId || record.revision !== revision) throw new StateValueIntegrityError("invalid artifact revision");
          const validator = studioDocumentValidator(record.type);
          const content = validator === undefined || record.digest === STUDIO_REMOVED_DIGEST ? null : await loadJsonValueByDigest(db, scopeOf(address), "studio-document", record.digest);
          return { record, content: content as Json };
        });
        if (read === null) continue;
        revisions.push({ record: read.record, content: read.content });
        records.push(read.record);
      }
      found.push({ artifactId, type, revisions });
    }
  }
  found.sort((a, b) => lessThan(a.artifactId, b.artifactId));
  return { artifacts: plain(found) as unknown as AuditExport["artifacts"], revisions: records, maxRevision };
}

async function reviewsOf(db: StateDatabase, address: StudioAddress, tally: Tally): Promise<{ readonly reviews: AuditExport["reviews"]; readonly versions: number }> {
  const head = await db.get<{ readonly nextVersion: number }>(studioReviewHeadPath(address.accountId, address.productionId));
  const versions: { version: Json; state: Json; decisions: Json[] }[] = [];
  const last = head === null ? 0 : head.nextVersion - 1;
  for (let number = 1; number <= last; number++) {
    const read = await tally.record(`review-version/${number}`, () => readStudioReviewVersion(db, address, number));
    if (read === null) continue;
    const decisions: Json[] = [];
    for (const decisionId of read.state.decisionIds) {
      const decision = await tally.record(`review-decision/${decisionId}`, async () => {
        const stored = await db.get<unknown>(studioReviewDecisionPath(address.accountId, address.productionId, decisionId));
        if (stored === null) return null;
        const checked = validateReviewDecision(stored);
        if (!checked.valid) throw new StateValueIntegrityError("invalid review decision");
        return checked.value;
      });
      if (decision !== null) decisions.push(plain(decision));
    }
    versions.push({ version: plain(read.version), state: plain(read.state), decisions });
  }
  return { reviews: { head: head === null ? null : plain(head), versions }, versions: last };
}

async function stagesOf(db: StateDatabase, address: StudioAddress, tally: Tally): Promise<{ readonly calls: Record<string, Json[]>; readonly notes: AuditExport["stageNotes"] }> {
  const calls: Record<string, Json[]> = {};
  const notes: AuditExport["stageNotes"] = {};
  for (const stage of creativeStationSchema.options as readonly CreativeStation[]) {
    let head;
    try { head = await readStageCallsHead(db, address, stage); } catch (error) { if (!unreadable(error)) throw error; tally.missing.add(`stage-calls/${stage}`); head = null; }
    if (head !== null) {
      const items: Json[] = [];
      for (const id of head.callIds) {
        const call = await tally.record(`stage-call/${stage}/${id}`, () => db.get<unknown>(studioStageCallPath(address, stage, id)));
        if (call !== null) items.push(plain(call));
      }
      calls[stage] = items;
    }
    let noteHead;
    try { noteHead = await readStageNotesHead(db, address, stage); } catch (error) { if (!unreadable(error)) throw error; tally.missing.add(`stage-notes/${stage}`); noteHead = null; }
    if (noteHead !== null) {
      const items: { note: Json; answer: Json; withdrawal: Json }[] = [];
      for (const entry of noteHead.notes) {
        const note = await tally.record(`stage-note/${stage}/${entry.id}`, () => db.get<unknown>(studioStageNotePath(address, stage, entry.id)));
        if (note === null) continue;
        const answer = entry.answer ? await tally.record(`stage-note-answer/${stage}/${entry.id}`, () => db.get<unknown>(studioStageNoteAnswerPath(address, stage, entry.id))) : null;
        const withdrawal = entry.withdrawal ? await tally.record(`stage-note-withdrawal/${stage}/${entry.id}`, () => db.get<unknown>(studioStageNoteWithdrawalPath(address, stage, entry.id))) : null;
        items.push({ note: plain(note), answer: answer === null ? null : plain(answer), withdrawal: withdrawal === null ? null : plain(withdrawal) });
      }
      notes[stage] = items;
    }
  }
  return { calls, notes };
}

async function gateOutcomesOf(db: StateDatabase, address: StudioAddress, release: StudioGateRelease | null, tally: Tally): Promise<AuditExport["gateOutcomes"]> {
  let view;
  try { view = await readStudioProductionView(db, address, release); } catch (error) { if (!unreadable(error)) throw error; tally.expected++; tally.missing.add("run"); return []; }
  const evidence = [...(view.run?.evidence ?? []), ...view.human.evidence];
  const outcomes: AuditExport["gateOutcomes"] = [];
  for (const item of evidence) {
    let action: Action | null = null;
    if (item.authority === "instrument" || item.authority === "agent") {
      action = await db.get<Action>(hostedActionPath(address.accountId, hostedActionId(address.productionId, `gate/${item.unitId}/${item.gate}/${item.authority}`, studioDigest(item.binding))));
    }
    const { station, instrumentAvailable, cost, decides, reviewerId, policyVersion, productionRevision, reviewVersion, recordedAt } = item;
    outcomes.push({
      evidenceId: item.evidenceId, unitId: item.unitId, gate: item.gate, authority: item.authority, binding: plain(item.binding), result: item.result,
      outcome: plain({ evidence: { station, instrumentAvailable, cost, decides, reviewerId, policyVersion, productionRevision, reviewVersion, recordedAt }, action: action === null ? null : { actionId: action.id, status: action.status, result: action.result } }),
    });
  }
  outcomes.sort((a, b) => lessThan(a.evidenceId, b.evidenceId) || lessThan(a.unitId, b.unitId) || lessThan(a.gate, b.gate) || lessThan(a.authority, b.authority));
  return outcomes;
}

async function operationsOf(db: StateDatabase, address: StudioAddress, tally: Tally): Promise<Json[]> {
  let ledger;
  try { ledger = await readOperationLedger(db, address.accountId, address.productionId); } catch (error) { if (!unreadable(error)) throw error; tally.expected++; tally.missing.add("operation-ledger"); return []; }
  const operations: Json[] = [];
  tally.expected += ledger.length;
  tally.found += ledger.length;
  for (const entry of ledger) {
    const operation = await tally.record(`operation/${entry.operationId}`, () => db.get<ProviderOperation>(hostedOperationPath(address.accountId, entry.operationId)));
    // A dispatch permit's nonce is not part of the record of the work.
    operations.push(plain({ entry, operation: operation === null ? null : { ...operation, dispatchNonce: null } }));
  }
  return operations;
}

async function proposalsOf(db: StateDatabase, address: StudioAddress, revisions: readonly StudioRevision[], tally: Tally): Promise<AuditExport["proposals"]> {
  const ids = [...new Set(revisions.flatMap((revision) => revision.proposalId === undefined ? [] : [revision.proposalId]))].sort(lessThan);
  const proposals: AuditExport["proposals"] = [];
  for (const id of ids) {
    const proposal = await tally.record(`proposal/${id}`, () => db.get<unknown>(studioProposalPath(address.accountId, address.productionId, id)));
    if (proposal === null) continue;
    const decision = await db.get<unknown>(studioProposalDecisionPath(address.accountId, address.productionId, id));
    proposals.push({ proposal: plain(proposal), decision: decision === null ? null : plain(decision) });
  }
  return proposals;
}

async function agentOf(db: StateDatabase, address: StudioAddress, tally: Tally): Promise<Record<string, Json>> {
  const agent: Record<string, Json> = {};
  for (const stage of creativeStationSchema.options as readonly CreativeStation[]) {
    let state;
    try { state = await readStageAgentState(db, address, stage); } catch (error) { if (!unreadable(error)) throw error; tally.expected++; tally.missing.add(`agent/${stage}`); continue; }
    if (state.work.length > 0 || state.candidate !== null || state.reads.length > 0) agent[stage] = plain(state);
  }
  return agent;
}

async function deliveryOf(db: StateDatabase, address: StudioAddress, tally: Tally): Promise<{ readonly work: Json[]; readonly links: Json[]; readonly records: DeliveryWork[] }> {
  const production = hostedProductionPath(address.accountId, address.productionId);
  const workHead = await db.get<{ readonly workIds: readonly string[] }>(`${production}/deliveryWork/head`);
  const work: Json[] = [];
  const records: DeliveryWork[] = [];
  for (const id of workHead?.workIds ?? []) {
    const record = await tally.record(`delivery-work/${id}`, () => db.get<DeliveryWork>(`${production}/deliveryWork/head/records/${id}`));
    if (record === null || record.kind === "export") continue;
    if (record.state !== "finished" && record.state !== "failed" && record.state !== "superseded") continue;
    work.push(plain(record));
    records.push(record);
  }
  const links: Json[] = [];
  const stored = await db.get<unknown>(studioDeliveryLinkHeadPath(address));
  if (stored !== null) {
    const head = deliveryLinkHeadSchema.safeParse(stored);
    if (!head.success) { tally.expected++; tally.missing.add("delivery-links"); }
    else for (const id of head.data.linkIds) {
      const link = await tally.record(`delivery-link/${id}`, () => db.get<unknown>(studioDeliveryLinkRecordPath(address, id)));
      if (link !== null) links.push(plain(link));
    }
  }
  return { work, links, records };
}

/** Every media digest the export names, then its size and type from the production's grant record. */
async function mediaOf(db: StateDatabase, address: StudioAddress, digests: ReadonlySet<string>, tally: Tally): Promise<AuditExport["media"]> {
  const media: AuditExport["media"] = [];
  for (const digest of [...digests].sort(lessThan)) {
    const stored = await tally.record(`media/${digest}`, () => studioGrantedMediaFrom(db, address, digest, true));
    if (stored !== null) media.push({ digest, bytes: stored.bytes, mediaType: stored.mediaType });
  }
  return media;
}

async function pass(db: StateDatabase, address: StudioAddress, fence: StudioArchiveFence, release: StudioGateRelease | null): Promise<Pass> {
  const tally = new Tally();
  const production = await db.get<{ readonly state: { readonly policyVersion: number } }>(hostedProductionPath(address.accountId, address.productionId));
  if (production === null) throw new StateConflict("studio production not found");
  const policyVersion = production.state.policyVersion;
  const history = await historyOf(db, address, fence.history, tally);
  const policy: Json[] = [];
  for (let version = 1; version <= policyVersion; version++) {
    const snapshot = await tally.record(`policy/${version}`, () => db.get<Json>(studioPolicyPath(address.accountId, address.productionId, version)));
    if (snapshot !== null) policy.push(plain(snapshot));
  }
  const artifacts = await artifactsOf(db, address, tally);
  const reviews = await reviewsOf(db, address, tally);
  const stages = await stagesOf(db, address, tally);
  const gateOutcomes = await gateOutcomesOf(db, address, release, tally);
  const operations = await operationsOf(db, address, tally);
  const proposals = await proposalsOf(db, address, artifacts.revisions, tally);
  const agent = await agentOf(db, address, tally);

  // Review media is indexed by (stage, artifact revision), so every station is probed at every revision number the production has.
  const reviewMedia: Json[] = [];
  const digests = new Set<string>();
  const top = Math.max(artifacts.maxRevision, reviews.versions);
  const probes: { readonly stage: CreativeStation; readonly version: number }[] = [];
  for (const stage of creativeStationSchema.options as readonly CreativeStation[]) for (let version = 1; version <= top; version++) probes.push({ stage, version });
  for (let at = 0; at < probes.length; at += PROBE_BATCH) {
    const batch = await Promise.all(probes.slice(at, at + PROBE_BATCH).map(async ({ stage, version }) => {
      try { return { stage, version, read: await studioReviewMediaFrom(db, address, stage, version), failed: false }; }
      catch (error) { if (!unreadable(error)) throw error; return { stage, version, read: null, failed: true }; }
    }));
    for (const { stage, version, read, failed } of batch) {
      if (failed) { tally.expected++; tally.missing.add(`review-media/${stage}/${version}`); continue; }
      if (read === null) continue;
      tally.expected++; tally.found++;
      reviewMedia.push(plain({ stageId: stage, version, record: read.record, state: read.state }));
      try { for (const digest of await studioReviewRecordFiles(db, address, read)) digests.add(digest); }
      catch (error) { if (!unreadable(error)) throw error; tally.expected++; tally.missing.add(`review-media-files/${stage}/${version}`); }
    }
  }

  const placement = await tally.record("placement", async () => (await readStudioPlacement(db, address)) ?? false);
  const freeze = await tally.record("shared-freeze", async () => (await readCurrentStudioSharedFreeze(db, address)) ?? false);
  let rights: Json[] = [];
  try { rights = (await ledgerRights(db, address)).map((record) => plain(record)); } catch (error) { if (!unreadable(error)) throw error; tally.expected++; tally.missing.add("rights"); }
  const delivery = await deliveryOf(db, address, tally);

  for (const { record } of artifacts.artifacts.flatMap((artifact) => artifact.revisions)) {
    if (studioDocumentValidator(record.type) === undefined && record.digest !== STUDIO_REMOVED_DIGEST) digests.add(record.digest);
  }
  for (const work of delivery.records) {
    const outputs = work.outputs;
    if (outputs?.kind === "masters") for (const item of outputs.masters) { digests.add(item.master.digest); for (const file of item.files) digests.add(file.digest); }
    if (outputs?.kind === "package") { digests.add(outputs.handoff.digest); digests.add(outputs.handoff.contentDigest); }
  }
  const media = await mediaOf(db, address, digests, tally);

  const brief = artifacts.artifacts.find((artifact) => artifact.artifactId === "brief")?.revisions.at(-1)?.content;
  const parsedBrief = brief === undefined ? null : validateBrief(brief);
  const title = parsedBrief?.valid ? parsedBrief.value.title : address.productionId;
  const value = auditExportSchema.parse({
    schemaVersion: 1, format: "studio-audit-export-v1",
    production: { productionId: address.productionId, accountId: address.accountId, title, policyVersion },
    fence, history, policy, artifacts: artifacts.artifacts,
    reviews: reviews.reviews, stageCalls: stages.calls, stageNotes: stages.notes, gateOutcomes, operations, proposals, agent, reviewMedia,
    shared: { placement: placement === null || placement === false ? null : plain(placement), freeze: freeze === null || freeze === false ? null : plain(freeze), rights },
    delivery: { work: delivery.work, links: delivery.links }, media,
  });
  const revisions = artifacts.revisions.length;
  return { value, request: tally.request(), title, counts: { records: tally.found, revisions, files: media.length, fileBytes: media.reduce((sum, item) => sum + item.bytes, 0) } };
}

/**
 * Builds the audit export of a production: every section of L-DELIV 3.6, read with the readers of 4.7, canonical and deterministic (no field holds
 * the time it was made). The builder reads no credential, session, vault value, OAuth grant or passkey challenge. The fence is read before and
 * after, and the state is read twice and compared; a change in between rebuilds, at most five times, and then fails `records_missing`.
 */
export async function buildStudioAuditExport(db: StateDatabase, address: StudioAddress, options: { readonly release: StudioGateRelease | null; readonly maxBytes?: number }): Promise<StudioBuiltExport> {
  const maxBytes = options.maxBytes ?? STUDIO_AUDIT_EXPORT_MAX_BYTES;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const before = await studioArchiveFence(db, address);
    const first = await pass(db, address, before, options.release);
    const middle = await studioArchiveFence(db, address);
    const second = await pass(db, address, before, options.release);
    const after = await studioArchiveFence(db, address);
    const same = studioDigest(before) === studioDigest(middle) && studioDigest(middle) === studioDigest(after);
    const bytes = bytesOf(first.value);
    if (!same || canonicalStateJson({ value: second.value, request: second.request }) !== canonicalStateJson({ value: first.value, request: first.request })) continue;
    if (bytes.byteLength > maxBytes) throw new StudioDeliveryFailure("export_too_large", `the audit export is ${bytes.byteLength} bytes; the most is ${maxBytes}`);
    return { bytes, value: first.value, digest: digestOf(bytes), counts: first.counts, request: first.request, fence: before, title: first.title };
  }
  throw new StudioDeliveryFailure("records_missing", "the production kept changing while the audit export was read");
}
