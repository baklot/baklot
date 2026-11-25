/**
 * #283: a held gate that has never run is not a blocker for work the owner already authorized, and every other outstanding action
 * still serializes. A reviewed continuation that waits only for the owner's own in-flight work keeps waiting instead of being held again.
 * Local fakes only: the records are written to a memory database and no provider is reached.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath, StateConflict, type Action, type Json } from "../../src/hosted/production-state.ts";
import { studioSerializingActions, type StudioAddress } from "../../src/hosted/studio/controller-core.ts";
import { parseStudioGateActionPayload, StudioFollowOnWaiting, studioAuthorizedInFlight, studioHeldInertGate } from "../../src/hosted/studio/held-gates.ts";
import { STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeActPath, studioResumeHoldPath, type StudioReviewedResumeAct } from "../../src/hosted/studio/resume-hold.ts";

const ACCOUNT = "account-held-inert";
const PRODUCTION = "production-held-inert";
const address: StudioAddress = { accountId: ACCOUNT, productionId: PRODUCTION };
const EPOCH = "11111111-1111-4111-8111-111111111111";
const EARLIER = "22222222-2222-4222-8222-222222222222";
const person = { kind: "person" as const, accountId: ACCOUNT };
const AT = "2026-11-24T10:00:00.000Z";
const DIGEST = `sha256:${"a".repeat(64)}`;

function release(over: Partial<StudioReviewedResumeAct> = {}): StudioReviewedResumeAct {
  return {
    format: "studio-resume-act-v2", act: "resume", holdId: EPOCH, previewDigest: DIGEST, at: AT, by: person, instrumentGates: [],
    approvedHeadroomMicros: 0, journal: [], afterWork: [], rendererWaits: [], agentWork: [], ...over,
  };
}

let counter = 0;
/** A pending, never-claimed, unpaid gate an earlier hold created, which the baseline release does not name. */
function gate(over: Partial<Action> & { authority?: "instrument" | "agent" } = {}): Action {
  const { authority, ...rest } = over;
  const id = `gate-${++counter}`;
  const payload = {
    format: STUDIO_GATE_ACTION_FORMAT, authority: authority ?? "instrument", cost: "free", gate: "plan", unitId: "intent", unitKind: "intent",
    binding: { artifactDigest: DIGEST, inputDigest: DIGEST, rubricDigest: DIGEST, configDigest: DIGEST, controlDigest: DIGEST, implementationDigest: DIGEST },
    planRevision: 1, planDigest: DIGEST,
  };
  return {
    id, productionId: PRODUCTION, kind: STUDIO_GATE_ACTION_KIND, paid: false, payload: payload as unknown as Json, fingerprint: `fingerprint-${id}`,
    status: "pending", epoch: 0, owner: null, claimId: null, expiresAtMs: null, authorizedEpoch: EARLIER, createdAtMs: 1, updatedAtMs: 1, result: null, ...rest,
  };
}

/** Work the owner's current epoch created. */
function authorizedWork(over: Partial<Action> = {}): Action {
  const id = `work-${++counter}`;
  return {
    id, productionId: PRODUCTION, kind: "studio.generate", paid: true, payload: {} as Json, fingerprint: `fingerprint-${id}`, status: "running", epoch: 1,
    owner: "runner-1", claimId: `claim-${id}`, expiresAtMs: 9_000_000, authorizedEpoch: EPOCH, createdAtMs: 1, updatedAtMs: 1, result: null, ...over,
  };
}

