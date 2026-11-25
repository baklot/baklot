import { describe, expect, test } from "bun:test";
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { productionBudgetPath } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { postCutoverCreateReceipt, studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import type { StudioPerson, StudioRuntime, StudioStoreIdentity } from "../../src/hosted/studio/contract.ts";
import {
  buildStudioWriterAttestation, hasStudioHoldWriterCutover, parseStudioWriterAttestation, STUDIO_WRITER_ATTESTATION_FORMAT,
  STUDIO_WRITER_ATTESTATION_PATH, studioDatabaseIdentity, studioWriterAttestationHolds, studioWriterAttestationMessage,
} from "../../src/hosted/studio/hold-writer-cutover.ts";
import { STUDIO_HOLD_PROTOCOL, STUDIO_HOLD_WRITER_IDS } from "../../src/hosted/studio/hold-writers.ts";
import { archiveStudioProduction, pauseStudioProduction, restoreStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../src/hosted/studio/production-index.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { withSimulatedHoldWriterCutover, wrapSimulatedMemoryDatabase } from "./fixtures/hold-cutover-simulation.ts";
import { runtimeWithFixedReadiness } from "./fixtures/readiness-port.ts";

const NOW = Date.UTC(2026, 10, 18, 12);
const ACCOUNT = "attestation-owner";
const ADDRESS = { accountId: ACCOUNT, productionId: "film-a" };
const OWNER: StudioPerson = { kind: "person", accountId: ACCOUNT };
const REVISION = "b".repeat(40);
/** The operator's key pair and the key pair of anyone else who can write the store, generated for this run and never stored. */
const keyPair = () => generateKeyPairSync("ed25519", { publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
const OPERATOR = keyPair();
const FORGER = keyPair();
const P256 = generateKeyPairSync("ec", { namedCurve: "P-256", publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
/** The image this runtime runs, and the image of another rollout of the same commit: each deploy builds and pushes its own. */
const IMAGE = `sha256:${"e".repeat(64)}`;
const OTHER_IMAGE = `sha256:${"f".repeat(64)}`;
/** The id of the App Hosting build this runtime was started from: the commit, the run and the attempt. A re-run of a deploy is another build and can run the same image. */
const rolloutOf = (revision: string, run: string, attempt = 1): string => `c${revision.slice(0, 12)}-${run}-${attempt}`;
const ROLLOUT = rolloutOf(REVISION, "9000000001");
const OTHER_ROLLOUT = rolloutOf(REVISION, "9000000001", 2);
const IDENTITY: StudioStoreIdentity = { database: studioDatabaseIdentity("studio-test", "studio"), sourceRevision: REVISION, imageDigest: IMAGE, rolloutId: ROLLOUT, attestationPublicKey: OPERATOR.publicKey.trim() };
const DIGEST = `sha256:${"c".repeat(64)}`;
/** What a deploy's drain names: its run, its commit, the image it pushed and the build it created. */
const drainOf = (over: { readonly deployRunId?: string; readonly revision?: string; readonly image?: string; readonly attempt?: number } = {}) => {
  const deployRunId = over.deployRunId ?? "9000000001", revision = over.revision ?? REVISION;
  return { deployRunId, revision, image: over.image ?? IMAGE, rollout: rolloutOf(revision, deployRunId, over.attempt ?? 1) };
};

const input = (over: { readonly database?: string } = {}) => ({
  database: over.database ?? IDENTITY.database,
  drain: drainOf(),
  inventory: { runId: "9000000002", digest: DIGEST, productions: 3 },
  writtenBy: "github-actions:jwaldrip/backlot:studio-hold-readiness/9000000003 by jwaldrip",
  at: new Date(NOW).toISOString(),
});
const attestation = (over: { readonly database?: string } = {}) => buildStudioWriterAttestation(input(over), OPERATOR.privateKey);
/** A mutable plain copy of a valid document, to break one member at a time. */
const plain = (): Record<string, unknown> => structuredClone(attestation()) as unknown as Record<string, unknown>;
type MessageBody = Parameters<typeof studioWriterAttestationMessage>[0];
/** The document signed again by the given key over whatever its members now say: what any writer of the store can do with a key of its own. */
const resigned = (value: Record<string, unknown>, privateKey: string): Record<string, unknown> => {
  const { signature: _old, ...body } = value;
  return { ...body, signature: sign(null, studioWriterAttestationMessage(body as unknown as MessageBody), createPrivateKey(privateKey)).toString("base64url") };
};

/** `null` is a runtime that does not say which store it is. */
function runtime(db: StateDatabase, identity: StudioStoreIdentity | null = IDENTITY): StudioRuntime {
  return runtimeWithFixedReadiness({ db, clock: () => NOW, leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null, ...(identity === null ? {} : { identity }) });
}

async function store(): Promise<MemoryStateDatabase> {
  const db = new MemoryStateDatabase();
  const production: Production = { id: ADDRESS.productionId, revision: 4, status: "active", state: { format: "fixture" }, updatedAtMs: NOW };
  await db.transaction(async (tx) => {
    tx.create(hostedProductionPath(ACCOUNT, ADDRESS.productionId), production);
    tx.create(studioIndexPath(ACCOUNT), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: ADDRESS.productionId, createdAt: new Date(NOW - 10_000).toISOString() }] });
    tx.create(studioTitlePath(ACCOUNT, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "A real title" });
    tx.create(productionBudgetPath(ACCOUNT, ADDRESS.productionId), { limitMicros: 1_000_000, spentMicros: 0, reservedMicros: 0, breached: false, revision: 0 });
    tx.create(studioChangeSendReadinessPath(ADDRESS), postCutoverCreateReceipt(REVISION, NOW - 10_000));
  });
  return db;
}
const attest = (db: StateDatabase, value: unknown = attestation()) => db.transaction(async (tx) => { tx.set(STUDIO_WRITER_ATTESTATION_PATH, value); });
const unattest = (db: StateDatabase) => db.transaction(async (tx) => { tx.delete(STUDIO_WRITER_ATTESTATION_PATH); });

function snapshot(db: MemoryStateDatabase): Map<unknown, unknown> {
  const documents: unknown = Reflect.get(db, "documents");
  if (!(documents instanceof Map)) throw new Error("no document map");
  return structuredClone(documents);
}

/** Every read and write the acts make, split by whether it ran inside the committing transaction. */
function observed(db: MemoryStateDatabase): { readonly db: StateDatabase; readonly txReads: string[]; readonly directReads: string[]; readonly writes: string[] } {
  const txReads: string[] = [], directReads: string[] = [], writes: string[] = [];
  return {
    txReads, directReads, writes,
    db: wrapSimulatedMemoryDatabase(db, {
      get: <T>(path: string) => { directReads.push(path); return db.get<T>(path); },
      listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        get: <V>(path: string) => { txReads.push(path); return tx.get<V>(path); },
        create: (path, value) => { writes.push(path); tx.create(path, value); },
        set: (path, value) => { writes.push(path); tx.set(path, value); },
        delete: (path) => { writes.push(path); tx.delete(path); },
      })),
    }),
  };
}

