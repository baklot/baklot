import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { StateValueIntegrityError } from "../../src/hosted/state-values.ts";
import {
  initialStudioOwnerRoster, nextStudioOwnerRoster, nextStudioPersonGeneration, parseStudioOwnerRoster,
  STUDIO_OWNER_ROSTER_PATH, studioOwnerTermFrom, studioPersonGeneration,
} from "../../src/hosted/studio/person-admission-state.ts";

const OWNER = "owner@example.com";
const OTHER = "other@example.com";
const ACCOUNT = "studioAccounts/account";

async function seed(db: MemoryStateDatabase): Promise<void> {
  await db.transaction(async (tx) => {
    tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([OWNER]));
    tx.create(ACCOUNT, { format: "studio-account-v1", email: OWNER, admissionGeneration: 1 });
  });
}

describe("studio admission generations", () => {
  test("owner terms change only after that owner is removed and readmitted", async () => {
    const db = new MemoryStateDatabase();
    await seed(db);
    const original = await studioOwnerTermFrom(db, OWNER);
    expect(original).toBe(1);
    await db.transaction(async (tx) => {
      const roster = parseStudioOwnerRoster(await tx.get(STUDIO_OWNER_ROSTER_PATH));
      tx.set(STUDIO_OWNER_ROSTER_PATH, nextStudioOwnerRoster(roster, [OWNER, OTHER]));
    });
    expect(await studioOwnerTermFrom(db, OWNER)).toBe(original);
    await db.transaction(async (tx) => {
      const roster = parseStudioOwnerRoster(await tx.get(STUDIO_OWNER_ROSTER_PATH));
      tx.set(STUDIO_OWNER_ROSTER_PATH, nextStudioOwnerRoster(roster, [OTHER]));
    });
    expect(await studioOwnerTermFrom(db, OWNER)).toBeNull();
    await db.transaction(async (tx) => {
      const roster = parseStudioOwnerRoster(await tx.get(STUDIO_OWNER_ROSTER_PATH));
      tx.set(STUDIO_OWNER_ROSTER_PATH, nextStudioOwnerRoster(roster, [OTHER, OWNER]));
    });
    expect(await studioOwnerTermFrom(db, OWNER)).toBe(2);
    expect(await studioOwnerTermFrom(db, OTHER)).toBe(1);
    const restored = parseStudioOwnerRoster(await db.get(STUDIO_OWNER_ROSTER_PATH));
    expect(nextStudioOwnerRoster(restored, [OWNER, OTHER])).toEqual(restored);
  });

  test("a person generation advances only on loss of the last admission basis", () => {
    expect(nextStudioPersonGeneration(7, true, true)).toBe(7);
    expect(nextStudioPersonGeneration(7, false, true)).toBe(7);
    expect(nextStudioPersonGeneration(7, false, false)).toBe(7);
    expect(nextStudioPersonGeneration(7, true, false)).toBe(8);
    expect(studioPersonGeneration({ format: "studio-account-v1", admissionGeneration: 8 })).toBe(8);
  });

  test("unknown authority, malformed stamps and exhausted counters refuse", async () => {
    const db = new MemoryStateDatabase();
    await expect(studioOwnerTermFrom(db, OWNER)).rejects.toBeInstanceOf(StateValueIntegrityError);
    for (const value of [null, {}, { format: "studio-owner-roster-v1", revision: 1, owners: [
      { email: OWNER, active: true, term: 1 }, { email: OWNER, active: false, term: 1 },
    ] }, { format: "studio-owner-roster-v1", revision: 1, owners: [{ email: "Owner@example.com", active: true, term: 1 }] },
    { format: "studio-owner-roster-v1", revision: 1, owners: [], unknown: true },
    { format: "studio-owner-roster-v1", revision: 1, owners: [{ email: OWNER, active: true, term: 1, unknown: true }] }]) {
      expect(() => parseStudioOwnerRoster(value)).toThrow(StateValueIntegrityError);
    }
    for (const value of [null, {}, { format: "studio-account-v1" }, { format: "studio-account-v1", admissionGeneration: 0 }]) {
      expect(() => studioPersonGeneration(value)).toThrow(StateValueIntegrityError);
    }
    expect(() => nextStudioPersonGeneration(Number.MAX_SAFE_INTEGER, true, false)).toThrow(StateValueIntegrityError);
    const exhausted = { format: "studio-owner-roster-v1" as const, revision: 1, owners: [{ email: OWNER, active: false, term: Number.MAX_SAFE_INTEGER }] };
    expect(() => nextStudioOwnerRoster(exhausted, [OWNER])).toThrow(StateValueIntegrityError);
    expect(db.exportDocuments().size).toBe(0);
  });

  test("a failed transaction cannot commit only one half of an admission change", async () => {
    const db = new MemoryStateDatabase();
    await seed(db);
    const before = db.exportDocuments();
    await expect(db.transaction(async (tx) => {
      const roster = parseStudioOwnerRoster(await tx.get(STUDIO_OWNER_ROSTER_PATH));
      const account = await tx.get<{ format: string; email: string; admissionGeneration: number }>(ACCOUNT);
      if (account === null) throw new Error("missing account");
      tx.set(STUDIO_OWNER_ROSTER_PATH, nextStudioOwnerRoster(roster, []));
      tx.set(ACCOUNT, { ...account, admissionGeneration: nextStudioPersonGeneration(studioPersonGeneration(account), true, false) });
      throw new Error("abort");
    })).rejects.toThrow("abort");
    expect(db.exportDocuments()).toEqual(before);
    expect(await studioOwnerTermFrom(db, OWNER)).toBe(1);
  });
});