async function world(options: { actions: readonly Action[]; hold?: "released" | "held" | "none"; act?: Json | object | "none" }): Promise<MemoryStateDatabase> {
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => {
    for (const action of options.actions) tx.set(hostedActionPath(ACCOUNT, action.id), action as unknown as Json);
    const state = options.hold ?? "released";
    if (state !== "none") {
      const base = { format: STUDIO_RESUME_HOLD_FORMAT, holdId: EPOCH, archivedAt: AT, archivedBy: person, source: { kind: "pause_act", id: "pause-1" } };
      tx.set(studioResumeHoldPath(address), (state === "held"
        ? { ...base, state: "held" }
        : { ...base, state: "released", release: { at: AT, by: person, previewDigest: DIGEST }, wake: "done" }) as unknown as Json);
      if (options.act !== "none") tx.set(studioResumeActPath(address, EPOCH), (options.act ?? release()) as unknown as Json);
    }
  });
  return db;
}

const idsOf = (actions: readonly Action[]) => actions.map((action) => action.id).sort();

describe("studioHeldInertGate: only a held gate with no claim, payment, binding or listing is inert", () => {
  test("the baseline held gate is inert, and an agent gate is inert while the release names no agent work", () => {
    expect(studioHeldInertGate(gate(), EPOCH, release())).toBe(true);
    expect(studioHeldInertGate(gate({ authority: "agent" }), EPOCH, release())).toBe(true);
    expect(studioHeldInertGate(gate({ authorizedEpoch: null }), EPOCH, release())).toBe(true);
    expect(studioHeldInertGate(gate({ authorizedEpoch: EPOCH, releaseHoldId: EPOCH }), EPOCH, release())).toBe(true);
  });
  const blocking: readonly (readonly [string, () => boolean])[] = [
    ["a running action", () => studioHeldInertGate(gate({ status: "running" }), EPOCH, release())],
    ["a claimed owner", () => studioHeldInertGate(gate({ owner: "runner-1" }), EPOCH, release())],
    ["a claim id", () => studioHeldInertGate(gate({ claimId: "claim-1" }), EPOCH, release())],
    ["a claimed epoch", () => studioHeldInertGate(gate({ epoch: 1 }), EPOCH, release())],
    ["a lease deadline, however long ago it passed", () => studioHeldInertGate(gate({ expiresAtMs: 1 }), EPOCH, release())],
    ["an expired lease whose provider outcome is unknown", () => studioHeldInertGate(gate({ status: "running", epoch: 2, owner: "runner-1", claimId: "claim-2", expiresAtMs: 1 }), EPOCH, release())],
    ["a paid action", () => studioHeldInertGate(gate({ paid: true }), EPOCH, release())],
    ["a claim-time work epoch", () => studioHeldInertGate(gate({ workEpoch: EARLIER }), EPOCH, release())],
    ["bound agent work", () => studioHeldInertGate(gate({ studioWorkId: `work_${"b".repeat(64)}` }), EPOCH, release())],
    ["a Make-again handoff", () => studioHeldInertGate(gate({ studioWorkHandoff: { fromWorkId: "x" } as never }), EPOCH, release())],
    ["a renderer source", () => studioHeldInertGate(gate({ studioRendererSource: { logicalStepId: "s", actionId: "a", inputDigest: DIGEST } }), EPOCH, release())],
    ["a study source", () => studioHeldInertGate(gate({ studioStudySource: { stageId: "storyboard", trigger: "call:1", logicalStepId: "s", inputDigest: DIGEST } }), EPOCH, release())],
    ["another kind of action", () => studioHeldInertGate(gate({ kind: "studio.generate" }), EPOCH, release())],
    ["a gate created under the current epoch", () => studioHeldInertGate(gate({ authorizedEpoch: EPOCH }), EPOCH, release())],
    ["an instrument gate the release names", () => {
      const named = gate();
      return studioHeldInertGate(named, EPOCH, release({ instrumentGates: [{ actionId: named.id, fingerprint: named.fingerprint }] }));
    }],
    ["malformed provenance", () => studioHeldInertGate(gate({ authorizedEpoch: "not-an-epoch" }), EPOCH, release())],
    ["a production with no hold epoch", () => studioHeldInertGate(gate({ authorizedEpoch: null }), null, release())],
    ["a release that cannot be read", () => studioHeldInertGate(gate(), EPOCH, null)],
    ["a gate a release created and names", () => {
      const named = gate({ authorizedEpoch: EPOCH, releaseHoldId: EPOCH });
      return studioHeldInertGate(named, EPOCH, release({ instrumentGates: [{ actionId: named.id, fingerprint: named.fingerprint }] }));
    }],
    ["a read the release names", () => {
      const named = gate({ authority: "agent" });
      return studioHeldInertGate(named, EPOCH, release({ approvalReads: [{ actionId: named.id, fingerprint: named.fingerprint }] as never }));
    }],
    ["an agent gate while the release names agent work", () => studioHeldInertGate(gate({ authority: "agent" }), EPOCH,
      release({ agentWork: [{ workId: `work_${"c".repeat(64)}`, inputBindingDigest: DIGEST, executor: "assistant" }] }))],
  ];
  for (const [name, inert] of blocking) test(`${name} keeps the gate serializing`, () => expect(inert()).toBe(false));

  test("a gate named for another action or another fingerprint stays inert", () => {
    const held = gate();
    expect(studioHeldInertGate(held, EPOCH, release({ instrumentGates: [{ actionId: "gate-other", fingerprint: held.fingerprint }, { actionId: held.id, fingerprint: "other" }].sort((a, b) => a.actionId.localeCompare(b.actionId)) }))).toBe(true);
  });
});

