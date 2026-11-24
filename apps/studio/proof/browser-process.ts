import childProcess, { type ChildProcess } from "node:child_process";

/**
 * The proof's browser is Chromium started by Playwright with `--remote-debugging-pipe`: DevTools runs over two extra stdio
 * pipes (fd 3 and 4) between the proof and the browser. Two things go wrong with that under Bun, and both are handled here.
 *
 * 1. Bun before 1.4.4 closes a child's extra stdio pipes twice (oven-sh/bun#47561, #47956): once with the child's own
 *    sockets and again when it finalizes the child's native handle on garbage collection. By the time the second close runs,
 *    the next browser has been given the same descriptor numbers, so the stale close shuts that browser's live DevTools
 *    pipe. Chromium reads end of file ("Connection terminated while reading from pipe") and exits with code 0 on its own.
 *    Playwright never hears of it, because the proof's side of the pipe was closed behind its event loop: every call
 *    pending on that browser hangs. The close lands whenever the collector next runs, so the symptom is a browser that
 *    goes away at a random step of a run that has launched a browser before. CI and the studio image pin 1.4.4, which has the
 *    fix. A Bun before it gets the workaround below: a child spawned with an extra stdio pipe is kept reachable for the life
 *    of the process, so no finalizer runs and nothing is closed twice.
 *
 * 2. Whatever else ends the browser's process (a crash, a signal, the machine) should fail the step that was running at once,
 *    by name, with the exit code and the browser's last words, and not leave it to a 50 second stall. Every proof browser
 *    carries a unique launch switch, and this module finds its process among the children spawned by that switch.
 */

type Spawn = typeof childProcess.spawn;

/** The first Bun release without the double close of extra stdio pipes. CI pins it (.github/workflows) and so does the studio image. */
export const FIRST_FIXED_BUN = "1.4.4";

/** The switch every proof browser carries, with a value unique to its launch. Chromium ignores a switch it does not know. */
export const LAUNCH_SWITCH = "--studio-proof-launch";

/** How many of the browser's last stderr lines a failure carries, and how long each may be. */
const STDERR_LINES = 6;
const STDERR_LINE_CHARS = 200;
/** The wait between a process ending and the report of it, so that the last lines it wrote have been read. */
const LAST_WORDS_MS = 100;

/** True for a Bun release before FIRST_FIXED_BUN. A version that cannot be read is treated as affected: the guard costs nothing. */
export function bunClosesExtraPipesTwice(version: string): boolean {
  const have = (version.split(/[-+]/)[0] ?? "").split(".").map(Number);
  const want = FIRST_FIXED_BUN.split(".").map(Number);
  for (let index = 0; index < want.length; index += 1) {
    const found = have[index];
    const needed = want[index];
    if (found === undefined || needed === undefined || !Number.isInteger(found)) return true;
    if (found !== needed) return found < needed;
  }
  return false;
}

/** How a browser's process ended, once it has. Never rejects. */
export interface BrowserProcess {
  readonly pid: number | undefined;
  readonly ended: Promise<string>;
}

/** Children that carry an extra stdio pipe, kept reachable for the life of the process on a Bun that closes them twice. */
const retained = new Set<ChildProcess>();
/** The processes of browsers launched and not yet claimed, by launch id. */
const launched = new Map<string, BrowserProcess>();

/** Whether the spawn options ask for a pipe at stdio index 3 or above. */
function hasExtraPipe(options: unknown): boolean {
  if (typeof options !== "object" || options === null || !("stdio" in options) || !Array.isArray(options.stdio)) return false;
  return options.stdio.slice(3).some((entry: unknown) => entry === "pipe");
}

/** Follows a browser's process: how it ended (its exit code or signal, and its last stderr lines), reported once. */
function follow(child: ChildProcess): BrowserProcess {
  const { promise, resolve } = Promise.withResolvers<string>();
  const lines: string[] = [];
  child.stderr?.on("data", (chunk: Buffer | string) => {
    for (const line of String(chunk).split("\n")) {
      const text = line.trim();
      if (text === "") continue;
      lines.push(text.slice(0, STDERR_LINE_CHARS));
      if (lines.length > STDERR_LINES) lines.shift();
    }
  });
  child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
    setTimeout(() => {
      const words = lines.length === 0 ? "" : `; its last stderr lines: ${lines.join(" | ")}`;
      resolve(`exited on its own (code ${code ?? "none"}, signal ${signal ?? "none"}${words})`);
    }, LAST_WORDS_MS);
  });
  child.once("error", (error: Error) => resolve(`could not run (${error.message})`));
  return { pid: child.pid, ended: promise };
}

/**
 * A spawn that keeps each child with an extra stdio pipe reachable when `retain` is set, and follows each child that carries
 * a launch switch. Everything else about the call is the real spawn's.
 */
export function guardedSpawn(real: Spawn, retain: boolean): Spawn {
  const spawn = (command: string, ...rest: unknown[]): ChildProcess => {
    const child: ChildProcess = Reflect.apply(real, childProcess, [command, ...rest]);
    const args = Array.isArray(rest[0]) ? rest[0].map(String) : [];
    const options: unknown = Array.isArray(rest[0]) ? rest[1] : rest[0];
    if (retain && hasExtraPipe(options)) retained.add(child);
    const prefix = `${LAUNCH_SWITCH}=`;
    const id = args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
    if (id !== undefined) launched.set(id, follow(child));
    return child;
  };
  return spawn as Spawn;
}

let installed = false;

/** Puts the guarded spawn in place of node:child_process's, once. Playwright reads `spawn` from that module when it launches. */
export function installBrowserProcessGuard(version: string = Bun.version): void {
  if (installed) return;
  installed = true;
  Object.defineProperty(childProcess, "spawn", {
    value: guardedSpawn(childProcess.spawn, bunClosesExtraPipesTwice(version)),
    configurable: true,
    writable: true,
  });
}

/** The process of the browser launched with this id, claimed once. Undefined when the launch was not seen. */
export function takeBrowserProcess(id: string): BrowserProcess | undefined {
  const found = launched.get(id);
  launched.delete(id);
  return found;
}
