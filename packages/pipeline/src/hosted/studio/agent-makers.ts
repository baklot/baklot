import { studioAgentCandidateIdSchema, studioAgentCandidateSchema } from "../../../../core/src/studio/agent-work.ts";
import type { StudioAgentCharter } from "../../../../core/src/studio/agent-charter.ts";
import { validateChangeProposal, validateChangeRequest } from "../../../../core/src/studio/change-proposal.ts";
import { artifactIdSchema, digestSchema, positiveIntegerSchema } from "../../../../core/src/studio/common.ts";
import { validateStudioRevision, type StudioRevision } from "../../../../core/src/studio/revision.ts";
import { studioProjectChain } from "../../../../core/src/studio/projects.ts";
import { studioWriteLayerSchema, validateSharedProposal, type SharedProposal } from "../../../../core/src/studio/shared-proposal.ts";
import { StateConflict } from "../production-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import { agentCandidatePath } from "./agent-records.ts";
import { STUDIO_REMOVED_DIGEST } from "./artifact-store.ts";
import { studioArtifactRevisionPath, studioDigest, studioProposalPath, type StudioEffectiveSource } from "./contract.ts";
import type { StudioReader } from "./controller-core.ts";
import { STUDIO_PROPOSAL_FORMAT } from "./kind.ts";
import { studioLayerArtifactRevisionPath, studioLayerRoot, type StudioLayer, type StudioWriteLayer } from "./scope-store.ts";
import { checkedStudioProjects, studioPlacementOf, studioProjectsPath } from "./projects.ts";
import { decisionOf, proposalPath } from "./shared-change.ts";

export type StudioMakerRow = Pick<StudioEffectiveSource, "layer" | "artifactId" | "revision" | "digest">;
export interface StudioAgentMakers {
  readonly roles: ReadonlySet<StudioAgentCharter["role"]>;
  readonly unknown: string | null;
  readonly fences: ReadonlyMap<string, string>;
}

type MakerMemo = Map<string, Promise<StudioAgentMakers>>;
// A revision path identifies one immutable revision. Retain its expected digest alongside the memoized promise,
// so a second row naming the same path with a different digest cannot reuse a successful resolution.
const memoDigests = new WeakMap<Promise<StudioAgentMakers>, string>();
// Concurrent roots sharing a memo resolve in order, so malformed cross-root cycles cannot wait on each other.
const memoTails = new WeakMap<MakerMemo, Promise<void>>();

function emptyMakers(unknown: string | null = null): StudioAgentMakers {
  return { roles: new Set(), unknown, fences: new Map() };
}

function combineMakers(items: readonly StudioAgentMakers[]): StudioAgentMakers {
  const roles = new Set<StudioAgentCharter["role"]>();
  const fences = new Map<string, string>();
  let unknown: string | null = null;
  for (const item of items) {
    for (const role of item.roles) roles.add(role);
    if (unknown === null) unknown = item.unknown;
    for (const [path, digest] of item.fences) {
      const previous = fences.get(path);
      if (previous !== undefined && previous !== digest) throw new StateConflict("view_changed");
      fences.set(path, digest);
    }
  }
  return { roles, unknown, fences };
}

function sameLayer(a: StudioWriteLayer, b: StudioWriteLayer): boolean {
  if (a.kind === "project" && b.kind === "project") return a.projectId === b.projectId;
  return a.kind === "production" && b.kind === "production" && a.productionId === b.productionId;
}

function revisionPath(accountId: string, row: StudioMakerRow): string {
  if (typeof accountId !== "string" || accountId.length === 0 || Buffer.byteLength(accountId, "utf8") > 500
    || row === null || typeof row !== "object" || !studioWriteLayerSchema.safeParse(row.layer).success
    || !artifactIdSchema.safeParse(row.artifactId).success || !positiveIntegerSchema.safeParse(row.revision).success
    || !digestSchema.safeParse(row.digest).success
    || (row.layer.kind === "production" && Buffer.byteLength(row.layer.productionId, "utf8") > 500)) {
    throw new StateValueIntegrityError("invalid maker source identity");
  }
  return row.layer.kind === "production"
    ? studioArtifactRevisionPath(accountId, row.layer.productionId, row.artifactId, row.revision)
    : studioLayerArtifactRevisionPath(accountId, row.layer, row.artifactId, row.revision);
}

