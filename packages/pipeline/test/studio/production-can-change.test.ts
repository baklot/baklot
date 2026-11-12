import { describe, expect, test } from "bun:test";
import type { ArtifactRef, EngineGate, Principal } from "../../../core/src/studio/common.ts";
import { validateStudioPolicySnapshot, type StudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import {
  ProductionRepository,
  StateConflict,
  hostedActionPath,
  hostedProductionPath,
  type Json,
  type Lease,
  type Production,
  type StateDatabase,
  type StateTransaction,
} from "../../src/hosted/production-state.ts";
import { INTENT_UNIT, studioDigest, studioHeadPath } from "../../src/hosted/studio/contract.ts";
import { loadStudioArtifacts, readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import {
  enqueueStudioGateAction,
  finishStudioGateAction,
  loadStudioBindingState,
  readStudioWorkflow,
  recompileStudioPlan,
  replanStudioProduction,
  startStudioIntent,
  type StudioWorkflowView,
} from "../../src/hosted/studio/controller.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { studioArtifactCurrency, studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { F1_PRODUCTION_ID, f1Artifacts, f1Documents, f1Policy } from "./fixtures/synthetic-production.ts";

/**
 * The done-when of Phase C1 (14-build-plan.md C1), on fixture F1 in MemoryStateDatabase, with no vendor call. The seven
 * steps run in order and share one database: a failing step names the reason its assertion states.
 */

const ACCOUNT = "f1-account";
const PRODUCTION = F1_PRODUCTION_ID;
const ADDRESS = { accountId: ACCOUNT, productionId: PRODUCTION };
const BUDGET = 5_000_000;
const CLOCK_MS = Date.UTC(2026, 10, 11, 9, 0, 0);
const clock = () => CLOCK_MS;
const SKEW_MS = 1_000;
const LEASE_MS = 60_000;
const OPTIONS = { clock, maxClockSkewMs: SKEW_MS };
const PERSON: Principal = { kind: "person", accountId: "f1-owner" };
const RENDERER: Principal = { kind: "system", component: "studio.render" };
const COMPOSER: Principal = { kind: "system", component: "studio.compose" };
const GENERATOR = {
  provider: "fixture",
  model: "fixture-board",
  parametersDigest: studioDigest("fixture parameters"),
  promptDigest: studioDigest("fixture prompt"),
  catalogRevision: studioDigest("fixture catalog"),
};
const SHOTS = ["f1-s1", "f1-s2", "f1-s3"];
const EDITED_SHOT = "shot-contract/f1-s2";

let db: StateDatabase;
/** The plan digest recorded in step 4, which step 7 must reproduce. */
let planDigestAtStep4 = "";

/** F1 with the intent gates the done-when needs: plan (instrument and agent), board and animatic (instrument). */
function intentPolicy(): StudioPolicySnapshot {
  const digest = (char: string) => `sha256:${char.repeat(64)}`;
  const intentGate = (gate: string, authorities: string[], instrument: string) => ({
    station: "intent",
    unitKind: "intent",
    gate,
    authorities,
    instruments: [{ id: instrument, marking: "required" }],
    rubricDigest: digest("6"),
    configDigest: digest("7"),
    implementationDigest: digest("8"),
    controls: [],
  });
  const base = f1Policy();
  const parsed = validateStudioPolicySnapshot({
    ...base,
    gates: [intentGate("plan", ["instrument", "agent"], "plan_checks"), intentGate("board", ["instrument"], "board_checks"), intentGate("animatic", ["instrument"], "animatic_checks"), ...base.gates],
  });
  if (!parsed.valid) throw new Error(`intent policy does not validate: ${JSON.stringify(parsed.failures)}`);
  return parsed.value;
}

/** Writes every F1 document, as a person does, against an empty store. */
async function writeF1Documents(store: StateDatabase): Promise<void> {
  for (const doc of f1Documents()) {
    await writeStudioArtifact(
      store,
      { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: doc.artifactId, type: doc.type, baseRevision: null, content: doc.content, author: PERSON, origin: "human_edit", summary: `F1 ${doc.artifactId}` },
      { clock },
    );
  }
  const series = f1Artifacts().find((artifact) => artifact.type === "series-state");
  await writeStudioArtifact(
    store,
    { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "series-state", type: "series-state", baseRevision: null, content: series!.content, author: PERSON, origin: "human_edit", summary: "F1 series state" },
    { clock },
  );
}

/** The F1 content of one document as authored, for restoring it byte for byte. */
function authoredContent(artifactId: string): Json {
  const doc = f1Documents().find((item) => item.artifactId === artifactId);
  if (doc === undefined) throw new Error(`F1 has no ${artifactId}`);
  return doc.content;
}

async function currentRevision(artifactId: string): Promise<number> {
  const read = await readStudioArtifact(db, { accountId: ACCOUNT, productionId: PRODUCTION, artifactId });
  if (read === null) throw new Error(`${artifactId} is not written`);
  return read.pointer.revision;
}

/** The media ownership a revision needs (L13): the owned-artifact record and this production's grant. */
async function grantMedia(digest: string): Promise<void> {
  await db.transaction(async (tx) => {
    tx.create(hostedArtifactPath(ACCOUNT, digest), { digest, mediaType: "image/png", bytes: 4096, verifiedAtMs: CLOCK_MS });
    tx.create(hostedArtifactProductionGrantPath(ACCOUNT, digest, PRODUCTION), { digest, productionId: PRODUCTION });
  });
}

/** A fixture digest for a media revision: no bytes exist, only the digest the store verifies against its grant. */
const mediaDigest = (artifactId: string): string => studioDigest({ media: artifactId, revision: 1 });
const operationId = (text: string): string => `operation-${studioDigest(text).slice(7)}`;

async function inputDigestOf(artifactId: string): Promise<string> {
  const result = studioArtifactInputDigest(await loadStudioBindingState(db, ADDRESS), artifactId);
  if (!result.ok) throw new Error(`${artifactId} has no input digest: ${result.reasons.join("; ")}`);
  return result.digest;
}

async function refsOf(artifactIds: readonly string[]): Promise<ArtifactRef[]> {
  const artifacts = await loadStudioArtifacts(db, ADDRESS);
  return artifactIds.map((artifactId) => {
    const artifact = artifacts.find((item) => item.artifactId === artifactId);
    if (artifact === undefined) throw new Error(`${artifactId} is not written`);
    return { artifactId: artifact.artifactId, revision: artifact.revision, digest: artifact.digest };
  });
}

/** The production document, the controller head and one action, as the store holds them. */
async function fenceOf(actionId: string): Promise<Json> {
  return {
    production: (await db.get(hostedProductionPath(ACCOUNT, PRODUCTION))) as Json,
    head: (await db.get(studioHeadPath(ACCOUNT, PRODUCTION))) as Json,
    action: (await db.get(hostedActionPath(ACCOUNT, actionId))) as Json,
  };
}

/** Enqueues one intent gate action, claims it, and finishes it with a pass. Nothing else is outstanding. */
async function passGate(gate: EngineGate, authority: "instrument" | "agent"): Promise<void> {
  const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate, authority }, OPTIONS);
  const lease = await new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock }).claim(
    PRODUCTION,
    enqueued.action.id,
    enqueued.production.revision,
    "runner",
    `claim-${enqueued.action.id}`,
    LEASE_MS,
  );
  if (lease === null) throw new Error(`${gate}/${authority} could not be claimed`);
  const finished = await finishStudioGateAction(
    db,
    ADDRESS,
    { lease, expectedRevision: enqueued.production.revision, outcome: { result: "pass", evidenceId: `ev-${gate}-${authority}`, instrumentAvailable: true, detail: "fixture pass" } },
    OPTIONS,
  );
  expect(finished.production.revision).toBe(enqueued.production.revision + 1);
}

