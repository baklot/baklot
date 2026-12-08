import { expect, test } from "bun:test";
import { studioRouteHold } from "../server/route-holds.ts";

test("Sand remains held even if a result policy is supplied", () => {
  const binding = { provider: "sand", model: "magi-2", operationClass: "shot-video" } as const;
  expect(studioRouteHold(binding, "sand.video")).toMatchObject({ kind: "result_route_unverified" });
  expect(studioRouteHold(binding, "sand.video", () => ({ name: "synthetic", types: ["video/mp4"] }))).toMatchObject({ kind: "result_route_unverified" });
});
