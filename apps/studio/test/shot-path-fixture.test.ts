import { describe, expect, test } from "bun:test";
import { checkFixtureBoard } from "../proof/fixture-pack/data.ts";
import { shotVideoFramesMatch } from "../proof/fixtures/shot-path.ts";
import { studioDigest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";

const study = { artifactId: "board-study/SH01", revision: 1, digest: studioDigest("study") };
const board = {
  format: "studio-board-index-v1" as const,
  entries: [{ shotId: "SH01", textOnly: false, study }],
  retiredStudies: [],
};
const current = {
  planReady: true, board, boardDigest: studioDigest(board), boardCurrent: true,
  shots: [{ shotId: "SH01", textOnly: false }], studies: [{ ...study, current: true }],
};

describe("shot path board fixture", () => {
  test("accepts the current same-shot study and rejects missing, stale, wrong or retired studies", () => {
    expect(checkFixtureBoard(current).result).toBe("pass");
    const missing = { ...board, entries: [{ ...board.entries[0]!, study: null }] };
    expect(checkFixtureBoard({ ...current, board: missing, boardDigest: studioDigest(missing) }).result).toBe("fail");
    expect(checkFixtureBoard({ ...current, studies: [{ ...study, current: false }] }).result).toBe("fail");
    const wrong = { ...board, entries: [{ ...board.entries[0]!, study: { ...study, artifactId: "board-study/SH02" } }] };
    expect(checkFixtureBoard({ ...current, board: wrong, boardDigest: studioDigest(wrong) }).result).toBe("fail");
    const retired = { ...board, retiredStudies: [{
      shotId: "SH01", study,
      plan: { artifactId: "production-plan", revision: 1, digest: studioDigest("plan") },
      prohibition: { artifactId: "constraints", revision: 1, digest: studioDigest("constraints") },
      actor: { kind: "person", accountId: "owner" }, at: "2026-01-01T00:00:00.000Z", origin: "human_edit",
    }] };
    expect(checkFixtureBoard({ ...current, board: retired, boardDigest: studioDigest(retired) }).result).toBe("fail");
  });
});

test("the shot proof rejects swapped, duplicate or missing video start frames", () => {
  const expected = [{ prompt: "Lantern close-up", url: "https://fake.invalid/still-a" }, { prompt: "Harbor wide", url: "https://fake.invalid/still-b" }];
  const requests = [
    { json: { prompt: "Lantern close-up with a slow move", image: expected[0]!.url } },
    { json: { prompt: "Harbor wide at dawn", image: expected[1]!.url } },
  ];
  expect(shotVideoFramesMatch(expected, requests)).toBe(true);
  expect(shotVideoFramesMatch(expected, [
    { json: { ...requests[0]!.json, image: expected[1]!.url } },
    { json: { ...requests[1]!.json, image: expected[0]!.url } },
  ])).toBe(false);
  expect(shotVideoFramesMatch(expected, [requests[0]!, requests[0]!])).toBe(false);
  expect(shotVideoFramesMatch(expected, [requests[0]!])).toBe(false);
});
