import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import {
  StateValueIntegrityError,
  loadJsonValueByDigest,
  publishJsonValue,
  verifyPublishedJsonValueByDigest,
  type StateScope,
} from "../../src/hosted/state-values.ts";

/** Phase C1 slice P0: the two studio kinds publish and load by digest, and no other kind changes. */
const scope: StateScope = { kind: "production", accountId: "owner@example.com", productionId: "film" };
const UNKNOWN = `sha256:${"0".repeat(64)}`;

describe("studio state values by digest", () => {
  test("studio-document and studio-run publish and load by digest", async () => {
    const db = new MemoryStateDatabase();
    for (const kind of ["studio-document", "studio-run"] as const) {
      const value = { z: [[1, 2], ["é", [true]]], text: "x".repeat(70_000) };
      const ref = await publishJsonValue(db, scope, kind, value);
      expect(ref.kind).toBe(kind);
      expect(await loadJsonValueByDigest(db, scope, kind, ref.digest)).toEqual(value);
    }
  });

  test("verifyPublishedJsonValueByDigest returns the published ref inside a transaction", async () => {
    const db = new MemoryStateDatabase();
    const ref = await publishJsonValue(db, scope, "studio-run", { run: 1 });
    const verified = await db.transaction((tx) => verifyPublishedJsonValueByDigest(tx, scope, "studio-run", ref.digest));
    expect(verified).toEqual(ref);
  });

  test("an unknown digest throws StateValueIntegrityError, by load and by transaction verify", async () => {
    const db = new MemoryStateDatabase();
    await publishJsonValue(db, scope, "studio-run", { run: 1 });
    await expect(loadJsonValueByDigest(db, scope, "studio-run", UNKNOWN)).rejects.toBeInstanceOf(StateValueIntegrityError);
    await expect(db.transaction((tx) => verifyPublishedJsonValueByDigest(tx, scope, "studio-run", UNKNOWN))).rejects.toBeInstanceOf(
      StateValueIntegrityError,
    );
  });

  test("a digest published under one kind does not load under another", async () => {
    const db = new MemoryStateDatabase();
    const ref = await publishJsonValue(db, scope, "studio-run", { run: 1 });
    await expect(loadJsonValueByDigest(db, scope, "studio-document", ref.digest)).rejects.toBeInstanceOf(StateValueIntegrityError);
  });

  test("publishJsonValue with an unknown kind still throws", async () => {
    const db = new MemoryStateDatabase();
    await expect(publishJsonValue(db, scope, "studio-unknown" as never, { x: 1 })).rejects.toThrow("invalid state value kind");
  });

  test("studioDigest is the digest publishJsonValue returns for the same value", async () => {
    const db = new MemoryStateDatabase();
    const value = { shot: "one", frames: [1, 2, 3] };
    const ref = await publishJsonValue(db, scope, "studio-document", value);
    expect(studioDigest(value)).toBe(ref.digest);
  });
});
