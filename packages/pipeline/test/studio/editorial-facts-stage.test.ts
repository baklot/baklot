import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { readMediaFacts, writeMediaFacts } from "../../src/hosted/studio/editorial/facts.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";

const address = { accountId: "account", productionId: "production" };
const digest = `sha256:${"a".repeat(64)}`;
const render = `render_${"b".repeat(32)}`;
const source = { probedAt: "2026-01-01T00:00:00.000Z", tool: { name: "ffmpeg", version: "test" } };
const probe = { digest, mediaType: "audio/mp4", frames: 60, rate: 30, durationSeconds: 2, width: null, height: null, audio: true };
const hold = "11111111-1111-4111-8111-111111111111";
const person = { kind: "person" as const, accountId: address.accountId };

describe("editorial media facts", () => {
  test("a later pause render attaches silences to existing facts without replacing the probe", async () => {
    const db = new MemoryStateDatabase();
    await writeMediaFacts(db, address, [probe], [], render, source, null);
    const before = (await readMediaFacts(db, address, [digest])).get(digest)!;
    expect(before.silences).toBeNull();
    await writeMediaFacts(db, address, [{ ...probe, frames: 61 }], [{ digest, spans: [{ start: 0.5, end: 0.8 }] }], render, source, null);
    const after = (await readMediaFacts(db, address, [digest])).get(digest)!;
    expect(after.frames).toBe(60);
    expect(after.silences).toEqual([{ start: 0.5, end: 0.8 }]);
  });

  test("an epoch changed after a probe cannot publish its pauses", async () => {
    const db = new MemoryStateDatabase();
    await writeMediaFacts(db, address, [probe], [], render, source, null);
    await db.transaction(async (tx) => tx.set(studioResumeHoldPath(address), { format: STUDIO_RESUME_HOLD_FORMAT,
      holdId: hold, archivedAt: source.probedAt, archivedBy: person, source: { kind: "legacy_archive_entry" }, state: "released",
      release: { previewDigest: digest, at: source.probedAt, by: person }, wake: "done" }));
    await expect(writeMediaFacts(db, address, [probe], [{ digest, spans: [{ start: 0.5, end: 0.8 }] }], render, source, null)).rejects.toThrow("work_epoch_changed");
    expect((await readMediaFacts(db, address, [digest])).get(digest)?.silences).toBeNull();
  });
});
