import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import type { StudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, ProductionRepository, type Production, type StateDatabase } from "../../src/hosted/production-state.ts";
import { studioAccessOf, studioInvitationPath, studioMemberIndexPath, type StudioAccess } from "../../src/hosted/studio/access.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { INTENT_UNIT, studioDigest, studioPolicyPath, studioReviewConsumedPath, type StudioAssertionVerifier, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, finishStudioGateAction, recompileStudioPlan, startStudioIntent } from "../../src/hosted/studio/controller.ts";
import { studioPrepareStageDecision, studioRecordStageDecision, type StudioPrepareStageDecisionInput } from "../../src/hosted/studio/front-door.ts";
import { prepareStudioGreenlight, readStudioGreenlightView } from "../../src/hosted/studio/greenlight.ts";
import { planStudioInvitation, studioInvitationIndexPath, studioInviteeIndexPath } from "../../src/hosted/studio/invitations.ts";
import { loadStudioReviewState, openStudioReviewVersion, StudioDecisionRefused } from "../../src/hosted/studio/review.ts";
import { readStudioNotesCalls } from "../../src/hosted/studio/review-pages.ts";
import { readStudioReviewRefusals, recordStaleDecisionRefusal } from "../../src/hosted/studio/review-refusals.ts";
import { readScopedStudioStageView } from "../../src/hosted/studio/scope.ts";
import type { StudioStageViewOptions } from "../../src/hosted/studio/stage-view.ts";
import { StudioStageCallRefused } from "../../src/hosted/studio/stage-calls.ts";
import { seedStudioStarter } from "../../src/hosted/studio/starter.ts";
import { addGeneratedRevision } from "../../../../apps/studio/test/ledger-support.ts";
import { acceptStage } from "./fixtures/l-prod-world.ts";
import { runtimeWithFixedReadiness } from "./fixtures/readiness-port.ts";
import { gateReleaseFor } from "./fixtures/synthetic-production.ts";

/**
 * The refusal hook at the front door (08 section 8 row 1; W2-REVIEW): a stale greenlight recorded as a member is refused,
 * kept once as history, listed to the owner and not to the member, and gives nothing authority. The world is the member world
 * of epoch-pinned-writes.test.ts: an owner's ready greenlight with a member approver invited to it. Test-only.
 */

const NOW = Date.UTC(2026, 10, 23, 12);
const clock = () => NOW;
const accountId = "refusal-hook-owner";
const address = { accountId, productionId: "refusal-hook-film" };
const owner = { kind: "person" as const, accountId };
const OWNER_EMAIL = "refusal-hook-owner@example.com";
const MEMBER_ACCOUNT = "refusal-hook-member";
const MEMBER_EMAIL = "refusal-hook-member@example.com";
const INVITATION = "inv_refusal_hook_member";
const noGrants = async () => [];
const CREDENTIAL = "credential-refusal-hook";
const accepting: StudioAssertionVerifier = { async verify() { return { credentialId: CREDENTIAL }; } };
const rejecting: StudioAssertionVerifier = { async verify() { throw new Error("the assertion was refused"); } };

/** The owner's ready greenlight with a member approver invited to it, and both people's access read through the real paths. */
interface World {
  readonly db: MemoryStateDatabase;
  readonly rt: StudioRuntime;
  readonly options: StudioStageViewOptions;
  readonly input: StudioPrepareStageDecisionInput;
  readonly release: StudioGateRelease;
  readonly ownerAccess: StudioAccess;
  readonly access: StudioAccess;
}

