import { describe, expect, test } from "bun:test";
import type { ArtifactRef, EngineGate, Principal } from "../../../core/src/studio/common.ts";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { ProductionRepository, type Lease, type StateDatabase } from "../../src/hosted/production-state.ts";
import { INTENT_UNIT, studioDigest } from "../../src/hosted/studio/contract.ts";
import { loadStudioArtifacts, readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import {
  enqueueStudioGateAction,
  finishStudioGateAction,
  loadStudioBindingState,
  readStudioWorkflow,
  recompileStudioPlan,
  startStudioIntent,
  type StudioWorkflowView,
} from "../../src/hosted/studio/controller.ts";
import { studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { amendStudioPolicy, commissionStudioProduction, readStudioPolicy } from "../../src/hosted/studio/production.ts";
import { F1_PRODUCTION_ID, f1Artifacts, f1Documents, f1Policy, f1Release } from "./fixtures/synthetic-production.ts";
import { placeF1Fixture } from "./fixtures/fixture-placement.ts";

/**
 * The done-when of Phase C2 (DISPATCH S4): bindings do not over-reach. Fixture F1 in MemoryStateDatabase, with no vendor
 * call, following production-can-change.test.ts. The release R1 is f1Release(); each variant is a copy of R1 with one leaf
 * changed. The steps run in order and share one database: a failing step names the reason its assertion states.
 */

const ACCOUNT = "f1-account";
const PRODUCTION = F1_PRODUCTION_ID;
const ADDRESS = { accountId: ACCOUNT, productionId: PRODUCTION };
const BUDGET = 5_000_000;
const CLOCK_MS = Date.UTC(2026, 10, 12, 9, 0, 0);
const clock = () => CLOCK_MS;
const SKEW_MS = 1_000;
const LEASE_MS = 60_000;
const OPTIONS = { clock, maxClockSkewMs: SKEW_MS };
const RELEASE = f1Release();
const GATE = { ...OPTIONS, release: RELEASE };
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
const STALE_REASON = "Evidence does not match current bindings";

/** One release change: a copy of R1 with one leaf edited. The release is data, so no variant touches the engine. */
function variantOf(edit: (release: StudioGateRelease) => void): StudioGateRelease {
  const release = structuredClone(RELEASE);
  edit(release);
  return release;
}

function instrumentOf(release: StudioGateRelease, instrument: string) {
  const entry = release.instruments[instrument];
  if (entry === undefined) throw new Error(`R1 has no instrument ${instrument}`);
  return entry;
}

/** R2: plan-preflight's implementation digest changed. plan-preflight judges the plan gate only. */
const R2 = variantOf((release) => {
  instrumentOf(release, "plan-preflight").implementationDigest = studioDigest("R2: plan-preflight implementation");
});
/** R3: board-index's control digest for document changed. board-index judges document, so the board gate moves. */
const R3 = variantOf((release) => {
  instrumentOf(release, "board-index").controls.document = studioDigest("R3: board-index document control");
});
/**
 * R4: board-index's control digest for image changed. board-index judges document only, so image is a medium it does not
 * judge. The fixture names every control medium for every instrument, so this changes a value rather than adding a key.
 */
const R4 = variantOf((release) => {
  instrumentOf(release, "board-index").controls.image = studioDigest("R4: board-index image control");
});
/** R4b: the image control absent, which is the release before R4's control is added. */
const R4B = variantOf((release) => {
  delete instrumentOf(release, "board-index").controls.image;
});

type Snapshot = {
  readonly bindings: StudioWorkflowView["bindings"];
  readonly statuses: Readonly<Record<string, string>>;
  readonly currency: StudioWorkflowView["currency"];
};

let db: StateDatabase;
/** The bindings, statuses and currency under R1 after step 1. Steps 6 and 7 compare against it. */
let baseline: Snapshot;

/** Writes every F1 document, as a person does, against an empty store. */
async function writeF1Documents(store: StateDatabase): Promise<void> {
  for (const doc of f1Documents()) {
    await writeStudioArtifact(
      store,
      { lineage: { from: "human_input" }, accountId: ACCOUNT, productionId: PRODUCTION, artifactId: doc.artifactId, type: doc.type, baseRevision: null, content: doc.content, author: PERSON, origin: "human_edit", summary: `F1 ${doc.artifactId}` },
      { clock },
    );
  }
  const series = f1Artifacts().find((artifact) => artifact.type === "series-state");
  await writeStudioArtifact(
    store,
    { lineage: { from: "human_input" }, accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "series-state", type: "series-state", baseRevision: null, content: series!.content, author: PERSON, origin: "human_edit", summary: "F1 series state" },
    { clock },
  );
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
  const result = studioArtifactInputDigest(await loadStudioBindingState(db, ADDRESS, RELEASE), artifactId);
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

/** Enqueues one intent gate action, claims it, and finishes it with a pass. Nothing else is outstanding. */
async function passGate(gate: EngineGate, authority: "instrument" | "agent"): Promise<void> {
  const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate, authority }, GATE);
  const lease: Lease | null = await new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock }).claim(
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

function intentGateList(view: StudioWorkflowView) {
  const intent = view.graph!.stations.find((station) => station.id === "intent")!;
  return intent.units.find((unit) => unit.id === "intent")!.gates;
}

function intentGate(view: StudioWorkflowView, gate: string) {
  const found = intentGateList(view).find((item) => item.id === gate);
  if (found === undefined) throw new Error(`the view has no intent gate ${gate}`);
  return found;
}

function statusOf(view: StudioWorkflowView, gate: string): string {
  return intentGate(view, gate).status;
}

function statusesOf(view: StudioWorkflowView): Record<string, string> {
  return Object.fromEntries(intentGateList(view).map((item) => [item.id, item.status]));
}

/**
 * Every intent gate not named in moved keeps its binding and its status. One gate moves per change, and the others do
 * not: the review risk S4 names.
 */
function expectOthersUnchanged(view: StudioWorkflowView, moved: readonly string[]): void {
  for (const gate of Object.keys(baseline.statuses)) {
    if (moved.includes(gate)) continue;
    expect(view.bindings[gate], `${gate} binding`).toEqual(baseline.bindings[gate]);
    expect(statusOf(view, gate), `${gate} status`).toBe(baseline.statuses[gate]!);
  }
}

describe("Phase C2 done-when: bindings do not over-reach (F1, release R1)", () => {
  test("setup: commission F1 with f1Policy(), write its documents, recompile (plan revision 1), start intent", async () => {
    db = new MemoryStateDatabase();
    await commissionStudioProduction(db, { accountId: ACCOUNT, productionId: PRODUCTION, budgetLimitMicros: BUDGET, policy: f1Policy() }, { clock });
    await placeF1Fixture(db, ADDRESS, PERSON, clock);
    await writeF1Documents(db);

    const compiled = await recompileStudioPlan(db, ADDRESS, { clock });
    expect(compiled.failures).toEqual([]);
    expect(compiled.pointer?.revision).toBe(1);

    const started = await startStudioIntent(db, ADDRESS, { clock });
    expect(started.head.planRevision).toBe(1);
  });

  test("setup: owned media for each board study, the board and the animatic, each with its input digest, so the board and animatic gates bind", async () => {
    for (const shot of SHOTS) {
      const artifactId = `board-study/${shot}`;
      const digest = mediaDigest(artifactId);
      await grantMedia(digest);
      await writeStudioArtifact(
        db,
        { lineage: { from: "no_recording_content" },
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
      { lineage: { from: "sources", refs: await refsOf(SHOTS.map((shot) => `board-study/${shot}`)) },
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
      { lineage: { from: "sources", refs: await refsOf(["production-plan", "voice-direction"]) },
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
  });

  test("step 1: under R1, plan and board pass (plan on the instrument and on the agent, board on the instrument); the bindings, statuses and currency are recorded", async () => {
    await passGate("plan", "instrument");
    await passGate("plan", "agent");
    await passGate("board", "instrument");

    const view = await readStudioWorkflow(db, ADDRESS, { release: RELEASE });
    expect(statusOf(view, "plan")).toBe("passed");
    expect(statusOf(view, "board")).toBe("passed");
    for (const gate of ["board", "greenlight", "animatic", "screening"]) {
      expect(view.bindings[gate], `${gate} has a binding under R1`).toBeDefined();
    }
    baseline = { bindings: view.bindings, statuses: statusesOf(view), currency: view.currency };
  });

  test("step 2: R2 (plan-preflight implementation digest changed): plan stale with the stale reason; board passed; the board, greenlight, animatic and screening bindings equal R1's", async () => {
    const view = await readStudioWorkflow(db, ADDRESS, { release: R2 });
    expect(statusOf(view, "plan")).toBe("stale");
    expect(intentGate(view, "plan").reason).toBe(STALE_REASON);
    expect(statusOf(view, "board")).toBe("passed");
    for (const gate of ["board", "greenlight", "animatic", "screening"]) {
      expect(view.bindings[gate], `${gate} binding under R2 equals R1's`).toEqual(baseline.bindings[gate]);
    }
    expectOthersUnchanged(view, ["plan"]);
  });

  test("step 3: under R1 again, plan passed", async () => {
    const view = await readStudioWorkflow(db, ADDRESS, { release: RELEASE });
    expect(statusOf(view, "plan")).toBe("passed");
    expect(statusOf(view, "board")).toBe("passed");
    expectOthersUnchanged(view, []);
  });

  test("step 4: R3 (board-index document control digest changed): board stale; plan passed; every other binding and status equals R1's", async () => {
    const view = await readStudioWorkflow(db, ADDRESS, { release: R3 });
    expect(statusOf(view, "board")).toBe("stale");
    expect(statusOf(view, "plan")).toBe("passed");
    expectOthersUnchanged(view, ["board"]);
  });

  test("step 5: R4 (board-index image control changed) and R4b (the image control absent): every binding equals R1's and every status is unchanged", async () => {
    for (const [label, release] of [
      ["R4", R4],
      ["R4b", R4B],
    ] as const) {
      const view = await readStudioWorkflow(db, ADDRESS, { release });
      expect(view.bindings, `${label}: every binding equals R1's`).toEqual(baseline.bindings);
      expect(statusesOf(view), `${label}: every status is unchanged`).toEqual(baseline.statuses);
    }
  });

  test("step 6: policy version 2 adds an approver: under R1 every binding, status and currency entry equals step 1's", async () => {
    const policyV1 = f1Policy();
    const approver = {
      schemaVersion: 1,
      scope: "production",
      scopeId: PRODUCTION,
      principal: { kind: "person", accountId: "f1-approver-2" },
      role: "approver",
      grantedBy: { kind: "system", component: "f1-fixture" },
      grantedAt: "2026-11-11T00:00:00.000Z",
    };
    const policyV2 = { ...structuredClone(policyV1), version: 2, memberships: [...policyV1.memberships, approver] };

    const amended = await amendStudioPolicy(db, { accountId: ACCOUNT, productionId: PRODUCTION, expectedVersion: 1, policy: policyV2 }, { clock });
    expect(amended.replayed).toBe(false);
    expect((await readStudioPolicy(db, ADDRESS)).version).toBe(2);

    const view = await readStudioWorkflow(db, ADDRESS, { release: RELEASE });
    expect(view.bindings).toEqual(baseline.bindings);
    expect(statusesOf(view)).toEqual(baseline.statuses);
    expect(view.currency).toEqual(baseline.currency);
  });

  test("step 7: policy version 3 changes the plan record's rubricDigest: plan stale; board passed; every other binding and status equals R1's", async () => {
    const policyV2 = await readStudioPolicy(db, ADDRESS);
    const policyV3 = {
      ...structuredClone(policyV2),
      version: 3,
      gates: policyV2.gates.map((record) =>
        record.station === "intent" && record.unitKind === "intent" && record.gate === "plan"
          ? { ...record, rubricDigest: studioDigest("rubric v3 for the plan gate") }
          : record,
      ),
    };

    const amended = await amendStudioPolicy(db, { accountId: ACCOUNT, productionId: PRODUCTION, expectedVersion: 2, policy: policyV3 }, { clock });
    expect(amended.replayed).toBe(false);
    expect((await readStudioPolicy(db, ADDRESS)).version).toBe(3);

    const view = await readStudioWorkflow(db, ADDRESS, { release: RELEASE });
    expect(statusOf(view, "plan")).toBe("stale");
    expect(intentGate(view, "plan").reason).toBe(STALE_REASON);
    expect(statusOf(view, "board")).toBe("passed");
    expectOthersUnchanged(view, ["plan"]);
  });

  // A release never voids a person's recorded decision. This fixture has no owner and no gate that holds both an
  // instrument and a person who can decide, so the rule is proven on fixture F3's still gate, through the workflow view:
  // controller-produce.test.ts, "a still approved under one release stays approved under a release that changes the
  // still instruments, once the instrument passes for it; shot-still@approved still resolves".
});
