import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { studioAssetRefSchema, type StudioAssetRef } from "../../../../core/src/studio/asset-ref.ts";
import { studioProjectChain } from "../../../../core/src/studio/projects.ts";
import { STUDIO_SHARED_ASSET_KINDS, validateSharedRequest, type SharedRequest, type StudioSharedAssetKind } from "../../../../core/src/studio/shared-request.ts";
import { digestSchema, timestampSchema } from "../../../../core/src/studio/common.ts";
import { studioAgentRoleIdSchema } from "../../../../core/src/studio/agent-charter.ts";
import type { StudioAgentRoleId } from "../../../../core/src/studio/agent-roles.ts";
import type { Json, StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, canonicalStateJson, StateValueIntegrityError } from "../state-values.ts";
import { readAgentExecutor } from "./agent-executor.ts";
import { studioDigest, type StudioPerson, type StudioRuntime } from "./contract.ts";
import { readStudioProjects } from "./projects.ts";
import { readStudioLayerArtifact, studioLayerRoot, type StudioLayer } from "./scope-store.ts";
import { pinStudioAssetNote, proposeStudioSharedChange, readStudioAssetState, sendBackStudioSharedProposal, StudioSharedRefused, type StudioSharedChangeFence } from "./shared-change.ts";
import type { StudioSharedAgentWork } from "./stage-executor.ts";

/**
 * Work owned by a shared asset (L-ASSETS S18). The studio starts it on four acts only: `Make it` (a shared request), a
 * note pinned on an accepted asset (Ask for a change), and a send back of a proposal an agent made. The connected assistant
 * claims it. The studio's own executor cannot: a library call spends only under the owner's fee approval, so nothing starts.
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
export type StudioSharedWorkRefusalCode = "name_empty" | "files_needed" | "not_built" | "invalid_body";
export class StudioSharedWorkRefused extends Error {
  constructor(readonly code: StudioSharedWorkRefusalCode, message: string) { super(message); this.name = "StudioSharedWorkRefused"; }
}

const OPEN_WORK_LIMIT = 200;
const b64 = (value: string): string => Buffer.from(value, "utf8").toString("base64url");
const layerOf = (asset: StudioAssetRef): StudioLayer => ({ kind: "project", projectId: asset.projectId });
/** The artifact a shared asset lives in: a product or an ident has its own, every other type is one document. */
const artifactOf = (asset: StudioAssetRef): string => asset.type === "product" || asset.type === "ident" ? `${asset.type}/${asset.key}` : asset.type;
const workPath = (root: string, workId: string): string => `${root}/agentWork/${b64(workId)}`;
const indexPath = (root: string): string => `${root}/agentWorkIndex/current`;
const requestPath = (root: string, requestId: string): string => `${root}/sharedRequests/${requestId}`;
const timestamp = (rt: Pick<StudioRuntime, "clock">): string => new Date((rt.clock ?? Date.now)()).toISOString();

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
async function rootOf(rt: Pick<StudioRuntime, "db">, accountId: string, asset: StudioAssetRef): Promise<string> {
  if (!studioAssetRefSchema.safeParse(asset).success) throw new StudioSharedRefused("not_found", "Asset not found.");
  try { studioProjectChain(await readStudioProjects(rt.db, accountId), asset.projectId); } catch { throw new StudioSharedRefused("not_found", "Asset not found."); }
  return studioLayerRoot(accountId, layerOf(asset));
}

/** The open work of one asset, oldest first. */
export async function readStudioSharedWork(rt: Pick<StudioRuntime, "db">, accountId: string, asset: StudioAssetRef): Promise<readonly StudioSharedWorkRecord[]> {
  const root = await rootOf(rt, accountId, asset);
  const records = await Promise.all(checkedIndex(await rt.db.get(indexPath(root))).map(async (workId) => checkedWork(await rt.db.get(workPath(root, workId)))));
  return records.filter((work) => work.state === "queued" && canonicalStateJson(work.asset) === canonicalStateJson(asset));
}

/**
 * Queues the work one act asks for, once: the same act finds the work it queued. Nothing is queued while the account's work is
 * set to the studio's own executor, which cannot make a shared asset.
 */
