import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { openBrowserSession } from "../proof/browser.ts";
import { bunClosesExtraPipesTwice, FIRST_FIXED_BUN, guardedSpawn, LAUNCH_SWITCH, takeBrowserProcess } from "../proof/browser-process.ts";
import { spawn as realSpawn } from "node:child_process";

const FIXTURE = fileURLToPath(new URL("./extra-pipe-reuse.ts", import.meta.url));

interface Outcome {
  readonly guarded: boolean;
  readonly rounds: number;
  readonly spurious: number;
}

/** Runs the fd-reuse scenario as a process of its own and reads the JSON line it ends with. */
async function runScenario(mode: "guard" | "control", rounds: number, waitMs: number, stop = ""): Promise<Outcome> {
  const proc = Bun.spawn([process.execPath, "run", FIXTURE, mode, String(rounds), String(waitMs), stop], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  const last = stdout.trim().split("\n").at(-1) ?? "";
  if (code !== 0) throw new Error(`the scenario exited ${code}: ${stderr.slice(0, 500)}`);
  return JSON.parse(last) as Outcome;
}

describe("browser process guard: a browser launched after another keeps its DevTools pipe", () => {
  test("Bun before FIRST_FIXED_BUN is the one that closes a child's extra stdio pipes twice", () => {
    expect(FIRST_FIXED_BUN).toBe("1.4.4");
    for (const affected of ["1.3.0", "1.3.12", "1.3.14", "1.4.0", "1.4.3", "1.4.3-canary.1", "not a version", ""]) {
      expect({ version: affected, affected: bunClosesExtraPipesTwice(affected) }).toEqual({ version: affected, affected: true });
    }
    for (const fixed of ["1.4.4", "1.4.5", "1.5.0", "2.0.0", "1.4.4-canary.7", "1.10.0"]) {
      expect({ version: fixed, affected: bunClosesExtraPipesTwice(fixed) }).toEqual({ version: fixed, affected: false });
    }
  });

  test("with the guard, the next child's pipe is not closed when an earlier child is collected", async () => {
    const outcome = await runScenario("guard", 4, 600);
    expect(outcome).toEqual({ guarded: true, rounds: 4, spurious: 0 });
  }, 60_000);

  // The control: the same scenario through the real spawn. On a Bun that has the double close it must show it, or the test
  // above proves nothing. On a Bun that has the fix there is nothing to show, and the control does not run.
  test.skipIf(!bunClosesExtraPipesTwice(Bun.version))("control: without the guard, this Bun closes the next child's pipe", async () => {
    const outcome = await runScenario("control", 12, 1_000, "first");
    expect(outcome.guarded).toBe(false);
    expect(outcome.spurious).toBeGreaterThan(0);
  }, 60_000);

  test("a launch is followed: how its process ended and its last stderr lines", async () => {
    const id = crypto.randomUUID();
    const spawn = guardedSpawn(realSpawn, false);
    const child = spawn("sh", ["-c", "echo first >&2; echo last words >&2; exit 3", "sh", `${LAUNCH_SWITCH}=${id}`], { stdio: ["ignore", "pipe", "pipe"] });
    const followed = takeBrowserProcess(id);
    expect(followed?.pid).toBe(child.pid);
    expect(await followed?.ended).toBe("exited on its own (code 3, signal none; its last stderr lines: first | last words)");
    expect(takeBrowserProcess(id)).toBeUndefined();
  });

  test("a child that carries no launch switch is not followed", () => {
    const spawn = guardedSpawn(realSpawn, false);
    const child = spawn("sh", ["-c", "exit 0"], { stdio: ["ignore", "pipe", "pipe"] });
    expect(takeBrowserProcess("never launched")).toBeUndefined();
    child.kill();
  });
});

describe("browser session: a browser that goes away on its own is lost at once, and one closed on purpose is not", () => {
  test("a killed browser resolves `lost` with how it ended, and its session still closes", async () => {
    const session = await openBrowserSession();
    try {
      expect(session.lostReason()).toBeUndefined();
      const pid = session.processId;
      if (pid === undefined) throw new Error("the browser's process was not followed");
      process.kill(pid, "SIGKILL");
      // The test's own timeout bounds the wait: a browser that is killed and never reported is the failure.
      const why = await session.lost;
      expect(why).toContain("exited on its own (code none, signal SIGKILL");
      expect(session.lostReason()).toBe(why);
    } finally {
      await session.close().catch(() => undefined);
    }
  }, 60_000);

  // Real timer, on purpose: the claim is that nothing is reported after a close, and the only way to see an absence is to wait
  // past the moment the process exit and the disconnect would have arrived. A fake clock would test the fake.
  test("a browser the proof closes is not reported as lost", async () => {
    const session = await openBrowserSession();
    await session.close();
    const outcome = await Promise.race([session.lost.then(() => "lost"), Bun.sleep(500).then(() => "quiet")]);
    expect(outcome).toBe("quiet");
    expect(session.lostReason()).toBeUndefined();
  }, 60_000);
});