describe("studioHeldInertGate: a gate whose payload cannot be recognized is never inert", () => {
  // Firestore's listActions returns the stored document as an Action without checking its payload, so the lease fields alone
  // say nothing about what the action is. Only a payload every reader of a gate recognizes can classify it as one that never ran.
  const valid = (): Record<string, unknown> => ({ ...(gate().payload as Record<string, unknown>) });
  const without = (key: string): Record<string, unknown> => { const payload = valid(); delete payload[key]; return payload; };
  const bound = (over: Record<string, unknown>): Record<string, unknown> => ({ ...valid(), binding: { ...(valid().binding as Record<string, unknown>), ...over } });
  const unrecognized: readonly (readonly [string, unknown])[] = [
    ["a payload that is gone", null], ["a text payload", "gate"], ["a number payload", 7], ["a list as the payload", [valid()]], ["an empty payload", {}],
    ["another format", { ...valid(), format: "studio-gate-action-v0" }], ["no format", without("format")],
    ["an authority that is neither", { ...valid(), authority: "human" }], ["no authority", without("authority")], ["an authority that is not text", { ...valid(), authority: 1 }],
    ["no unit", without("unitId")], ["a unit that is not text", { ...valid(), unitId: 5 }],
    ["no gate", without("gate")], ["a gate that is not text", { ...valid(), gate: ["script-review"] }],
    ["no binding", without("binding")], ["a binding that is gone", { ...valid(), binding: null }], ["a list as the binding", { ...valid(), binding: [] }], ["a text binding", { ...valid(), binding: "bound" }],
    ["a gate the engine does not name", { ...valid(), gate: "script-review" }], ["no unit kind", without("unitKind")], ["a unit kind the studio does not have", { ...valid(), unitKind: "reel" }],
    ["a unit the studio does not know", { ...valid(), unitId: "reel-1" }], ["a unit that is not of the kind the payload says", { ...valid(), unitKind: "shot" }],
    ["a cost no instrument has", { ...valid(), cost: "paid" }],
    ["an empty binding", { ...valid(), binding: {} }], ["a binding without a digest", bound({ controlDigest: undefined })], ["a binding digest that is empty", bound({ inputDigest: "" })], ["a binding digest that is not text", bound({ rubricDigest: 7 })],
    ["no plan revision", without("planRevision")], ["a plan revision that is not a whole number", { ...valid(), planRevision: 1.5 }], ["a negative plan revision", { ...valid(), planRevision: -1 }],
    ["no plan digest", without("planDigest")], ["a plan digest that is empty", { ...valid(), planDigest: "" }],
    ["a binding digest that is not a digest", bound({ artifactDigest: "a" })], ["a binding digest in capitals", bound({ inputDigest: `sha256:${"A".repeat(64)}` })],
    ["a binding digest one digit short", bound({ configDigest: `sha256:${"a".repeat(63)}` })], ["a binding digest of another algorithm", bound({ rubricDigest: `sha512:${"a".repeat(64)}` })],
    ["a binding digest with text after it", bound({ controlDigest: `${DIGEST} ` })], ["an implementation digest that is not a digest", bound({ implementationDigest: "implementation" })],
    ["a plan digest that is not a digest", { ...valid(), planDigest: "g" }], ["a plan digest one digit short", { ...valid(), planDigest: `sha256:${"a".repeat(63)}` }],
  ];
  for (const [name, payload] of unrecognized) {
    test(`${name} keeps the gate serializing, whatever its lease fields say`, () => {
      expect(studioHeldInertGate(gate({ payload: payload as Json }), EPOCH, release())).toBe(false);
      expect(studioHeldInertGate(gate({ payload: payload as Json }), EPOCH, release({ agentWork: [{ workId: `work_${"c".repeat(64)}`, inputBindingDigest: DIGEST, executor: "assistant" }] }))).toBe(false);
    });
  }

  test("Resume reads a gate through the same parser: it accepts the valid payload and refuses every payload above", () => {
    expect(parseStudioGateActionPayload(valid())).toMatchObject({ gate: "plan", unitId: "intent", unitKind: "intent", authority: "instrument", planRevision: 1 });
    for (const [name, payload] of unrecognized) expect({ name, parsed: parseStudioGateActionPayload(payload) }).toEqual({ name, parsed: null });
    const resume = readFileSync(new URL("../../src/hosted/studio/production-resume.ts", import.meta.url), "utf8");
    expect(resume).toContain("parseStudioGateActionPayload(action.payload)");
    expect(resume).not.toMatch(/typeof payload\.gate !== "string"|payload\.authority !== "agent" &&/);
  });

  test("the same gate with a recognizable payload is inert, so the refusals above are the payload's alone", () => {
    expect(studioHeldInertGate(gate({ payload: valid() as Json }), EPOCH, release())).toBe(true);
    expect(studioHeldInertGate(gate({ payload: { ...valid(), authority: "agent" } as Json }), EPOCH, release())).toBe(true);
  });

  test("a persisted gate with an unrecognized payload keeps serializing the production, beside one that never ran", async () => {
    const gone = gate({ payload: null as unknown as Json });
    const foreign = gate({ payload: { format: "studio-gate-action-v0", authority: "instrument", gate: "script-review", unitId: "intent", binding: {} } as Json });
    const inert = gate();
    const db = await world({ actions: [gone, foreign, inert] });
    expect(idsOf(await studioSerializingActions(db, address))).toEqual(idsOf([gone, foreign]));
    expect(await db.get<Action>(hostedActionPath(ACCOUNT, gone.id))).toEqual(gone);
  });
});

