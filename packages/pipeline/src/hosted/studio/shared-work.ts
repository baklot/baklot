import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { studioAgentRoleIdSchema } from "../../../../core/src/studio/agent-charter.ts";
import type { StudioAgentRoleId } from "../../../../core/src/studio/agent-roles.ts";
import { studioAssetRefSchema, type StudioAssetRef } from "../../../../core/src/studio/asset-ref.ts";
import { digestSchema, timestampSchema } from "../../../../core/src/studio/common.ts";
import { STUDIO_OWN_PROJECT_ID, studioProjectChain } from "../../../../core/src/studio/projects.ts";
import { sharedAssetDefinitionOf } from "../../../../core/src/studio/shared-assets.ts";
import { validateStudioPointer, type StudioPointer } from "../../../../core/src/studio/revision.ts";
import { STUDIO_SHARED_ASSET_KINDS, validateSharedRequest, type SharedRequest, type StudioSharedAssetKind } from "../../../../core/src/studio/shared-request.ts";
import type { Json, StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, canonicalStateJson, StateValueIntegrityError } from "../state-values.ts";
import { readAgentExecutor } from "./agent-executor.ts";
import { studioPointerRemoved } from "./artifact-store.ts";
import { studioDigest, type StudioPerson, type StudioRuntime } from "./contract.ts";
import { readStudioProjects } from "./projects.ts";
import { studioLayerArtifactPointerPath, studioLayerRoot, type StudioLayer } from "./scope-store.ts";
import { pinStudioAssetNote, proposeStudioSharedChange, readStudioAssetState, sendBackStudioSharedProposal, StudioSharedRefused, type StudioSharedChangeFence } from "./shared-change.ts";
import type { StudioSharedAgentWork } from "./stage-executor.ts";

/**
 * Work owned by a shared asset (L-ASSETS S18). The studio starts it on three acts only: `Make it` (a shared request), a note
 * pinned on an accepted asset (Ask for a change), and a send back of a proposal an agent made. Each act writes its work in its own
 * transaction, so an act and its work commit together or not at all. The connected assistant lists it, reads what it asks and ends
 * it by proposing the document. The studio's own executor cannot: a library call spends only under the owner's fee approval.
 */
export interface StudioSharedWorkRecord extends StudioSharedAgentWork {
  readonly state: "queued" | "done";
  readonly createdAt: string;
  readonly doneAt: string | null;
  /** The proposal the work ended in. */
  readonly resultId: string | null;
}
export type StudioSharedWorkAct = { readonly kind: "shared_request" | "asset_note" | "send_back"; readonly asset: StudioAssetRef; readonly id: string };
export type StudioSharedWorkStart = { readonly kind: "queued" | "exists"; readonly work: StudioSharedWorkRecord } | { readonly kind: "not_built" };
export type StudioSharedWorkRefusalCode = "name_empty" | "files_needed" | "kind_not_here" | "not_built" | "invalid_body";
export class StudioSharedWorkRefused extends Error {
  constructor(readonly code: StudioSharedWorkRefusalCode, message: string) { super(message); this.name = "StudioSharedWorkRefused"; }
}

type Reader = Pick<StateTransaction, "get">;
/** Open work only: a piece of work leaves the index when it ends, and its record stays so the same act finds it again. */
const OPEN_WORK_LIMIT = 200;
const LIST_LIMIT = 50;
const b64 = (value: string): string => Buffer.from(value, "utf8").toString("base64url");
const layerOf = (asset: StudioAssetRef): StudioLayer => ({ kind: "project", projectId: asset.projectId });
/** The artifact a shared asset lives in: a product or an ident has its own, every other type is one document. */
const artifactOf = (asset: StudioAssetRef): string => asset.type === "product" || asset.type === "ident" ? `${asset.type}/${asset.key}` : asset.type;
const workPath = (root: string, workId: string): string => `${root}/agentWork/${b64(workId)}`;
const indexPath = (root: string): string => `${root}/agentWorkIndex/current`;
const requestPath = (root: string, requestId: string): string => `${root}/sharedRequests/${requestId}`;
const timestamp = (rt: Pick<StudioRuntime, "clock">): string => new Date((rt.clock ?? Date.now)()).toISOString();
const sameJson = (a: unknown, b: unknown): boolean => canonicalStateJson(a as Json) === canonicalStateJson(b as Json);

