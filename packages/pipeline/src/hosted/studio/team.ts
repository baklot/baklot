/**
 * Team (L-K 4.3): the owner, the people invited with what each does, the agents that work on the production, and every
 * change to the team, read from the invitation records and the stage registry. It is a read: inviting and removing are the
 * invitation routes', which write through the membership primitive.
 */
import { STUDIO_AGENT_ROLES } from "../../../../core/src/studio/agent-roles.ts";
import type { StudioInvitedRole } from "../../../../core/src/studio/invitation.ts";
import { normalizedEmailSchema } from "../../../../core/src/studio/common.ts";
import type { StateDatabase } from "../production-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import { assertStudioAccessCurrent, type StudioAccess } from "./access.ts";
import { readStudioInvitationRecords } from "./invitations.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "./stage-registry.ts";
import { studioDayMonth } from "./stage-view.ts";
import { parseStudioTitle, studioTitlePath } from "./title.ts";
import { assertWorkspaceReader, readStudioProductionKind, readStudioWorkspaceScope } from "./workspace.ts";

/** The most changes the page lists, newest first. */
const CHANGES_SHOWN = 50;

export interface StudioTeamView {
  readonly productionId: string;
  readonly title: string;
  readonly owner: { readonly email: string };
  /** The people who hold a grant, oldest invitation first. A withdrawn invitation is a change, not a person. */
  readonly people: readonly { readonly invitationId: string; readonly email: string; readonly role: StudioInvitedRole; readonly invitedAt: string; readonly when: string }[];
  /** The agent roles that make or read a stage of this production, in phase order, once each. Empty for an import. */
  readonly agents: readonly { readonly label: string; readonly does: string }[];
  readonly changes: readonly { readonly at: string; readonly text: string }[];
  /** True for the owner: Remove and Invite someone are theirs. A delegate reads the same page without them. */
  readonly mayManage: boolean;
  readonly imported: boolean;
}

async function agentsOf(db: StateDatabase, access: StudioAccess): Promise<StudioTeamView["agents"]> {
  const registry = loadStudioStageRegistry();
  const { scope } = await readStudioWorkspaceScope(db, access.address);
  const seen = new Set<string>();
  const agents: { label: string; does: string }[] = [];
  const add = (role: keyof typeof STUDIO_AGENT_ROLES): void => {
    if (seen.has(role)) return;
    seen.add(role);
    agents.push({ label: STUDIO_AGENT_ROLES[role].label, does: STUDIO_AGENT_ROLES[role].does });
  };
  for (const base of registry.inPhaseOrder) {
    const { definition, notApplicable } = effectiveStageDefinition(registry, base.id, scope);
    if (notApplicable !== null) continue;
    if (definition.maker.kind === "agent") add(definition.maker.role);
    for (const role of definition.readers) add(role);
  }
  return agents;
}

/**
 * The team of a production, for the owner and a delegate. Every other member and anyone else is refused as for a page that
 * does not exist. The invitations, their withdrawals, the title and the access are read in one snapshot.
 */
export async function readStudioTeam(db: StateDatabase, access: StudioAccess, timeZone = "UTC"): Promise<StudioTeamView> {
  assertWorkspaceReader(access);
  const { address } = access;
  const imported = (await readStudioProductionKind(db, address)) === "imported";
  const { title, records, emails } = await db.transaction(async (tx) => {
    await assertStudioAccessCurrent(tx, access);
    const stored = await tx.get<unknown>(studioTitlePath(address.accountId, address.productionId));
    if (stored === null) throw new StateValueIntegrityError("the production has no title record");
    const read = await readStudioInvitationRecords(tx, address);
    const known = new Map<string, string>([[address.accountId, access.ownerEmail]]);
    for (const record of read) {
      const by = record.withdrawal?.by.accountId;
      if (by === undefined || known.has(by)) continue;
      const account = await tx.get<{ readonly format?: unknown; readonly email?: unknown }>(`studioAccounts/${by}`);
      if (account?.format !== "studio-account-v1" || typeof account.email !== "string" || !normalizedEmailSchema.safeParse(account.email).success) {
        throw new StateValueIntegrityError("a withdrawal names an account with no address");
      }
      known.set(by, account.email);
    }
    return { title: parseStudioTitle(stored), records: read, emails: known };
  });
  const agents = imported ? [] : await agentsOf(db, access);
  await db.transaction((tx) => assertStudioAccessCurrent(tx, access));
  const emailOf = (accountId: string): string => {
    const email = emails.get(accountId);
    if (email === undefined) throw new StateValueIntegrityError("an invitation names an account with no address");
    return email;
  };
  const day = (iso: string): string => studioDayMonth(iso, timeZone);
  const people = records.filter((record) => !record.withdrawn)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .map((record) => ({ invitationId: record.id, email: record.email, role: record.role, invitedAt: record.createdAt, when: day(record.createdAt) }));
  const changes = records.flatMap((record) => [
    { at: record.createdAt, text: `${day(record.createdAt)}: ${emailOf(record.invitedBy.accountId)} invited ${record.email} as ${record.role}.` },
    ...(record.withdrawal === null ? [] : [{ at: record.withdrawal.at, text: `${day(record.withdrawal.at)}: ${emailOf(record.withdrawal.by.accountId)} removed ${record.email}.` }]),
  ]).sort((a, b) => b.at.localeCompare(a.at)).slice(0, CHANGES_SHOWN);
  return { productionId: address.productionId, title, owner: { email: access.ownerEmail }, people, agents, changes, mayManage: access.viewer.kind === "owner", imported };
}
