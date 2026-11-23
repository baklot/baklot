import { describe, expect, test } from "bun:test";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import type { StudioRetiredStudy } from "../../src/hosted/studio/board-index-record.ts";
import { studioHasVisibleUnretiredMedia } from "../../src/hosted/studio/board-retirement-access.ts";

const digest = studioDigest("shared image");
const retired: StudioRetiredStudy = {
  shotId: "SH01", study: { artifactId: "board-study/SH01", revision: 1, digest },
  plan: { artifactId: "production-plan", revision: 2, digest: studioDigest("plan") },
  prohibition: { artifactId: "shot-contract/SH01", revision: 2, digest: studioDigest("shot") },
  actor: { kind: "person", accountId: "owner" }, at: "2026-11-19T12:00:00.000Z", origin: "human_edit",
};
const ref = (artifactId: string, revision = 1) => ({ artifactId, revision, digest, url: "/media", kind: "image" });
const prohibitions = [{ kind: "generated_imagery", scope: "shot", shotId: "SH01", detail: "No generated imagery." }] as const;

describe("retired board media access", () => {
  test("a visible retired study alone cannot serve its bytes", () => {
    expect(studioHasVisibleUnretiredMedia({ cards: [{ sketch: ref("board-study/SH01") }] }, digest, [retired], prohibitions)).toBe(false);
  });
  test("identical bytes remain available through a different live visible study or artifact", () => {
    expect(studioHasVisibleUnretiredMedia({ cards: [{ sketch: ref("board-study/SH01") }, { sketch: ref("board-study/SH02") }] }, digest, [retired], prohibitions)).toBe(true);
    expect(studioHasVisibleUnretiredMedia({ blocks: [{ media: ref("poc-study/1") }] }, digest, [retired], prohibitions)).toBe(true);
  });
  test("a newly prohibited or retired revision stays blocked if its plan is unavailable or the prohibition is lifted", () => {
    expect(studioHasVisibleUnretiredMedia({ sketch: ref("board-study/SH01") }, digest, [], null)).toBe(false);
    expect(studioHasVisibleUnretiredMedia({ sketch: ref("board-study/SH01") }, digest, [retired], [])).toBe(false);
    expect(studioHasVisibleUnretiredMedia({ sketch: ref("board-study/SH01", 2) }, digest, [retired], [])).toBe(true);
  });
});