/** The role that makes each kind of asset first (L-ASSETS 4.13). */
export function studioSharedMakerRole(asset: StudioAssetRef): StudioAgentRoleId {
  switch (asset.type) {
    case "cast": return "casting";
    case "canon": return asset.key === "music" ? "music" : "continuity";
    case "references": return "fact-checker";
    case "direction-book":
    case "ident": return "art-director";
    case "brand":
    case "product": return "brand";
    case "series-state": return "continuity";
    case "rights": return "rights";
  }
}

/**
 * The asset a `Make it` of one kind makes in a project, or null for a kind that names none. A whole-document asset is keyed by its
 * type and a canon domain by its name; every other asset is keyed by the name the person gave it.
 */
export function studioSharedAssetOfKind(kind: string, projectId: string, name: string): StudioAssetRef | null {
  const key = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  switch (kind) {
    case "characters-voices": return key === "" ? null : { projectId, type: "cast", key };
    case "brand": return { projectId, type: "brand", key: "brand" };
    case "intros-idents": return key === "" ? null : { projectId, type: "ident", key };
    case "looks-rules": return { projectId, type: "direction-book", key: "direction-book" };
    case "music": return { projectId, type: "canon", key: "music" };
    case "products": return key === "" ? null : { projectId, type: "product", key };
    case "sources-rights": return { projectId, type: "references", key: "references" };
    default: return null;
  }
}

/**
 * The kinds of project a `Make it` of this kind may be shared with: the layers of the asset it makes, from the shared-assets
 * contract, never a production. The form lists only these, and the request is refused for any other before work is queued.
 */
export function studioSharedKindHolders(kind: string): readonly string[] {
  const asset = studioSharedAssetOfKind(kind, STUDIO_OWN_PROJECT_ID, "name");
  const definition = asset === null || asset.type === "rights" ? undefined : sharedAssetDefinitionOf(asset.type);
  return definition === undefined ? [] : definition.layers.filter((layer) => layer !== "production");
}

const indexSchema = z.object({ workIds: z.array(z.string().min(1)) }).strict().refine((index) => new Set(index.workIds).size === index.workIds.length);
const workSchema = z.object({
  workId: z.string().min(1), accountId: z.string().min(1), asset: studioAssetRefSchema, role: studioAgentRoleIdSchema, kind: z.enum(["make", "revise", "read"]),
  startedBy: z.object({ kind: z.enum(["shared_request", "asset_note", "send_back", "version"]), id: z.string().min(1) }).strict(),
  base: z.object({ artifactId: z.string().min(1), revision: z.number().int().positive(), digest: digestSchema }).strict().nullable(),
  noteIds: z.array(z.string().min(1)), contextDigest: z.string().min(1), state: z.enum(["queued", "done"]), createdAt: timestampSchema,
  doneAt: timestampSchema.nullable(), resultId: z.string().min(1).nullable(),
}).strict();
function checkedIndex(value: unknown): string[] {
  if (value === null) return [];
  const parsed = indexSchema.safeParse(value);
  if (!parsed.success) throw new StateValueIntegrityError("invalid shared work index");
  return parsed.data.workIds;
}
function checkedWork(value: unknown): StudioSharedWorkRecord {
  const parsed = workSchema.safeParse(value);
  if (!parsed.success) throw new StateValueIntegrityError("invalid shared work record");
  return parsed.data;
}
async function rootOf(reader: Reader, accountId: string, asset: StudioAssetRef): Promise<string> {
  if (!studioAssetRefSchema.safeParse(asset).success) throw new StudioSharedRefused("not_found", "Asset not found.");
  try { studioProjectChain(await readStudioProjects(reader, accountId), asset.projectId); } catch { throw new StudioSharedRefused("not_found", "Asset not found."); }
  return studioLayerRoot(accountId, layerOf(asset));
}
async function openWorkOf(reader: Reader, root: string): Promise<StudioSharedWorkRecord[]> {
  const ids = checkedIndex(await reader.get(indexPath(root)));
  const records: StudioSharedWorkRecord[] = [];
  for (const workId of ids) records.push(checkedWork(await reader.get(workPath(root, workId))));
  return records.filter((work) => work.state === "queued");
}
/** Oldest first. The sort is stable, so work queued in one instant stays in the order it was queued in. */
const oldestFirst = (a: StudioSharedWorkRecord, b: StudioSharedWorkRecord): number => a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;

