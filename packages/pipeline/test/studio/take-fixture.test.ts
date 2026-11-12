import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { defaultClassRoutingRecords } from "../../../core/src/default-class-routing.ts";
import type { ProductionPlanV3 } from "../../../core/src/production-plan-v3.ts";
import { validateProductionPlanV3 } from "../../../core/src/production-plan-v3.ts";
import { studioDocumentValidator } from "../../../core/src/studio/documents/index.ts";
import { schemaIdOf, validatorFor } from "../../../core/test/contracts/harness.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { TariffRepository, tariffDigest } from "../../src/hosted/tariff-state.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, F3_SEED_CONSTANTS, f3Documents } from "./fixtures/produce-production.ts";
import {
  TAKE_DURATION_SECONDS,
  TAKE_FPS,
  TAKE_FRAMES,
  TAKE_SHOT_ID,
  TAKE_TARIFF_SPECS,
  TEST_TARIFF_KEY,
  TEST_TARIFF_SIGNER_ID,
  TEST_TARIFF_TRUSTED_KEYS,
  f4Documents,
  seedF4,
  signTakeTariff,
  signedTakeTariffs,
  takeTariffStatement,
  verifyTakeTariff,
} from "./fixtures/take-production.ts";

/**
 * Fixture F4 (DISPATCH slice F4, decision L58). The take documents and plan validate, SH02 is 120 frames at 24 fps, the
 * KIE, Oxen and fal tariffs verify under TEST_TARIFF_KEY and fail under another key, and an image tariff on kie.video fails.
 */

const NOW = Date.UTC(2026, 10, 12, 9, 0, 0);
const clock = () => NOW;
const ADDRESS = { accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID };
const ATLAS_UPPER_BOUND_MICROS = 530_000;

/** The target frames of a shot contract, read after a runtime check of the document's shape. */
function targetFramesOf(content: unknown): number {
  if (typeof content !== "object" || content === null || !("targetFrames" in content) || typeof content.targetFrames !== "number") {
    throw new Error("shot contract has no numeric targetFrames");
  }
  return content.targetFrames;
}

describe("fixture F4: the take production validates", () => {
  test("the fixture validates: every F4 document passes its JSON Schema and its mirror", () => {
    for (const doc of f4Documents()) {
      const schema = validatorFor(schemaIdOf(`contracts/studio/documents/${doc.type}.schema.json`));
      expect(schema(doc.content), `${doc.artifactId} schema: ${JSON.stringify(schema.errors)}`).toBe(true);
      const mirror = studioDocumentValidator(doc.type);
      expect(mirror, `${doc.type} has a mirror`).toBeDefined();
      const checked = mirror!(doc.content);
      expect(checked.valid, `${doc.artifactId} mirror: ${JSON.stringify(checked.valid ? [] : checked.failures)}`).toBe(true);
    }
  });

  test("SH02 has 120 frames at 24 fps, so requirements.durationSeconds is 5 in the compiled plan", async () => {
    expect(TAKE_FRAMES / TAKE_FPS).toBe(TAKE_DURATION_SECONDS);
    const db = new MemoryStateDatabase();
    const seeded = await seedF4(db, { clock });
    expect(seeded.takeShotId).toBe(TAKE_SHOT_ID);
    const plan = await readStudioArtifact(db, { ...ADDRESS, artifactId: "production-plan" });
    expect(plan).not.toBeNull();
    const schema = validatorFor(schemaIdOf("contracts/production-plan-v3.schema.json"));
    expect(schema(plan!.content), `plan schema: ${JSON.stringify(schema.errors)}`).toBe(true);
    const mirror = validateProductionPlanV3(plan!.content);
    expect(mirror.valid, `plan mirror: ${JSON.stringify(mirror.valid ? [] : mirror.failures)}`).toBe(true);
    // Checked by the mirror and the schema just above; read as the plan type for its shots.
    const compiled = plan!.content as ProductionPlanV3;
    expect(compiled.fps).toBe(TAKE_FPS);
    const take = compiled.shots.find((shot) => shot.id === TAKE_SHOT_ID);
    expect(take, `${TAKE_SHOT_ID} is in the plan`).toBeDefined();
    expect(take!.targetFrames).toBe(TAKE_FRAMES);
    expect(take!.handleFrames).toBe(0);
    expect(take!.requirements.durationSeconds).toBe(TAKE_DURATION_SECONDS);
  });

  test("only SH02 changes: SH03 and SH04 keep F3's 48 frames, and every other document is F3's", () => {
    const take = f4Documents();
    const base = f3Documents();
    const shotOf = (documents: typeof take, id: string) => documents.find((doc) => doc.artifactId === `shot-contract/${id}`)!;
    expect(targetFramesOf(shotOf(take, "SH03").content)).toBe(48);
    expect(targetFramesOf(shotOf(take, "SH04").content)).toBe(48);
    expect(targetFramesOf(shotOf(take, TAKE_SHOT_ID).content)).toBe(TAKE_FRAMES);
    for (const doc of base) {
      if (doc.artifactId === `shot-contract/${TAKE_SHOT_ID}`) continue;
      const same = take.find((other) => other.artifactId === doc.artifactId);
      expect(same?.digest, `${doc.artifactId} is F3's`).toBe(doc.digest);
    }
  });

  test("F3's defaults are unchanged: without takeFrames SH02 keeps 48 frames", () => {
    const sh02 = f3Documents().find((doc) => doc.artifactId === `shot-contract/${TAKE_SHOT_ID}`);
    expect(targetFramesOf(sh02?.content)).toBe(48);
    expect(f3Documents({}).map((doc) => doc.digest)).toEqual(f3Documents().map((doc) => doc.digest));
  });

  test("the routing records permit the KIE kling, Atlas Kling image-to-video and every Oxen shot-video model", () => {
    const catalog = loadProviderCatalog();
    const records = defaultClassRoutingRecords({ productionId: F3_PRODUCTION_ID, catalog: (operationClass) => catalog.forClass(operationClass) }).records;
    const shot = records.find((record) => record.scope.kind === "class" && record.scope.operationClass === "shot-video");
    expect(shot, "shot-video has a routing record").toBeDefined();
    const permitted = shot!.rules.permitted;
    expect(permitted).toContainEqual({ provider: "kie", model: "kling-3.0/video" });
    expect(permitted).toContainEqual({ provider: "atlasCloud", model: "kwaivgi/kling-v3.0-pro/image-to-video" });
    const oxen = catalog.forClass("shot-video").filter((entry) => entry.provider === "oxen");
    expect(oxen.length).toBeGreaterThan(0);
    for (const entry of oxen) expect(permitted, `oxen ${entry.model}`).toContainEqual({ provider: "oxen", model: entry.model });
  });

  test("the caps and budgets admit the Atlas upper bound of 530 000 micro-USD and the KIE and Oxen maxima", () => {
    const ceiling = Math.max(ATLAS_UPPER_BOUND_MICROS, ...TAKE_TARIFF_SPECS.map((spec) => spec.maximumMicros));
    expect(F3_SEED_CONSTANTS.OPERATION_CAPS["shot-video"]).toBeGreaterThanOrEqual(ceiling);
    expect(F3_SEED_CONSTANTS.SAMPLE_BUDGETS.takes).toBeGreaterThanOrEqual(ceiling);
    expect(F3_SEED_CONSTANTS.SAMPLE_BUDGETS.production).toBeGreaterThanOrEqual(ceiling);
  });
});