/** A store that is not the in-memory adapter, as a deployed one is. */
function deployed(db: MemoryStateDatabase): StateDatabase {
  return {
    get: <T>(path: string) => db.get<T>(path),
    listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction(body),
  };
}

type Act = "archive" | "pause" | "restore";
const ACTS: readonly Act[] = ["archive", "pause", "restore"];
function act(kind: Act, rt: StudioRuntime): Promise<{ readonly changed: boolean }> {
  if (kind === "archive") return archiveStudioProduction(rt, ADDRESS, OWNER);
  if (kind === "pause") return pauseStudioProduction(rt, ADDRESS, OWNER, async () => true);
  return restoreStudioProduction(rt, ADDRESS, OWNER);
}
/** A store in the state the act starts from: Restore needs an archived production, and the others an active one. */
async function stored(kind: Act): Promise<MemoryStateDatabase> {
  const db = await store();
  if (kind === "restore") await archiveStudioProduction(withSimulatedHoldWriterCutover(runtime(db)), ADDRESS, OWNER);
  return db;
}

describe("the writer attestation document", () => {
  test("the builder writes what the reader accepts, naming the code inventory and the protocol", () => {
    const built = attestation();
    expect(built).toMatchObject({
      format: STUDIO_WRITER_ATTESTATION_FORMAT, database: IDENTITY.database, holdProtocol: STUDIO_HOLD_PROTOCOL,
      drain: { deployRunId: "9000000001", revision: REVISION, image: IMAGE, rollout: ROLLOUT, earlierImageExecutions: 0 },
      inventory: { runId: "9000000002", digest: DIGEST, productions: 3 },
    });
    expect([...built.writers].sort()).toEqual([...STUDIO_HOLD_WRITER_IDS].sort());
    expect(studioWriterAttestationHolds(built, IDENTITY)).toBe(true);
    expect(parseStudioWriterAttestation(JSON.parse(JSON.stringify(built)))).toEqual(built);
  });

  test("the writer order does not matter, and the document is a null-prototype object after a Firestore decode", () => {
    const value = plain();
    value.writers = [...(value.writers as string[])].reverse();
    expect(studioWriterAttestationHolds(value, IDENTITY)).toBe(true);
    expect(studioWriterAttestationHolds(Object.assign(Object.create(null), value), IDENTITY)).toBe(true);
  });

  test("any doubt is false: each member broken on its own", () => {
    const writers = STUDIO_HOLD_WRITER_IDS;
    const broken: readonly (readonly [string, (value: Record<string, unknown>) => void])[] = [
      ["another format", (v) => { v.format = "studio-hold-writer-attestation-v1"; }],
      ["no format", (v) => { delete v.format; }],
      ["another protocol", (v) => { v.holdProtocol = "studio-hold-protocol-v0"; }],
      ["no protocol", (v) => { delete v.holdProtocol; }],
      ["empty database", (v) => { v.database = ""; }],
      ["database not a string", (v) => { v.database = 7; }],
      ["a writer missing", (v) => { v.writers = writers.slice(1); }],
      ["a writer unknown", (v) => { v.writers = [...writers, "studio-unknown"]; }],
      ["a writer twice", (v) => { v.writers = [writers[0], writers[0], ...writers.slice(2)]; }],
      ["an unknown writer in place of a known one", (v) => { v.writers = [...writers.slice(1), "studio-unknown"]; }],
      ["writers not an array", (v) => { v.writers = "all"; }],
      ["no writers", (v) => { v.writers = []; }],
      ["an earlier image still running", (v) => { (v.drain as Record<string, unknown>).earlierImageExecutions = 1; }],
      ["the drain count as text", (v) => { (v.drain as Record<string, unknown>).earlierImageExecutions = "0"; }],
      ["the drain count missing", (v) => { delete (v.drain as Record<string, unknown>).earlierImageExecutions; }],
      ["the drain count negative", (v) => { (v.drain as Record<string, unknown>).earlierImageExecutions = -1; }],
      ["a deploy run that is not a number", (v) => { (v.drain as Record<string, unknown>).deployRunId = "deploy-1"; }],
      ["a deploy run with leading zeros", (v) => { (v.drain as Record<string, unknown>).deployRunId = "0123"; }],
      ["a short drain revision", (v) => { (v.drain as Record<string, unknown>).revision = "abc123"; }],
      ["an upper-case drain revision", (v) => { (v.drain as Record<string, unknown>).revision = "B".repeat(40); }],
      ["an extra drain member", (v) => { (v.drain as Record<string, unknown>).note = "later"; }],
      ["no drain", (v) => { delete v.drain; }],
      ["no drain image", (v) => { delete (v.drain as Record<string, unknown>).image; }],
      ["a drain image that is not a digest", (v) => { (v.drain as Record<string, unknown>).image = "latest"; }],
      ["a drain image without its algorithm", (v) => { (v.drain as Record<string, unknown>).image = "e".repeat(64); }],
      ["a short drain image", (v) => { (v.drain as Record<string, unknown>).image = `sha256:${"e".repeat(63)}`; }],
      ["an upper-case drain image", (v) => { (v.drain as Record<string, unknown>).image = `sha256:${"E".repeat(64)}`; }],
      ["a drain image of another algorithm", (v) => { (v.drain as Record<string, unknown>).image = `sha512:${"e".repeat(64)}`; }],
      ["a drain image that is not text", (v) => { (v.drain as Record<string, unknown>).image = 7; }],
      ["the earlier attestation format, which named no image", (v) => { v.format = "studio-hold-writer-attestation-v2"; }],
      ["the earlier attestation format, which named no rollout", (v) => { v.format = "studio-hold-writer-attestation-v3"; }],
      ["no drain rollout", (v) => { delete (v.drain as Record<string, unknown>).rollout; }],
      ["a drain rollout that is not a build id", (v) => { (v.drain as Record<string, unknown>).rollout = "latest"; }],
      ["a drain rollout that is not text", (v) => { (v.drain as Record<string, unknown>).rollout = 7; }],
      ["an upper-case drain rollout", (v) => { (v.drain as Record<string, unknown>).rollout = ROLLOUT.toUpperCase(); }],
      ["a drain rollout of another run", (v) => { (v.drain as Record<string, unknown>).rollout = rolloutOf(REVISION, "9000000099"); }],
      ["a drain rollout of another commit", (v) => { (v.drain as Record<string, unknown>).rollout = rolloutOf("a".repeat(40), "9000000001"); }],
      ["a drain rollout with no attempt", (v) => { (v.drain as Record<string, unknown>).rollout = `c${REVISION.slice(0, 12)}-9000000001`; }],
      ["a drain rollout with attempt zero", (v) => { (v.drain as Record<string, unknown>).rollout = rolloutOf(REVISION, "9000000001", 0); }],
      ["a drain rollout with a suffix", (v) => { (v.drain as Record<string, unknown>).rollout = `${ROLLOUT}-extra`; }],
      ["an inventory run that is not a number", (v) => { (v.inventory as Record<string, unknown>).runId = "dry-run"; }],
      ["a digest without its algorithm", (v) => { (v.inventory as Record<string, unknown>).digest = "c".repeat(64); }],
      ["a short digest", (v) => { (v.inventory as Record<string, unknown>).digest = "sha256:abc"; }],
      ["a negative production count", (v) => { (v.inventory as Record<string, unknown>).productions = -1; }],
      ["a fractional production count", (v) => { (v.inventory as Record<string, unknown>).productions = 1.5; }],
      ["a production count as text", (v) => { (v.inventory as Record<string, unknown>).productions = "3"; }],
      ["an extra inventory member", (v) => { (v.inventory as Record<string, unknown>).skipped = 0; }],
      ["no inventory", (v) => { delete v.inventory; }],
      ["nobody who wrote it", (v) => { v.writtenBy = "  "; }],
      ["a writer reference with a control character", (v) => { v.writtenBy = "run\n1"; }],
      ["a writer reference over the limit", (v) => { v.writtenBy = "x".repeat(513); }],
      ["a time that is not an instant", (v) => { v.at = "yesterday"; }],
      ["a time that is not written canonically", (v) => { v.at = "2026-11-18 12:00:00"; }],
      ["no time", (v) => { delete v.at; }],
      ["no signature", (v) => { delete v.signature; }],
      ["a signature that is not text", (v) => { v.signature = 7; }],
      ["a short signature", (v) => { v.signature = (v.signature as string).slice(1); }],
      ["a signature that is not base64url", (v) => { v.signature = "+".repeat(86); }],
      ["an extra top-level member", (v) => { v.revokedAt = null; }],
    ];
    for (const [name, change] of broken) {
      const value = plain();
      change(value);
      expect({ name, holds: studioWriterAttestationHolds(value, IDENTITY) }).toEqual({ name, holds: false });
      expect({ name, parsed: parseStudioWriterAttestation(value) }).toEqual({ name, parsed: null });
    }
    for (const value of [null, undefined, "attested", 7, true, [], [attestation()]]) {
      expect(studioWriterAttestationHolds(value, IDENTITY)).toBe(false);
    }
  });

  test("it opens only the store it names, and nothing for a runtime that does not say which store it is", () => {
    expect(studioWriterAttestationHolds(attestation(), { ...IDENTITY, database: studioDatabaseIdentity("another-project", "studio") })).toBe(false);
    expect(studioWriterAttestationHolds(attestation(), { ...IDENTITY, database: studioDatabaseIdentity("studio-test", "another") })).toBe(false);
    expect(studioWriterAttestationHolds(attestation({ database: "local:memory" }), IDENTITY)).toBe(false);
    expect(studioWriterAttestationHolds(attestation(), undefined)).toBe(false);
    expect(studioWriterAttestationHolds(attestation(), { ...IDENTITY, database: "" })).toBe(false);
  });

  test("it opens only the deployment that drained: the runtime's revision must be the one the drain recorded", () => {
    const newer = "c".repeat(40);
    expect(studioWriterAttestationHolds(attestation(), IDENTITY)).toBe(true);
    for (const sourceRevision of [newer, "a".repeat(40), "", "main", "local", REVISION.toUpperCase(), REVISION.slice(0, 39), `${REVISION}0`]) {
      expect({ sourceRevision, holds: studioWriterAttestationHolds(attestation(), { ...IDENTITY, sourceRevision }) }).toEqual({ sourceRevision, holds: false });
    }
    // The same shape drained by the newer deployment holds for the newer runtime and no longer for the older one.
    const drainedNewer = buildStudioWriterAttestation({ ...input(), drain: drainOf({ deployRunId: "9000000004", revision: newer }) }, OPERATOR.privateKey);
    expect(studioWriterAttestationHolds(drainedNewer, { ...IDENTITY, sourceRevision: newer, rolloutId: rolloutOf(newer, "9000000004") })).toBe(true);
    expect(studioWriterAttestationHolds(drainedNewer, IDENTITY)).toBe(false);
  });

  test("it opens only the rollout that drained: two rollouts of one commit push two images, so the runtime's image must be the drain's", () => {
    expect(studioWriterAttestationHolds(attestation(), IDENTITY)).toBe(true);
    // Another rollout of the same commit: the same database, revision and key, and another image.
    for (const imageDigest of [OTHER_IMAGE, `sha256:${"e".repeat(63)}`, `sha256:${"E".repeat(64)}`, "", "latest", IMAGE.slice("sha256:".length), `${IMAGE} `]) {
      expect({ imageDigest, holds: studioWriterAttestationHolds(attestation(), { ...IDENTITY, imageDigest }) }).toEqual({ imageDigest, holds: false });
    }
    // A runtime that does not know its image accepts none, however well formed and well signed.
    const { imageDigest: _unknown, ...imageless } = IDENTITY;
    expect(studioWriterAttestationHolds(attestation(), imageless)).toBe(false);
    // What the other rollout drained holds for that rollout alone, and the first holds for the first alone.
    const other = buildStudioWriterAttestation({ ...input(), drain: drainOf({ deployRunId: "9000000005", image: OTHER_IMAGE }) }, OPERATOR.privateKey);
    const otherIdentity = { ...IDENTITY, imageDigest: OTHER_IMAGE, rolloutId: rolloutOf(REVISION, "9000000005") };
    expect(studioWriterAttestationHolds(other, otherIdentity)).toBe(true);
    expect(studioWriterAttestationHolds(other, IDENTITY)).toBe(false);
    expect(studioWriterAttestationHolds(attestation(), otherIdentity)).toBe(false);
  });

  test("it opens only the build that drained: two builds of one commit can run one image, so the runtime's rollout must be the drain's", () => {
    expect(studioWriterAttestationHolds(attestation(), IDENTITY)).toBe(true);
    // Another build of the same commit that runs the same image: the same database, revision, image and key, and another build id.
    for (const rolloutId of [OTHER_ROLLOUT, rolloutOf(REVISION, "9000000002"), rolloutOf("a".repeat(40), "9000000001"), ROLLOUT.toUpperCase(), "", "latest", `${ROLLOUT} `, `${ROLLOUT}-extra`]) {
      expect({ rolloutId, holds: studioWriterAttestationHolds(attestation(), { ...IDENTITY, rolloutId }) }).toEqual({ rolloutId, holds: false });
    }
    // A runtime that does not know its rollout accepts none, however well formed and well signed.
    const { rolloutId: _unknown, ...rolloutless } = IDENTITY;
    expect(studioWriterAttestationHolds(attestation(), rolloutless)).toBe(false);
    // What the other build drained holds for that build alone, though both run IMAGE.
    const rerun = buildStudioWriterAttestation({ ...input(), drain: drainOf({ attempt: 2 }) }, OPERATOR.privateKey);
    expect(rerun.drain.image).toBe(attestation().drain.image);
    expect(studioWriterAttestationHolds(rerun, { ...IDENTITY, rolloutId: OTHER_ROLLOUT })).toBe(true);
    expect(studioWriterAttestationHolds(rerun, IDENTITY)).toBe(false);
    expect(studioWriterAttestationHolds(attestation(), { ...IDENTITY, rolloutId: OTHER_ROLLOUT })).toBe(false);
  });

  test("the builder refuses input the reader would refuse, so no operator writes a document that never opens", () => {
    expect(() => buildStudioWriterAttestation({ ...input(), drain: { ...drainOf(), deployRunId: "deploy" } }, OPERATOR.privateKey)).toThrow("not valid");
    expect(() => buildStudioWriterAttestation({ ...input(), inventory: { runId: "9000000002", digest: "c".repeat(64), productions: 3 } }, OPERATOR.privateKey)).toThrow("not valid");
    expect(() => buildStudioWriterAttestation({ ...input(), at: "now" }, OPERATOR.privateKey)).toThrow("not valid");
    expect(() => buildStudioWriterAttestation({ ...input(), drain: { ...drainOf(), image: "latest" } }, OPERATOR.privateKey)).toThrow("not valid");
    // A rollout that is not the build that run created for that commit is a document the reader would refuse.
    for (const rollout of [rolloutOf(REVISION, "9000000099"), rolloutOf("a".repeat(40), "9000000001"), "latest", `c${REVISION.slice(0, 12)}-9000000001`]) {
      expect({ rollout, thrown: (() => { try { buildStudioWriterAttestation({ ...input(), drain: { ...drainOf(), rollout } }, OPERATOR.privateKey); return null; } catch (error) { return (error as Error).message; } })() }).toEqual({ rollout, thrown: expect.stringContaining("not valid") });
    }
  });
});