/** The open work of one asset, oldest first. */
export async function readStudioSharedWork(reader: Reader, accountId: string, asset: StudioAssetRef): Promise<readonly StudioSharedWorkRecord[]> {
  const root = await rootOf(reader, accountId, asset);
  return (await openWorkOf(reader, root)).filter((work) => sameJson(work.asset, asset)).sort(oldestFirst);
}

/** The projects an account holds: its own work and every project it made. */
async function projectIdsOf(reader: Reader, accountId: string): Promise<string[]> {
  return [STUDIO_OWN_PROJECT_ID, ...(await readStudioProjects(reader, accountId)).projects.map((project) => project.projectId)];
}

/** The open work of every project of the account, oldest first and at most 50: what the connected assistant is waiting to be asked. */
export async function listStudioSharedWork(reader: Reader, accountId: string): Promise<readonly StudioSharedWorkRecord[]> {
  const records: StudioSharedWorkRecord[] = [];
  for (const projectId of await projectIdsOf(reader, accountId)) records.push(...await openWorkOf(reader, studioLayerRoot(accountId, { kind: "project", projectId })));
  return records.filter((work) => work.accountId === accountId).sort(oldestFirst).slice(0, LIST_LIMIT);
}

/** One piece of work by its id, open or ended, or null. An id carries no project, so each project of the account is asked. */
export async function readStudioSharedWorkById(reader: Reader, accountId: string, workId: string): Promise<StudioSharedWorkRecord | null> {
  for (const projectId of await projectIdsOf(reader, accountId)) {
    const raw = await reader.get(workPath(studioLayerRoot(accountId, { kind: "project", projectId }), workId));
    if (raw === null) continue;
    const work = checkedWork(raw);
    if (work.accountId === accountId && work.asset.projectId === projectId && work.workId === workId) return work;
  }
  return null;
}

/** What one piece of work asks of the assistant: the notes it answers, in the person's words, and the request a `Make it` recorded. */
export interface StudioSharedWorkBrief {
  readonly workId: string;
  readonly kind: StudioSharedWorkRecord["kind"];
  readonly role: StudioAgentRoleId;
  readonly startedBy: StudioSharedWorkRecord["startedBy"];
  readonly createdAt: string;
  readonly notes: readonly { readonly noteId: string; readonly body: string }[];
  readonly request: Pick<SharedRequest, "requestId" | "kind" | "name" | "words" | "files"> | null;
}
export async function readStudioSharedWorkBrief(reader: Reader, accountId: string, work: StudioSharedWorkRecord): Promise<StudioSharedWorkBrief> {
  const root = await rootOf(reader, accountId, work.asset);
  const state = await readStudioAssetState(reader, accountId, work.asset);
  const notes = state.notes.filter((item) => work.noteIds.includes(item.note.id) && (item.state === "open" || item.state === "sent")).map((item) => ({ noteId: item.note.id, body: item.note.body }));
  let request: StudioSharedWorkBrief["request"] = null;
  if (work.startedBy.kind === "shared_request") {
    const stored = validateSharedRequest(await reader.get(requestPath(root, work.startedBy.id)));
    if (!stored.valid) throw new StateValueIntegrityError("invalid shared request");
    request = { requestId: stored.value.requestId, kind: stored.value.kind, name: stored.value.name, words: stored.value.words, files: stored.value.files };
  }
  return { workId: work.workId, kind: work.kind, role: work.role, startedBy: work.startedBy, createdAt: work.createdAt, notes, request };
}

