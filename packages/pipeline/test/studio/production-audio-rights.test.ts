import { describe, expect, test } from "bun:test";
import type { RightsRecord } from "../../../core/src/studio/rights.ts";
import { currentHostedOperationId, hostedOperationPath } from "../../src/hosted/operation-state.ts";
import { hostedActionPath } from "../../src/hosted/production-state.ts";
import { ensureStudioSpeakerVoiceUse, ledgerRights, readStudioRightsHold } from "../../src/hosted/studio/production-rights.ts";
import { recordStudioRights, studioRightsHistoryPath, studioRightsPath } from "../../src/hosted/studio/rights-ledger.ts";
import { STUDIO_RIGHTS_HELD_SENTENCE } from "../../src/hosted/studio/rights-ledger.ts";
import { ACCOUNT, ADDRESS, clock } from "./fixtures/produce-flow.ts";
import type { World } from "./fixtures/l-prod-world.ts";
import { acceptAudioInputs, audioWorld, mediaPayloadOf } from "./fixtures/l-prod-audio-world.ts";
import { setCaps, step } from "./fixtures/l-prod-audio-spend.ts";

const person = { kind: "person" as const, accountId: ADDRESS.accountId };
const layer = { kind: "production" as const, productionId: ADDRESS.productionId };

function voiceGrant(overrides: Partial<RightsRecord> = {}): RightsRecord {
  return {
    schemaVersion: 1, useId: "narrator-voice", kind: "voice", subject: "narrator", scope: "cue", scopeId: "l1",
    evidenceDigest: `sha256:${"a".repeat(64)}`, terms: { commercialUse: "allowed" },
    recordedBy: person, recordedAt: new Date(clock() - 1000).toISOString(), status: "active", withdrawnAt: null, withdrawnBy: null, cites: null,
    ...overrides,
  };
}

async function ready(grant: RightsRecord | null): Promise<World> {
  const world = await audioWorld({ voiceGrant: false });
  await acceptAudioInputs(world);
  if (grant !== null) await recordStudioRights(world.db, ACCOUNT, layer, grant);
  return world;
}

/** The line's job, or the hold the driver said instead. */
async function lineMade(world: World) {
  const stepped = await step(world);
  const jobs = await Promise.all(stepped.enqueued.map((id) => mediaPayloadOf(world, id)));
  return { stepped, voice: jobs.find((payload) => payload.operationClass === "final-voice") };
}

