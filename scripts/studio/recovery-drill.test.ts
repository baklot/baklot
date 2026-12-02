import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { MemoryGcsStorageDriver } from "../../packages/core/src/gcs-driver.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../packages/pipeline/src/hosted/artifact-grants.ts";
import { MemoryStateDatabase } from "../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateDatabase } from "../../packages/pipeline/src/hosted/production-state.ts";
import { writeStudioArtifact } from "../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { studioDigest } from "../../packages/pipeline/src/hosted/studio/contract.ts";
import type { StudioRecoveryDrillInput, StudioRecoveryDrillResult } from "../../packages/pipeline/src/hosted/studio/delivery/drill.ts";
import { STUDIO_STORE_READERS } from "../../packages/pipeline/src/hosted/studio/hold-writers.ts";
import { STUDIO_MEDIA_PREFIX } from "../../packages/pipeline/src/hosted/studio/media-store.ts";
import { commissionStudioProduction } from "../../packages/pipeline/src/hosted/studio/production.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../packages/pipeline/src/hosted/studio/production-index.ts";
import { studioStarterPolicy } from "../../packages/pipeline/src/hosted/studio/starter.ts";
import { parseDrillArguments, runRecoveryDrillCommand, type DrillStores } from "./recovery-drill.ts";

// The command against in-memory stores: no Firestore, no bucket and no network is reached. The one subprocess case runs the script with a name it
// refuses, which is decided before any client is made.

const GOOD = ["--project", "studio-test", "--database", "drill-r12-a1", "--media-bucket", "studio-test-studio-media"];
const OWNER = { kind: "person", accountId: "drill-account" } as const;
const address = { accountId: OWNER.accountId, productionId: "drill-production" };
const BUCKET = "drill-media";
const clock = () => Date.UTC(2026, 11, 1, 9);
const digestOf = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const pathOf = (digest: string): string => `${STUDIO_MEDIA_PREFIX}/sha256/${digest.slice(7, 9)}/${digest.slice(7)}`;

function stores(db: StateDatabase = new MemoryStateDatabase(), driver = new MemoryGcsStorageDriver()): { readonly stores: DrillStores; readonly closed: { count: number } } {
  const closed = { count: 0 };
  return { closed, stores: { db, driver, accounts: async (after) => after === null ? [OWNER.accountId] : [], close: async () => { closed.count++; } } };
}

describe("the arguments", () => {
  test("a drill database, a project and a bucket are accepted; the time zone defaults to UTC", () => {
    expect(parseDrillArguments(GOOD)).toEqual({ project: "studio-test", database: "drill-r12-a1", bucket: "studio-test-studio-media", timeZone: "UTC" });
    expect(parseDrillArguments([...GOOD, "--time-zone", "America/Denver"]).timeZone).toBe("America/Denver");
  });

  test("any database name outside drill-r<run>-a<attempt> is refused, the studio database first among them", () => {
    const named = (database: string) => ["--project", "studio-test", "--database", database, "--media-bucket", "studio-test-studio-media"];
    for (const bad of ["studio", "(default)", "drill", "drill-r1", "drill-r1-a", "drill-rx-a1", "drill-r1-a1x", "xdrill-r1-a1", "Drill-r1-a1", "drill-r1-a1 studio", "drill-r1-a1\nstudio", "import-20260101t120000z-r1-a1", `drill-r${"1".repeat(60)}-a1`]) {
      expect(() => parseDrillArguments(named(bad)), JSON.stringify(bad)).toThrow("only a scratch database named drill-r<run>-a<attempt>");
    }
  });

  test("missing, repeated, unknown and malformed arguments are refused", () => {
    expect(() => parseDrillArguments([])).toThrow();
    expect(() => parseDrillArguments(GOOD.slice(0, 4))).toThrow("--media-bucket");
    expect(() => parseDrillArguments([...GOOD, "--database", "drill-r1-a1"])).toThrow();
    expect(() => parseDrillArguments([...GOOD, "--write", "yes"])).toThrow();
    expect(() => parseDrillArguments([...GOOD, "--time-zone"])).toThrow();
    expect(() => parseDrillArguments(["--project", "x", ...GOOD.slice(2)])).toThrow("--project");
    expect(() => parseDrillArguments(["--project", "studio-test", "--database", "drill-r1-a1", "--media-bucket", "UPPER"])).toThrow("--media-bucket");
    expect(() => parseDrillArguments([...GOOD, "--time-zone", "Not/AZone"])).toThrow("--time-zone");
  });
});