/** The work an act asks for has one id for ever, so the same act always finds the work it queued, open or ended. */
const workIdOf = (act: StudioSharedWorkAct): string => `swk_${createHash("sha256").update(canonicalStateJson({ kind: act.kind, asset: act.asset, id: act.id })).digest("hex").slice(0, 32)}`;

/** The pointer of the asset's document now, or null before it has a first version. */
async function baseOf(reader: Reader, accountId: string, asset: StudioAssetRef): Promise<StudioSharedWorkRecord["base"]> {
  const pointer = await reader.get<StudioPointer>(studioLayerArtifactPointerPath(accountId, layerOf(asset), artifactOf(asset)));
  if (pointer === null) return null;
  if (!validateStudioPointer(pointer).valid || pointer.artifactId !== artifactOf(asset)) throw new StateValueIntegrityError("invalid artifact pointer");
  return studioPointerRemoved(pointer) ? null : { artifactId: pointer.artifactId, revision: pointer.revision, digest: pointer.digest };
}

/**
 * Queues the work one act asks for, in the transaction of the act that asks, so the two commit together or not at all. It reads
 * everything first and writes last, so the act may call it after its own reads and before its own writes. The same act finds the
 * work it queued. Nothing is queued while the account's work is set to the studio's own executor, which cannot make a shared asset.
 */
async function queueInTransaction(tx: StateTransaction, rt: Pick<StudioRuntime, "clock">, accountId: string, root: string, act: StudioSharedWorkAct, noteIds: readonly string[]): Promise<StudioSharedWorkStart> {
  if ((await readAgentExecutor(tx, accountId)).choice === "studio") return { kind: "not_built" };
  const base = await baseOf(tx, accountId, act.asset);
  const workId = workIdOf(act);
  const existing = await tx.get<unknown>(workPath(root, workId));
  const rawIndex = await tx.get<unknown>(indexPath(root));
  const ids = checkedIndex(rawIndex);
  if (existing !== null) return { kind: "exists", work: checkedWork(existing) };
  if (act.kind === "shared_request") {
    // A second request for the same new asset on the same version is the first asked again: it finds that work, so no work is left waiting on a version that has moved.
    for (const id of ids) {
      const open = checkedWork(await tx.get<unknown>(workPath(root, id)));
      if (open.state === "queued" && open.kind === "make" && sameJson(open.asset, act.asset) && sameJson(open.base, base)) return { kind: "exists", work: open };
    }
  }
  if (ids.length >= OPEN_WORK_LIMIT) throw new StudioSharedRefused("blocked", "This asset has more work open than the studio holds.");
  const work: StudioSharedWorkRecord = {
    workId, accountId, asset: act.asset, role: studioSharedMakerRole(act.asset), kind: act.kind === "shared_request" ? "make" : "revise",
    startedBy: { kind: act.kind, id: act.id }, base, noteIds: [...noteIds], contextDigest: studioDigest({ asset: act.asset, noteIds, startedBy: act.kind }),
    state: "queued", createdAt: timestamp(rt), doneAt: null, resultId: null,
  };
  const next = { workIds: [...ids, workId] };
  assertStateMutationBudget([work, next]);
  tx.create(workPath(root, workId), work);
  if (rawIndex === null) tx.create(indexPath(root), next); else tx.set(indexPath(root), next);
  return { kind: "queued", work };
}