describe("P5: a narration line is made only in a voice the rights on record cover", () => {
  test("a speaker with no voice grant on record is held: a voice is not used on the strength of nothing", async () => {
    const { stepped, voice } = await lineMade(await ready(null));
    expect(voice).toBeUndefined();
    expect(stepped.held).toContainEqual(expect.objectContaining({ unit: "line/l1", reason: "rights_missing", detail: expect.stringContaining("No grant for this voice") }));
  });

  test("a grant that covers the line, under the terms the production's use asks for (here a non-commercial one), lets it be made", async () => {
    const { voice } = await lineMade(await ready(voiceGrant()));
    expect(voice).toMatchObject({ unit: { kind: "narration", id: "l1" }, voiceRights: { speakerId: "narrator", commercial: false, lineId: "l1" } });
  });

  test("a grant whose term has run out holds the line, and says so (the use is asked under the production's own terms)", async () => {
    const { stepped, voice } = await lineMade(await ready(voiceGrant({ terms: { commercialUse: "prohibited", expires: "2020-01-01" } })));
    expect(voice).toBeUndefined();
    expect(stepped.held).toContainEqual(expect.objectContaining({ unit: "line/l1", reason: "rights_missing", detail: expect.stringContaining("do not cover this line") }));
  });

  test("a grant for another cue does not cover this line", async () => {
    const { voice, stepped } = await lineMade(await ready(voiceGrant({ scopeId: "l9" })));
    expect(voice).toBeUndefined();
    expect(stepped.held).toContainEqual(expect.objectContaining({ unit: "line/l1", reason: "rights_missing" }));
  });

  test("a withdrawn grant holds the line", async () => {
    const grant = voiceGrant();
    const world = await ready(grant);
    await world.db.transaction(async (tx) => {
      tx.set(studioRightsHistoryPath(ACCOUNT, layer, grant.useId, 1), grant);
      tx.set(studioRightsPath(ACCOUNT, layer, grant.useId), { ...grant, status: "withdrawn", withdrawnAt: new Date(clock()).toISOString(), withdrawnBy: person });
    });
    const { voice, stepped } = await lineMade(world);
    expect(voice).toBeUndefined();
    expect(stepped.held).toContainEqual(expect.objectContaining({ unit: "line/l1", reason: "rights_withdrawn", detail: expect.stringContaining(STUDIO_RIGHTS_HELD_SENTENCE) }));
  });

  test("the line's use is recorded citing the grant that covers it, once, so a grant withdrawn later is found by the production's own scan", async () => {
    const grant = voiceGrant();
    const world = await ready(grant);
    await lineMade(world);
    const uses = (await ledgerRights(world.db, ADDRESS)).filter((record) => record.useId !== grant.useId);
    expect(uses).toEqual([expect.objectContaining({ kind: "voice", subject: "narrator", scope: "cue", scopeId: "l1", cites: grant.useId, status: "active" })]);
    expect(await ensureStudioSpeakerVoiceUse(world.db, ADDRESS, { speakerId: "narrator", commercial: false, lineId: "l1" }, new Date(clock()).toISOString())).toBeNull();
    expect((await ledgerRights(world.db, ADDRESS)).filter((record) => record.useId !== grant.useId)).toHaveLength(1);
    await world.db.transaction(async (tx) => {
      tx.set(studioRightsHistoryPath(ACCOUNT, layer, grant.useId, 1), grant);
      tx.set(studioRightsPath(ACCOUNT, layer, grant.useId), { ...grant, status: "withdrawn", withdrawnAt: new Date(clock()).toISOString(), withdrawnBy: person });
    });
    expect(await readStudioRightsHold(world.db, ADDRESS, new Date(clock()).toISOString())).toMatchObject({ reason: "rights_withdrawn" });
  });

  test("a grant withdrawn after the line was queued holds it at admission: nothing is reserved", async () => {
    const grant = voiceGrant();
    const world = await ready(grant);
    await setCaps(world, { "final-voice": 5_000_000 });
    const queued = (await lineMade(world)).voice;
    expect(queued).toBeDefined();
    await world.db.transaction(async (tx) => {
      tx.set(studioRightsHistoryPath(ACCOUNT, layer, grant.useId, 1), grant);
      tx.set(studioRightsPath(ACCOUNT, layer, grant.useId), { ...grant, status: "withdrawn", withdrawnAt: new Date(clock()).toISOString(), withdrawnBy: person });
    });
    // The queued job is run by the real media job: admission asks the ledger again and holds it.
    const { advanceStudioMediaJob } = await import("../../src/hosted/studio/media-jobs.ts");
    const { mediaRuntime } = await import("./fixtures/l-prod-audio-spend.ts");
    const { outstandingStudioActions } = await import("../../src/hosted/studio/controller-core.ts");
    const [action] = await outstandingStudioActions(world.db, ADDRESS);
    const advanced = await advanceStudioMediaJob(world.db, ADDRESS, action!.id, mediaRuntime(world));
    expect(advanced.kind).toBe("held");
    const result = (await world.db.get<{ readonly result: { readonly reason?: string } | null }>(hostedActionPath(ACCOUNT, action!.id)))?.result;
    expect(result?.reason).toBe("rights_withdrawn");
    const operation = await world.db.get(hostedOperationPath(ACCOUNT, await currentHostedOperationId(world.db, ACCOUNT, ADDRESS.productionId, queued!.logicalStepId)));
    expect(operation).toBeNull();
  });
});
