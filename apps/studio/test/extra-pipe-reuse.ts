/**
 * Run by browser-process.test.ts as a process of its own, so that no other module of that test has touched node:child_process.
 *
 *   bun extra-pipe-reuse.ts <guard|control> <rounds> <wait ms> [first]
 *
 * Each round spawns a child A with the stdio layout Playwright gives Chromium (pipes at fd 3 and 4), waits for it to close,
 * then spawns a child B that reads one byte from fd 3 and says so if that read ends the stream. B is given A's descriptor
 * numbers. A is dropped and the collector is run hard for the wait. B's pipe is closed by nothing of B's, so a B that sees
 * end of file was hit by a stale close of A's descriptors (oven-sh/bun#47561). `guard` spawns through the guard of
 * browser-process.ts, `control` through the real spawn. The last line printed is a JSON object: {guarded, rounds, spurious}.
 */
import { spawn as realSpawn, type ChildProcess } from "node:child_process";
import { guardedSpawn } from "../proof/browser-process.ts";

const [mode = "guard", roundsText = "4", waitText = "600", stop = ""] = process.argv.slice(2);
const guarded = mode === "guard";
const rounds = Number(roundsText);
const waitMs = Number(waitText);
const spawn = guarded ? guardedSpawn(realSpawn, true) : realSpawn;
const perl = Bun.which("perl");
if (perl === null) throw new Error("perl is needed to read fd 3");

function launch(command: string, args: string[]): ChildProcess {
  return spawn(command, args, { stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"], detached: true });
}

function closed(child: ChildProcess): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  child.once("close", () => resolve());
  return promise;
}

/** B reads one byte from fd 3. It prints EOF on stderr if the read ends the stream, and otherwise waits to be killed. */
const READER = ["-e", 'open(F, "<&=3") or die; my $n = sysread(F, my $b, 1); print STDERR "EOF\\n" if !$n; sleep 30;'];

let spurious = 0;
let ran = 0;
for (let round = 0; round < rounds; round += 1) {
  ran += 1;
  let a: ChildProcess | undefined = launch("sh", ["-c", "sleep 0.05"]);
  await closed(a);
  const b = launch(perl, READER);
  let sawEof = false;
  b.stderr?.on("data", (chunk: Buffer) => {
    if (String(chunk).includes("EOF")) sawEof = true;
  });
  a = undefined;
  const until = Date.now() + waitMs;
  while (Date.now() < until && !sawEof) {
    Bun.gc(true);
    await Bun.sleep(20);
  }
  b.kill("SIGKILL");
  await closed(b);
  if (sawEof) spurious += 1;
  if (sawEof && stop === "first") break;
}
console.log(JSON.stringify({ guarded, rounds: ran, spurious }));
process.exit(0);