describe("fixture F4: the signed tariffs", () => {
  test("the KIE, Oxen and fal tariffs verify under TEST_TARIFF_KEY and fail under another key", async () => {
    const other = generateKeyPairSync("ed25519").publicKey;
    expect(signedTakeTariffs().map((item) => item.spec.provider)).toEqual(["kie.video", "oxen.video", "fal.flux"]);
    for (const { spec, tariff } of signedTakeTariffs()) {
      expect(tariff.statement.signerId).toBe(TEST_TARIFF_KEY.signerId);
      await verifyTakeTariff(tariff, spec.endpointId, TEST_TARIFF_TRUSTED_KEYS, NOW);
      await expect(verifyTakeTariff(tariff, spec.endpointId, { [TEST_TARIFF_SIGNER_ID]: other }, NOW), `${spec.provider} under another key`).rejects.toThrow(
        "invalid tariff signature",
      );
    }
  });

  test("seedF4 stores each tariff as the current tariff of its route, and a replay leaves them unchanged", async () => {
    const db = new MemoryStateDatabase();
    await seedF4(db, { clock });
    await seedF4(db, { clock });
    const repo = new TariffRepository(db, F3_ACCOUNT_ID, TEST_TARIFF_TRUSTED_KEYS, clock);
    for (const { spec, tariff } of signedTakeTariffs()) {
      const current = await db.transaction((tx) => repo.currentInTransaction(tx, spec.provider, spec.model));
      expect(tariffDigest(current), `${spec.provider} ${spec.model}`).toBe(tariffDigest(tariff));
    }
  });

  test("negative control: a tariff whose capability is image on kie.video fails verification", async () => {
    const kie = TAKE_TARIFF_SPECS.find((spec) => spec.endpointId === "kie.video")!;
    const forged = signTakeTariff(takeTariffStatement(kie, "image"));
    await expect(verifyTakeTariff(forged, "kie.video", TEST_TARIFF_TRUSTED_KEYS, NOW)).rejects.toThrow("is not video");
    // The same route with its own capability verifies, so the refusal turns on the capability alone.
    await verifyTakeTariff(signTakeTariff(takeTariffStatement(kie)), "kie.video", TEST_TARIFF_TRUSTED_KEYS, NOW);
  });
});