function parentRow(row: StudioMakerRow, revision: StudioRevision, required: boolean): StudioMakerRow | null {
  if (revision.parentRevision === null || revision.baseDigest === null) {
    if (required) throw new StateValueIntegrityError("copy has no parent revision");
    return null;
  }
  if (revision.parentRevision >= revision.revision) throw new StateValueIntegrityError("copy parent is not earlier than the revision");
  return { layer: row.layer, artifactId: row.artifactId, revision: revision.parentRevision, digest: revision.baseDigest };
}

function sameAssetLayer(proposal: SharedProposal, layer: StudioLayer): boolean {
  return proposal.asset.projectId === layer.projectId;
}

async function sharedProposalAt(reader: StudioReader, root: string, layer: StudioLayer, proposalId: string, row: StudioMakerRow, revision: StudioRevision): Promise<SharedProposal | null> {
  const raw = await reader.get<unknown>(proposalPath(root, proposalId));
  if (raw === null) {
    if (await decisionOf(reader, root, proposalId) !== null) throw new StateValueIntegrityError("shared maker decision has no proposal");
    return null;
  }
  const checked = validateSharedProposal(raw);
  if (!checked.valid || checked.value.proposalId !== proposalId || !sameAssetLayer(checked.value, layer)) {
    throw new StateValueIntegrityError("invalid shared maker proposal");
  }
  const proposal = checked.value;
  const decision = await decisionOf(reader, root, proposalId);
  const matching = decision?.revisions.filter((item) => sameLayer(item.layer, row.layer) && item.artifactId === row.artifactId
    && item.revision === row.revision && item.digest === row.digest) ?? [];
  if (decision === null || decision.outcome !== "accepted" || matching.length !== 1
    || revision.author.kind !== "person" || decision.actor.accountId !== revision.author.accountId) {
    throw new StateValueIntegrityError("shared maker decision does not name the revision");
  }
  const writes = proposal.writes.filter((item) => sameLayer(item.layer, row.layer) && item.artifactId === row.artifactId);
  const write = writes[0];
  if (writes.length !== 1 || write === undefined || proposal.asset.type !== revision.type || write.type !== revision.type
    || write.baseRevision !== revision.parentRevision || write.baseDigest !== revision.baseDigest
    || row.revision !== (write.baseRevision ?? 0) + 1
    || ("remove" in write ? STUDIO_REMOVED_DIGEST : write.after) !== revision.digest) {
    throw new StateValueIntegrityError("shared maker proposal does not name the revision");
  }
  return proposal;
}

function personProposalMatches(raw: unknown, accountId: string, productionId: string, proposalId: string, revision: StudioRevision): boolean {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)
    || !("request" in raw) || !("proposal" in raw) || !("format" in raw) || !("validation" in raw)) return false;
  const request = validateChangeRequest(raw.request);
  const proposal = validateChangeProposal(raw.proposal);
  if (raw.format !== STUDIO_PROPOSAL_FORMAT || !request.valid || !proposal.valid) return false;
  const target = request.value.target;
  const proposed = proposal.value.target;
  const validation = raw.validation;
  return request.value.productionId === productionId && request.value.author.kind === "person"
    && request.value.author.accountId === accountId && proposal.value.proposalId === proposalId
    && proposal.value.requestId === request.value.requestId && proposal.value.status !== "refused" && proposal.value.status !== "expired"
    && target.artifactId === revision.artifactId && target.baseRevision === revision.parentRevision && target.baseDigest === revision.baseDigest
    && revision.revision === target.baseRevision + 1 && proposed.artifactId === target.artifactId
    && proposed.baseRevision === target.baseRevision && proposed.baseDigest === target.baseDigest
    && validation !== null && typeof validation === "object" && !Array.isArray(validation) && "ok" in validation && validation.ok === true;
}

