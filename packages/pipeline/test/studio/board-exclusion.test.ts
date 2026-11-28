import { expect, test } from "bun:test";
import { boardExclusion } from "../../src/hosted/studio/board-exclusion.ts";

const ban = (detail: string) => ({ kind: "generated_imagery", detail }) as const;

test("a shot kept out of the sketches says the prohibition that keeps it out", () => {
  expect(boardExclusion({ prohibitions: [ban("Only archival frames are allowed.")], visualStatus: "archival record" }, [])).toBe("No sketch. Prohibited: Only archival frames are allowed.");
  // The production's ban and the shot's own are both named, once each.
  expect(boardExclusion({ prohibitions: [ban("Shot ban")], visualStatus: undefined }, ["Production ban", "Shot ban"])).toBe("No sketch. Prohibited: Production ban; Shot ban.");
});

test("a live-action or composited shot kept out by a production-wide ban is never said to be drawn from shapes", () => {
  const reason = boardExclusion({ prohibitions: [], visualStatus: "illustrative reconstruction" }, ["No generated imagery."]);
  expect(reason).toBe("No sketch. Prohibited: No generated imagery.");
  expect(reason).not.toContain("shapes");
});

test("only a diagram is described as drawn from set type and shapes", () => {
  expect(boardExclusion({ prohibitions: [], visualStatus: "deterministic diagram" }, ["generated imagery"])).toBe("No sketch. Prohibited: generated imagery. This shot is drawn from set type and shapes.");
});

test("a shot that may be sketched has no reason", () => {
  expect(boardExclusion({ prohibitions: [], visualStatus: "deterministic diagram" }, [])).toBeNull();
  expect(boardExclusion({ prohibitions: [{ kind: "text", detail: "No text in frame." }], visualStatus: undefined }, [])).toBeNull();
});
