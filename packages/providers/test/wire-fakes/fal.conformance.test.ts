import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { verifyRecordings } from "./kit.ts";

test("fal synthetic recording sources agree", () => {
  const checks = verifyRecordings(fileURLToPath(new URL("./fal.recordings.json", import.meta.url)));
  expect(checks.length).toBeGreaterThan(0);
  expect(checks.every((check) => check.ok)).toBe(true);
});
