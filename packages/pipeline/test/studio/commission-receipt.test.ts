import { studioGateControlsDir } from '../../src/hosted/studio/pack/load.ts';
import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { postCutoverCreateReceipt, readStudioChangeSendReadiness, STUDIO_CHANGE_SEND_READINESS_FORMAT, studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { studioCommissionPath } from "../../src/hosted/studio/commission-store.ts";
import type { StudioStoreIdentity } from "../../src/hosted/studio/contract.ts";
import { buildStudioWriterAttestation, STUDIO_WRITER_ATTESTATION_PATH, studioDatabaseIdentity } from "../../src/hosted/studio/hold-writer-cutover.ts";
import { createStudioProduction, studioProductionIdOf, type StudioRuntime } from "../../src/hosted/studio/front-door.ts";
import { archiveStudioProduction, restoreStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { recordingDb } from "../../../../apps/studio/test/sign-in-harness.ts";
import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";

const ACCOUNT = "acct_receipt_owner";
const OWNER = { kind: "person", accountId: ACCOUNT } as const;
const CLOCK = Date.UTC(2026, 10, 16, 12);
const REVISION = "a".repeat(40);
const OPERATOR = generateKeyPairSync("ed25519", { publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
const IMAGE = `sha256:${"e".repeat(64)}`;
const ROLLOUT = `c${REVISION.slice(0, 12)}-9000000001-1`;
const HOLD_WRITERS = { protocol: "studio-hold-protocol-v1", writers: ["test-writer"] } as const;
const IDENTITY: StudioStoreIdentity = { database: studioDatabaseIdentity("studio-test", "studio"), sourceRevision: REVISION, imageDigest: IMAGE, rolloutId: ROLLOUT, attestationPublicKey: OPERATOR.publicKey.trim(), holdWriterInventory: HOLD_WRITERS };
const isProven = createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir()));
const FORMS = [
  { form: "film", medium: "picture", story: "scripted fiction" },
  { form: "commercial", medium: "picture", story: "factual essay" },
  { form: "episodic", medium: "picture", story: "documentary/interview" },
  { form: "podcast", medium: "audio", story: "documentary/interview" },
] as const;

/** `null` is a runtime that does not say which revision it is. */
const runtime = (db: StateDatabase, identity: StudioStoreIdentity | null = IDENTITY, clock: () => number = () => CLOCK): StudioRuntime => ({
  db, clock, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven, agentReadiness: fixedAgentReadiness(), interpreter: null, ...(identity === null ? {} : { identity }),
});
const request = (token: string, value: typeof FORMS[number] = FORMS[0]) => ({
  accountId: ACCOUNT, person: OWNER, from: "brief" as const, createToken: token, title: `The ${value.form}`, form: value.form, medium: value.medium, story: value.story,
  ask: `Make a ${value.form} about a community making decisions.`,
  choice: { client: { projectId: "own" as const }, part: value.form === "episodic" || value.form === "podcast"
    ? { newProject: { parent: "client" as const, kind: "series" as const, title: `Series for ${token}` } } : null },
});
const addressOf = (token: string) => ({ accountId: ACCOUNT, productionId: studioProductionIdOf(ACCOUNT, token) });
const receiptOf = (db: StateDatabase, token: string) => db.get<unknown>(studioChangeSendReadinessPath(addressOf(token)));

describe("a new production's readiness receipt", () => {
  test("each form is created with a post_cutover_create receipt that names the creating revision and the attestation", async () => {
    for (const value of FORMS) {
      const db = new MemoryStateDatabase();
      const token = `receipt-${value.form}`;
      await createStudioProduction(runtime(db), request(token, value));
      expect({ form: value.form, receipt: await receiptOf(db, token) }).toEqual({
        form: value.form,
        receipt: {
          format: STUDIO_CHANGE_SEND_READINESS_FORMAT, sourceRevision: REVISION, verifiedAt: new Date(CLOCK).toISOString(),
          coverage: { changeSends: true, reviewMedia: true }, evidence: { kind: "post_cutover_create", writerDrain: STUDIO_WRITER_ATTESTATION_PATH },
        },
      });
      expect(await readStudioChangeSendReadiness(db, addressOf(token))).toBe(true);
    }
  });

  test("it commits in the transaction that creates the production, the budget and the commission", async () => {
    const store = recordingDb(new MemoryStateDatabase());
    await createStudioProduction(runtime(store.db), request("same-transaction"));
    const address = addressOf("same-transaction");
    const transactionOf = (path: string) => store.writes().find((write) => write.path === path)?.transaction;
    const production = transactionOf(hostedProductionPath(ACCOUNT, address.productionId));
    expect(production).toBeDefined();
    expect(transactionOf(studioChangeSendReadinessPath(address))).toBe(production);
    expect(transactionOf(studioCommissionPath(address))).toBe(production);
    expect(store.writes().filter((write) => write.path === studioChangeSendReadinessPath(address))).toHaveLength(1);
  });

  test("a creation that fails at its receipt leaves no production, no commission and no receipt", async () => {
    const db = new MemoryStateDatabase();
    const address = addressOf("fails-at-receipt");
    const failing: StateDatabase = {
      get: <T>(path: string) => db.get<T>(path),
      listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        get: <V>(path: string) => tx.get<V>(path),
        create: <V>(path: string, value: V) => {
          if (path === studioChangeSendReadinessPath(address)) throw new Error("injected failure at the receipt");
          tx.create(path, value);
        },
        set: <V>(path: string, value: V) => tx.set(path, value),
        delete: (path: string) => tx.delete(path),
      })),
    };
    await expect(createStudioProduction(runtime(failing), request("fails-at-receipt"))).rejects.toThrow("injected failure at the receipt");
    expect(await db.get(hostedProductionPath(ACCOUNT, address.productionId))).toBeNull();
    expect(await db.get(studioCommissionPath(address))).toBeNull();
    expect(await receiptOf(db, "fails-at-receipt")).toBeNull();
  });

  test("a replay writes nothing and keeps the first receipt", async () => {
    const store = recordingDb(new MemoryStateDatabase());
    await createStudioProduction(runtime(store.db), request("replayed"));
    const first = await receiptOf(store.db, "replayed");
    const count = store.writes().length;
    await createStudioProduction(runtime(store.db, { ...IDENTITY, sourceRevision: "d".repeat(40) }, () => CLOCK + 50_000), request("replayed"));
    expect(store.writes()).toHaveLength(count);
    expect(await receiptOf(store.db, "replayed")).toEqual(first);
  });

  test("a creation interrupted after its first transaction resumes with the receipt it was created with", async () => {
    const db = new MemoryStateDatabase();
    let stopNext = false;
    const interrupted: StateDatabase = {
      get: <T>(path: string) => db.get<T>(path),
      listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
      transaction: async <T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> => {
        if (stopNext) { stopNext = false; throw new Error("injected interruption"); }
        let wroteCommission = false;
        const result = await db.transaction((tx) => body({
          get: <V>(path: string) => tx.get<V>(path),
          create: <V>(path: string, value: V) => {
            if (path === studioCommissionPath(addressOf("interrupted"))) wroteCommission = true;
            tx.create(path, value);
          },
          set: <V>(path: string, value: V) => tx.set(path, value),
          delete: (path: string) => tx.delete(path),
        }));
        if (wroteCommission) stopNext = true;
        return result;
      },
    };
    await expect(createStudioProduction(runtime(interrupted), request("interrupted"))).rejects.toThrow("injected interruption");
    const written = await receiptOf(db, "interrupted");
    expect(written).toMatchObject({ evidence: { kind: "post_cutover_create" }, sourceRevision: REVISION });
    await createStudioProduction(runtime(db, { ...IDENTITY, sourceRevision: "d".repeat(40) }, () => CLOCK + 50_000), request("interrupted"));
    expect(await receiptOf(db, "interrupted")).toEqual(written);
  });

  test("a creation an earlier revision began has no receipt, and finishing it does not hand it one", async () => {
    const db = new MemoryStateDatabase();
    let stopNext = false;
    const interrupted: StateDatabase = {
      get: <T>(path: string) => db.get<T>(path),
      listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
      transaction: async <T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> => {
        if (stopNext) { stopNext = false; throw new Error("injected interruption"); }
        let wroteCommission = false;
        const result = await db.transaction((tx) => body({
          get: <V>(path: string) => tx.get<V>(path),
          create: <V>(path: string, value: V) => {
            if (path === studioCommissionPath(addressOf("earlier"))) wroteCommission = true;
            tx.create(path, value);
          },
          set: <V>(path: string, value: V) => tx.set(path, value),
          delete: (path: string) => tx.delete(path),
        }));
        if (wroteCommission) stopNext = true;
        return result;
      },
    };
    await expect(createStudioProduction(runtime(interrupted, null), request("earlier"))).rejects.toThrow("injected interruption");
    expect(await receiptOf(db, "earlier")).toBeNull();
    await createStudioProduction(runtime(db), request("earlier"));
    expect(await receiptOf(db, "earlier")).toBeNull();
    expect(await readStudioChangeSendReadiness(db, addressOf("earlier"))).toBe(false);
  });

  test("a runtime that does not say which revision it is writes no receipt", async () => {
    const db = new MemoryStateDatabase();
    await createStudioProduction(runtime(db, null), request("anonymous"));
    expect(await receiptOf(db, "anonymous")).toBeNull();
  });

  test("an identity that is not a commit cannot create a production that no hold could cover", async () => {
    const store = recordingDb(new MemoryStateDatabase());
    await expect(createStudioProduction(runtime(store.db, { ...IDENTITY, sourceRevision: "local-dev" }), request("bad-revision"))).rejects.toThrow("invalid change send readiness");
    expect(store.writes()).toEqual([]);
  });

  test("with the store's attestation, the receipt alone lets the owner Archive and Restore a production the create path made", async () => {
    const db = new MemoryStateDatabase();
    await createStudioProduction(runtime(db), request("archived-after-create"));
    const address = addressOf("archived-after-create");
    await expect(archiveStudioProduction(runtime(db), address, OWNER)).rejects.toMatchObject({ code: "not_ready" });
    await db.transaction(async (tx) => {
      tx.set(STUDIO_WRITER_ATTESTATION_PATH, buildStudioWriterAttestation({
        database: IDENTITY.database, drain: { deployRunId: "9000000001", revision: REVISION, image: IMAGE, rollout: ROLLOUT },
        inventory: { runId: "9000000002", digest: `sha256:${"c".repeat(64)}`, productions: 1 },
        holdWriterInventory: HOLD_WRITERS,
        writtenBy: "github-actions:test", at: new Date(CLOCK).toISOString(),
      }, OPERATOR.privateKey));
    });
    const { holdWriterInventory: _inventory, ...withoutInventory } = IDENTITY;
    await expect(archiveStudioProduction(runtime(db, withoutInventory), address, OWNER)).rejects.toMatchObject({ code: "not_ready" });
    expect(await archiveStudioProduction(runtime(db), address, OWNER)).toEqual({ changed: true });
    expect(await restoreStudioProduction(runtime(db), address, OWNER)).toEqual({ changed: true });
  });

  test("the receipt builder refuses what the reader refuses", () => {
    expect(() => postCutoverCreateReceipt("abc", CLOCK)).toThrow("invalid change send readiness");
    expect(() => postCutoverCreateReceipt(REVISION, Number.NaN)).toThrow();
    expect(postCutoverCreateReceipt(REVISION, CLOCK).verifiedAt).toBe(new Date(CLOCK).toISOString());
  });
});
