/**
 * Diagnostic process trace for the PR185 CI stall (planner Unit A).
 *
 * Off unless BACKLOT_PROCESS_TRACE_FILE names a file. When on, every line is a
 * synchronous append of one JSON object, so the order of events is the order
 * the awaiting code reached them. Nothing here changes what is awaited, what
 * is drained, or what a child receives:
 *   - Bun.spawn returns the process Bun returned; its exit is observed through a
 *     separate .then on the same promise.
 *   - node:child_process entry points are wrapped to record their call and
 *     return or throw exactly what the original returned or threw. Asynchronous
 *     children get one extra 'exit' listener, which does not change how the
 *     child is awaited.
 *
 * Records carry pid, monotonic milliseconds, the executable basename, and the
 * call sites inside this repository and inside the nearest library. They never
 * carry arguments, environment, or stream contents.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";

const traceFile = process.env.BACKLOT_PROCESS_TRACE_FILE;
let spawnHooksInstalled = false;
let syncSequence = 0;

type TraceValue = string | number | boolean | null;

export function traceEnabled(): boolean {
  return traceFile !== undefined && traceFile !== "";
}

export function traceEvent(stage: string, fields: Record<string, TraceValue> = {}): void {
  if (!traceFile) return;
  const record = {
    ms: Number(performance.now().toFixed(3)),
    wall: new Date().toISOString(),
    pid: process.pid,
    stage,
    ...fields,
  };
  fs.appendFileSync(traceFile, JSON.stringify(record) + "\n");
}

function stackFrames(): string[] {
  return (new Error().stack ?? "").split("\n").filter((frame) => !frame.includes("process-trace.ts"));
}

/** The first frame of the caller's stack that lives in this repository's source. */
function callSite(): string {
  for (const frame of stackFrames()) {
    const match = /\(([^()]*\/packages\/[^()]*):(\d+):\d+\)/.exec(frame);
    if (match) {
      const file = match[1]!.split("/packages/")[1] ?? match[1]!;
      return `${file}:${match[2]}`;
    }
  }
  return "unknown";
}

/** The first frame of the caller's stack inside a dependency, as a path under node_modules. */
function libraryFrame(): string {
  for (const frame of stackFrames()) {
    const match = /\(([^()]*\/node_modules\/[^()]*):(\d+):\d+\)/.exec(frame);
    if (match) {
      const inside = match[1]!.split("/node_modules/").at(-1) ?? match[1]!;
      return `${inside}:${match[2]}`;
    }
  }
  return "unknown";
}

/** Basename of the program, for Bun.spawn(argv), Bun.spawn({ cmd }), and child_process(file, args). */
function executableName(first: unknown): string {
  if (typeof first === "string") return path.basename(first.split(/\s+/, 1)[0] ?? "unknown");
  const argv: unknown =
    Array.isArray(first) ? first : typeof first === "object" && first !== null && "cmd" in first ? first.cmd : undefined;
  if (!Array.isArray(argv) || argv.length === 0) return "unknown";
  return path.basename(String(argv[0]));
}

function pidOf(value: unknown): number | null {
  return typeof value === "object" && value !== null && "pid" in value && typeof value.pid === "number"
    ? value.pid
    : null;
}

function statusOf(value: unknown): number | null {
  return typeof value === "object" && value !== null && "status" in value && typeof value.status === "number"
    ? value.status
    : null;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function watchExit(child: unknown, exe: string, site: string, api: string): void {
  if (typeof child !== "object" || child === null || !("once" in child) || typeof child.once !== "function") return;
  const pid = pidOf(child);
  const startedAt = performance.now();
  child.once("exit", (code: unknown) =>
    traceEvent("exit", {
      child: pid,
      exe,
      site,
      api,
      code: typeof code === "number" ? code : null,
      ms_alive: Math.round(performance.now() - startedAt),
    }),
  );
}

const SYNC_APIS = ["spawnSync", "execSync", "execFileSync"] as const;
const ASYNC_APIS = ["spawn", "execFile"] as const;

function patchChildProcess(): void {
  const childProcess: unknown = require("node:child_process");
  if (typeof childProcess !== "object" || childProcess === null) return;

  for (const api of SYNC_APIS) {
    const original: unknown = Reflect.get(childProcess, api);
    if (typeof original !== "function") continue;
    Reflect.set(childProcess, api, function tracedSync(this: unknown, ...args: unknown[]): unknown {
      const id = ++syncSequence;
      const site = callSite();
      const where = libraryFrame();
      const exe = executableName(args[0]);
      traceEvent("sync:begin", { id, api, exe, site, where });
      try {
        const result: unknown = Reflect.apply(original, this, args);
        traceEvent("sync:end", { id, api, exe, site, child: pidOf(result), status: statusOf(result) });
        return result;
      } catch (error) {
        traceEvent("sync:error", { id, api, exe, site, error: errorName(error) });
        throw error;
      }
    });
  }

  for (const api of ASYNC_APIS) {
    const original: unknown = Reflect.get(childProcess, api);
    if (typeof original !== "function") continue;
    Reflect.set(childProcess, api, function tracedAsync(this: unknown, ...args: unknown[]): unknown {
      const site = callSite();
      const where = libraryFrame();
      const exe = executableName(args[0]);
      traceEvent("spawn:begin", { exe, site, api, where });
      const child: unknown = Reflect.apply(original, this, args);
      traceEvent("spawn", { child: pidOf(child), exe, site, api, where });
      watchExit(child, exe, site, api);
      return child;
    });
  }
}

/**
 * Wraps Bun.spawn and node:child_process so every child this process starts is
 * recorded. Idempotent, and a no-op unless tracing is enabled.
 */
export function installSpawnTrace(): void {
  if (!traceEnabled() || spawnHooksInstalled) return;
  spawnHooksInstalled = true;

  const original = Bun.spawn.bind(Bun) as (...args: unknown[]) => Bun.Subprocess;
  const tracedBunSpawn = (...args: unknown[]): Bun.Subprocess => {
    const site = callSite();
    const exe = executableName(args[0]);
    traceEvent("spawn:begin", { exe, site, api: "Bun.spawn", where: libraryFrame() });
    const proc = original(...args);
    const startedAt = performance.now();
    traceEvent("spawn", { child: proc.pid, exe, site, api: "Bun.spawn" });
    proc.exited.then(
      (code) =>
        traceEvent("exit", {
          child: proc.pid,
          exe,
          site,
          api: "Bun.spawn",
          code,
          ms_alive: Math.round(performance.now() - startedAt),
        }),
      (error: unknown) =>
        traceEvent("exit-error", { child: proc.pid, exe, site, api: "Bun.spawn", error: errorName(error) }),
    );
    return proc;
  };
  Reflect.set(Bun, "spawn", tracedBunSpawn);

  patchChildProcess();
  syncBuiltinESMExports();
}

installSpawnTrace();