describe("studioAuthorizedInFlight: a reviewed continuation waits only for work the owner authorized", () => {
  test("work created under the current epoch and a named gate wait", () => {
    expect(studioAuthorizedInFlight(authorizedWork(), EPOCH, false)).toBe(true);
    expect(studioAuthorizedInFlight(authorizedWork({ status: "pending", epoch: 0, owner: null, claimId: null, expiresAtMs: null }), EPOCH, false)).toBe(true);
    expect(studioAuthorizedInFlight(gate({ authorizedEpoch: EPOCH }), EPOCH, true)).toBe(true);
  });
  test("retained work, an unnamed gate, a settled action and malformed provenance stay held", () => {
    expect(studioAuthorizedInFlight(authorizedWork({ authorizedEpoch: EARLIER }), EPOCH, false)).toBe(false);
    expect(studioAuthorizedInFlight(authorizedWork({ releaseHoldId: EPOCH }), EPOCH, false)).toBe(false);
    expect(studioAuthorizedInFlight(gate(), EPOCH, false)).toBe(false);
    expect(studioAuthorizedInFlight(gate({ authorizedEpoch: EPOCH }), EPOCH, false)).toBe(false);
    expect(studioAuthorizedInFlight(authorizedWork({ status: "succeeded" }), EPOCH, false)).toBe(false);
    expect(studioAuthorizedInFlight(authorizedWork({ authorizedEpoch: "not-an-epoch" }), EPOCH, false)).toBe(false);
  });
  test("the waiting signal is a conflict, so a caller that does not know it still treats it as one", () => {
    const waiting = new StudioFollowOnWaiting();
    expect(waiting).toBeInstanceOf(StateConflict);
    expect(waiting.name).toBe("StudioFollowOnWaiting");
  });
});

