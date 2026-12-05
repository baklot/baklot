import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { StateDatabase } from "../../src/hosted/production-state.ts";
import { fenceStudioReplayDatabase, type StudioReplayScope } from "../../src/hosted/studio/after-act.ts";
import { closeStudioRecordingsForTest, openStudioRecordingsForTest, studioRecordingsOpen } from "../../src/hosted/studio/audio/recording-gate.ts";
import { fenceStudioWorkDatabase } from "../../src/hosted/studio/controller-core.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { fencedCutRuntime } from "../../src/hosted/studio/stages/cut-review.ts";

const address = { accountId: "recording-gate-owner", productionId: "recording-gate-production" };
const scope: StudioReplayScope = {
  release: {
    format: "studio-resume-act-v2", act: "resume", holdId: "00000000-0000-4000-8000-000000000000",
    previewDigest: `sha256:${"0".repeat(64)}`, at: "2026-01-01T00:00:00.000Z",
    by: { kind: "person", accountId: address.accountId }, approvedHeadroomMicros: 0,
    instrumentGates: [], journal: [], afterWork: [], rendererWaits: [], agentWork: [],
  },
  source: { kind: "journal", key: "recording-gate-test", tokenId: "recording-gate-token" },
};

describe("recording gate through continuation fences", () => {
  test("work fence follows its in-memory source as recording opens and closes", async () => {
    const root = new MemoryStateDatabase();
    const fenced = (await fenceStudioWorkDatabase(root, address)).db;
    expect(studioRecordingsOpen(fenced)).toBe(false);
    openStudioRecordingsForTest(root);
    expect(studioRecordingsOpen(fenced)).toBe(true);
    closeStudioRecordingsForTest(root);
    expect(studioRecordingsOpen(fenced)).toBe(false);
  });

  test("replay fence follows an open work fence without opening an unregistered source", async () => {
    const root = new MemoryStateDatabase();
    openStudioRecordingsForTest(root);
    const fenced = (await fenceStudioWorkDatabase(root, address)).db;
    const replay = fenceStudioReplayDatabase(fenced, address, null, scope);
    expect(studioRecordingsOpen(replay)).toBe(true);

    const unknown: StateDatabase = {
      get: root.get.bind(root), listActions: root.listActions.bind(root), transaction: root.transaction.bind(root),
    };
    expect(studioRecordingsOpen(unknown)).toBe(false);
    expect(studioRecordingsOpen((await fenceStudioWorkDatabase(unknown, address)).db)).toBe(false);
    expect(studioRecordingsOpen(fenceStudioReplayDatabase(unknown, address, null, scope))).toBe(false);
    closeStudioRecordingsForTest(root);
    expect(studioRecordingsOpen(replay)).toBe(false);
  });

  test("cut decision fence follows its source and does not open an unregistered wrapper", async () => {
    const root = new MemoryStateDatabase();
    openStudioRecordingsForTest(root);
    const work = (await fenceStudioWorkDatabase(root, address)).db;
    const fence = { source: { artifacts: "", production: "", controller: "", reviewSequence: null, series: null }, calls: [] };
    const cut = fencedCutRuntime({ db: work } as StudioRuntime, address, fence).db;
    expect(studioRecordingsOpen(cut)).toBe(true);
    const unknown: StateDatabase = {
      get: root.get.bind(root), listActions: root.listActions.bind(root), transaction: root.transaction.bind(root),
    };
    const unknownCut = fencedCutRuntime({ db: unknown } as StudioRuntime, address, fence).db;
    expect(studioRecordingsOpen(unknownCut)).toBe(false);
    closeStudioRecordingsForTest(root);
    expect(studioRecordingsOpen(cut)).toBe(false);
  });
});
