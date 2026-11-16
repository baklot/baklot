import { describe, expect, test } from "bun:test";
import { STUDIO_INVITATION_SCHEMA_SHA256, studioInvitationDefValidators, validateInvitation, validateInvitationWithdrawal } from "../../src/studio/invitation.ts";
import { readJson } from "./harness.ts";
import { runMirrorAgreement, zodMirror } from "./mirror-agreement.ts";

runMirrorAgreement("contracts/studio/invitation.schema.json", zodMirror(validateInvitation, studioInvitationDefValidators), STUDIO_INVITATION_SCHEMA_SHA256);

describe("production invitations", () => {
  test("only the three grantable roles are accepted", () => {
    const invitation = readJson("contracts/studio/invitation/valid-approver.json") as Record<string, unknown>;
    for (const role of ["approver", "screener", "delegate"]) {
      expect(validateInvitation({ ...invitation, role }).valid).toBe(true);
    }
    for (const role of ["owner", "director", "editor"]) {
      expect(validateInvitation({ ...invitation, role }).valid).toBe(false);
    }
  });

  test("invitation authors and withdrawals must be people", () => {
    const invitation = readJson("contracts/studio/invitation/valid-approver.json") as Record<string, unknown>;
    const withdrawal = readJson("contracts/studio/invitation/valid-withdrawal.json") as Record<string, unknown>;
    const agent = { kind: "agent", clientId: "assistant", onBehalfOf: "acct_owner" };
    expect(validateInvitation({ ...invitation, invitedBy: agent }).valid).toBe(false);
    expect(validateInvitationWithdrawal({ ...withdrawal, by: agent }).valid).toBe(false);
  });

  test("invitation ids require a nonempty record id and no extra fields", () => {
    const invitation = readJson("contracts/studio/invitation/valid-approver.json") as Record<string, unknown>;
    expect(validateInvitation({ ...invitation, id: "inv_" }).valid).toBe(false);
    expect(validateInvitation({ ...invitation, id: `inv_${"a".repeat(128)}` }).valid).toBe(true);
    expect(validateInvitation({ ...invitation, id: `inv_${"a".repeat(129)}` }).valid).toBe(false);
    expect(validateInvitation({ ...invitation, withdrawn: true }).valid).toBe(false);
  });
});
