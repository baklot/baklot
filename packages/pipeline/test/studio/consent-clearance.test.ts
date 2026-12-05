import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import {
  consumeStudioConsentClearance, consumeStudioConsentWireGrant, issueStudioConsentWireClearance, prepareStudioConsentFence, writeStudioDecision,
  revokeStudioConsentWireClearance, withStudioConsentClearance, type StudioConsentClearance, type StudioConsentWireClearance,
} from "../../src/hosted/studio/audio/consent-fence.ts";
import type { StateTransaction } from "../../src/hosted/production-state.ts";

const address = { accountId: "account", productionId: "production" };
const at = "2026-01-01T00:00:00.000Z";
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const FENCE = "packages/pipeline/src/hosted/studio/audio/consent-fence.ts";
const SELF = "packages/pipeline/test/studio/consent-clearance.test.ts";

async function pictureFence() {
  return prepareStudioConsentFence({ db: new MemoryStateDatabase() }, address, { refs: [], digests: [] });
}

test("a picture clearance reads nothing, is spent once, and is valid only inside its act", async () => {
  const picture = await pictureFence();
  let reads = 0;
  const reader = { async get<T>(_path: string): Promise<T | null> { reads++; return null; } };
  const otherReader = { async get<T>(_path: string): Promise<T | null> { return null; } };
  const saved: StudioConsentClearance[] = [];
  await withStudioConsentClearance(reader, address, at, picture, async (clearance) => {
    saved.push(clearance);
    expect(() => consumeStudioConsentClearance(clearance, otherReader, address)).toThrow("recording consent clearance unavailable");
    expect(() => consumeStudioConsentClearance(clearance, reader, { ...address, productionId: "other" })).toThrow("recording consent clearance unavailable");
    consumeStudioConsentClearance(clearance, reader, address);
    expect(() => consumeStudioConsentClearance(clearance, reader, address)).toThrow("recording consent clearance unavailable");
  });
  expect(() => consumeStudioConsentClearance(saved[0]!, reader, address)).toThrow("recording consent clearance unavailable");
  expect(reads).toBe(0);
  await expect(withStudioConsentClearance(reader, address, at, { medium: "picture" }, async () => { })).rejects.toThrow("recording consent fence unavailable");
  await expect(withStudioConsentClearance(reader, { ...address, productionId: "other" }, at, picture, async () => { })).rejects.toThrow("recording consent fence unavailable");
});

test("a clearance is revoked when its act throws", async () => {
  const picture = await pictureFence();
  const reader = { async get<T>(_path: string): Promise<T | null> { return null; } };
  const saved: StudioConsentClearance[] = [];
  await expect(withStudioConsentClearance(reader, address, at, picture, async (clearance) => {
    saved.push(clearance);
    throw new Error("act failed");
  })).rejects.toThrow("act failed");
  expect(() => consumeStudioConsentClearance(saved[0]!, reader, address)).toThrow("recording consent clearance unavailable");
});

test("a wire grant is spent once, bound to its operation, and dies with a transaction that does not commit", async () => {
  const db = new MemoryStateDatabase();
  const picture = await pictureFence();
  const committed: { clearance: StudioConsentWireClearance | null } = { clearance: null };
  await db.transaction(async (tx) => {
    committed.clearance = await issueStudioConsentWireClearance(tx, address, at, picture, { operationId: "op-1", nonce: "nonce-1", transportDigest: "digest-1" });
  });
  const grant = { clearance: committed.clearance!, address, operationId: "op-1", nonce: "nonce-1", transportDigest: "digest-1" };
  expect(() => consumeStudioConsentWireGrant({ ...grant, nonce: "nonce-2" })).toThrow("recording consent wire clearance unavailable");
  expect(() => consumeStudioConsentWireGrant({ ...grant, operationId: "op-2" })).toThrow("recording consent wire clearance unavailable");
  consumeStudioConsentWireGrant(grant);
  expect(() => consumeStudioConsentWireGrant(grant)).toThrow("recording consent wire clearance unavailable");

  const rolledBack: { clearance: StudioConsentWireClearance | null } = { clearance: null };
  await expect(db.transaction(async (tx) => {
    rolledBack.clearance = await issueStudioConsentWireClearance(tx, address, at, picture, { operationId: "op-3", nonce: "nonce-3", transportDigest: "digest-3" });
    throw new Error("transaction failed");
  })).rejects.toThrow("transaction failed");
  const orphan = { clearance: rolledBack.clearance!, address, operationId: "op-3", nonce: "nonce-3", transportDigest: "digest-3" };
  revokeStudioConsentWireClearance(orphan.clearance);
  expect(() => consumeStudioConsentWireGrant(orphan)).toThrow("recording consent wire clearance unavailable");
});

