import { describe, expect, test } from "bun:test";
import { defaultClassRoutingRecords } from "../../../core/src/default-class-routing.ts";
import type { ArtifactRef } from "../../../core/src/studio/common.ts";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import type { ProductionPlanV3 } from "../../../core/src/production-plan-v3.ts";
import { STUDIO_UNIT_GATES } from "../../src/hosted/studio/contract.ts";
import { studioDocumentValidator } from "../../../core/src/studio/documents/index.ts";
import { validateSoundEdit } from "../../../core/src/studio/documents/sound-edit.ts";
import { validateTimeline } from "../../../core/src/studio/documents/timeline.ts";
import { validateProductionPlanV3 } from "../../../core/src/production-plan-v3.ts";
import { validateStudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import { routingArtifactId } from "../../../core/src/routing-record.ts";
import { knownValue } from "../../../core/src/provider-catalog-entry.ts";
import { schemaIdOf, validatorFor } from "../../../core/test/contracts/harness.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import { BudgetRepository, legacyAccountBudgetPath } from "../../src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { Production, StateTransaction } from "../../src/hosted/production-state.ts";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { canonicalStateJson } from "../../src/hosted/state-values.ts";
import { loadStudioArtifacts, readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioEligibility, studioHumanAuthority } from "../../src/hosted/studio/review.ts";
import { studioPolicyPath } from "../../src/hosted/studio/contract.ts";
import {
  F3_ACCOUNT_ID,
  F3_OWNER_ID,
  F3_GENERATED_SHOT_IDS,
  F3_PRODUCTION_ID,
  F3_SEED_CONSTANTS,
  f3ArmingGaps,
  f3CommercialPolicy,
  f3Documents,
  f3MediaDigest,
  f3Policy,
  f3Release,
  f3SeriesState,
  f3SoundEdit,
  f3Timeline,
  f3UnarmedStillRelease,
  f3UnknownLicenceCatalog,
  readF3Production,
  seedF3,
} from "./fixtures/produce-production.ts";

/**
 * Fixture F3 (DISPATCH slice F). Every document, plan and policy passes its schema and mirror; seedF3 writes what it
 * lists and replays with no write; the release arms the still and cut_lock gates, and the unarmed variant is refused.
 */

const CLOCK_MS = Date.UTC(2026, 10, 12, 9, 0, 0);
const clock = () => CLOCK_MS;
const ACCOUNT = F3_ACCOUNT_ID;
const PRODUCTION = F3_PRODUCTION_ID;
const ADDRESS = { accountId: ACCOUNT, productionId: PRODUCTION };
const STILL_INSTRUMENTS = ["still-decode-dimensions", "still-forbidden-text"];

/** A database that records the path of every write that commits, so a test can compare what was stored. */
class RecordingDb extends MemoryStateDatabase {
  readonly writes: string[] = [];

  override async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    const pending: string[] = [];
    const result = await super.transaction<T>((tx) =>
      body({
        get: tx.get,
        create: (path, value) => {
          pending.push(path);
          tx.create(path, value);
        },
        set: (path, value) => {
          pending.push(path);
          tx.set(path, value);
        },
        delete: (path) => {
          pending.push(path);
          tx.delete(path);
        },
      }),
    );
    this.writes.push(...pending);
    return result;
  }
}

/** Every path written so far, with the canonical JSON of the document it holds now. */
async function storedDocuments(db: RecordingDb): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const path of new Set(db.writes)) out.set(path, canonicalStateJson(await db.get(path)));
  return out;
}

/** The fixture's arming assertion: a release with a gap in the still or cut lock controls is unarmed. */
function assertArmed(release: StudioGateRelease): void {
  const gaps = f3ArmingGaps(release);
  if (gaps.length > 0) throw new Error(`unarmed: ${gaps.join(", ")}`);
}

