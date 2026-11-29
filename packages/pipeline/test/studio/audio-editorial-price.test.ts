import { describe, expect, test } from "bun:test";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { readAgentExecutor, setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { instructionsFor, loadStudioAgentTasks } from "../../src/hosted/studio/agent-instructions.ts";
import { agentWorkPath, readAgentWork } from "../../src/hosted/studio/agent-records.ts";
import {
  hasStudioEditorialMakeConfirmation, isStudioEditorialStage, newStudioCallBudget, newStudioEditorialMakeConfirmation, prepareStudioCallBudgetCharge,
  STUDIO_EDITORIAL_PRICE_LINE, StudioEditorialBudgetUnconfirmed, studioEditorialMakeBudgetId, studioEditorialMakeNeedsConfirmation,
} from "../../src/hosted/studio/call-budget.ts";
import { AUDIO_CLOCK, audioRecordingFixture } from "./fixtures/audio-recording.ts";

/**
 * The hosted maker of a sound-only production's First cut, Mix and Chapters is held until the owner confirms a stated price, and
 * that confirmation belongs to the executor it was made for (main's rule from #335, call-budget.ts and agent-work.ts).
 */
const STAGES = ["cut", "mix", "titles-captions"] as const;

describe("the audio editorial makers wait for a confirmed price", () => {
  for (const stageId of STAGES) test(`${stageId}: held at the price line, charged only under the confirmation, and only for its executor`, async () => {
    const w = await audioRecordingFixture();
    try {
      const make = loadStudioAgentTasks()[stageId]?.media?.audio?.make;
      if (make === undefined || make === null) throw new Error(`${stageId} has no audio maker`);
      expect(make.enabled).toBe(true);
      expect(instructionsFor({ stageId, role: make.role, kind: "make", notesStageId: null }, { medium: "audio" }).task).toBe(make.task);
      expect(isStudioEditorialStage(stageId)).toBe(true);

      const workId = `work_${(stageId.length % 10).toString().repeat(64)}`;
      const work = { ...workFixture, workId, productionId: w.address.productionId, stageId, role: make.role, executor: "studio", state: "held",
        hold: { reason: "spend_refused", detail: STUDIO_EDITORIAL_PRICE_LINE, at: "2026-11-15T12:00:00Z" },
        budgetId: studioEditorialMakeBudgetId(workId) };
      await w.db.transaction(async (tx) => tx.set(agentWorkPath(w.address, workId), work));
      const record = await readAgentWork(w.db, w.address, workId);
      if (record === null) throw new Error("the held make was not stored");
      expect(studioEditorialMakeNeedsConfirmation(record)).toBe(true);
      const charge = () => w.db.transaction(async (tx) => (await prepareStudioCallBudgetCharge(tx, w.address, { studioWorkId: workId }, 1_000))());

      // No confirmation: the make draws on nothing.
      await setAgentExecutor(w.rt, w.address, { person: w.person, executor: "studio", expectedRevision: 0 });
      expect(await hasStudioEditorialMakeConfirmation(w.db, w.address, record, "studio")).toBe(false);
      await expect(charge()).rejects.toBeInstanceOf(StudioEditorialBudgetUnconfirmed);

      // The owner confirms a stated price for this make and this executor.
      const executor = await readAgentExecutor(w.db, w.address.accountId);
      const confirmation = newStudioEditorialMakeConfirmation(w.address, record, w.person, record.authorizedEpoch ?? null, executor, 50_000, new Date(AUDIO_CLOCK()).toISOString());
      const budget = newStudioCallBudget(w.address, confirmation.value.budgetId, 50_000);
      await w.db.transaction(async (tx) => { tx.create(confirmation.path, confirmation.value); tx.create(budget.path, budget.value); });
      expect(await hasStudioEditorialMakeConfirmation(w.db, w.address, record, "studio")).toBe(true);
      await charge();

      // The confirmation belongs to the studio's executor: another executor cannot spend it.
      expect(await hasStudioEditorialMakeConfirmation(w.db, w.address, record, "assistant")).toBe(false);
      await setAgentExecutor(w.rt, w.address, { person: w.person, executor: "assistant", expectedRevision: executor.revision });
      expect(await hasStudioEditorialMakeConfirmation(w.db, w.address, record, "studio")).toBe(false);
      await expect(charge()).rejects.toBeInstanceOf(StudioEditorialBudgetUnconfirmed);
    } finally { await w.close(); }
  }, 60_000);
});