async function memberWorld(): Promise<World> {
  const db = new MemoryStateDatabase();
  await seedStudioStarter(db, address, owner, { clock });
  await ensureStudioTitle(db, address, "Refusal hook");
  await ensureStudioIndexEntry(db, accountId, address.productionId, new Date(NOW).toISOString());
  const compiled = await recompileStudioPlan(db, address, { clock });
  if (compiled.failures.length > 0 || compiled.pointer === null) throw new Error(JSON.stringify(compiled.failures));
  const release = gateReleaseFor(address.productionId);
  await addGeneratedRevision(db, { ...address, now: NOW });
  await startStudioIntent(db, address, { clock });
  for (const [gate, authority] of [["plan", "instrument"], ["plan", "agent"], ["board", "instrument"]] as const) {
    const queued = await enqueueStudioGateAction(db, address, { unit: INTENT_UNIT, gate, authority }, { clock, maxClockSkewMs: 1000, release });
    const lease = await new ProductionRepository(db, accountId, { maxClockSkewMs: 1000, clock }).claim(address.productionId, queued.action.id, queued.production.revision, "runner", `claim-${queued.action.id}`, 60000);
    if (lease === null) throw new Error("gate fixture could not claim action");
    await finishStudioGateAction(db, address, { lease, expectedRevision: queued.production.revision, outcome: { result: "pass", evidenceId: queued.action.id, instrumentAvailable: true, detail: "refusal fixture" } }, { clock, maxClockSkewMs: 1000 });
  }
  await acceptStage(db, "references", release, address, owner);
  await acceptStage(db, "shot-plan", release, address, owner);
  const production = await db.get<Production>(hostedProductionPath(accountId, address.productionId));
  const policyVersion = (production?.state as Record<string, unknown> | undefined)?.["policyVersion"];
  if (typeof policyVersion !== "number") throw new Error("policy version is missing");
  const policyPath = studioPolicyPath(accountId, address.productionId, policyVersion);
  const policy = await db.get<StudioPolicySnapshot>(policyPath);
  if (policy === null) throw new Error("policy is missing");
  const plan = planStudioInvitation({
    address, owner, ownerEmail: OWNER_EMAIL, email: MEMBER_EMAIL, role: "approver", accountId: MEMBER_ACCOUNT,
    policy, invitationId: INVITATION, invitations: [], createdAt: new Date(NOW).toISOString(),
  });
  await db.transaction(async (tx) => {
    tx.set(policyPath, { ...policy, memberships: plan.memberships });
    tx.set(studioInvitationPath(address, INVITATION), plan.invitation);
    tx.set(studioInvitationIndexPath(address), { ids: [INVITATION] });
    tx.set(studioMemberIndexPath(MEMBER_ACCOUNT), {
      format: "studio-member-v1", productions: [{ ownerAccountId: accountId, productionId: address.productionId, invitationId: INVITATION, role: "approver" }],
    });
    tx.set(studioInviteeIndexPath(MEMBER_EMAIL), { format: "studio-invitee-v1", entries: [{ ownerAccountId: accountId, productionId: address.productionId, invitationId: INVITATION }] });
    tx.set(`studioAccounts/${accountId}`, { format: "studio-account-v1", email: OWNER_EMAIL });
    tx.set(`studioAccounts/${MEMBER_ACCOUNT}`, { format: "studio-account-v1", email: MEMBER_EMAIL });
  });
  const options = { reads: { release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
  const rt = { ...runtimeWithFixedReadiness({ db, clock, leaseMs: 60_000, maxClockSkewMs: 1000, isProven: () => false, interpreter: null }), release };
  const greenlight = await readStudioGreenlightView(db, address, release);
  if (!greenlight.ok) throw new Error(`greenlight fixture is not ready: ${JSON.stringify(greenlight.reasons)}`);
  await prepareStudioGreenlight(db, address, { actor: owner, release, viewingDigest: greenlight.digest }, { clock });
  const access = await studioAccessOf(db, { accountId: MEMBER_ACCOUNT, email: MEMBER_EMAIL }, address.productionId);
  const ownerAccess = await studioAccessOf(db, { accountId, email: OWNER_EMAIL }, address.productionId);
  const view = await readScopedStudioStageView(rt, access, "storyboard", options, noGrants);
  const input = {
    person: { kind: "person" as const, accountId: MEMBER_ACCOUNT }, stageId: "storyboard" as const, call: "accept" as const,
    viewDigest: view.viewDigest, access, ownerAgentGrants: noGrants,
  };
  return { db, rt, options, input, release, ownerAccess, access };
}

/** The board opened again with the content it has now: a new version that replaces the one a call was prepared on. */
async function reopenBoard(db: StateDatabase): Promise<void> {
  const state = await loadStudioReviewState(db, address);
  const number = state.head?.current["board|production"];
  const current = state.versions.find((record) => record.version.version === number);
  if (current === undefined) throw new Error("the board has no current review version");
  await openStudioReviewVersion(db, address, {
    stage: "board", subject: { kind: "production" }, binding: current.version.binding, eligibleReviewersByRole: current.version.eligibleReviewersByRole,
    viewingDigests: current.version.viewingDigests, workingDocumentsShown: current.version.workingDocumentsShown,
    openedAtProductionRevision: current.state.openedAtProductionRevision,
  }, { clock });
}

const recordAs = (world: World, challengeId: string, verifier: StudioAssertionVerifier) => studioRecordStageDecision(world.rt, address, {
  person: world.input.person, stageId: "storyboard", challengeId, response: { challengeId, credentialId: CREDENTIAL }, access: world.access,
}, { verifier }).then(() => "recorded", (error: unknown) => error);
const callLines = async (world: World, access: World["access"]): Promise<readonly string[]> =>
  (await readStudioNotesCalls(world.rt, access, world.options.reads, noGrants)).items.flatMap((item) => item.kind === "call" ? [item.text] : []);

describe("the refusal hook at the front door", () => {
  test("a stale greenlight is refused, kept once for the owner, listed to the owner only, and gives nothing authority", async () => {
    const world = await memberWorld();
    const stale = await studioPrepareStageDecision(world.rt, address, world.input, world.options);
    const other = await studioPrepareStageDecision(world.rt, address, world.input, world.options);
    await reopenBoard(world.db);
    const reviewBefore = await loadStudioReviewState(world.db, address);
    const greenlightBefore = await readStudioGreenlightView(world.db, address, world.release);

    // A call refused for another reason, though its version is stale too, is not kept as a stale call.
    const invalid = await recordAs(world, other.challengeId, rejecting);
    expect(invalid).toBeInstanceOf(Error);
    expect(Reflect.get(invalid as Error, "code")).toBe("invalid_assertion");
    expect(await readStudioReviewRefusals(world.db, address)).toEqual({ head: null, refusals: [] });

    // The stale call is refused with a stale code and kept: once, however often it is tried.
    const refused = await recordAs(world, stale.challengeId, accepting);
    expect(refused).toBeInstanceOf(Error);
    expect(refused).toBeInstanceOf(StudioDecisionRefused);
    expect(["version_superseded", "binding_moved"]).toContain(Reflect.get(refused as Error, "code"));
    await recordAs(world, stale.challengeId, accepting);
    const kept = await readStudioReviewRefusals(world.db, address);
    expect(kept.refusals).toHaveLength(1);
    expect(kept.refusals[0]).toMatchObject({
      stage: "board", code: "version_superseded", authority: "none", challengeId: stale.challengeId,
      actor: { kind: "person", accountId: MEMBER_ACCOUNT }, attempted: { kind: "decision", value: "approve" },
    });

    // It decided nothing and is no input to the greenlight or to the review state.
    expect(await loadStudioReviewState(world.db, address)).toEqual(reviewBefore);
    expect(reviewBefore.versions.flatMap((version) => version.decisions)).toEqual([]);
    expect(await world.db.get(studioReviewConsumedPath(accountId, address.productionId, stale.challengeId))).toBeNull();
    expect((await readStudioGreenlightView(world.db, address, world.release))).toEqual(greenlightBefore);

    // The owner's Notes & calls lists it, and the member's own list does not.
    const owners = (await callLines(world, world.ownerAccess)).filter((line) => line.includes("was refused"));
    expect(owners).toHaveLength(1);
    expect(owners[0]).toStartWith(`Storyboard: a call by ${MEMBER_EMAIL} on an earlier version was refused, `);
    expect((await callLines(world, world.access)).filter((line) => line.includes("was refused"))).toEqual([]);
  });

  test("a record refused for a candidate mismatch is not kept as a decision attempt, though its version is stale", async () => {
    const world = await memberWorld();
    const prepared = await studioPrepareStageDecision(world.rt, address, world.input, world.options);
    await reopenBoard(world.db);
    const outcome = await studioRecordStageDecision(world.rt, address, {
      person: world.input.person, stageId: "storyboard", challengeId: prepared.challengeId,
      response: { challengeId: prepared.challengeId, credentialId: CREDENTIAL }, access: world.access,
      candidate: { candidateId: "candidate-none", viewDigest: studioDigest("no candidate") },
    }, { verifier: accepting }).then(() => "recorded", (error: unknown) => error);
    expect(outcome).toBeInstanceOf(StudioStageCallRefused);
    expect(Reflect.get(outcome as Error, "code")).toBe("view_changed");
    expect(await readStudioReviewRefusals(world.db, address)).toEqual({ head: null, refusals: [] });
  });

  test("a binding refusal is listed to the owner without claiming an earlier version", async () => {
    const world = await memberWorld();
    const prepared = await studioPrepareStageDecision(world.rt, address, world.input, world.options);
    await recordStaleDecisionRefusal(world.rt, address, { challengeId: prepared.challengeId, actor: world.input.person, error: new StudioDecisionRefused("binding_moved", "the binding moved") });
    expect((await readStudioReviewRefusals(world.db, address)).refusals.map(({ code }) => code)).toEqual(["binding_moved"]);
    const owners = (await callLines(world, world.ownerAccess)).filter((line) => line.includes("was refused"));
    expect(owners).toHaveLength(1);
    expect(owners[0]).toStartWith(`Storyboard: a call by ${MEMBER_EMAIL} was refused because what it covered had changed, `);
    expect(owners[0]).not.toContain("earlier version");
  });
});

describe("what reads the refusals", () => {
  test("only the front door that keeps them, the owner's Notes & calls that lists them and the record itself mention them", () => {
    const root = fileURLToPath(new URL("../../src/hosted/studio", import.meta.url));
    const files = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? files(`${directory}/${entry.name}`) : entry.name.endsWith(".ts") ? [`${directory}/${entry.name}`] : []);
    const mentions = files(root).filter((file) => /review-refusals|reviewRefusal|ReviewRefusals|StaleDecisionRefusal/.test(readFileSync(file, "utf8")))
      .map((file) => file.slice(root.length + 1)).sort();
    expect(mentions).toEqual(["front-door.ts", "review-pages.ts", "review-refusals.ts"]);
  });
});
