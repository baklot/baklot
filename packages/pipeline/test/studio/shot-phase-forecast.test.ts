import { expect, test } from "bun:test";
import { validateShotContract } from "../../../core/src/studio/documents/shot-contract.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioShotDesignForecast, studioShotElementOffer } from "../../src/hosted/studio/shot-elements.ts";
import { studioProposedShotPlan } from "../../src/hosted/studio/shot-phases.ts";
import { setOperationCaps, studioRuntime } from "./fixtures/l-prod-world.ts";
import { ADDRESS, seedWorld } from "./fixtures/produce-flow.ts";

test("the candidate strip shows the bound forecast, distinguishing a closed route from free plan work", async () => {
  const { db, release } = await seedWorld();
  const rt = studioRuntime(db, release);
  await setOperationCaps(db, { "board-study": 50_000, "shot-still": 275_000, "shot-video": 8_000_000 }, 2);
  const artifact = await readStudioArtifact(db, { ...ADDRESS, artifactId: "shot-contract/SH02" });
  const shot = validateShotContract({ ...artifact?.content as object, design: { elements: [{ element: "camera", reason: "Follow the light.", params: {
    size: "wide", angle: "eye", lensMm: 35, move: { kind: "static", speed: "steady" },
  } }] } });
  if (!shot.valid) throw new Error("fixture shot does not validate");
  const rows = [{ shot: shot.value.id, scene: shot.value.sceneId, line: "", seconds: "5.0", shows: shot.value.narrativePurpose }];
  // The existing F3 catalog and operation caps price a permitted route. The alternate read refuses the same local routes.
  const allowed = { ...rt, shotRouteHold: () => false };
  const forecast = await studioShotDesignForecast(allowed, ADDRESS, [shot.value], 24);
  const priced = studioProposedShotPlan(rows, [shot.value], await studioShotElementOffer(allowed, ADDRESS), forecast);
  expect(priced.forecastLine).toBe("This list plans up to $17.15. Each starting call confirms its own price.");
  expect(priced.rows[0]?.design?.phases.map(({ price }) => [price?.maximumMicros, price?.line])).toEqual([
    [50_000, "Up to $0.05 for Storyboard."], [1_100_000, "Up to $1.10 for Sources."],
    [0, "No separate paid operation."], [16_000_000, "Up to $16.00 for Takes, above current spending limits."],
  ]);
  const held = { ...rt, shotRouteHold: () => true };
  const heldQuote = await studioShotDesignForecast(held, ADDRESS, [shot.value], 24);
  const withheld = studioProposedShotPlan(rows, [shot.value], await studioShotElementOffer(held, ADDRESS), heldQuote);
  expect(withheld.forecastLine).toBe("A full forecast is unavailable. Each starting call confirms its own price.");
  expect(withheld.rows[0]?.design?.phases.map(({ price }) => price?.maximumMicros)).toEqual([null, null, 0, null]);
});