function intentGate(view: StudioWorkflowView, gate: string) {
  const intent = view.graph!.stations.find((station) => station.id === "intent")!;
  return intent.units.find((unit) => unit.id === "intent")!.gates.find((item) => item.id === gate)!;
}

function currentOf(view: StudioWorkflowView, artifactId: string): boolean {
  const entry = view.currency.find((item) => item.artifactId === artifactId);
  if (entry === undefined) throw new Error(`no currency reported for ${artifactId}`);
  return entry.current;
}

describe("Phase C1 done-when: a production that can change (F1)", () => {
  test("step 1: commission, write the contract documents, recompile (plan revision 1), start intent", async () => {
    db = new MemoryStateDatabase();
    await commissionStudioProduction(db, { accountId: ACCOUNT, productionId: PRODUCTION, budgetLimitMicros: BUDGET, policy: intentPolicy() }, { clock });
    await writeF1Documents(db);

    const compiled = await recompileStudioPlan(db, ADDRESS, { clock });
    expect(compiled.changed).toBe(true);
    expect(compiled.failures).toEqual([]);
    expect(compiled.pointer?.revision).toBe(1);

    const started = await startStudioIntent(db, ADDRESS, { clock });
    expect(started.head.planRevision).toBe(1);
    expect(started.head.planDigest).toBe(compiled.pointer!.digest);
    expect(started.production.revision).toBe(1);
  });

  test("step 2: owned media, then board-study/* (generation), board and animatic (transform), each with its input digest", async () => {
    for (const shot of SHOTS) {
      const artifactId = `board-study/${shot}`;
      const digest = mediaDigest(artifactId);
      await grantMedia(digest);
      await writeStudioArtifact(
        db,
        {
          accountId: ACCOUNT,
          productionId: PRODUCTION,
          artifactId,
          type: "board-study",
          baseRevision: null,
          content: null,
          digest,
          author: RENDERER,
          origin: "generation",
          operationId: operationId(artifactId),
          generator: GENERATOR,
          inputDigest: await inputDigestOf(artifactId),
          summary: `Board study for ${shot}`,
        },
        { clock },
      );
    }

    const boardDigest = mediaDigest("board");
    await grantMedia(boardDigest);
    await writeStudioArtifact(
      db,
      {
        accountId: ACCOUNT,
        productionId: PRODUCTION,
        artifactId: "board",
        type: "board",
        baseRevision: null,
        content: null,
        digest: boardDigest,
        author: COMPOSER,
        origin: "transform",
        inputs: await refsOf(SHOTS.map((shot) => `board-study/${shot}`)),
        inputDigest: await inputDigestOf("board"),
        summary: "Board from the board studies",
      },
      { clock },
    );

    const animaticDigest = mediaDigest("animatic");
    await grantMedia(animaticDigest);
    await writeStudioArtifact(
      db,
      {
        accountId: ACCOUNT,
        productionId: PRODUCTION,
        artifactId: "animatic",
        type: "animatic",
        baseRevision: null,
        content: null,
        digest: animaticDigest,
        author: COMPOSER,
        origin: "transform",
        inputs: await refsOf(["production-plan", "voice-direction"]),
        inputDigest: await inputDigestOf("animatic"),
        summary: "Animatic from the plan and the voice direction",
      },
      { clock },
    );

    const state = await loadStudioBindingState(db, ADDRESS);
    for (const artifactId of [...SHOTS.map((shot) => `board-study/${shot}`), "board", "animatic"]) {
      expect(studioArtifactCurrency(state, artifactId).current).toBe(true);
    }
  });

  test("step 3: the plan gate (instrument and agent) and the board gate (instrument) finish with a pass", async () => {
    await passGate("plan", "instrument");
    await passGate("plan", "agent");
    await passGate("board", "instrument");

    const view = await readStudioWorkflow(db, ADDRESS);
    expect(intentGate(view, "plan").status).toBe("passed");
    expect(intentGate(view, "board").status).toBe("passed");
  });

  test("step 4: an autosave and a recompile during the animatic run move no fence; renew holds; finish re-plans", async () => {
    const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "animatic", authority: "instrument" }, OPTIONS);
    const lease = await new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock }).claim(PRODUCTION, enqueued.action.id, enqueued.production.revision, "runner", "claim-animatic", LEASE_MS);
    expect(lease).not.toBeNull();
    const fenceBefore = await fenceOf(enqueued.action.id);

    // The autosave edits the script's line l2, which the plan compiles.
    const script = await readStudioArtifact(db, { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "script" });
    const content = script!.content as Record<string, Json>;
    const lines = content.lines as { id: string; beatId: string; text: string }[];
    const edited = { ...content, lines: lines.map((line) => (line.id === "l2" ? { ...line, text: "Welcome back." } : line)) };
    await writeStudioArtifact(
      db,
      { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "script", type: "script", baseRevision: script!.pointer.revision, content: edited, author: PERSON, origin: "human_edit", summary: "Autosave during the animatic run" },
      { clock },
    );
    const recompiled = await recompileStudioPlan(db, ADDRESS, { clock });
    expect(recompiled.changed).toBe(true);
    expect(recompiled.pointer?.revision).toBe(2);
    planDigestAtStep4 = recompiled.pointer!.digest;

    expect(await fenceOf(enqueued.action.id)).toEqual(fenceBefore);

    const renewed: Lease = await new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock }).renew(PRODUCTION, enqueued.production.revision, lease!, LEASE_MS);
    const finished = await finishStudioGateAction(
      db,
      ADDRESS,
      { lease: renewed, expectedRevision: enqueued.production.revision, outcome: { result: "pass", evidenceId: "ev-animatic", instrumentAvailable: true, detail: "fixture pass" } },
      OPTIONS,
    );
    expect(finished.replanned).toBe(true);
    expect(finished.head.planRevision).toBe(2);
    expect(finished.production.revision).toBe(enqueued.production.revision + 1);
  });

  test("step 5: plan stale; board and animatic passed; every board study and the board current; animatic stale", async () => {
    const view = await readStudioWorkflow(db, ADDRESS);
    expect(intentGate(view, "plan").status).toBe("stale");
    expect(intentGate(view, "plan").reason).toBe("Evidence does not match current bindings");
    expect(intentGate(view, "board").status).toBe("passed");
    expect(intentGate(view, "animatic").status).toBe("passed");
    for (const shot of SHOTS) expect(currentOf(view, `board-study/${shot}`)).toBe(true);
    expect(currentOf(view, "board")).toBe(true);
    expect(currentOf(view, "animatic")).toBe(false);
  });

  test("step 6: edit SH02 (f1-s2), recompile, re-plan while idle: board stale; board-study/f1-s2 and board stale; the others current", async () => {
    const edited = { ...(authoredContent(EDITED_SHOT) as Record<string, Json>), prompt: "The host speaks in the room, seated." };
    await writeStudioArtifact(
      db,
      { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: EDITED_SHOT, type: "shot-contract", baseRevision: await currentRevision(EDITED_SHOT), content: edited, author: PERSON, origin: "human_edit", summary: "Edit SH02" },
      { clock },
    );
    const recompiled = await recompileStudioPlan(db, ADDRESS, { clock });
    expect(recompiled.changed).toBe(true);
    expect(recompiled.pointer?.revision).toBe(3);
    const replanned = await replanStudioProduction(db, ADDRESS, { clock });
    expect(replanned.replanned).toBe(true);
    expect(replanned.head.planRevision).toBe(3);

    const view = await readStudioWorkflow(db, ADDRESS);
    expect(intentGate(view, "board").status).toBe("stale");
    expect(currentOf(view, "board-study/f1-s2")).toBe(false);
    expect(currentOf(view, "board")).toBe(false);
    expect(currentOf(view, "board-study/f1-s1")).toBe(true);
    expect(currentOf(view, "board-study/f1-s3")).toBe(true);
  });

  test("step 7: restore SH02's bytes, recompile, re-plan: plan digest equals step 4's; board passed; board-study/f1-s2 current", async () => {
    await writeStudioArtifact(
      db,
      { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: EDITED_SHOT, type: "shot-contract", baseRevision: await currentRevision(EDITED_SHOT), content: authoredContent(EDITED_SHOT), author: PERSON, origin: "human_edit", summary: "Restore SH02" },
      { clock },
    );
    const recompiled = await recompileStudioPlan(db, ADDRESS, { clock });
    expect(recompiled.changed).toBe(true);
    expect(recompiled.pointer?.digest).toBe(planDigestAtStep4);
    const replanned = await replanStudioProduction(db, ADDRESS, { clock });
    expect(replanned.replanned).toBe(true);
    expect(replanned.head.planDigest).toBe(planDigestAtStep4);

    const view = await readStudioWorkflow(db, ADDRESS);
    expect(intentGate(view, "board").status).toBe("passed");
    expect(currentOf(view, "board-study/f1-s2")).toBe(true);
  });
});