/** Queues the work one act asks for, once, from the asset's state as it stands: the way back for an act whose work was never written. */
export async function advanceStudioSharedWork(rt: Pick<StudioRuntime, "db" | "clock">, accountId: string, act: StudioSharedWorkAct): Promise<StudioSharedWorkStart> {
  const root = await rootOf(rt.db, accountId, act.asset);
  return rt.db.transaction(async (tx) => {
    const existing = await tx.get<unknown>(workPath(root, workIdOf(act)));
    if (existing !== null) return { kind: "exists", work: checkedWork(existing) };
    let noteIds: string[] = [];
    if (act.kind !== "shared_request") {
      const state = await readStudioAssetState(tx, accountId, act.asset);
      if (act.kind === "asset_note") {
        if (!state.notes.some((item) => item.note.id === act.id && item.state === "open")) throw new StudioSharedRefused("not_found", "Note not found.");
        noteIds = [act.id];
      } else {
        if (state.sentBack?.proposalId !== act.id || state.sentBack.maker.kind !== "agent") throw new StudioSharedRefused("not_found", "Proposal not found.");
        noteIds = state.notes.filter((item) => item.state === "sent").map((item) => item.note.id);
      }
    }
    return queueInTransaction(tx, rt, accountId, root, act, noteIds);
  });
}

export interface StudioSharedAssetInput { readonly asset: StudioAssetRef; readonly kind: StudioSharedAssetKind; readonly name: string; readonly words: string | null; readonly files: readonly SharedRequest["files"][number][] }

/**
 * `Make it`: refuses a missing name or the client's files before anything is written. Otherwise the request and the work that
 * makes it are written in one transaction, so a refused or interrupted make leaves neither behind. The studio's own executor
 * cannot make a shared asset, so it refuses.
 */
export async function createStudioSharedAsset(rt: Pick<StudioRuntime, "db" | "clock">, accountId: string, person: StudioPerson, input: StudioSharedAssetInput): Promise<{ readonly requestId: string; readonly work: StudioSharedWorkRecord }> {
  if (person.kind !== "person" || person.accountId !== accountId) throw new StudioSharedRefused("not_found", "Asset not found.");
  const root = await rootOf(rt.db, accountId, input.asset);
  const name = input.name.trim();
  if (name === "") throw new StudioSharedWorkRefused("name_empty", "Give it a name.");
  if (!STUDIO_SHARED_ASSET_KINDS.includes(input.kind)) throw new StudioSharedWorkRefused("invalid_body", "Choose what to make.");
  if ((input.kind === "brand" || input.kind === "products") && input.files.length === 0) throw new StudioSharedWorkRefused("files_needed", "Add the client's files first.");
  // The asset must be one the project can hold: a request the proposal writer would always refuse is never queued.
  const holder = studioProjectChain(await readStudioProjects(rt.db, accountId), input.asset.projectId).at(-1)?.kind;
  if (holder === undefined || !studioSharedKindHolders(input.kind).includes(holder)) throw new StudioSharedWorkRefused("kind_not_here", "This kind cannot be shared there. Choose another place.");
  const requestId = `req_${randomBytes(16).toString("hex")}`;
  const request = validateSharedRequest({ schemaVersion: 1, requestId, asset: input.asset, kind: input.kind, name, words: input.words, files: input.files, createdAt: timestamp(rt), createdBy: person });
  if (!request.valid) throw new StudioSharedWorkRefused("invalid_body", "The request does not validate.");
  return rt.db.transaction(async (tx) => {
    const started = await queueInTransaction(tx, rt, accountId, root, { kind: "shared_request", asset: input.asset, id: requestId }, []);
    if (started.kind === "not_built") throw new StudioSharedWorkRefused("not_built", "The studio cannot make this kind yet.");
    // The request is written only with the work it starts; a request that finds work already open is that work's own.
    if (started.kind === "queued") tx.create(requestPath(root, requestId), request.value);
    return { requestId: started.kind === "queued" ? requestId : started.work.startedBy.id, work: started.work };
  });
}

/** What the assistant hands back for one piece of work: the whole new document, the note answers and who made it. */
export interface StudioSharedAgentOutput { readonly content: Json; readonly summary: string; readonly answers: readonly { readonly noteId: string; readonly body: string }[]; readonly clientId: string | null; /** The version the assistant made it from, checked against the document as it stands: work queued on an older version stays answerable. Absent, the version the work was queued on. */ readonly baseRevision?: number | null }

