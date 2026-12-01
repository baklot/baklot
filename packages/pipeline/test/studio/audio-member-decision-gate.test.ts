import { expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { StateDatabase } from "../../src/hosted/production-state.ts";
import type { StudioAccess } from "../../src/hosted/studio/access.ts";
import { closeStudioRecordingsForTest, openStudioRecordingsForTest, studioRecordingsOpen } from "../../src/hosted/studio/audio/recording-gate.ts";
import { memberFencedDatabase } from "../../src/hosted/studio/member-fence.ts";

// The access is only checked when a transaction runs; this test exercises gate inheritance.
const access = { viewer: { kind: "member", role: "approver" } } as StudioAccess;

test("member decision fence inherits its source without opening an unknown store", () => {
  const root = new MemoryStateDatabase();
  const member = memberFencedDatabase(root, access);
  expect(studioRecordingsOpen(member)).toBe(false);
  openStudioRecordingsForTest(root);
  expect(studioRecordingsOpen(member)).toBe(true);
  const unknown: StateDatabase = {
    get: root.get.bind(root), listActions: root.listActions.bind(root), transaction: root.transaction.bind(root),
  };
  expect(studioRecordingsOpen(memberFencedDatabase(unknown, access))).toBe(false);
  closeStudioRecordingsForTest(root);
  expect(studioRecordingsOpen(member)).toBe(false);
});
