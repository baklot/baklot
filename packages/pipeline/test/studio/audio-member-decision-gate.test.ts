import { expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { StateDatabase } from "../../src/hosted/production-state.ts";
import { assertStudioAccessCurrent, studioAccessOf, studioInvitationPath, studioMemberIndexPath, type StudioAccess } from "../../src/hosted/studio/access.ts";
import { assertStudioConsentFence, prepareStudioDecisionConsent, StudioConsentHeld } from "../../src/hosted/studio/audio/consent-fence.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { closeStudioRecordingsForTest, openStudioRecordingsForTest, studioRecordingsOpen, studioRecordingsThrough } from "../../src/hosted/studio/audio/recording-gate.ts";
import { studioPolicyPath } from "../../src/hosted/studio/contract.ts";
import { planStudioInvitation, studioInvitationIndexPath, studioInviteeIndexPath } from "../../src/hosted/studio/invitations.ts";
import { memberFencedDatabase, memberRequestDatabase } from "../../src/hosted/studio/member-fence.ts";
import { readStudioPolicy } from "../../src/hosted/studio/production.ts";
import { AUDIO_CLOCK, AUDIO_HEX, audioRecordingFixture } from "./fixtures/audio-recording.ts";

const MEMBER = { kind: "person", accountId: "audio_member" } as const;
const OWNER_EMAIL = "owner@example.com";
const MEMBER_EMAIL = "member@example.com";

/** An invited approver of the fixture's production, with the invitation, the policy grant and the member index the access check reads. */
async function invitedApprover(w: Awaited<ReturnType<typeof audioRecordingFixture>>): Promise<StudioAccess> {
  const policy = await readStudioPolicy(w.db, w.address);
  const at = new Date(AUDIO_CLOCK()).toISOString();
  const plan = planStudioInvitation({
    address: w.address, owner: w.person, ownerEmail: OWNER_EMAIL, email: MEMBER_EMAIL, role: "approver",
    accountId: MEMBER.accountId, invitationId: "inv_fixture", policy, invitations: [], createdAt: at,
  });
  await w.db.transaction(async (tx) => {
    tx.set(`studioAccounts/${w.address.accountId}`, { format: "studio-account-v1", email: OWNER_EMAIL });
    tx.set(`studioAccounts/${MEMBER.accountId}`, { format: "studio-account-v1", email: MEMBER_EMAIL });
    tx.set(studioPolicyPath(w.address.accountId, w.address.productionId, policy.version), { ...policy, memberships: plan.memberships });
    tx.create(studioInvitationPath(w.address, plan.invitation.id), plan.invitation);
    tx.create(studioInvitationIndexPath(w.address), { ids: [plan.invitation.id] });
    tx.create(studioMemberIndexPath(MEMBER.accountId), { format: "studio-member-v1", productions: [{
      ownerAccountId: w.address.accountId, productionId: w.address.productionId, invitationId: plan.invitation.id, role: "approver",
    }] });
    tx.create(studioInviteeIndexPath(MEMBER_EMAIL), { format: "studio-invitee-v1", entries: [{
      ownerAccountId: w.address.accountId, productionId: w.address.productionId, invitationId: plan.invitation.id,
    }] });
  });
  const access = await studioAccessOf(w.db, { accountId: MEMBER.accountId, email: MEMBER_EMAIL }, w.address.productionId);
  expect(access.viewer).toEqual({ kind: "member", role: "approver" });
  await w.db.transaction((tx) => assertStudioAccessCurrent(tx, access));
  return access;
}

/** What a decision does with a take through this database: the snapshot it prepares, then the check inside the committing transaction. */
async function consentThrough(db: StateDatabase, w: Awaited<ReturnType<typeof audioRecordingFixture>>, refs: readonly { artifactId: string; revision: number; digest: string }[]): Promise<"covered" | string> {
  try {
    const fence = await prepareStudioDecisionConsent({ db }, w.address, { refs });
    await db.transaction((tx) => assertStudioConsentFence(tx, w.address, new Date(AUDIO_CLOCK()).toISOString(), fence));
    return "covered";
  } catch (error) {
    if (error instanceof StudioConsentHeld) return error.reason;
    throw error;
  }
}

for (const [name, wrap] of [
  ["prepare (memberFencedDatabase)", memberFencedDatabase],
  ["signed request (memberRequestDatabase)", memberRequestDatabase],
] as const) {
  test(`an invited approver's ${name} reads the take through the root's recording state`, async () => {
    const w = await audioRecordingFixture();
    try {
      await w.grant();
      const added = await addStudioRecording(w.rt, w.address, w.input);
      const refs = [{ artifactId: added.artifactId, revision: added.revision, digest: `sha256:${AUDIO_HEX}` }];
      const access = await invitedApprover(w);
      // The work-fenced database the front door hands them is a plain object over the store, registered as a pass-through.
      const fenced = studioRecordingsThrough({ get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db), transaction: w.db.transaction.bind(w.db) }, w.db);
      const member = wrap(fenced, access);
      // The root is open: the member's decision reads the consented take as covered, as the owner's does.
      expect(studioRecordingsOpen(member)).toBe(true);
      expect(await consentThrough(w.db, w, refs)).toBe("covered");
      expect(await consentThrough(member, w, refs)).toBe("covered");
      // The root is not open: the same take is held for recording, through the owner's database and the member's alike.
      closeStudioRecordingsForTest(w.db);
      expect(studioRecordingsOpen(member)).toBe(false);
      expect(await consentThrough(w.db, w, refs)).toBe("recordings_closed");
      expect(await consentThrough(member, w, refs)).toBe("recordings_closed");
      // A wrapper never opens a store: opening it again is the root's own act.
      openStudioRecordingsForTest(w.db);
      expect(studioRecordingsOpen(member)).toBe(true);
    } finally { await w.close(); }
  }, 60_000);
}

test("a member wrapper over a database that is not a registered store reads closed", () => {
  const root = new MemoryStateDatabase();
  openStudioRecordingsForTest(root);
  const unregistered: StateDatabase = { get: root.get.bind(root), listActions: root.listActions.bind(root), transaction: root.transaction.bind(root) };
  const access = { viewer: { kind: "member", role: "approver" } } as StudioAccess;
  expect(studioRecordingsOpen(memberFencedDatabase(unregistered, access))).toBe(false);
  expect(studioRecordingsOpen(memberRequestDatabase(unregistered, access))).toBe(false);
});