test("a decision writer is transaction-bound, spent once, and expires with its write callback", async () => {
  const db = new MemoryStateDatabase();
  const picture = await pictureFence();
  let saved: StateTransaction | undefined;
  await db.transaction((raw) => withStudioConsentClearance(raw, address, at, picture, async (clearance, tx) => {
    writeStudioDecision(tx, address, clearance, (writer) => {
      saved = writer;
      writer.set("records/first", { value: true });
    });
    expect(() => saved!.set("records/late", {})).toThrow("recording consent clearance unavailable");
    expect(() => writeStudioDecision(tx, address, clearance, () => { })).toThrow("recording consent clearance unavailable");
  }));
  expect(await db.get("records/first")).toEqual({ value: true });
  expect(await db.get("records/late")).toBeNull();
  expect(() => saved!.set("records/after", {})).toThrow("recording consent clearance unavailable");
});

test("a decision clearance cannot write through another transaction", async () => {
  const db = new MemoryStateDatabase();
  const otherRaw: StateTransaction = { async get<T>() { return null as T | null; }, create() { }, set() { }, delete() { } };
  const picture = await pictureFence();
  let wrote = false;
  await db.transaction((raw) => withStudioConsentClearance(raw, address, at, picture, async (clearance) => {
    await withStudioConsentClearance(otherRaw, address, at, picture, async (_otherClearance, other) => {
      expect(() => writeStudioDecision(other, address, clearance, () => { wrote = true; })).toThrow("recording consent clearance unavailable");
    });
  }));
  expect(wrote).toBe(false);
});

// Source boundary: the brand and the raw transports are reachable only through their named modules.
function sourceFiles(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(join(ROOT, directory), { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const path = posix.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...sourceFiles(path));
    else if (entry.name.endsWith(".ts")) found.push(path);
  }
  return found;
}
const TEXT = new Map([...sourceFiles("packages"), ...sourceFiles("apps")].filter((file) => file !== SELF)
  .map((file) => [file, readFileSync(join(ROOT, file), "utf8")] as const));

test("no file outside consent-fence.ts casts to a clearance or cleared-transaction brand, and the fence constructs exactly three (clearance, inert clearance, wire clearance)", () => {
  const casts = [...TEXT.entries()].filter(([file, text]) => file !== FENCE
    && /\bas\s+StudioConsent(?:Wire)?Clearance\b|<\s*StudioConsent(?:Wire)?Clearance\s*>|\bclearanceBrand\b|\bwireClearanceBrand\b|\bas\s+StudioClearedTransaction\b|<\s*StudioClearedTransaction\s*>|\bclearedTransactionBrand\b/.test(text))
    .map(([file]) => file);
  expect(casts).toEqual([]);
  const constructions = [...(TEXT.get(FENCE) ?? "").matchAll(/\{\s*\[(?:wire)?[cC]learanceBrand\]: true\s*\}/g)];
  expect(constructions).toHaveLength(3);
});

const RAW_TRANSPORT = /(?:from|import)\s*\(?\s*["'][^"']*(?:text-interpretation|gemini-files)\.ts["']/;
const RAW_IMPORTERS: Readonly<Record<string, true>> = { "apps/studio/server/model-port.ts": true, "apps/studio/server/interpreter.ts": true };
test("only the named wrappers import the raw provider transports", () => {
  const offenders = [...TEXT.entries()].filter(([file, text]) => !file.includes("/test/") && !file.startsWith("packages/providers/")
    && !Object.hasOwn(RAW_IMPORTERS, file) && RAW_TRANSPORT.test(text)).map(([file]) => file);
  expect(offenders).toEqual([]);
});

const WIRE_CAPABILITIES: Readonly<Record<string, readonly string[]>> = {
  issueStudioConsentWireClearance: ["packages/pipeline/src/hosted/studio/model-call.ts"],
  revokeStudioConsentWireClearance: ["packages/pipeline/src/hosted/studio/model-call.ts"],
  consumeStudioConsentWireGrant: ["apps/studio/server/model-port.ts"],
};
test("the wire clearance is minted only by the model call and consumed only by its port", () => {
  for (const [name, allowed] of Object.entries(WIRE_CAPABILITIES)) {
    const pattern = new RegExp(`\\b${name}\\b`);
    const users = [...TEXT.entries()].filter(([file, text]) => file !== FENCE && pattern.test(text)).map(([file]) => file);
    expect(users.filter((file) => !allowed.includes(file)).sort()).toEqual([]);
  }
});
