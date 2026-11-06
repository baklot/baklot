import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { hostedActionPath, hostedProductionPath, type Action, type Lease, type Production } from "../src/hosted/production-state.ts";
import { AgentReviewRepository, agentReviewWakeId, wakeHostedAgentReview, type PersistedAgentReview } from "../src/hosted/agent-actions/repository.ts";
import type { HostedControllerRecord } from "../src/hosted/controller-state.ts";
import { ORDERED_STATION_SLUGS, type PipelineSpec } from "../src/schema.ts";
import type { HostedIntentInput } from "../src/hosted/intent.ts";

const bytes = new TextEncoder().encode("bound evidence");
const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const other = `sha256:${"a".repeat(64)}`;
function review(): PersistedAgentReview {
  return {
    stageId: "screening", stageStatus: "ready_for_review", reviewStatus: "pending", feedbackStatus: "clear",
    artifactDigest: digest, inputDigest: digest, contextDigest: digest, rubricDigest: digest,
    policyDigest: digest, implementationDigest: digest, controlEvidenceDigest: digest,
    requiredGateIds: ["technical"], gates: [{
      id: "technical", status: "pass", artifactDigest: digest,
      inputDigest: digest, policyDigest: digest, evidenceId: "gate", evidenceDigest: digest
    }],
    evidence: [{ id: "gate", digest, required: true }]
  };
}
async function setup() {
  const db = new MemoryStateDatabase();
  const path = hostedProductionPath("owner", "film");
  await db.transaction(async (tx) => {
    tx.create(path, {
      id: "film", revision: 4, status: "awaiting_review",
      state: { unrelated: { preserved: true }, agentReview: review() }, updatedAtMs: 1
    });
  });
  const reads: string[] = [];
  const repo = new AgentReviewRepository(db, {
    read: async (account, requested) => {
      reads.push(`${account}:${requested}`); return { bytes, mediaType: "text/plain" };
    }
  }, () => 9);
  const next = await repo.nextReview("owner", "film");
  if (next.status !== "ready") throw new Error("fixture held");
  const result = {
    actionId: next.action.id, productionVersion: 4, outcome: "pass",
    summary: "reviewed", evidence: [{ id: "gate", digest }]
  };
  return { db, path, repo, result, reads };
}