export async function advanceStudioSharedWork(rt: Pick<StudioRuntime, "db" | "clock">, accountId: string, act: StudioSharedWorkAct): Promise<StudioSharedWorkStart> {
  const root = await rootOf(rt, accountId, act.asset);
  if ((await readAgentExecutor(rt.db, accountId)).choice === "studio") return { kind: "not_built" };
  const state = await readStudioAssetState(rt.db, accountId, act.asset);
  const current = await readStudioLayerArtifact(rt.db, accountId, layerOf(act.asset), artifactOf(act.asset));
  let noteIds: string[] = [];
  if (act.kind === "asset_note") {
    if (!state.notes.some((item) => item.note.id === act.id && item.state === "open")) throw new StudioSharedRefused("not_found", "Note not found.");
    noteIds = [act.id];
  } else if (act.kind === "send_back") {
    if (state.sentBack?.proposalId !== act.id || state.sentBack.maker.kind !== "agent") throw new StudioSharedRefused("not_found", "Proposal not found.");
    noteIds = state.notes.filter((item) => item.state === "sent").map((item) => item.note.id);
  }
  const base = current === null ? null : { artifactId: current.pointer.artifactId, revision: current.pointer.revision, digest: current.pointer.digest };
  const workId = `swk_${createHash("sha256").update(canonicalStateJson({ kind: act.kind, asset: act.asset, id: act.id })).digest("hex").slice(0, 32)}`;
  const work: StudioSharedWorkRecord = {
    workId, accountId, asset: act.asset, role: studioSharedMakerRole(act.asset), kind: act.kind === "shared_request" ? "make" : "revise",
    startedBy: { kind: act.kind, id: act.id }, base, noteIds, contextDigest: studioDigest({ asset: act.asset, base, noteIds, startedBy: act.kind }),
    state: "queued", createdAt: timestamp(rt), doneAt: null, resultId: null,
  };
  return rt.db.transaction(async (tx) => {
    const existing = await tx.get<unknown>(workPath(root, workId));
    const ids = checkedIndex(await tx.get<unknown>(indexPath(root)));
    if (existing !== null) return { kind: "exists" as const, work: checkedWork(existing) };
    if (ids.length >= OPEN_WORK_LIMIT) throw new StudioSharedRefused("blocked", "This asset has more work open than the studio holds.");
    const next = { workIds: [...ids, workId] };
    assertStateMutationBudget([work, next]);
    tx.create(workPath(root, workId), work);
    if (ids.length === 0) tx.create(indexPath(root), next); else tx.set(indexPath(root), next);
    return { kind: "queued" as const, work };
  });
}

export interface StudioSharedAssetInput { readonly asset: StudioAssetRef; readonly kind: StudioSharedAssetKind; readonly name: string; readonly words: string | null; readonly files: readonly SharedRequest["files"][number][] }

/**
 * `Make it`: refuses a missing name or the client's files, and a kind the studio cannot make yet. Otherwise it records the
 * request and queues the work that makes it. A refusal writes nothing.
 */
export async function createStudioSharedAsset(rt: Pick<StudioRuntime, "db" | "clock">, accountId: string, person: StudioPerson, input: StudioSharedAssetInput): Promise<{ readonly requestId: string; readonly work: StudioSharedWorkRecord }> {
  if (person.kind !== "person" || person.accountId !== accountId) throw new StudioSharedRefused("not_found", "Asset not found.");
  const root = await rootOf(rt, accountId, input.asset);
  const name = input.name.trim();
  if (name === "") throw new StudioSharedWorkRefused("name_empty", "Give it a name.");
  if (!STUDIO_SHARED_ASSET_KINDS.includes(input.kind)) throw new StudioSharedWorkRefused("invalid_body", "Choose what to make.");
  if ((input.kind === "brand" || input.kind === "products") && input.files.length === 0) throw new StudioSharedWorkRefused("files_needed", "Add the client's files first.");
  if ((await readAgentExecutor(rt.db, accountId)).choice === "studio") throw new StudioSharedWorkRefused("not_built", "The studio cannot make this kind yet.");
  const requestId = `req_${randomBytes(16).toString("hex")}`;
  const request = validateSharedRequest({ schemaVersion: 1, requestId, asset: input.asset, kind: input.kind, name, words: input.words, files: input.files, createdAt: timestamp(rt), createdBy: person });
  if (!request.valid) throw new StudioSharedWorkRefused("invalid_body", "The request does not validate.");
  await rt.db.transaction(async (tx: StateTransaction) => { tx.create(requestPath(root, requestId), request.value); });
  const started = await advanceStudioSharedWork(rt, accountId, { kind: "shared_request", asset: input.asset, id: requestId });
  if (started.kind === "not_built") throw new StudioSharedWorkRefused("not_built", "The studio cannot make this kind yet.");
  return { requestId, work: started.work };
}

