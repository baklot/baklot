import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STUDIO_MEDIA_MAX_BYTES } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import { StudioSpoolLedger, studioDirectAudioSpool } from "../server/direct-audio-spool.ts";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

async function world(maxBytes = 8, remove?: (path: string) => Promise<void>) {
 const parent = await mkdtemp(join(tmpdir(), "studio-spool-test-"));
 dirs.push(parent);
 const lines: string[] = [];
 const ledger = new StudioSpoolLedger({ root: join(parent, "spool"), maxBytes, log: (line) => lines.push(line), ...(remove === undefined ? {} : { remove }) });
 return { parent, ledger, lines };
}

describe("direct audio spool reservations", () => {
 test("reserves a private directory and releases capacity only after verified deletion", async () => {
  const { ledger } = await world();
  const spool = await ledger.reserve(8, Date.now() + 5_000);
  expect(spool).not.toBeNull();
  expect(ledger.usedBytes).toBe(8);
  expect((await lstat(spool!.directory)).mode & 0o777).toBe(0o700);
  await writeFile(join(spool!.directory, "result"), "audio", { flag: "wx", mode: 0o600 });
  expect(await spool!.release()).toBe(true);
  expect(await spool!.release()).toBe(true);
  expect(spool!.released).toBe(true);
  expect(existsSync(spool!.directory)).toBe(false);
  expect(ledger.usedBytes).toBe(0);
 });

 test("a process removes only its own spool, never an earlier process directory", async () => {
  const { parent, ledger } = await world();
  const other = join(parent, "spool", "p-earlier", "s-retained");
  await mkdir(other, { recursive: true });
  const marker = join(other, "result");
  await writeFile(marker, "earlier process");
  const spool = await ledger.reserve(8, Date.now() + 5_000);
  expect(spool).not.toBeNull();
  expect(await spool!.release()).toBe(true);
  expect(await readFile(marker, "utf8")).toBe("earlier process");
  expect(existsSync(other)).toBe(true);
 });

 test("waiters are FIFO and an expired earlier waiter cannot block the next", async () => {
  const { ledger } = await world();
  const first = await ledger.reserve(6, Date.now() + 5_000);
  const tooLarge = ledger.reserve(4, Date.now() + 25);
  let laterGranted = false;
  const later = ledger.reserve(2, Date.now() + 5_000).then((value) => { laterGranted = true; return value; });
  await Promise.resolve();
  expect(laterGranted).toBe(false);
  expect(await tooLarge).toBeNull();
  const next = await later;
  expect(next).not.toBeNull();
  expect(ledger.usedBytes).toBe(8);
  await first!.release();
  await next!.release();
  expect(ledger.usedBytes).toBe(0);
 });

 test("failed removal keeps bytes reserved until a later admission retries it", async () => {
  let fail = true;
  const { ledger, lines } = await world(8, async (path) => {
   if (fail) throw new Error("removal refused");
   await rm(path, { recursive: true, force: true });
  });
  const spool = await ledger.reserve(8, Date.now() + 5_000);
  expect(await spool!.release()).toBe(false);
  expect(existsSync(spool!.directory)).toBe(true);
  expect(spool!.released).toBe(false);
  expect(ledger.usedBytes).toBe(8);
  expect(await ledger.reserve(8, Date.now() + 25)).toBeNull();
  expect(lines).toEqual(["studio direct audio spool removal failed"]);
  fail = false;
  const next = await ledger.reserve(8, Date.now() + 5_000);
  expect(next).not.toBeNull();
  expect(existsSync(spool!.directory)).toBe(false);
  expect(spool!.released).toBe(true);
  expect(ledger.usedBytes).toBe(8);
  await next!.release();
  expect(ledger.usedBytes).toBe(0);
 });

 test("a reserve arriving during a failed cleanup pass triggers one FIFO rescan", async () => {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let removals = 0;
  const { ledger } = await world(8, async (path) => {
   removals++;
   if (removals === 1) throw new Error("initial removal failed");
   if (removals === 2) { entered.resolve(); await gate.promise; throw new Error("gated removal failed"); }
   await rm(path, { recursive: true, force: true });
  });
  const leaked = await ledger.reserve(8, Date.now() + 5_000);
  expect(await leaked!.release()).toBe(false);
  const early = ledger.reserve(8, Date.now() + 10_000);
  await entered.promise;
  let lateResolved = false;
  const late = ledger.reserve(8, Date.now() + 10_000).then((value) => { lateResolved = true; return value; });
  gate.resolve();
  const timeout = Promise.withResolvers<never>();
  // The ledger uses the platform clock and asynchronous filesystem operations, so this bounds a real wakeup.
  const timer = setTimeout(() => timeout.reject(new Error("the queued rescan did not run")), 1_000);
  try {
   const first = await Promise.race([early, timeout.promise]);
   expect(first).not.toBeNull();
   expect(leaked!.released).toBe(true);
   expect(existsSync(leaked!.directory)).toBe(false);
   expect(ledger.usedBytes).toBe(8);
   expect(removals).toBe(3);
   expect(lateResolved).toBe(false);
   await first!.release();
   const second = await late;
   expect(second).not.toBeNull();
   await second!.release();
   expect(ledger.usedBytes).toBe(0);
  } finally {
   clearTimeout(timer);
   gate.resolve();
   await leaked!.release();
   const first = await early;
   if (first !== null) await first.release();
   const second = await late;
   if (second !== null) await second.release();
  }
 });

 test("permanently failed cleanup is retried on events, not in a background loop", async () => {
  let removals = 0;
  const { ledger, lines } = await world(8, async () => { removals++; throw new Error("removal failed"); });
  const leaked = await ledger.reserve(8, Date.now() + 5_000);
  expect(await leaked!.release()).toBe(false);
  expect(await ledger.reserve(8, Date.now() + 200)).toBeNull();
  expect(removals).toBe(3);
  // The retry drain uses real promise scheduling; event-loop turns expose a spin without a fixed sleep.
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(removals).toBe(3);
  expect(ledger.usedBytes).toBe(8);
  expect(existsSync(leaked!.directory)).toBe(true);
  expect(lines).toEqual(["studio direct audio spool removal failed"]);
 });

 test("multiple wakes during a cleanup pass coalesce into one rescan", async () => {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let removals = 0;
  const { ledger } = await world(8, async () => {
   removals++;
   if (removals === 2) { entered.resolve(); await gate.promise; }
   throw new Error("removal failed");
  });
  const leaked = await ledger.reserve(8, Date.now() + 5_000);
  expect(await leaked!.release()).toBe(false);
  const deadline = Date.now() + 1_000;
  const first = ledger.reserve(8, deadline);
  await entered.promise;
  const second = ledger.reserve(8, deadline);
  const third = ledger.reserve(8, deadline);
  gate.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(removals).toBe(3);
  expect(await Promise.all([first, second, third])).toEqual([null, null, null]);
 });

 test("concurrent releases share one removal and never return capacity twice", async () => {
  const gate = Promise.withResolvers<void>();
  let removals = 0;
  const { ledger } = await world(8, async (path) => {
   removals++;
   await gate.promise;
   await rm(path, { recursive: true, force: true });
  });
  const spool = await ledger.reserve(8, Date.now() + 5_000);
  const first = spool!.release(), second = spool!.release();
  expect(first).toBe(second);
  expect(ledger.usedBytes).toBe(8);
  gate.resolve();
  expect(await first).toBe(true);
  expect(await second).toBe(true);
  expect(removals).toBe(1);
  expect(ledger.usedBytes).toBe(0);
 });

 test("a creation failure returns its reserved bytes and invalid sizes are refused", async () => {
  const parent = await mkdtemp(join(tmpdir(), "studio-spool-invalid-"));
  dirs.push(parent);
  const root = join(parent, "not-a-directory");
  await writeFile(root, "occupied");
  const ledger = new StudioSpoolLedger({ root, maxBytes: 8, log: () => { } });
  expect(() => ledger.reserve(0, Date.now() + 1_000)).toThrow(RangeError);
  expect(() => ledger.reserve(9, Date.now() + 1_000)).toThrow(RangeError);
  await expect(ledger.reserve(8, Date.now() + 5_000)).rejects.toThrow();
  expect(ledger.usedBytes).toBe(0);
  expect(studioDirectAudioSpool().maxBytes).toBe(STUDIO_MEDIA_MAX_BYTES);
  expect(STUDIO_MEDIA_MAX_BYTES).toBe(2 * 1024 ** 3);
 });
});