async function sharedMaker(reader: StudioReader, accountId: string, row: StudioMakerRow, revision: StudioRevision, proposal: SharedProposal, memo: MakerMemo, active: Set<string>): Promise<StudioAgentMakers> {
  if (proposal.maker.kind === "agent") return { roles: new Set([proposal.maker.role]), unknown: null, fences: new Map() };
  if (proposal.maker.kind === "person") return emptyMakers();
  const parent = parentRow(row, revision, row.layer.kind === "production");
  const results: StudioAgentMakers[] = [];
  if (parent !== null) results.push(await resolveRow(reader, accountId, parent, memo, active));
  if (row.layer.kind !== "production") {
    const writes = proposal.writes.filter((write) => write.layer.kind === "production" && write.artifactId === row.artifactId);
    if (writes.length === 0) throw new StateValueIntegrityError("shared copy has no production source");
    for (const write of writes) {
      if (write.layer.kind !== "production" || write.type !== revision.type || write.baseRevision === null || write.baseDigest === null) {
        throw new StateValueIntegrityError("invalid shared copy source");
      }
      results.push(await resolveRow(reader, accountId, { layer: write.layer, artifactId: write.artifactId, revision: write.baseRevision, digest: write.baseDigest }, memo, active));
    }
  }
  return combineMakers(results);
}

async function resolveRevision(reader: StudioReader, accountId: string, row: StudioMakerRow, path: string, memo: MakerMemo, active: Set<string>): Promise<StudioAgentMakers> {
  const checked = validateStudioRevision(await reader.get<unknown>(path));
  if (!checked.valid || checked.value.artifactId !== row.artifactId || checked.value.revision !== row.revision || checked.value.digest !== row.digest) {
    throw new StateValueIntegrityError("invalid maker revision");
  }
  const revision = checked.value;
  if (revision.copiedFrom !== undefined) {
    const { productionId, artifactId, revision: sourceRevision, digest } = revision.copiedFrom;
    return resolveRow(reader, accountId, { layer: { kind: "production", productionId }, artifactId, revision: sourceRevision, digest }, memo, active);
  }
  if (revision.origin === "human_edit" || revision.origin === "generation") return emptyMakers();
  if (revision.origin === "agent_proposal") {
    if (row.layer.kind !== "production") throw new StateValueIntegrityError("agent proposal is not a production revision");
    const id = studioAgentCandidateIdSchema.safeParse(revision.proposalId);
    if (!id.success) throw new StateValueIntegrityError("agent revision has no candidate identity");
    const address = { accountId, productionId: row.layer.productionId };
    const candidatePath = agentCandidatePath(address, id.data);
    const raw = await reader.get<unknown>(candidatePath);
    const candidate = studioAgentCandidateSchema.safeParse(raw);
    if (!candidate.success || candidate.data.productionId !== address.productionId || candidate.data.candidateId !== id.data
      || candidate.data.state !== "accepted" || !candidate.data.documents.some((document) => document.artifactId === revision.artifactId)) {
      throw new StateValueIntegrityError("agent revision has no matching accepted candidate");
    }
    return { roles: new Set([candidate.data.role]), unknown: null, fences: new Map([[candidatePath, studioDigest(raw)]]) };
  }
  if (revision.origin === "change_request") {
    if (revision.author.kind !== "person" || revision.author.accountId !== accountId) throw new StateValueIntegrityError("invalid change revision author");
    const id = revision.proposalId!;
    if (row.layer.kind !== "production") {
      const root = studioLayerRoot(accountId, row.layer);
      const proposal = await sharedProposalAt(reader, root, row.layer, id, row, revision);
      if (proposal === null) throw new StateValueIntegrityError("shared revision has no proposal");
      return sharedMaker(reader, accountId, row, revision, proposal, memo, active);
    }
    const projectsPath = studioProjectsPath(accountId);
    const projectsRaw = await reader.get<unknown>(projectsPath);
    const projects = projectsRaw === null ? null : checkedStudioProjects(projectsRaw);
    const placement = projects === null ? null : studioPlacementOf(projects, row.layer.productionId);
    const roots: StudioLayer[] = placement === null || projects === null ? []
      : studioProjectChain(projects, placement.projectId).map((project) => ({ kind: "project", projectId: project.projectId }));
    const shared: SharedProposal[] = [];
    for (const layer of roots) {
      const proposal = await sharedProposalAt(reader, studioLayerRoot(accountId, layer), layer, id, row, revision);
      if (proposal !== null) shared.push(proposal);
    }
    const rawPerson = await reader.get<unknown>(studioProposalPath(accountId, row.layer.productionId, id));
    if (shared.length + (rawPerson === null ? 0 : 1) !== 1) throw new StateValueIntegrityError("ambiguous or missing change maker proposal");
    let resolved: StudioAgentMakers;
    if (rawPerson !== null) {
      if (!personProposalMatches(rawPerson, accountId, row.layer.productionId, id, revision)) throw new StateValueIntegrityError("invalid person maker proposal");
      resolved = emptyMakers();
    } else resolved = await sharedMaker(reader, accountId, row, revision, shared[0]!, memo, active);
    const fences = new Map(resolved.fences);
    fences.set(projectsPath, studioDigest(projectsRaw));
    return { ...resolved, fences };
  }
  if (revision.origin === "transform") {
    if (row.layer.kind !== "production") return emptyMakers("copy source not recorded");
    if (revision.author.kind === "system" && revision.author.component === "studio.scope-migration") {
      return resolveRow(reader, accountId, parentRow(row, revision, true)!, memo, active);
    }
    if (revision.author.kind === "system" && revision.author.component === "studio.edit-decision" && row.artifactId === "edit-decision") {
      const inputs = revision.inputs ?? [];
      if (inputs.length !== 2 || !inputs.some((input) => input.artifactId === "timeline") || !inputs.some((input) => input.artifactId === "sound-edit")) {
        return emptyMakers("edit decision inputs not recorded");
      }
      const makers: StudioAgentMakers[] = [];
      for (const input of inputs) makers.push(await resolveRow(reader, accountId, { ...row, ...input }, memo, active));
      return combineMakers(makers);
    }
    return emptyMakers();
  }
  throw new StateValueIntegrityError("unsupported maker revision origin");
}