describe("the writer attestation is signed by the operator's key", () => {
  test("a document the operator's key signed holds, and the same document signed by any other key does not", () => {
    expect(studioWriterAttestationHolds(attestation(), IDENTITY)).toBe(true);
    // A writer of the store can build every member, the operator's public key included, and sign with a key of its own.
    const forged = resigned(plain(), FORGER.privateKey);
    expect(parseStudioWriterAttestation(forged)).not.toBeNull();
    expect(studioWriterAttestationHolds(forged, IDENTITY)).toBe(false);
    // A runtime configured with another key does not accept the operator's document either.
    expect(studioWriterAttestationHolds(attestation(), { ...IDENTITY, attestationPublicKey: FORGER.publicKey.trim() })).toBe(false);
  });

  test("a runtime with no public key, or one that is not an Ed25519 public key, accepts nothing", () => {
    const { attestationPublicKey: _none, ...bare } = IDENTITY;
    expect(studioWriterAttestationHolds(attestation(), bare)).toBe(false);
    for (const attestationPublicKey of ["", "not a key", OPERATOR.privateKey, "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----", P256.publicKey]) {
      expect({ attestationPublicKey, holds: studioWriterAttestationHolds(attestation(), { ...IDENTITY, attestationPublicKey }) }).toEqual({ attestationPublicKey, holds: false });
    }
  });

  test("every member is under the signature: edited after signing, even into the runtime's own values, a document is refused", () => {
    const elsewhere = attestation({ database: studioDatabaseIdentity("another-project", "studio") }) as unknown as Record<string, unknown>;
    expect(studioWriterAttestationHolds({ ...elsewhere, database: IDENTITY.database }, IDENTITY)).toBe(false);
    const older = buildStudioWriterAttestation({ ...input(), drain: drainOf({ revision: "a".repeat(40) }) }, OPERATOR.privateKey) as unknown as Record<string, unknown>;
    expect(studioWriterAttestationHolds({ ...older, drain: { ...(older.drain as object), revision: REVISION, rollout: ROLLOUT } }, IDENTITY)).toBe(false);
    const edits: readonly (readonly [string, (value: Record<string, unknown>) => void])[] = [
      ["the deploy run", (v) => { const drain = v.drain as Record<string, unknown>; drain.deployRunId = "9000000099"; drain.rollout = rolloutOf(REVISION, "9000000099"); }],
      ["the drain rollout, to another attempt of the same run", (v) => { (v.drain as Record<string, unknown>).rollout = OTHER_ROLLOUT; }],
      ["the inventory run", (v) => { (v.inventory as Record<string, unknown>).runId = "9000000099"; }],
      ["the inventory digest", (v) => { (v.inventory as Record<string, unknown>).digest = `sha256:${"d".repeat(64)}`; }],
      ["the production count", (v) => { (v.inventory as Record<string, unknown>).productions = 4; }],
      ["who wrote it", (v) => { v.writtenBy = "someone else"; }],
      ["when it was written", (v) => { v.at = new Date(NOW + 1000).toISOString(); }],
    ];
    for (const [name, edit] of edits) {
      const value = plain();
      edit(value);
      expect({ name, parsed: parseStudioWriterAttestation(value) !== null, holds: studioWriterAttestationHolds(value, IDENTITY) }).toEqual({ name, parsed: true, holds: false });
    }
  });

  test("the drain's image is under the signature: a document edited to name the runtime's own image is refused", () => {
    // The document drained for IMAGE, edited after signing to name the image a runtime of another rollout runs.
    const edited = plain();
    (edited.drain as Record<string, unknown>).image = OTHER_IMAGE;
    const other = { ...IDENTITY, imageDigest: OTHER_IMAGE };
    expect(parseStudioWriterAttestation(edited)).not.toBeNull();
    expect(studioWriterAttestationHolds(edited, other)).toBe(false);
    // Signed again by any other key over the edited image, it is well formed and the operator did not make it.
    expect(studioWriterAttestationHolds(resigned(edited, FORGER.privateKey), other)).toBe(false);
    // The operator's signature over the other rollout's document does not carry onto this one, nor this one's onto that.
    const drainedOther = buildStudioWriterAttestation({ ...input(), drain: drainOf({ image: OTHER_IMAGE }) }, OPERATOR.privateKey);
    expect(drainedOther.signature).not.toBe(attestation().signature);
    expect(studioWriterAttestationHolds({ ...plain(), signature: drainedOther.signature }, IDENTITY)).toBe(false);
    expect(studioWriterAttestationHolds({ ...edited, signature: drainedOther.signature }, other)).toBe(true);
    expect(studioWriterAttestationHolds({ ...edited, signature: attestation().signature }, other)).toBe(false);
  });

  test("the drain's rollout is under the signature: a document edited to name the runtime's own rollout is refused", () => {
    // The document drained for ROLLOUT, edited after signing to name the build a runtime of another attempt runs: the image is the same.
    const edited = plain();
    (edited.drain as Record<string, unknown>).rollout = OTHER_ROLLOUT;
    const other = { ...IDENTITY, rolloutId: OTHER_ROLLOUT };
    expect(parseStudioWriterAttestation(edited)).not.toBeNull();
    expect(studioWriterAttestationHolds(edited, other)).toBe(false);
    expect(studioWriterAttestationHolds(resigned(edited, FORGER.privateKey), other)).toBe(false);
    // The operator's signature over the other build's document does not carry onto this one, nor this one's onto that.
    const drainedOther = buildStudioWriterAttestation({ ...input(), drain: drainOf({ attempt: 2 }) }, OPERATOR.privateKey);
    expect(drainedOther.signature).not.toBe(attestation().signature);
    expect(studioWriterAttestationHolds({ ...plain(), signature: drainedOther.signature }, IDENTITY)).toBe(false);
    expect(studioWriterAttestationHolds({ ...edited, signature: drainedOther.signature }, other)).toBe(true);
    expect(studioWriterAttestationHolds({ ...edited, signature: attestation().signature }, other)).toBe(false);
  });

  test("the writers are under the signature: a signature over fewer writers does not vouch for all of them", () => {
    const { signature: _signature, ...body } = plain();
    const fewer = resigned({ ...body, writers: STUDIO_HOLD_WRITER_IDS.slice(1) }, OPERATOR.privateKey);
    const spliced = { ...body, signature: fewer.signature };
    expect(parseStudioWriterAttestation(spliced)).not.toBeNull();
    expect(studioWriterAttestationHolds(spliced, IDENTITY)).toBe(false);
  });

  test("a signature belongs to the document it signed: one copied from another attestation does not carry over", () => {
    const first = attestation();
    const second = buildStudioWriterAttestation({ ...input(), at: new Date(NOW + 1000).toISOString() }, OPERATOR.privateKey);
    expect(second.signature).not.toBe(first.signature);
    expect(studioWriterAttestationHolds(second, IDENTITY)).toBe(true);
    expect(studioWriterAttestationHolds({ ...second, signature: first.signature }, IDENTITY)).toBe(false);
  });

  test("a signature of the right shape and the wrong bytes is refused", () => {
    const value = plain();
    value.signature = "A".repeat(86);
    expect(parseStudioWriterAttestation(value)).not.toBeNull();
    expect(studioWriterAttestationHolds(value, IDENTITY)).toBe(false);
  });

  test("the builder refuses a signing key that is not an Ed25519 private key", () => {
    expect(() => buildStudioWriterAttestation(input(), "not a key")).toThrow();
    expect(() => buildStudioWriterAttestation(input(), OPERATOR.publicKey)).toThrow();
    expect(() => buildStudioWriterAttestation(input(), P256.privateKey)).toThrow("Ed25519");
  });
});