describe("transactional hosted review", () => {
  test("persists only agent review, once, with the production revision fence", async () => {
    const { db, path, repo, result } = await setup();
    const [first, second] = await Promise.all([
      repo.completeReview("owner", "film", result), repo.completeReview("owner", "film", result),
    ]);
    expect([first.status, second.status].sort()).toEqual(["accepted", "refused"]);
    const production = await db.get<Production>(path);
    expect(production?.revision).toBe(4);
    expect(production?.status).toBe("awaiting_review");
    expect(production?.state).toMatchObject({
      unrelated: { preserved: true }, agentReview: {
        stageStatus: "ready_for_review", reviewStatus: "pass", agentResult: { outcome: "pass" },
      }
    });
    const resultDigest = `sha256:${createHash("sha256").update(JSON.stringify(result)).digest("hex")}`;
    const wakeId = agentReviewWakeId("owner", "film", result.actionId, resultDigest);
    const wake = await db.get<Action>(hostedActionPath("owner", wakeId));
    expect(wake).toMatchObject({
      id: wakeId,
      productionId: "film",
      kind: "hosted.agent-review-wake",
      status: "pending",
      paid: false,
      payload: {
        version: 1,
        productionId: "film",
        actionId: result.actionId,
        resultDigest,
        outcome: "pass",
      },
    });
  });

  test("holds stale or forged completions and leaves persisted state intact", async () => {
    const { db, path, repo, result } = await setup();
    for (const submission of [{ ...result, productionVersion: 3 }, { ...result, humanApproval: true },
    { ...result, evidence: [{ id: "invented", digest }] }, { ...result, snapshot: review() }]) {
      expect((await repo.completeReview("owner", "film", submission)).status).toBe("refused");
    }
    expect((await repo.completeReview("other", "film", result)).status).toBe("refused");
    expect((await db.get<Production>(path))?.revision).toBe(4);
  });
  test("atomically enqueues idempotent wake and refuses concurrent stale completion", async () => {
    const { db, path, repo, result } = await setup();
    const staleVersionResult = { ...result, productionVersion: 3 };
    expect((await repo.completeReview("owner", "film", staleVersionResult)).status).toBe("refused");

    const [first, second] = await Promise.all([
      repo.completeReview("owner", "film", result),
      repo.completeReview("owner", "film", result),
    ]);
    expect([first.status, second.status].sort()).toEqual(["accepted", "refused"]);

    const anotherResult = { ...result, summary: "another" };
    expect((await repo.completeReview("owner", "film", anotherResult)).status).toBe("refused");

    const production = await db.get<Production>(path);
    expect(production?.revision).toBe(4);

    const resultDigest = `sha256:${createHash("sha256").update(JSON.stringify(result)).digest("hex")}`;
    const wakeId = agentReviewWakeId("owner", "film", result.actionId, resultDigest);
    const wake = await db.get<Action>(hostedActionPath("owner", wakeId));
    expect(wake?.id).toBe(wakeId);
  });

  test("wakeHostedAgentReview synchronizes advisory evidence without advancing human approval", async () => {
    const { db, path, repo, result } = await setup();
    await repo.completeReview("owner", "film", result);

    const resultDigest = `sha256:${createHash("sha256").update(JSON.stringify(result)).digest("hex")}`;
    const wakeId = agentReviewWakeId("owner", "film", result.actionId, resultDigest);

    const record: HostedControllerRecord = {
      accountId: "owner",
      productionId: "film",
      productionRevision: 4,
      plan: {},
      planDigest: `sha256:${createHash("sha256").update("{}").digest("hex")}`,
      policy: {
        version: "1",
        digest: "p-digest",
        rubricDigest: "rubric-digest",
        configDigest: "config-digest",
        implementationDigest: "impl-digest",
        approvers: ["owner"],
        screeners: ["owner"],
        minimumScreeners: 1,
        independentScreeners: false,
      } as unknown as HostedIntentInput["policy"],
      graphInput: {
        productionId: "film",
        pipeline: { id: "p", stations: ORDERED_STATION_SLUGS.map((slug) => ({ slug, label: slug, lockedArtifact: `${slug}-artifact`, gates: ["screening"] })) } as unknown as PipelineSpec,
        run: { schemaVersion: 1, id: "r", pipelineId: "p", status: "active", activeStationIndex: 0, stations: ORDERED_STATION_SLUGS.map((slug) => ({ slug, status: "pending", lockedAt: null, units: [{ id: `${slug}-unit`, outputs: [], requiredGates: ["screening"], beats: [], gates: {} }] })), createdAt: "2026-11-05T00:00:00Z", updatedAt: "2026-11-05T00:00:00Z" },
        units: ORDERED_STATION_SLUGS.map((station) => ({ station, unitId: `${station}-unit`, dependsOn: [], status: "pending", bindings: { screening: { artifactDigest: digest, inputDigest: digest, rubricDigest: digest, configDigest: digest, controlDigest: digest, implementationDigest: digest } } })),
        evidence: [],
        policies: [{ station: "intent", gate: "screening", authorities: ["instrument", "agent"] }],
      },
      events: [],
      humanReviews: {},
      sound: null,
      implementationDigest: "impl-digest",
      controlDigest: "control-digest",
    };

    await db.transaction(async (tx) => {
      const wake = await tx.get<Action>(hostedActionPath("owner", wakeId));
      if (!wake) throw new Error("wake missing");
      tx.create(`${path}/controller/current`, record);
      tx.set(hostedActionPath("owner", wakeId), {
        ...wake,
        status: "running",
        owner: "worker-1",
        claimId: "claim-1",
        epoch: 1,
        expiresAtMs: 100_000,
      });
    });

    const lease: Lease = {
      actionId: wakeId,
      productionId: "film",
      owner: "worker-1",
      claimId: "claim-1",
      epoch: 1,
      expiresAtMs: 100_000,
    };

    const wakeResult = await wakeHostedAgentReview({
      db,
      accountId: "owner",
      lease,
      expectedRevision: 4,
      maxClockSkewMs: 0,
      clock: () => 10,
    });

    expect(wakeResult.production.status).toBe("awaiting_review");
    expect(wakeResult.production.revision).toBe(4);
    expect(wakeResult.nextAction).toBeNull();

    const updatedRecord = await db.get<HostedControllerRecord>(`${path}/controller/current`);
    const agentEv = updatedRecord?.graphInput.evidence.find((e) => e.authority === "agent");
    expect(agentEv).toMatchObject({
      station: "intent",
      gate: "screening",
      authority: "agent",
      result: "pass",
    });

    const updatedWake = await db.get<Action>(hostedActionPath("owner", wakeId));
    expect(updatedWake?.status).toBe("succeeded");
  });

  test("uses current persisted gate and feedback state, never a submission snapshot", async () => {
    const { db, path, repo, result } = await setup();
    const blocked = review();
    await db.transaction(async (tx) => {
      const production = await tx.get<Production>(path);
      if (!production) throw new Error("missing fixture");
      tx.set(path, {
        ...production, revision: 5, state: {
          unrelated: { preserved: true },
          agentReview: { ...blocked, feedbackStatus: "open", gates: [{ ...blocked.gates[0]!, status: "fail" }] },
        }
      });
    });
    expect(await repo.nextReview("owner", "film")).toMatchObject({ status: "held" });
    expect((await repo.completeReview("owner", "film", { ...result, productionVersion: 5, snapshot: review() })).status).toBe("refused");
    expect((await db.get<Production>(path))?.revision).toBe(5);
  });

  test("inconclusive records without stage advance and cannot be replayed", async () => {
    const { db, path, repo, result } = await setup();
    const inconclusive = { ...result, outcome: "inconclusive", evidence: [] };
    expect(await repo.completeReview("owner", "film", inconclusive)).toMatchObject({ status: "accepted", advance: false });
    expect((await db.get<Production>(path))?.state).toMatchObject({
      agentReview: {
        stageStatus: "ready_for_review", reviewStatus: "inconclusive",
      }
    });
    expect((await repo.nextReview("owner", "film")).status).toBe("held");
  });

  test("only reads bound bytes in the authenticated account and validates content", async () => {
    const { repo, result, reads } = await setup();
    const request = {
      productionId: "film", actionId: result.actionId, productionVersion: 4,
      kind: "evidence" as const, digest
    };
    expect((await repo.readBound("owner", request)).bytes).toEqual(bytes);
    await expect(repo.readBound("other", request)).rejects.toThrow();
    await expect(repo.readBound("owner", { ...request, digest: other })).rejects.toThrow();
    await expect(repo.readBound("owner", { ...request, actionId: other })).rejects.toThrow();
    expect(reads).toEqual([`owner:${digest}`]);
  });

  test("does not return bytes if the action changes during a read or content digest is false", async () => {
    const { db, path, result } = await setup();
    const stale = new AgentReviewRepository(db, {
      read: async () => {
        await db.transaction(async (tx) => {
          const production = await tx.get<Production>(path);
          if (!production) throw new Error("missing fixture");
          tx.set(path, { ...production, revision: production.revision + 1 });
        });
        return { bytes, mediaType: "text/plain" };
      }
    });
    const request = {
      productionId: "film", actionId: result.actionId, productionVersion: 4,
      kind: "artifact" as const, digest
    };
    await expect(stale.readBound("owner", request)).rejects.toThrow();
    const fresh = await setup();
    const corrupt = new AgentReviewRepository(fresh.db, { read: async () => ({ bytes: new Uint8Array([0]), mediaType: "text/plain" }) });
    await expect(corrupt.readBound("owner", { ...request, actionId: fresh.result.actionId })).rejects.toThrow();
  });
});
