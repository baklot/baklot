import { describe, expect, test } from "bun:test";
import { hostedContentDigest } from "../src/hosted/intent.ts";
import { resolvePlanEpisodeScope } from "../src/hosted/plan-episode.ts";
const noComposition = () => false;
describe("plan episode scope", () => {
 test("uses authoritative standalone membership and refuses missing membership", () => {
  expect(resolvePlanEpisodeScope({ plan: {}, membership: { kind: "standalone" }, canCompose: noComposition })).toEqual({ ok: true, scope: { kind: "standalone" } });
  expect(resolvePlanEpisodeScope({ plan: {}, membership: null, canCompose: noComposition }).ok).toBe(false);
 });
 test("requires series membership and immutable series digest without inventing an intro", () => {
  const series = { schemaVersion: 1, episodes: [{ id: "one" }, { id: "two" }], canonKeys: [], intro: null };
  const base = { plan: {}, canCompose: noComposition };
  const result = resolvePlanEpisodeScope({ ...base, membership: { kind: "series", episodeId: "one", seriesDigest: hostedContentDigest(series), series, trace: null } });
  expect(result.ok).toBe(true);
  expect(resolvePlanEpisodeScope({ ...base, membership: { kind: "series", episodeId: "missing", seriesDigest: hostedContentDigest(series), series, trace: null } }).ok).toBe(false);
  expect(resolvePlanEpisodeScope({ ...base, membership: { kind: "series", episodeId: "one", seriesDigest: hostedContentDigest({}), series, trace: null } }).ok).toBe(false);
 });
});
