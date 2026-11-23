import { describe, expect, test } from "bun:test";
import { parseStudioBoardIndex, studioBoardIndexSchema } from "../../src/hosted/studio/board-index-record.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";

const study = { artifactId: "board-study/SH082", revision: 2, digest: studioDigest("study") };
const plan = { artifactId: "production-plan", revision: 4, digest: studioDigest("plan") };
const prohibition = { artifactId: "shot-contract/SH082", revision: 3, digest: studioDigest("shot") };
const board = {
  format: "studio-board-index-v1" as const,
  entries: [{ shotId: "SH082", textOnly: true, study: null }],
  retiredStudies: [{ shotId: "SH082", study, plan, prohibition, actor: { kind: "person" as const, accountId: "owner" }, at: "2026-11-19T12:00:00.000Z", origin: "human_edit" as const }],
};

describe("board index sidecar", () => {
  test("accepts a retirement whose immutable record matches the board digest", () => {
    expect(parseStudioBoardIndex(board, studioDigest(board))).toEqual(board);
  });

  test("rejects a sidecar that differs from the board digest", () => {
    const changed = { ...board, retiredStudies: [] };
    expect(() => parseStudioBoardIndex(changed, studioDigest(board))).toThrow("does not match its revision");
  });

  test("rejects a listed study for a text-only card and a retirement naming another shot", () => {
    expect(studioBoardIndexSchema.safeParse({ ...board, entries: [{ shotId: "SH082", textOnly: true, study }] }).success).toBe(false);
    expect(studioBoardIndexSchema.safeParse({ ...board, retiredStudies: [{ ...board.retiredStudies[0], shotId: "SH083" }] }).success).toBe(false);
    expect(studioBoardIndexSchema.safeParse({ ...board, retiredStudies: [{ ...board.retiredStudies[0], prohibition: { ...prohibition, artifactId: "shot-contract/SH083" } }] }).success).toBe(false);
  });
});