/**
 * The fence's negative control: a store write that moves the production revision makes step 4's renew fail. The store
 * is wrapped here rather than edited, so the controller's own files are the only ones changed.
 */
function bumpingStore(store: StateDatabase): StateDatabase {
  const productionPath = hostedProductionPath(ACCOUNT, PRODUCTION);
  return {
    get: store.get.bind(store),
    listActions: store.listActions.bind(store),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) =>
      store.transaction<T>((tx) => {
        const seen: { production: Production | null; bumped: boolean } = { production: null, bumped: false };
        const bump = (path: string): void => {
          if (seen.bumped || !path.includes("/artifacts/")) return;
          seen.bumped = true;
          if (seen.production === null) throw new Error("the store wrote an artifact before reading the production");
          tx.set(productionPath, { ...seen.production, revision: seen.production.revision + 1 });
        };
        return body({
          get: async <V>(path: string): Promise<V | null> => {
            const value = await tx.get<V>(path);
            if (path === productionPath) seen.production = value as unknown as Production | null;
            return value;
          },
          create: <V>(path: string, value: V): void => {
            bump(path);
            tx.create(path, value);
          },
          set: <V>(path: string, value: V): void => {
            bump(path);
            tx.set(path, value);
          },
        });
      }),
  };
}

describe("the fence", () => {
  test("a store write that moves the production revision makes step 4's renew fail", async () => {
    const store = new MemoryStateDatabase();
    await commissionStudioProduction(store, { accountId: ACCOUNT, productionId: PRODUCTION, budgetLimitMicros: BUDGET, policy: intentPolicy() }, { clock });
    await writeF1Documents(store);
    await recompileStudioPlan(store, ADDRESS, { clock });
    await startStudioIntent(store, ADDRESS, { clock });
    const enqueued = await enqueueStudioGateAction(store, ADDRESS, { unit: INTENT_UNIT, gate: "animatic", authority: "instrument" }, OPTIONS);
    const lease = await new ProductionRepository(store, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock }).claim(PRODUCTION, enqueued.action.id, enqueued.production.revision, "runner", "claim-fence", LEASE_MS);
    expect(lease).not.toBeNull();

    const script = await readStudioArtifact(store, { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "script" });
    await writeStudioArtifact(
      bumpingStore(store),
      { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "script", type: "script", baseRevision: script!.pointer.revision, content: script!.content, author: PERSON, origin: "human_edit", summary: "Autosave through a bumping store" },
      { clock },
    );
    await expect(new ProductionRepository(store, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock }).renew(PRODUCTION, enqueued.production.revision, lease!, LEASE_MS)).rejects.toBeInstanceOf(StateConflict);
  });
});
