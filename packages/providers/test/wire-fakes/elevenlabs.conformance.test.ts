import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { verifyRecordings } from "./kit.ts";

test("elevenlabs synthetic recording sources agree", () => {
  const checks = verifyRecordings(fileURLToPath(new URL("./elevenlabs.recordings.json", import.meta.url)));
  expect(checks.length).toBeGreaterThan(0);
  expect(checks.every((check) => check.ok)).toBe(true);
});
