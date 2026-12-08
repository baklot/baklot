import { describe, expect, test } from "bun:test";
import { identityPath, writeIdentity } from "../../../../apps/studio/server/identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { StateValueIntegrityError } from "../../src/hosted/state-values.ts";
import {
  initialStudioOwnerRoster, nextStudioOwnerRoster, nextStudioPersonGeneration, parseStudioOwnerRoster,
  STUDIO_OWNER_ROSTER_PATH, studioOwnerAdmissionCurrent, studioOwnerAdmissionMatches, studioOwnerAdmissionOf, studioOwnerTermFrom, studioPersonGeneration,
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

describe("owner authority snapshots", () => {
  test("the owner term fences a read and the transaction that writes its result", async () => {
    const db = new MemoryStateDatabase();
    const person = { accountId: "account", email: OWNER };
    await db.transaction(async (tx) => writeIdentity(tx, OWNER, person.accountId, 100));
    await db.transaction(async (tx) => {
      const account = await tx.get<Record<string, unknown>>(ACCOUNT);
      if (account === null) throw new Error("missing fixture account");
      tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([OWNER]));
      tx.set(ACCOUNT, { ...account, admissionGeneration: 1 });
    });
    const stamp = await studioOwnerAdmissionOf(db, person);
    expect(stamp).toEqual({ ownerTerm: 1, admissionGeneration: 1 });
    if (stamp === null) throw new Error("owner was not admitted");
    expect(await studioOwnerAdmissionCurrent(db, person, stamp)).toBe(true);
    expect(await studioOwnerAdmissionCurrent(db, person, undefined)).toBe(false);
    expect(await studioOwnerAdmissionCurrent(db, person, { ownerTerm: 1 })).toBe(false);

    const writeAs = (value: string) => db.transaction(async (tx) => {
      if (!await studioOwnerAdmissionMatches(tx, person, stamp)) return false;
      tx.set("proof/result", { value });
      return true;
    });
    expect(await writeAs("allowed")).toBe(true);
    await db.transaction(async (tx) => {
      const roster = parseStudioOwnerRoster(await tx.get(STUDIO_OWNER_ROSTER_PATH));
      tx.set(STUDIO_OWNER_ROSTER_PATH, nextStudioOwnerRoster(roster, []));
    });
    // The person generation is unchanged, as when another invitation keeps this person admitted.
    expect(await studioOwnerAdmissionCurrent(db, person, stamp)).toBe(false);
    expect(await writeAs("removed")).toBe(false);
    expect(await db.get("proof/result")).toEqual({ value: "allowed" });

    await db.transaction(async (tx) => {
      const roster = parseStudioOwnerRoster(await tx.get(STUDIO_OWNER_ROSTER_PATH));
      tx.set(STUDIO_OWNER_ROSTER_PATH, nextStudioOwnerRoster(roster, [OWNER]));
    });
    expect(await studioOwnerAdmissionCurrent(db, person, stamp)).toBe(false);
    expect(await writeAs("old grant")).toBe(false);
    const fresh = await studioOwnerAdmissionOf(db, person);
    expect(fresh).toEqual({ ownerTerm: 2, admissionGeneration: 1 });
    if (fresh === null) throw new Error("owner was not readmitted");
    expect(await db.transaction(async (tx) => {
      if (!await studioOwnerAdmissionMatches(tx, person, fresh)) return false;
      tx.set("proof/result", { value: "fresh grant" });
      return true;
    })).toBe(true);
    expect(await db.get("proof/result")).toEqual({ value: "fresh grant" });
  });

  test("reserved proof identities and mismatched identity records never gain owner authority", async () => {
    const db = new MemoryStateDatabase();
    const person = { accountId: "account", email: OWNER };
    await db.transaction(async (tx) => writeIdentity(tx, OWNER, person.accountId, 100));
    await db.transaction(async (tx) => {
      const account = await tx.get<Record<string, unknown>>(ACCOUNT);
      if (account === null) throw new Error("missing fixture account");
      tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([OWNER]));
      tx.set(ACCOUNT, { ...account, admissionGeneration: 1 });
    });
    expect(await studioOwnerAdmissionOf(db, person)).toEqual({ ownerTerm: 1, admissionGeneration: 1 });
    await db.transaction(async (tx) => {
      const account = await tx.get<Record<string, unknown>>(ACCOUNT);
      if (account === null) throw new Error("missing fixture account");
      tx.set(ACCOUNT, { ...account, proof: { kind: "operator-proof", email: OWNER } });
    });
    expect(await studioOwnerAdmissionOf(db, person)).toBeNull();
    await db.transaction(async (tx) => {
      tx.set(ACCOUNT, { format: "studio-account-v1", email: OWNER, createdAt: 100, admissionGeneration: 1 });
      tx.set(identityPath(OWNER), { format: "studio-identity-v1", accountId: "other", email: OWNER, createdAt: 100 });
    });
    expect(await studioOwnerAdmissionOf(db, person)).toBeNull();
  });

  test("an unknown roster refuses a write without changing the account or its credential", async () => {
    const db = new MemoryStateDatabase();
    const person = { accountId: "account", email: OWNER };
    await db.transaction(async (tx) => writeIdentity(tx, OWNER, person.accountId, 100));
    await db.transaction(async (tx) => {
      const account = await tx.get<Record<string, unknown>>(ACCOUNT);
      if (account === null) throw new Error("missing fixture account");
      tx.set(ACCOUNT, { ...account, admissionGeneration: 1 });
    });
    const before = db.exportDocuments();
    await expect(db.transaction(async (tx) => {
      if (!await studioOwnerAdmissionMatches(tx, person, { ownerTerm: 1, admissionGeneration: 1 })) return;
      tx.set("proof/result", { value: "must not be written" });
    })).rejects.toBeInstanceOf(StateValueIntegrityError);
    expect(db.exportDocuments()).toEqual(before);
  });
});