describe("fixture F3: documents, plan and policies pass their schemas and mirrors", () => {
  test("every F3 document and the series state pass their JSON Schema and their mirror", () => {
    const documents = [...f3Documents(), { artifactId: "series-state", type: "series-state" as const, content: f3SeriesState().content }];
    for (const doc of documents) {
      const schema = validatorFor(schemaIdOf(`contracts/studio/documents/${doc.type}.schema.json`));
      expect(schema(doc.content), `${doc.artifactId} schema: ${JSON.stringify(schema.errors)}`).toBe(true);
      const mirror = studioDocumentValidator(doc.type);
      expect(mirror, `${doc.type} has a mirror`).toBeDefined();
      const checked = mirror!(doc.content);
      expect(checked.valid, `${doc.artifactId} mirror: ${JSON.stringify(checked.valid ? [] : checked.failures)}`).toBe(true);
    }
  });

  test("the compiled plan passes the v3 schema and mirror, and names four shots in plan order", async () => {
    const db = new MemoryStateDatabase();
    const seeded = await seedF3(db, { clock });
    expect(seeded.shotIds).toEqual(["SH01", "SH02", "SH03", "SH04"]);
    const plan = await readStudioArtifact(db, { ...ADDRESS, artifactId: "production-plan" });
    expect(plan).not.toBeNull();
    const schema = validatorFor(schemaIdOf("contracts/production-plan-v3.schema.json"));
    expect(schema(plan!.content), `plan schema: ${JSON.stringify(schema.errors)}`).toBe(true);
    const mirror = validateProductionPlanV3(plan!.content);
    expect(mirror.valid, `plan mirror: ${JSON.stringify(mirror.valid ? [] : mirror.failures)}`).toBe(true);
    // Checked by the mirror and the schema just above; read as the plan type for its shot list.
    const compiled = plan!.content as ProductionPlanV3;
    expect(compiled.shots.map((shot) => shot.id)).toEqual(["SH01", "SH02", "SH03", "SH04"]);
    const generated: readonly string[] = F3_GENERATED_SHOT_IDS;
    for (const shot of compiled.shots.filter((item) => generated.includes(item.id))) {
      expect(shot.requirements.startFrame, `${shot.id} starts from its still`).toBe("required");
    }
  });

  test("the commercial and non-commercial policies pass their JSON Schema and their mirror", () => {
    const schema = validatorFor(schemaIdOf("contracts/studio/policy.schema.json"));
    for (const policy of [f3Policy(), f3CommercialPolicy()]) {
      expect(schema(policy), `policy schema: ${JSON.stringify(schema.errors)}`).toBe(true);
      expect(validateStudioPolicySnapshot(policy).valid).toBe(true);
    }
  });

  test("the builders give mirror-valid documents: the timeline over accepted takes, and the sound edit", () => {
    const accepted: Record<string, ArtifactRef> = Object.fromEntries(
      F3_GENERATED_SHOT_IDS.map((shotId) => [shotId, { artifactId: `take/${shotId}/1`, revision: 1, digest: f3MediaDigest(`take/${shotId}/1`) }]),
    );
    const timeline = f3Timeline(accepted);
    const timelineMirror = validateTimeline(timeline);
    expect(timelineMirror.valid, `timeline mirror: ${JSON.stringify(timelineMirror.valid ? [] : timelineMirror.failures)}`).toBe(true);
    const timelineSchema = validatorFor(schemaIdOf("contracts/studio/documents/timeline.schema.json"));
    expect(timelineSchema(timeline), `timeline schema: ${JSON.stringify(timelineSchema.errors)}`).toBe(true);

    const soundEdit = f3SoundEdit();
    const soundMirror = validateSoundEdit(soundEdit);
    expect(soundMirror.valid, `sound-edit mirror: ${JSON.stringify(soundMirror.valid ? [] : soundMirror.failures)}`).toBe(true);
    const soundSchema = validatorFor(schemaIdOf("contracts/studio/documents/sound-edit.schema.json"));
    expect(soundSchema(soundEdit), `sound-edit schema: ${JSON.stringify(soundSchema.errors)}`).toBe(true);
  });

  test("the timeline builder refuses a generated shot with no accepted take", () => {
    expect(() => f3Timeline({})).toThrow("accepted take of SH02");
  });
});

