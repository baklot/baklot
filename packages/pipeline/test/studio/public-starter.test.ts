import { describe, expect, test } from "bun:test";
import { schemaIdOf, validatorFor } from "../../../core/test/contracts/harness.ts";
import { validateProductionPlanV3 } from "../../../core/src/production-plan-v3.ts";
import { studioDocumentValidator } from "../../../core/src/studio/documents/index.ts";
import { validateSeriesState } from "../../../core/src/studio/documents/series-state.ts";
import { compileStudioPlan } from "../../src/hosted/studio/plan-compile.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { STUDIO_STARTER, seedStudioStarter, studioStarterPolicy } from "../../src/hosted/studio/starter.ts";
import { starterEffectiveContent } from "./fixtures/starter-effective.ts";
import { addSecondStarterShot } from "./fixtures/starter-production.ts";
import { f1Artifacts } from "./fixtures/synthetic-production.ts";

describe("synthetic studio starter", () => {
  test("its documents, series bible, and policy validate", () => {
    for (const doc of STUDIO_STARTER.documents) {
      const validate = studioDocumentValidator(doc.type);
      expect(validate, doc.artifactId).toBeDefined();
      const result = validate!(doc.content);
      expect(result.valid, `${doc.artifactId}: ${JSON.stringify(result.valid ? [] : result.failures)}`).toBe(true);
    }
    const bible = validateSeriesState(STUDIO_STARTER.series.bible);
    expect(bible.valid, JSON.stringify(bible.valid ? [] : bible.failures)).toBe(true);
    const policy = studioStarterPolicy("sample-production", { kind: "person", accountId: "sample-account" }, "2026-01-01T00:00:00.000Z");
    expect(policy.animaticSound).toEqual({ music: null, effects: [], ambientBeds: [] });
  });

  test("the series intro accepts an arbitrary nonempty composition identifier", () => {
    const series = {
      schemaVersion: 1, scope: "series", seriesId: "sample-series", elements: [],
      intro: {
        title: "Sample", compositionId: "color-field", durationFrames: 120, fps: 30,
        fixedDescription: "A title card.", progressionDescription: "A color changes.",
        hintSlots: [], episodePlate: { format: "{title}" }, marks: [], music: { brief: "No music." },
      },
    };
    const schema = validatorFor(schemaIdOf("contracts/studio/documents/series-state.schema.json"));
    expect(schema(series)).toBe(true);
    expect(validateSeriesState(series).valid).toBe(true);
    const empty = { ...series, intro: { ...series.intro, compositionId: "" } };
    expect(schema(empty)).toBe(false);
    expect(validateSeriesState(empty).valid).toBe(false);
  });

  test("seeds and reads back the synthetic shot without replacing a replay", async () => {
    const db = new MemoryStateDatabase();
    const address = { accountId: "sample-account", productionId: "sample-production" };
    const owner = { kind: "person" as const, accountId: address.accountId };
    const options = { clock: () => Date.UTC(2026, 0, 1) };
    await seedStudioStarter(db, address, owner, options);
    const artifactId = `shot-contract/${STUDIO_STARTER.shotId}`;
    const original = await readStudioArtifact(db, { ...address, artifactId });
    expect(original).not.toBeNull();
    expect(original!.content).toEqual(STUDIO_STARTER.documents.find((doc) => doc.artifactId === artifactId)!.content);
    await seedStudioStarter(db, address, owner, options);
    expect(await readStudioArtifact(db, { ...address, artifactId })).toEqual(original);
  });

  test("the synthetic shot compiles and is linked to its scene and beat", () => {
    const documents = STUDIO_STARTER.documents.map((doc) => {
      const content = starterEffectiveContent(doc.artifactId, doc.content);
      return { ...doc, content, revision: 1, digest: studioDigest(content) };
    });
    const result = compileStudioPlan(documents);
    expect(result.ok, result.ok ? "" : JSON.stringify(result.failures)).toBe(true);
    if (!result.ok) return;
    expect(result.plan.shots.map((shot) => shot.id)).toEqual([STUDIO_STARTER.shotId]);
    expect(result.plan.durationEnvelope).toEqual({ minFrames: 381, maxFrames: 381 });
  });

  test("the two-shot fixture compiles against the synthetic starter", async () => {
    const db = new MemoryStateDatabase();
    const address = { accountId: "sample-account", productionId: "sample-production" };
    const clock = () => Date.UTC(2026, 0, 1);
    await seedStudioStarter(db, address, { kind: "person", accountId: address.accountId }, { clock });
    await addSecondStarterShot(db, address, clock);
    const second = await readStudioArtifact(db, { ...address, artifactId: "shot-contract/SAMPLE-SH02" });
    expect(second?.content).toMatchObject({ id: "SAMPLE-SH02", ordinal: 2 });
    expect(second?.content).not.toHaveProperty("narration");
    const plan = await readStudioArtifact(db, { ...address, artifactId: "production-plan" });
    const parsed = validateProductionPlanV3(plan?.content);
    if (!parsed.valid || parsed.plan === undefined) throw new Error("the two-shot production did not compile");
    expect(parsed.plan.shots.map((shot) => shot.id)).toEqual([STUDIO_STARTER.shotId, "SAMPLE-SH02"]);
  });

  test("the F1 episode is synthetic and validates", () => {
    const episode = f1Artifacts().find((artifact) => artifact.type === "series-state");
    expect(episode?.content).toMatchObject({ scope: "episode", seriesId: "f1-series", episodeNumber: 1 });
    expect(validateSeriesState(episode?.content).valid).toBe(true);
  });
});
