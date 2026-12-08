import { expect, test } from "bun:test";
import picture from "../../../../contracts/studio/documents/master-spec/valid-sample-ep01-master-spec.json";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
// Load the view entry point first, as the app does, to initialize the stage registry cycle.
import "../../src/hosted/studio/stage-view.ts";
import { stage } from "../../src/hosted/studio/stages/master-spec.ts";
import type { StudioStageContext } from "../../src/hosted/studio/stages/generic.ts";

test("master format displays the requested picture sound layout", async () => {
 const db = new MemoryStateDatabase();
 for (const [channels, label] of [[1, "mono"], [2, "stereo"]] as const) {
  const context = {
   rt: { db, clock: () => 0 }, address: { accountId: "owner", productionId: "picture" }, timeZone: "UTC",
   artifacts: [{ content: { ...picture, audio: { ...picture.audio, channels } } }],
   madeBy: { maker: { kind: "person", name: "Owner" }, at: "2026-01-01T00:00:00Z" },
  } as unknown as StudioStageContext;
  const made = await stage.made(context);
  expect(made.kind).toBe("document");
  if (made.kind !== "document") throw new Error("expected a master format document");
  const rows = made.blocks.find(block => block.type === "rows");
  if (!rows || rows.type !== "rows") throw new Error("missing master format rows");
  expect(rows.rows).toContainEqual(["Sound", `AAC, 48 kHz, ${label}`]);
 }
});