/** What the assistant hands back for one piece of work: the whole new document, the note answers and who made it. */
export interface StudioSharedAgentOutput { readonly content: Json; readonly summary: string; readonly answers: readonly { readonly noteId: string; readonly body: string }[]; readonly clientId: string | null }

/**
 * A document the assistant made becomes a shared proposal (`maker.kind: "agent"`), the notes it answers are answered, and the
 * work ends, all in the proposal's own transaction. Nothing is accepted: the person's call is still to make.
 */
export async function recordStudioSharedAgentOutput(rt: Pick<StudioRuntime, "db" | "clock">, accountId: string, work: StudioSharedWorkRecord, output: StudioSharedAgentOutput, fence: StudioSharedChangeFence): Promise<{ readonly proposalId: string }> {
  if (work.asset.type === "rights") throw new StudioSharedRefused("invalid_document", "A grant is recorded, never proposed.");
  const root = await rootOf(rt, accountId, work.asset);
  return proposeStudioSharedChange(rt, accountId, {
    asset: work.asset, maker: { kind: "agent", role: work.role, executor: "connected", model: null, clientId: output.clientId }, summary: output.summary,
    writes: [{ layer: layerOf(work.asset), artifactId: artifactOf(work.asset), type: work.asset.type, baseRevision: work.base?.revision ?? null, content: output.content }],
    request: null, answers: output.answers,
    within: async (tx, proposalId) => {
      const current = checkedWork(await tx.get<unknown>(workPath(root, work.workId)));
      if (current.state !== "queued" || current.contextDigest !== work.contextDigest) throw new StudioSharedRefused("view_changed", "This work changed. Read it again.");
      tx.set(workPath(root, work.workId), { ...current, state: "done", doneAt: timestamp(rt), resultId: proposalId });
    },
  }, fence);
}

/** Ask for a change: pins the note, and on an accepted asset queues the revise the assistant answers. A note on a waiting proposal is answered by its send back. */
export async function askStudioSharedChange(rt: StudioRuntime, accountId: string, person: StudioPerson, input: { readonly asset: StudioAssetRef; readonly viewDigest: string; readonly body: string }): Promise<{ readonly noteId: string; readonly work: StudioSharedWorkStart | null }> {
  const { noteId } = await pinStudioAssetNote(rt, accountId, person, input);
  if ((await readStudioAssetState(rt.db, accountId, input.asset)).pending !== null) return { noteId, work: null };
  return { noteId, work: await advanceStudioSharedWork(rt, accountId, { kind: "asset_note", asset: input.asset, id: noteId }) };
}

/** Send back a waiting proposal. When an agent made it, exactly one revise is queued for the notes it sent. */
export async function sendBackStudioSharedWork(rt: StudioRuntime, accountId: string, person: StudioPerson, input: { readonly asset: StudioAssetRef; readonly proposalId: string; readonly viewDigest: string }): Promise<StudioSharedWorkStart | null> {
  await sendBackStudioSharedProposal(rt, accountId, person, input);
  const sent = (await readStudioAssetState(rt.db, accountId, input.asset)).sentBack;
  if (sent?.proposalId !== input.proposalId || sent.maker.kind !== "agent") return null;
  return advanceStudioSharedWork(rt, accountId, { kind: "send_back", asset: input.asset, id: input.proposalId });
}
