import { expect, test } from "bun:test";
import type { CatalogEntry, FactSource } from "../src/provider-catalog-entry.ts";
import { sandRequestShape } from "../src/sand-request-shape.ts";

const source: FactSource = { kind: "measurement", observedAt: "2026-01-01T00:00:00Z", title: "Synthetic facts" };
const entry = {
  provider: "sand", model: "magi-2", operationClasses: ["shot-video"],
  limits: {
    durationSeconds: { value: { min: 4, max: 30 }, source },
    aspectRatios: { value: ["16:9"], source },
    resolutions: { value: [{ width: 1920, height: 1080 }], source },
  },
} as unknown as CatalogEntry;
const request = {
  operationClass: "shot-video", startFrame: { artifactId: "still", digest: `sha256:${"a".repeat(64)}` },
  width: 1920, height: 1080, aspect: "16:9", fps: 25, frames: 125, durationSeconds: 5, audioMode: "none",
};

test("Sand admits only a catalog-supported silent first-frame take with exact billed duration", () => {
  expect(sandRequestShape(entry, request)).toEqual({ usable: true });
  for (const [change, reason] of [
    [{ startFrame: null }, "startFrame"],
    [{ frames: 126 }, "durationSeconds"],
    [{ durationSeconds: 4 }, "durationSeconds"],
    [{ frames: 75, durationSeconds: 3 }, "durationSeconds"],
    [{ fps: 24, frames: 120 }, "fps"],
    [{ width: 1280, height: 720 }, "resolution"],
    [{ audioMode: "native_joint" }, "audioMode"],
    [{ endFrame: request.startFrame }, "extraFields"],
  ] as const) {
    expect(sandRequestShape(entry, { ...request, ...change })).toEqual({ usable: false, reason });
  }
  expect(sandRequestShape({ ...entry, limits: { ...entry.limits, durationSeconds: { unknown: true } } }, request)).toEqual({ usable: false, reason: "durationSeconds" });
  expect(sandRequestShape({ ...entry, limits: { ...entry.limits, resolutions: { unknown: true } } }, request)).toEqual({ usable: false, reason: "resolution" });
});
