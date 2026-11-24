import { describe, expect, test } from "bun:test";
import { REQUEST_MS, STALL_MS, watchStep, withRequestTimeout } from "../proof/deployed.ts";
import type { VendorFetch } from "../server/deps.ts";

// The stall watch is timer code, so these tests use real timers on purpose: fake timers would test the fake. The margins are
// five times the sleeps, so a loaded machine does not turn a passing watch into a flaky one.
describe("deployed runner: a stalled step fails by name, and a request that does not answer fails by path", () => {
  test("a step that marks no progress fails with its name and the last action it marked", async () => {
    const watch = watchStep("l-test", 20);
    watch.mark("limits: save click");
    const hung = new Promise<never>(() => undefined);
    await expect(Promise.race([hung, watch.stalled])).rejects.toThrow("step l-test stalled: no progress for 20 ms after limits: save click");
    watch.stop();
  });

  test("a failure the run sees at once fails the step by name with what went wrong and the last action, and ends the stall timer", async () => {
    const watch = watchStep("l-test", 60_000);
    watch.mark("brief: accept click");
    watch.fail("the browser exited on its own (code 0, signal none)");
    const hung = new Promise<never>(() => undefined);
    await expect(Promise.race([hung, watch.stalled])).rejects.toThrow(
      "step l-test failed: the browser exited on its own (code 0, signal none), after brief: accept click",
    );
    watch.mark("a later action");
    watch.stop();
  });

  test("marks keep a step alive: a step that marks inside its stall time is not stalled, even past that time in total", async () => {
    const watch = watchStep("l-test", 300);
    const finished = (async () => {
      for (let i = 0; i < 5; i += 1) {
        await Bun.sleep(60);
        watch.mark(`action ${i}`);
      }
      return ["done"] as const;
    })();
    await expect(Promise.race([finished, watch.stalled])).resolves.toEqual(["done"]);
    watch.stop();
  });

  test("a request that does not answer its headers fails by path within its budget", async () => {
    const never: VendorFetch = () => new Promise<Response>(() => undefined);
    const send = withRequestTimeout(never, 20);
    await expect(send(new URL("http://127.0.0.1:1/api/studio/account/providers"), {})).rejects.toThrow(
      "request to /api/studio/account/providers did not answer within 20 ms",
    );
  });

  test("an answer in time passes through unchanged", async () => {
    const send = withRequestTimeout(async () => new Response("ok", { status: 200 }), 1_000);
    expect((await send("http://127.0.0.1:1/health", {})).status).toBe(200);
  });

  test("the budgets are under a minute, so a hang is named well inside the workflow's time", () => {
    expect(STALL_MS).toBeLessThan(60_000);
    expect(REQUEST_MS).toBeLessThan(60_000);
  });
});