/**
 * A document the assistant made becomes a shared proposal (`maker.kind: "agent"`), the notes it answers are answered, and the
 * work ends and leaves the open index, all in the proposal's own transaction. The answers are to exactly the notes the work was
 * asked about and that are still open: a reply to one piece of work never closes another's note, and never leaves its own open.
 * Nothing is accepted: the person's call is still to make.
 */
export async function recordStudioSharedAgentOutput(rt: Pick<StudioRuntime, "db" | "clock">, accountId: string, work: StudioSharedWorkRecord, output: StudioSharedAgentOutput, fence: StudioSharedChangeFence): Promise<{ readonly proposalId: string }> {
  if (work.asset.type === "rights") throw new StudioSharedRefused("invalid_document", "A grant is recorded, never proposed.");
  const root = await rootOf(rt.db, accountId, work.asset);
  return proposeStudioSharedChange(rt, accountId, {
    asset: work.asset, maker: { kind: "agent", role: work.role, executor: "connected", model: null, clientId: output.clientId }, summary: output.summary,
    writes: [{ layer: layerOf(work.asset), artifactId: artifactOf(work.asset), type: work.asset.type, baseRevision: output.baseRevision === undefined ? work.base?.revision ?? null : output.baseRevision, content: output.content }],
    request: null, answers: output.answers,
    within: async (tx, proposalId) => {
      const current = checkedWork(await tx.get<unknown>(workPath(root, work.workId)));
      if (current.state !== "queued" || current.contextDigest !== work.contextDigest) throw new StudioSharedRefused("view_changed", "This work changed. Read it again.");
      const asked = (await readStudioAssetState(tx, accountId, current.asset)).notes.filter((item) => current.noteIds.includes(item.note.id) && (item.state === "open" || item.state === "sent")).map((item) => item.note.id).sort();
      const given = output.answers.map((answer) => answer.noteId).sort();
      if (!sameJson(given, asked)) throw new StudioSharedRefused("invalid_body", "Answer exactly the notes this work was asked about.");
      const ids = checkedIndex(await tx.get<unknown>(indexPath(root)));
      tx.set(workPath(root, work.workId), { ...current, state: "done", doneAt: timestamp(rt), resultId: proposalId });
      tx.set(indexPath(root), { workIds: ids.filter((id) => id !== work.workId) });
    },
  }, fence);
}

/** Ask for a change: pins the note, and on an accepted asset queues the revise the assistant answers, in the note's own transaction. A note on a waiting proposal is answered by its send back. */
export async function askStudioSharedChange(rt: StudioRuntime, accountId: string, person: StudioPerson, input: { readonly asset: StudioAssetRef; readonly viewDigest: string; readonly body: string }): Promise<{ readonly noteId: string; readonly work: StudioSharedWorkStart | null }> {
  const root = await rootOf(rt.db, accountId, input.asset);
  let work: StudioSharedWorkStart | null = null;
  const { noteId } = await pinStudioAssetNote(rt, accountId, person, input, async (tx, pinned) => {
    work = pinned.pending ? null : await queueInTransaction(tx, rt, accountId, root, { kind: "asset_note", asset: input.asset, id: pinned.noteId }, [pinned.noteId]);
  });
  return { noteId, work };
}

/** Send back a waiting proposal. When an agent made it, exactly one revise is queued for the notes it sent, in the decision's own transaction. */
export async function sendBackStudioSharedWork(rt: StudioRuntime, accountId: string, person: StudioPerson, input: { readonly asset: StudioAssetRef; readonly proposalId: string; readonly viewDigest: string }): Promise<StudioSharedWorkStart | null> {
  const root = await rootOf(rt.db, accountId, input.asset);
  let work: StudioSharedWorkStart | null = null;
  await sendBackStudioSharedProposal(rt, accountId, person, input, async (tx, sent) => {
    work = sent.maker.kind === "agent" ? await queueInTransaction(tx, rt, accountId, root, { kind: "send_back", asset: input.asset, id: input.proposalId }, sent.noteIds) : null;
  });
  return work;
}
