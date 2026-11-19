import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { StudioSpoolReservation } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { STUDIO_MEDIA_MAX_BYTES } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";

export interface StudioSpoolLedgerOptions {
 readonly root: string;
 readonly maxBytes: number;
 readonly log: (line: string) => void;
 readonly remove?: (path: string) => Promise<void>;
}

type PendingReservation = {
 readonly bytes: number;
 readonly untilMs: number;
 readonly resolve: (reservation: StudioSpoolReservation | null) => void;
 readonly reject: (error: unknown) => void;
 timer: ReturnType<typeof setTimeout> | undefined;
 settled: boolean;
};

/** A process-local budget for direct-audio files, independent of the artifact cache. */
export class StudioSpoolLedger {
 readonly maxBytes: number;
 private readonly root: string;
 private readonly log: (line: string) => void;
 private readonly remove: (path: string) => Promise<void>;
 private readonly waiters: PendingReservation[] = [];
 private readonly leaked = new Set<StudioSpoolReservation>();
 private processDirectory: Promise<string> | undefined;
 private reserved = 0;
 private draining = false;
 private rescan = false;

 constructor(options: StudioSpoolLedgerOptions) {
  if (!isAbsolute(options.root) || !Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1 || options.maxBytes > STUDIO_MEDIA_MAX_BYTES) {
   throw new RangeError("Invalid direct audio spool configuration");
  }
  this.root = options.root;
  this.maxBytes = options.maxBytes;
  this.log = options.log;
  this.remove = options.remove ?? ((path) => rm(path, { recursive: true, force: true }));
 }

 get usedBytes(): number { return this.reserved; }

 private processRoot(): Promise<string> {
  if (this.processDirectory === undefined) {
   this.processDirectory = (async () => {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const info = await lstat(this.root);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Invalid direct audio spool root");
    const directory = join(this.root, `p-${randomUUID()}`);
    await mkdir(directory, { mode: 0o700 });
    return directory;
   })().catch((error: unknown) => { this.processDirectory = undefined; throw error; });
  }
  return this.processDirectory;
 }

 /** FIFO admission; a request that cannot wait until its deadline is refused. */
 reserve(bytes: number, untilMs: number): Promise<StudioSpoolReservation | null> {
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > this.maxBytes || !Number.isSafeInteger(untilMs) || untilMs < 0) {
   throw new RangeError("Invalid direct audio spool reservation");
  }
  return new Promise((resolve, reject) => {
   const waiter: PendingReservation = { bytes, untilMs, resolve, reject, timer: undefined, settled: false };
   this.waiters.push(waiter);
   this.armDeadline(waiter);
   this.kick();
  });
 }

 private armDeadline(waiter: PendingReservation): void {
  const remaining = waiter.untilMs - Date.now();
  waiter.timer = setTimeout(() => {
   if (waiter.settled) return;
   if (Date.now() < waiter.untilMs) { this.armDeadline(waiter); return; }
   waiter.settled = true;
   const index = this.waiters.indexOf(waiter);
   if (index >= 0) this.waiters.splice(index, 1);
   waiter.resolve(null);
   this.kick();
  }, Math.max(0, Math.min(remaining, 2_147_483_647)));
 }

 private kick(): void {
  if (this.draining) { this.rescan = true; return; }
  this.draining = true;
  this.rescan = false;
  void this.drain().finally(() => {
   this.draining = false;
   if (this.rescan) this.kick();
  });
 }

 private async drain(): Promise<void> {
  try {
   for (const reservation of [...this.leaked]) await reservation.release();
   while (this.waiters.length > 0) {
    const waiter = this.waiters[0]!;
    if (waiter.settled) { this.waiters.shift(); continue; }
    if (Date.now() >= waiter.untilMs) {
     this.waiters.shift();
     waiter.settled = true;
     clearTimeout(waiter.timer);
     waiter.resolve(null);
     continue;
    }
    if (this.reserved + waiter.bytes > this.maxBytes) break;
    this.waiters.shift();
    this.reserved += waiter.bytes;
    let directory: string;
    try {
     directory = await mkdtemp(join(await this.processRoot(), "s-"));
    } catch (error) {
     this.reserved -= waiter.bytes;
     if (!waiter.settled) {
      waiter.settled = true;
      clearTimeout(waiter.timer);
      waiter.reject(error);
     }
     continue;
    }
    const reservation = this.reservation(directory, waiter.bytes);
    if (waiter.settled || Date.now() >= waiter.untilMs) {
     if (!waiter.settled) {
      waiter.settled = true;
      clearTimeout(waiter.timer);
      waiter.resolve(null);
     }
     await reservation.release();
     continue;
    }
    waiter.settled = true;
    clearTimeout(waiter.timer);
    waiter.resolve(reservation);
   }
  } catch (error) {
   // An unexpected ledger failure must not leave queued callers waiting forever.
   for (const waiter of this.waiters.splice(0)) {
    if (waiter.settled) continue;
    waiter.settled = true;
    clearTimeout(waiter.timer);
    waiter.reject(error);
   }
  }
 }

 private reservation(directory: string, bytes: number): StudioSpoolReservation {
  let released = false;
  let warned = false;
  let releasing: Promise<boolean> | undefined;
  const reservation: StudioSpoolReservation = {
   bytes, directory,
   get released() { return released; },
   release: () => {
    if (released) return Promise.resolve(true);
    if (releasing !== undefined) return releasing;
    releasing = (async () => {
     try {
      await this.remove(directory);
      try {
       await lstat(directory);
       throw new Error("Spool directory remains");
      } catch (error) {
       if (!(typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")) throw error;
      }
      released = true;
      this.leaked.delete(reservation);
      this.reserved -= bytes;
      this.kick();
      return true;
     } catch {
      this.leaked.add(reservation);
      if (!warned) {
       warned = true;
       try { this.log("studio direct audio spool removal failed"); } catch { /* Accounting must survive a logging failure. */ }
      }
      return false;
     }
    })().finally(() => { releasing = undefined; });
    return releasing;
   },
  };
  return reservation;
 }
}

let processLedger: StudioSpoolLedger | undefined;
/** The production ledger accounts one complete maximum-size direct-audio response. */
export function studioDirectAudioSpool(): StudioSpoolLedger {
 return processLedger ??= new StudioSpoolLedger({
  root: join(tmpdir(), "baklot-studio-spool"), maxBytes: STUDIO_MEDIA_MAX_BYTES,
  log: (line) => console.log(line),
 });
}