describe("fixture F3: seedF3 writes exactly the listed records and replays", () => {
  test("seedF3 writes the documents, plan, media, routing, budgets, caps, credentials and the intent start, and nothing else", async () => {
    const db = new RecordingDb();
    const seeded = await seedF3(db, { clock });
    const catalog = loadProviderCatalog();
    const routing = defaultClassRoutingRecords({ productionId: PRODUCTION, catalog: (operationClass) => catalog.forClass(operationClass) }).records.map((record) =>
      routingArtifactId(record.scope),
    );
    const expected = [
      ...f3Documents().map((doc) => doc.artifactId),
      "series-state",
      "production-plan",
      ...seeded.mediaIds,
      ...routing,
    ].sort();
    const stored = (await loadStudioArtifacts(db, ADDRESS)).map((artifact) => artifact.artifactId).sort();
    expect(stored).toEqual(expected);

    const production = await readF3Production(db);
    expect(production?.state && typeof production.state === "object" && "engine" in production.state && production.state.engine !== null).toBe(true);
    expect(canonicalStateJson(await db.get(studioPolicyPath(ACCOUNT, PRODUCTION, 1)))).toBe(canonicalStateJson(f3Policy()));

    const budgets = new BudgetRepository(db, ACCOUNT);
    expect((await budgets.getProductionBudget(PRODUCTION))?.limitMicros).toBe(20_000_000);
    expect(await db.get(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
    expect((await budgets.getStationBudget(PRODUCTION, "sources"))?.limitMicros).toBe(F3_SEED_CONSTANTS.SAMPLE_BUDGETS.sources);
    expect((await budgets.getStationBudget(PRODUCTION, "takes"))?.limitMicros).toBe(F3_SEED_CONSTANTS.SAMPLE_BUDGETS.takes);

    expect(await db.get(operationClassSettingsPath(ACCOUNT))).toEqual({
      schemaVersion: 1,
      revision: 1,
      classes: { "shot-still": { maxOperationMicroUsd: 1_000_000 }, "shot-video": { maxOperationMicroUsd: 8_000_000 } },
    });
    for (const provider of F3_SEED_CONSTANTS.CREDENTIAL_PROVIDERS) {
      expect(await db.get(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, provider)}`)).toEqual({ schema: 1, state: "active", revision: 1 });
    }
    for (const mediaId of seeded.mediaIds) {
      const digest = (await readStudioArtifact(db, { ...ADDRESS, artifactId: mediaId }))!.pointer.digest;
      expect(await db.get(hostedArtifactPath(ACCOUNT, digest)), `${mediaId} is owned`).not.toBeNull();
      expect(await db.get(hostedArtifactProductionGrantPath(ACCOUNT, digest, PRODUCTION)), `${mediaId} is granted`).not.toBeNull();
    }
  });

  test("a second seedF3 on the same database writes nothing, and every stored document is unchanged", async () => {
    const db = new RecordingDb();
    await seedF3(db, { clock });
    const before = await storedDocuments(db);
    const writesBefore = db.writes.length;
    expect(writesBefore).toBeGreaterThan(0);

    await seedF3(db, { clock });

    expect(db.writes.length).toBe(writesBefore);
    expect(await storedDocuments(db)).toEqual(before);
  });
});

describe("fixture F3: the gate release arms the still and cut lock", () => {
  test("under f3Release, the still gate's instruments carry an image control and the cut lock's instrument a document control", () => {
    expect(f3ArmingGaps(f3Release())).toEqual([]);
    const release = f3Release();
    for (const instrument of STILL_INSTRUMENTS) {
      expect(typeof release.instruments[instrument]?.controls.image, `${instrument} image control`).toBe("string");
    }
    expect(typeof release.instruments["fixture-cut-lock"]?.controls.document).toBe("string");
  });

  test("f3UnarmedStillRelease removes exactly the still image controls", () => {
    const armed = f3Release();
    const unarmed = f3UnarmedStillRelease();
    expect(f3ArmingGaps(unarmed)).toEqual(STILL_INSTRUMENTS.map((instrument) => `${instrument}/image`));
    for (const instrument of STILL_INSTRUMENTS) delete armed.instruments[instrument]!.controls.image;
    expect(unarmed).toEqual(armed);
  });

  test("negative control: the arming assertion refuses the release with the still image control removed", () => {
    expect(() => assertArmed(f3Release())).not.toThrow();
    expect(() => assertArmed(f3UnarmedStillRelease())).toThrow("unarmed: still-decode-dimensions/image");
  });
});

describe("fixture F3: policy records, licences and the unit table", () => {
  test("f3Policy carries the non-commercial mark, and f3CommercialPolicy is the same without it", () => {
    expect(f3Policy().nonCommercial).toBe(true);
    expect(f3CommercialPolicy().nonCommercial).toBeUndefined();
    const { nonCommercial: _mark, ...rest } = f3Policy();
    expect(rest).toEqual(f3CommercialPolicy());
  });

  test("the produce and deliver gate records carry exactly the gates of STUDIO_UNIT_GATES for their unit kind", () => {
    const policy = f3Policy();
    const stationOf: Record<string, string> = { shot: "produce", audio: "produce", passage: "produce", bridge: "produce", cut: "produce", deliver: "deliver" };
    for (const [unitKind, gates] of Object.entries(STUDIO_UNIT_GATES)) {
      const records = policy.gates.filter((gate) => gate.station === stationOf[unitKind] && gate.unitKind === unitKind);
      expect(records.map((record) => record.gate).sort(), `${unitKind} gates`).toEqual([...gates].sort());
    }
  });

  test("the shot still and cut lock records carry the human stage and minimum approvals the film factory requires", () => {
    const policy = f3Policy();
    const still = policy.gates.find((gate) => gate.station === "produce" && gate.unitKind === "shot" && gate.gate === "still");
    expect(still?.humanStage).toBe("still");
    expect(still?.authorities).toEqual(["instrument", "human"]);
    expect(still?.minimumHumanApprovals).toBe(1);
    const cut = policy.gates.find((gate) => gate.station === "produce" && gate.unitKind === "cut" && gate.gate === "cut_lock");
    expect(cut?.humanStage).toBe("cut");
    expect(cut?.authorities).toEqual(["instrument", "human"]);
  });

  test("f3UnknownLicenceCatalog: every shot-video candidate has an unknown licence and a known start frame and image-to-video", () => {
    const catalog = f3UnknownLicenceCatalog();
    const videos = catalog.forClass("shot-video");
    expect(videos.length).toBeGreaterThan(0);
    for (const entry of videos) {
      expect(entry.licence.commercialUse).toEqual({ unknown: true });
      expect(knownValue(entry.capabilities.startFrame)).toBe(true);
      expect(knownValue(entry.capabilities.imageToVideo)).toBe(true);
      expect(catalog.entry(entry.provider, entry.model)).toBe(entry);
    }
  });

  test("fixture F3's account owner holds the owner grant by account scope, eligible for owner stages and excluded from screening", () => {
    const policy = f3Policy();
    const owner = { kind: "person" as const, accountId: F3_OWNER_ID };
    expect(studioEligibility(policy, owner, "still", F3_ACCOUNT_ID)?.role).toBe("owner");
    expect(studioEligibility(policy, owner, "still", "another-account")).toBeNull();
    const checked = validateStudioPolicySnapshot({
      ...policy,
      memberships: [
        ...policy.memberships,
        { schemaVersion: 1, scope: "production", scopeId: F3_PRODUCTION_ID, principal: owner, role: "screener", grantedBy: { kind: "system", component: "f3-fixture" }, grantedAt: "2026-11-12T00:00:00.000Z" },
      ],
    });
    if (!checked.valid) throw new Error(`the amended policy does not validate: ${JSON.stringify(checked.failures)}`);
    expect(studioEligibility(checked.value, owner, "screening", F3_ACCOUNT_ID)).toBeNull();
    const production = { id: F3_PRODUCTION_ID, revision: 1 } as unknown as Production;
    expect(studioHumanAuthority({ head: null, versions: [] }, policy, production, F3_ACCOUNT_ID).humanAuthority.production.ownerId).toBe(F3_OWNER_ID);
  });
});