async function resolveRow(reader: StudioReader, accountId: string, row: StudioMakerRow, memo: MakerMemo, active: Set<string>): Promise<StudioAgentMakers> {
  const path = revisionPath(accountId, row);
  if (active.has(path)) throw new StateValueIntegrityError("cyclic maker provenance");
  const cached = memo.get(path);
  if (cached !== undefined) {
    if (memoDigests.get(cached) !== row.digest) throw new StateValueIntegrityError("conflicting maker revision digest");
    return cached;
  }
  active.add(path);
  const promise = resolveRevision(reader, accountId, row, path, memo, active);
  memo.set(path, promise);
  memoDigests.set(promise, row.digest);
  try {
    return await promise;
  } finally {
    active.delete(path);
  }
}

/** Resolve one stored source row; use a fresh memo for each read or transaction. */
export function agentRowMakers(reader: StudioReader, accountId: string, row: StudioMakerRow, memo: MakerMemo = new Map()): Promise<StudioAgentMakers> {
  const previous = memoTails.get(memo);
  const result = previous === undefined
    ? resolveRow(reader, accountId, row, memo, new Set())
    : previous.then(() => resolveRow(reader, accountId, row, memo, new Set()));
  memoTails.set(memo, result.then(() => { }, () => { }));
  return result;
}

/** Resolve all actual source rows, preserving every maker and the first unknown source. */
export async function agentRowsMakers(reader: StudioReader, accountId: string, rows: readonly StudioMakerRow[]): Promise<StudioAgentMakers> {
  const memo: MakerMemo = new Map();
  const active = new Set<string>();
  const results: StudioAgentMakers[] = [];
  for (const row of rows) results.push(await resolveRow(reader, accountId, row, memo, active));
  return combineMakers(results);
}