describe("the command", () => {
  test("a name outside the pattern is refused before any store is opened", async () => {
    const opened: string[] = [];
    const errors: string[] = [];
    for (const database of ["studio", "drill-r1", "(default)"]) {
      const code = await runRecoveryDrillCommand(["--project", "studio-test", "--database", database, "--media-bucket", "studio-test-studio-media"], {
        open: (project, name) => { opened.push(`${project}/${name}`); return stores().stores; }, fail: (line) => errors.push(line), print: () => {},
      });
      expect(code).toBe(1);
    }
    expect(opened).toEqual([]);
    expect(errors).toHaveLength(3);
    for (const line of errors) expect(line).toContain("recovery drill refused");
  });

  test("the script refuses the studio database as a subprocess, with exit 1 and no client made", () => {
    const ran = Bun.spawnSync([process.execPath, "scripts/studio/recovery-drill.ts", "--project", "studio-test", "--database", "studio", "--media-bucket", "studio-test-studio-media"], {
      cwd: new URL("../..", import.meta.url).pathname, stdout: "pipe", stderr: "pipe", env: { ...process.env, GOOGLE_APPLICATION_CREDENTIALS: "/nonexistent/credentials.json" },
    });
    expect(ran.exitCode).toBe(1);
    expect(ran.stderr.toString()).toContain("recovery drill refused: the recovery drill opens only a scratch database named drill-r<run>-a<attempt>");
    expect(ran.stdout.toString()).toBe("");
  });

  test("the engine is handed a database that writes nothing, and a reader of the bucket that cannot write either", async () => {
    const base = new MemoryStateDatabase();
    await base.transaction(async (tx) => tx.create("hostedAccounts/x", { n: 1 }));
    const driver = new MemoryGcsStorageDriver();
    const object = new TextEncoder().encode("a stored object");
    const digest = digestOf(object);
    await driver.upload(BUCKET, pathOf(digest), object);
    let seen: StudioRecoveryDrillInput | undefined;
    const { stores: opened, closed } = stores(base, driver);
    const code = await runRecoveryDrillCommand(["--project", "studio-test", "--database", "drill-r3-a1", "--media-bucket", BUCKET, "--time-zone", "Europe/Paris"], {
      open: () => opened, print: () => {},
      run: async (input): Promise<StudioRecoveryDrillResult> => { seen = input; return { ok: true, productions: 1, failed: 0, records: 1, files: 1, bytes: 1 }; },
    });
    expect(code).toBe(0);
    expect(closed.count).toBe(1);
    expect(seen?.timeZone).toBe("Europe/Paris");
    expect(await seen!.db.get("hostedAccounts/x")).toEqual({ n: 1 });
    await expect(seen!.db.transaction(async (tx) => tx.set("hostedAccounts/x", { n: 2 }))).rejects.toThrow("the recovery drill writes nothing");
    await expect(seen!.db.transaction(async (tx) => tx.create("hostedAccounts/y", { n: 2 }))).rejects.toThrow("the recovery drill writes nothing");
    await expect(seen!.db.transaction(async (tx) => tx.delete("hostedAccounts/x"))).rejects.toThrow("the recovery drill writes nothing");
    expect(await base.get("hostedAccounts/x")).toEqual({ n: 1 });
    // The reader hashes exactly what the bucket holds at the generation it names, and has no way to write.
    const found = await seen!.bytes.stat(digest);
    expect(found).toMatchObject({ bytes: object.byteLength });
    expect(await seen!.bytes.hash(digest, found!.generation)).toBe(digest);
    expect(Object.keys(seen!.bytes).sort()).toEqual(["hash", "stat"]);
    expect(await seen!.accounts(null, 200)).toEqual([OWNER.accountId]);
  });

  test("a failed drill prints the failure and exits 1; a drill that throws exits 1; every store is closed", async () => {
    for (const outcome of ["failed", "threw"] as const) {
      const lines: string[] = [];
      const errors: string[] = [];
      const { stores: opened, closed } = stores();
      const code = await runRecoveryDrillCommand(GOOD, {
        open: () => opened, print: (line) => lines.push(line), fail: (line) => errors.push(line),
        run: async () => { if (outcome === "threw") throw new Error("the restored database is not readable"); return { ok: false, productions: 3, failed: 2, records: 0, files: 0, bytes: 0 }; },
      });
      expect(code).toBe(1);
      expect(closed.count).toBe(1);
      expect(lines.join("\n")).not.toContain("STUDIO DRILL OK");
      if (outcome === "failed") expect(lines).toEqual(["STUDIO DRILL FAILED: 2 of 3 productions did not verify"]);
      else expect(errors).toEqual(["recovery drill failed: the restored database is not readable"]);
    }
  });

  test("end to end on a seeded restore: STUDIO DRILL OK for a good copy, and exit 1 when a stored object was replaced or is gone", async () => {
    const db = new MemoryStateDatabase();
    await commissionStudioProduction(db, { ...address, budgetLimitMicros: 0, policy: studioStarterPolicy(address.productionId, OWNER, new Date(clock()).toISOString()) }, { clock });
    await db.transaction(async (tx) => tx.set(studioIndexPath(address.accountId), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: address.productionId, createdAt: "2026-12-01T00:00:00.000Z" }] }));
    const master = new Uint8Array(4096).map((_, i) => (i * 7) % 251);
    const digest = digestOf(master);
    await db.transaction(async (tx) => {
      tx.create(hostedArtifactPath(address.accountId, digest), { digest, mediaType: "video/mp4", bytes: master.byteLength, verifiedAtMs: clock() });
      tx.create(hostedArtifactProductionGrantPath(address.accountId, digest, address.productionId), { digest, productionId: address.productionId });
    });
    await writeStudioArtifact(db, { ...address, artifactId: "master/16x9", type: "master", baseRevision: null, content: null, digest, author: { kind: "system", component: "test" }, origin: "transform", inputs: [], inputDigest: studioDigest("input"), summary: "A master" }, { clock });
    const driver = new MemoryGcsStorageDriver();
    await driver.upload(BUCKET, pathOf(digest), master);
    const drill = async () => {
      const lines: string[] = [];
      const { stores: opened } = stores(db, driver);
      const code = await runRecoveryDrillCommand(["--project", "studio-test", "--database", "drill-r5-a1", "--media-bucket", BUCKET], { open: () => opened, print: (line) => lines.push(line), fail: (line) => lines.push(line) });
      return { code, lines };
    };
    const documents = JSON.stringify([...db.exportDocuments()]);
    const good = await drill();
    expect(good.code).toBe(0);
    expect(good.lines[0]).toMatch(/^STUDIO DRILL drill-production: \d+ records, 1 files match their digests, export sha256:[0-9a-f]{64}$/);
    expect(good.lines.at(-1)).toBe("STUDIO DRILL OK");
    expect(JSON.stringify([...db.exportDocuments()])).toBe(documents);
    await driver.upload(BUCKET, pathOf(digest), master.map((byte) => byte ^ 1));
    const replaced = await drill();
    expect(replaced.code).toBe(1);
    expect(replaced.lines).toContain(`STUDIO DRILL drill-production: FAILED: 1 stored files do not match their digests: ${digest}`);
    expect(replaced.lines.join("\n")).not.toContain("STUDIO DRILL OK");
    await driver.delete(BUCKET, pathOf(digest));
    const gone = await drill();
    expect(gone.code).toBe(1);
    expect(gone.lines).toContain(`STUDIO DRILL drill-production: FAILED: 1 stored files are not in the bucket: ${digest}`);
  });
});

test("the script is a listed store reader: it opens the store and opens no transaction", () => {
  expect(STUDIO_STORE_READERS.map((reader) => reader.entry)).toContain("scripts/studio/recovery-drill.ts");
});