describe("studioSerializingActions: what still blocks generation, locks and reviewed replans", () => {
  test("a held gate that never ran no longer blocks, and its record is untouched", async () => {
    const held = gate();
    const db = await world({ actions: [held] });
    expect(await studioSerializingActions(db, address)).toEqual([]);
    expect(await db.get<Action>(hostedActionPath(ACCOUNT, held.id))).toEqual(held);
  });

  test("authorized work in flight keeps serializing, with or without a held gate beside it", async () => {
    const running = authorizedWork();
    const db = await world({ actions: [gate(), running, gate({ authority: "agent" })] });
    expect(idsOf(await studioSerializingActions(db, address))).toEqual([running.id]);
  });

  test("a claimed, paid, listed or lease-expired gate keeps serializing; only the never-run held gate drops out", async () => {
    const claimed = gate({ status: "running", epoch: 1, owner: "runner-1", claimId: "claim-1", expiresAtMs: 9_000_000 });
    const expired = gate({ status: "running", epoch: 3, owner: "runner-2", claimId: "claim-3", expiresAtMs: 1 });
    const paid = gate({ paid: true });
    const listed = gate();
    const inert = gate();
    const db = await world({ actions: [claimed, expired, paid, listed, inert], act: release({ instrumentGates: [{ actionId: listed.id, fingerprint: listed.fingerprint }] }) });
    expect(idsOf(await studioSerializingActions(db, address))).toEqual(idsOf([claimed, expired, paid, listed]));
  });

  test("with no hold epoch every outstanding action serializes", async () => {
    const held = gate({ authorizedEpoch: null });
    const db = await world({ actions: [held], hold: "none" });
    expect(idsOf(await studioSerializingActions(db, address))).toEqual([held.id]);
  });

  test("a paused production serializes everything", async () => {
    const held = gate();
    const db = await world({ actions: [held], hold: "held" });
    expect(idsOf(await studioSerializingActions(db, address))).toEqual([held.id]);
  });

  test("a release that cannot be read, or that another owner wrote, serializes everything", async () => {
    const held = gate();
    expect(idsOf(await studioSerializingActions(await world({ actions: [held], act: "none" }), address))).toEqual([held.id]);
    expect(idsOf(await studioSerializingActions(await world({ actions: [held], act: { ...release(), format: "studio-resume-act-v1" } as unknown as Json }), address))).toEqual([held.id]);
    expect(idsOf(await studioSerializingActions(await world({ actions: [held], act: { ...release(), previewDigest: `sha256:${"d".repeat(64)}` } as unknown as Json }), address))).toEqual([held.id]);
  });

  test("a restart reads the same records and reaches the same answer", async () => {
    const held = gate();
    const running = authorizedWork();
    const db = await world({ actions: [held, running] });
    const first = idsOf(await studioSerializingActions(db, address));
    const second = idsOf(await studioSerializingActions(db, address));
    expect(second).toEqual(first);
    expect(second).toEqual([running.id]);
  });
});
