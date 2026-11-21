import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath } from "../../src/hosted/production-state.ts";
import { studioActJournalPath } from "../../src/hosted/studio/act-journal-store.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { readStudioContinuationState, studioContinuationCounts } from "../../src/hosted/studio/follow-on.ts";
import { readStudioHoldFollowOn } from "../../src/hosted/studio/production-archive.ts";
import { studioResumeActPath, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";

const address = { accountId: "count-owner", productionId: "count-film" };
const person = { kind: "person" as const, accountId: address.accountId };
const at = "2026-11-20T12:00:00.000Z";
const eventId = "1795176000000-pause-0123456789abcdef0123456789abcdef";
const eventPath = `${hostedProductionPath(address.accountId, address.productionId)}/archiveActs/${eventId}`;
const afterWorkPath = `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/afterWork`;

async function fixture() {
  const db = new MemoryStateDatabase(), holdId = randomUUID();
  const act = { kind: "stage_call" as const, stageId: "brief", callId: "reviewed-call" };
  const key = studioDigest(act), journalToken = randomUUID(), afterToken = randomUUID();
  const roots = { journal: [{ key, tokenId: journalToken }], afterWork: [{ actionId: "shot", tokenId: afterToken }] };
  const hold = { format: "studio-resume-hold-v1", holdId, archivedAt: at, archivedBy: person, source: { kind: "pause_act", id: eventId }, state: "held" };
  const event = { format: "studio-pause-act-v1", act: "pause", at, by: person, holdId, followOn: roots };
  await db.transaction(async (tx) => {
    tx.create(studioResumeHoldPath(address), hold);
    tx.create(eventPath, event);
    tx.create(studioActJournalPath(address), { format: "studio-act-journal-v1", entries: { [key]: { key, tokenId: journalToken, act, dueAtMs: 0, failures: 0 } } });
    tx.create(afterWorkPath, { format: "studio-after-work-v3", obligations: { shot: { tokenId: afterToken, dueAtMs: 0, failures: 0 } } });
  });
  return { db, holdId, hold, event, roots, key, journalToken, afterToken };
}

describe("held follow-on count", () => {
  test("active counts and captured identities use the same reviewed-release classification", async () => {
    const h = await fixture(), previewDigest = studioDigest("owner-preview");
    const release = { previewDigest, at, by: person };
    const manifest = {
      format: "studio-resume-act-v2", act: "resume", holdId: h.holdId, ...release,
      instrumentGates: [], approvedHeadroomMicros: 0, journal: [], afterWork: [], rendererWaits: [], agentWork: [],
    };
    await h.db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(address), { ...h.hold, state: "released", release, wake: "done" });
      tx.create(studioResumeActPath(address, h.holdId), manifest);
    });
    expect(await readStudioHoldFollowOn(h.db, address, h.holdId)).toBe(0);
    expect(await readStudioContinuationState(h.db, address)).toEqual({ roots: h.roots, deliverable: 0 });
    expect(await studioContinuationCounts(h.db, address)).toEqual({ held: 2, deliverable: 0 });
    await h.db.transaction(async (tx) => {
      tx.set(studioResumeActPath(address, h.holdId), { ...manifest, journal: h.roots.journal });
    });
    expect(await studioContinuationCounts(h.db, address)).toEqual({ held: 1, deliverable: 1 });
  });
  test("counts only captured roots whose tokens remain present", async () => {
    const h = await fixture();
    expect(await readStudioHoldFollowOn(h.db, address, h.holdId)).toBe(2);

    await h.db.transaction(async (tx) => {
      tx.set(afterWorkPath, { format: "studio-after-work-v3", obligations: { shot: { tokenId: randomUUID(), dueAtMs: 0, failures: 0 } } });
    });
    expect(await readStudioHoldFollowOn(h.db, address, h.holdId)).toBe(1);
    expect(await readStudioHoldFollowOn(h.db, address, randomUUID())).toBe(0);
  });

  test("additional roots arriving after capture do not inflate the count", async () => {
    const h = await fixture(), act = { kind: "compile_only" as const, sourceId: studioDigest("shared-plan") };
    const key = studioDigest(act);
    await h.db.transaction(async (tx) => {
      const journal = await tx.get<{ format: string; entries: Record<string, unknown> }>(studioActJournalPath(address));
      if (!journal) throw new Error("missing journal");
      tx.set(studioActJournalPath(address), { ...journal, entries: { ...journal.entries, [key]: { key, tokenId: randomUUID(), act, dueAtMs: 0, failures: 0 } } });
    });
    expect(await readStudioHoldFollowOn(h.db, address, h.holdId)).toBe(2);
  });

  test("legacy acts, invalid identities, and a different active hold produce no count", async () => {
    const h = await fixture();
    const cases: unknown[] = [
      { ...h.event, followOn: undefined },
      { ...h.event, followOn: { ...h.roots, journal: [...h.roots.journal, ...h.roots.journal] } },
      { ...h.event, followOn: { ...h.roots, afterWork: [{ actionId: "shot", tokenId: "invalid" }] } },
      { ...h.event, holdId: randomUUID() },
    ];
    for (const value of cases) {
      await h.db.transaction(async (tx) => { tx.set(eventPath, value); });
      expect(await readStudioHoldFollowOn(h.db, address, h.holdId)).toBe(0);
    }
    await h.db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(address), { ...h.hold, source: { kind: "legacy_archive_entry" } });
    });
    expect(await readStudioHoldFollowOn(h.db, address, h.holdId)).toBe(0);
  });

  test("an unreadable root index does not invent a display count", async () => {
    const h = await fixture();
    await h.db.transaction(async (tx) => { tx.set(studioActJournalPath(address), { format: "invalid", entries: {} }); });
    expect(await readStudioHoldFollowOn(h.db, address, h.holdId)).toBe(0);
  });
});
