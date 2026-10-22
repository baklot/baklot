/**
 * Diagnostic process trace for the PR185 CI stall (planner Unit A).
 *
 * Off unless BACKLOT_PROCESS_TRACE_FILE names a file. When on, every line is a
 * synchronous append of one JSON object, so the order of events is the order
 * the awaiting code reached them. Nothing here changes what is awaited, what
 * is drained, or what a child receives: the spawn wrapper returns the process
 * Bun returned, and its exit observer is a separate .then on the same promise.
 *
 * Records carry pid, monotonic milliseconds, the executable basename, and the
 * call site inside this repository. They never carry arguments, environment,
 * or stream contents.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const traceFile = process.env.BACKLOT_PROCESS_TRACE_FILE;
let spawnHookInstalled = false;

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

/** The first frame of the caller's stack that lives in this repository's source. */
function callSite(): string {
  const frames = (new Error().stack ?? "").split("\n");
  for (const frame of frames) {
    if (frame.includes("process-trace.ts")) continue;
    const match = /\(([^()]*\/packages\/[^()]*):(\d+):\d+\)/.exec(frame);
    if (match) {
      const file = match[1]!.split("/packages/")[1] ?? match[1]!;
      return `${file}:${match[2]}`;
    }
  }
  return "unknown";
}

/** Basename of the program, for both Bun.spawn(argv, options) and Bun.spawn({ cmd, ... }). */
function executableName(first: unknown): string {
  const argv: unknown = Array.isArray(first)
    ? first
    : typeof first === "object" && first !== null && "cmd" in first
      ? first.cmd
      : undefined;
  if (!Array.isArray(argv) || argv.length === 0) return "unknown";
  return path.basename(String(argv[0]));
}

/**
 * Wraps Bun.spawn so every child this process starts is recorded at spawn and
 * at exit. Idempotent, and a no-op unless tracing is enabled.
 */
export function installSpawnTrace(): void {
  if (!traceEnabled() || spawnHookInstalled) return;
  spawnHookInstalled = true;
  const original = Bun.spawn.bind(Bun) as (...args: unknown[]) => Bun.Subprocess;
  const traced = (...args: unknown[]): Bun.Subprocess => {
    const site = callSite();
    const exe = executableName(args[0]);
    const proc = original(...args);
    const startedAt = performance.now();
    traceEvent("spawn", { child: proc.pid, exe, site });
    proc.exited.then(
      (code) =>
        traceEvent("exit", {
          child: proc.pid,
          exe,
          site,
          code,
          ms_alive: Math.round(performance.now() - startedAt),
        }),
      (error: unknown) =>
        traceEvent("exit-error", {
          child: proc.pid,
          exe,
          site,
          error: error instanceof Error ? error.name : "unknown",
        }),
    );
    return proc;
  };
  Reflect.set(Bun, "spawn", traced);
}

installSpawnTrace();