describe("Pause, Archive and Restore read the attestation in their committing transaction", () => {
  test("without an attestation each answers not_ready and writes nothing, whatever the production's own receipt says", async () => {
    for (const kind of ACTS) {
      const db = await stored(kind);
      const before = snapshot(db);
      const watched = observed(db);
      await expect(act(kind, runtime(watched.db))).rejects.toMatchObject({ code: "not_ready" });
      expect({ kind, writes: watched.writes }).toEqual({ kind, writes: [] });
      expect(snapshot(db)).toEqual(before);
    }
  });

  test("with an attestation written for this store each acts", async () => {
    for (const kind of ACTS) {
      const db = await stored(kind);
      await attest(db);
      expect({ kind, result: await act(kind, runtime(db)) }).toEqual({ kind, result: { changed: true } });
    }
  });

  test("the attestation is a read of the committing transaction, never a read before it", async () => {
    for (const kind of ACTS) {
      const db = await stored(kind);
      await attest(db);
      const watched = observed(db);
      await act(kind, runtime(watched.db));
      expect({ kind, inTransaction: watched.txReads.includes(STUDIO_WRITER_ATTESTATION_PATH) }).toEqual({ kind, inTransaction: true });
      expect({ kind, direct: watched.directReads.includes(STUDIO_WRITER_ATTESTATION_PATH) }).toEqual({ kind, direct: false });
      expect(watched.writes.every((path) => path !== STUDIO_WRITER_ATTESTATION_PATH)).toBe(true);
    }
  });

  test("an attestation for another store, another protocol or fewer writers opens nothing", async () => {
    const wrongProtocol = { ...plain(), holdProtocol: "studio-hold-protocol-v0" };
    const fewerWriters = { ...plain(), writers: STUDIO_HOLD_WRITER_IDS.slice(1) };
    const stillRunning = { ...plain(), drain: { ...drainOf(), earlierImageExecutions: 2 } };
    for (const [name, value] of [
      ["another project", attestation({ database: studioDatabaseIdentity("another-project", "studio") })],
      ["the local stack", attestation({ database: "local:memory" })],
      ["another protocol", wrongProtocol], ["fewer writers", fewerWriters], ["an earlier image still running", stillRunning],
    ] as const) {
      for (const kind of ACTS) {
        const db = await stored(kind);
        await attest(db, value);
        const before = snapshot(db);
        await expect(act(kind, runtime(db))).rejects.toMatchObject({ code: "not_ready" });
        expect({ name, kind, unchanged: JSON.stringify([...snapshot(db)]) === JSON.stringify([...before]) }).toEqual({ name, kind, unchanged: true });
      }
    }
  });

  test("a document a writer of the store forged opens nothing: signed by another key, unsigned, or edited after it was signed", async () => {
    const unsigned = plain();
    delete unsigned.signature;
    for (const [name, value] of [
      ["signed by another key", resigned(plain(), FORGER.privateKey)],
      ["unsigned", unsigned],
      ["edited after it was signed", { ...plain(), writtenBy: "someone else" }],
    ] as const) {
      for (const kind of ACTS) {
        const db = await stored(kind);
        await attest(db, value);
        const before = snapshot(db);
        const watched = observed(db);
        await expect(act(kind, runtime(watched.db))).rejects.toMatchObject({ code: "not_ready" });
        expect({ name, kind, writes: watched.writes, unchanged: JSON.stringify([...snapshot(db)]) === JSON.stringify([...before]) }).toEqual({ name, kind, writes: [], unchanged: true });
      }
    }
  });

  test("a runtime that was given no operator key refuses a document the operator signed", async () => {
    const { attestationPublicKey: _none, ...unkeyed } = IDENTITY;
    for (const kind of ACTS) {
      const db = await stored(kind);
      await attest(db);
      await expect(act(kind, runtime(db, unkeyed))).rejects.toMatchObject({ code: "not_ready" });
    }
  });

  test("a runtime that does not know its image refuses a document the operator signed", async () => {
    const { imageDigest: _none, ...imageless } = IDENTITY;
    for (const kind of ACTS) {
      const db = await stored(kind);
      await attest(db);
      await expect(act(kind, runtime(db, imageless))).rejects.toMatchObject({ code: "not_ready" });
    }
  });

  test("a runtime that does not know its rollout refuses a document the operator signed", async () => {
    const { rolloutId: _none, ...rolloutless } = IDENTITY;
    for (const kind of ACTS) {
      const db = await stored(kind);
      await attest(db);
      await expect(act(kind, runtime(db, rolloutless))).rejects.toMatchObject({ code: "not_ready" });
    }
  });

  test("a deploy leaves the attestation stale: each act refuses, and writes nothing, until that deploy is attested", async () => {
    const newer = "c".repeat(40);
    for (const kind of ACTS) {
      const db = await stored(kind);
      await attest(db);
      const before = snapshot(db);
      const rt = runtime(db, { ...IDENTITY, sourceRevision: newer, imageDigest: OTHER_IMAGE, rolloutId: rolloutOf(newer, "9000000004") });
      await expect(act(kind, rt)).rejects.toMatchObject({ code: "not_ready" });
      expect({ kind, unchanged: JSON.stringify([...snapshot(db)]) === JSON.stringify([...before]) }).toEqual({ kind, unchanged: true });
      await attest(db, buildStudioWriterAttestation({ ...input(), drain: drainOf({ deployRunId: "9000000004", revision: newer, image: OTHER_IMAGE }) }, OPERATOR.privateKey));
      expect({ kind, result: await act(kind, rt) }).toEqual({ kind, result: { changed: true } });
    }
  });

  test("a second rollout of the same commit leaves the attestation stale: each act refuses, and writes nothing, until that rollout is attested", async () => {
    for (const kind of ACTS) {
      const db = await stored(kind);
      await attest(db);
      const before = snapshot(db);
      // The same commit, the same store and the same key; the deploy pushed another image.
      const rt = runtime(db, { ...IDENTITY, imageDigest: OTHER_IMAGE, rolloutId: rolloutOf(REVISION, "9000000005") });
      const watched = observed(db);
      await expect(act(kind, runtime(watched.db, { ...IDENTITY, imageDigest: OTHER_IMAGE, rolloutId: rolloutOf(REVISION, "9000000005") }))).rejects.toMatchObject({ code: "not_ready" });
      expect({ kind, writes: watched.writes, unchanged: JSON.stringify([...snapshot(db)]) === JSON.stringify([...before]) }).toEqual({ kind, writes: [], unchanged: true });
      await attest(db, buildStudioWriterAttestation({ ...input(), drain: drainOf({ deployRunId: "9000000005", image: OTHER_IMAGE }) }, OPERATOR.privateKey));
      expect({ kind, result: await act(kind, rt) }).toEqual({ kind, result: { changed: true } });
    }
  });

  test("another build of the same commit that runs the same image leaves the attestation stale: each act refuses, and writes nothing, until that build is attested", async () => {
    for (const kind of ACTS) {
      const db = await stored(kind);
      await attest(db);
      const before = snapshot(db);
      // The same commit, the same image, the same store and the same key: only the build id differs.
      const rt = runtime(db, { ...IDENTITY, rolloutId: OTHER_ROLLOUT });
      const watched = observed(db);
      await expect(act(kind, runtime(watched.db, { ...IDENTITY, rolloutId: OTHER_ROLLOUT }))).rejects.toMatchObject({ code: "not_ready" });
      expect({ kind, writes: watched.writes, unchanged: JSON.stringify([...snapshot(db)]) === JSON.stringify([...before]) }).toEqual({ kind, writes: [], unchanged: true });
      await attest(db, buildStudioWriterAttestation({ ...input(), drain: drainOf({ attempt: 2 }) }, OPERATOR.privateKey));
      expect({ kind, result: await act(kind, rt) }).toEqual({ kind, result: { changed: true } });
    }
  });

  test("a runtime that does not say which store it is is never opened, even by a valid document", async () => {
    for (const kind of ACTS) {
      const db = await stored(kind);
      await attest(db);
      await expect(act(kind, runtime(db, null))).rejects.toMatchObject({ code: "not_ready" });
    }
  });

  test("a store that is not the in-memory adapter opens through the document alone, and the simulation seam cannot open it", async () => {
    for (const kind of ACTS) {
      const db = await stored(kind);
      const seam = { ...runtime(deployed(db)), testOnlySimulatedHoldWriterCutover: async () => true };
      await expect(act(kind, seam)).rejects.toMatchObject({ code: "not_ready" });
      await attest(db);
      expect(await act(kind, seam)).toEqual({ changed: true });
    }
  });

  test("removing the attestation closes the next act: Restore after Archive reads it again", async () => {
    const db = await store();
    await attest(db);
    expect(await archiveStudioProduction(runtime(db), ADDRESS, OWNER)).toEqual({ changed: true });
    await unattest(db);
    const before = snapshot(db);
    const watched = observed(db);
    await expect(restoreStudioProduction(runtime(watched.db), ADDRESS, OWNER)).rejects.toMatchObject({ code: "not_ready" });
    expect(watched.writes).toEqual([]);
    expect(snapshot(db)).toEqual(before);
    await attest(db);
    expect(await restoreStudioProduction(runtime(db), ADDRESS, OWNER)).toEqual({ changed: true });
  });

  test("the in-memory simulation keeps working, and is asked once per act with a reader that can only get", async () => {
    const db = await store();
    let asked = 0;
    let keys: string[] = [];
    const rt: StudioRuntime = {
      ...runtime(db, null),
      testOnlySimulatedHoldWriterCutover: async (reader) => { asked++; keys = Object.keys(reader); return true; },
    };
    expect(await archiveStudioProduction(rt, ADDRESS, OWNER)).toEqual({ changed: true });
    expect({ asked, keys }).toEqual({ asked: 1, keys: ["get"] });
  });

  test("hasStudioHoldWriterCutover answers false, and does not throw, when the store cannot be read", async () => {
    const db = await store();
    const failing = { get: async () => { throw new Error("store unavailable"); }, create: () => undefined, set: () => undefined, delete: () => undefined } satisfies StateTransaction;
    expect(await hasStudioHoldWriterCutover(runtime(deployed(db)), failing)).toBe(false);
  });
});
