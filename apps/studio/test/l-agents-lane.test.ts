import { describe, expect, test } from "bun:test";
import { EgressRefused } from "../server/deps.ts";
import { PROOF_AGENT_REDIRECT_URI } from "../proof/agent.ts";
import { openBrowserSession } from "../proof/browser.ts";
import { consentInBrowser } from "../proof/consent.ts";
import { run, STEPS, type Lane, type LaneStep } from "../proof/lanes/l-agents.ts";
import type { StudioLaneResult } from "../proof/lanes.ts";
import { createProviderLaneFakes } from "../proof/lanes/l-prov.ts";
import { testBundleDirectory } from "./bundle.ts";
import { withBrowser } from "./browser-fixture.ts";

const LANE_TIMEOUT_MS = 120_000;
/** An address outside loopback (TEST-NET-3). The browser's route answers it, so nothing leaves the machine. */
const OUTSIDE = "http://203.0.113.7";
/** The shared stack's identity, the only part of it the lane reads. The lane drives a stack of its own, so the test opens no other. */
const SHARED = { accountId: "acct_shared", productionId: "prod_shared" };

/** The lane's own browser asks for an image at an address outside loopback, the request browser.test.ts counts on a session. */
const reachOutside: LaneStep = async (lane: Lane) => {
  await lane.session.context.route(`${OUTSIDE}/**`, (route) => route.fulfill({ status: 200, contentType: "image/png", body: Buffer.alloc(0) }));
  await lane.page.setContent(`<!doctype html><img src="${OUTSIDE}/pixel.png" alt="">`, { waitUntil: "load" });
};

/** The lane's own server is asked for a vendor host no wire fake serves. Its guard refuses the request before any network and counts it. */
const reachVendor: LaneStep = async (lane: Lane) => {
  await lane.local.deps.vendorFetch("https://vendor.test.invalid/send").then(
    () => {
      throw new Error("the guard served a host no wire fake serves");
    },
    (error: unknown) => {
      if (!(error instanceof EgressRefused)) throw error;
    },
  );
};

/** The lane on a stack of its own, running the given steps in place of its own. */
async function runLane(steps: readonly LaneStep[]): Promise<StudioLaneResult> {
  return run({ ...SHARED, providers: await createProviderLaneFakes() }, { steps, bundleDir: await testBundleDirectory() });
}

// lanes.ts checks the shared stack's browser and server after run() returns. These steps act on the stack the lane opened for itself.
describe("the l-agents lane checks the browser and the server it drives itself", () => {
  test("a lane whose own browser and server stay on loopback passes", async () => {
    expect(await runLane([])).toEqual(["0 non-loopback requests"]);
  }, LANE_TIMEOUT_MS);

  test("a request outside loopback from the lane's own browser fails the lane", async () => {
    await expect(runLane([reachOutside])).rejects.toThrow(`lane proof made non-loopback requests: ${OUTSIDE}; refused vendor requests 0`);
  }, LANE_TIMEOUT_MS);

  test("a vendor request that the lane's own server refuses fails the lane", async () => {
    await expect(runLane([reachVendor])).rejects.toThrow("lane proof made non-loopback requests: ; refused vendor requests 1");
  }, LANE_TIMEOUT_MS);
});

/** The lane's mark step, with the interpreter setting and the CI variables the test names for its duration. */
async function runMarkStep(env: Readonly<Record<string, string | undefined>>): Promise<StudioLaneResult> {
  const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(env)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  try { return await runLane([STEPS[STEPS.length - 1]!]); }
  finally { for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
}

// An interpreter that exits 1 stands for one without OpenCV: the declared setting is the interpreter the step looks for it in.
const NO_OPENCV = "/usr/bin/false";
describe("the l-agents lane when mark placement cannot run", () => {
  test("outside CI it returns the PARTIAL result, not a plain pass, and says the guarantee was not measured", async () => {
    const result = await runMarkStep({ PYTHON_PATH: NO_OPENCV, CI: undefined, GITHUB_ACTIONS: undefined });
    expect(Array.isArray(result)).toBe(false);
    if (Array.isArray(result)) throw new Error("the lane returned a plain pass");
    const partial = result as { readonly partial: true; readonly lines: readonly string[] };
    expect(partial.partial).toBe(true);
    expect(partial.lines.join("\n")).toContain("the mark-exact guarantee was not measured");
  }, LANE_TIMEOUT_MS);

  test("under CI it fails the lane", async () => {
    await expect(runMarkStep({ PYTHON_PATH: NO_OPENCV, CI: "true" })).rejects.toThrow("the render worker cannot find opencv");
  }, LANE_TIMEOUT_MS);
});

/** What a lane that drives a stack of its own must put back, as the process shows it. */
interface ProcessState {
  readonly env: readonly string[];
  readonly listeners: Readonly<Record<string, number>>;
  readonly listening: readonly string[];
  readonly children: readonly string[];
}

function outputLines(command: readonly string[]): string[] {
  return Bun.spawnSync([...command]).stdout.toString().split("\n").filter((line) => line !== "");
}

/** The environment, the listeners on process events, the TCP sockets this process listens on, and the processes it started. */
function processState(): ProcessState {
  const pid = String(process.pid);
  return {
    env: Object.entries(process.env).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, value]) => `${key}=${value}`),
    listeners: Object.fromEntries(process.eventNames().map((name) => [String(name), process.listenerCount(name)])),
    listening: outputLines(["lsof", "-nP", "-a", "-p", pid, "-iTCP", "-sTCP:LISTEN", "-Fn"]).filter((line) => line.startsWith("n")).sort(),
    children: outputLines(["ps", "-axo", "pid=,ppid=,command="]).map((line) => line.trim().split(/\s+/)).filter((fields) => fields[1] === pid).map((fields) => fields.slice(2).join(" ").slice(0, 100)).sort(),
  };
}

/** What the lane left in the process that was not there before it. Names the thing, so a failure says what leaked. */
function leftovers(before: ProcessState, after: ProcessState): string[] {
  return [
    ...after.env.filter((entry) => !before.env.includes(entry)).map((entry) => `environment variable ${entry.split("=")[0]} was set`),
    ...before.env.filter((entry) => !after.env.includes(entry)).map((entry) => `environment variable ${entry.split("=")[0]} was removed`),
    ...Object.entries(after.listeners).filter(([name, count]) => count > (before.listeners[name] ?? 0)).map(([name]) => `a listener on the process's ${name} event`),
    ...after.listening.filter((socket) => !before.listening.includes(socket)).map((socket) => `a socket listening on ${socket.slice(1)}`),
    ...after.children.filter((child) => !before.children.includes(child)).map((child) => `a child process: ${child}`),
  ];
}

// The lane opens a server and a browser of its own beside the shared stack's, and runs after the lanes that share one process. What it
// leaves in that process, a port still listening, a browser still running, a changed variable, is what the lanes after it inherit.
describe("the l-agents lane leaves the process as it found it", () => {
  test("after its own stack closes, no environment variable, process listener, listening socket or child process of the lane remains", async () => {
    const before = processState();
    await runLane([]);
    expect(leftovers(before, processState())).toEqual([]);
  }, LANE_TIMEOUT_MS);

  test("a lane that fails leaves nothing either", async () => {
    const before = processState();
    await expect(runLane([reachVendor])).rejects.toThrow("refused vendor requests 1");
    expect(leftovers(before, processState())).toEqual([]);
  }, LANE_TIMEOUT_MS);
});

const BROWSER_TIMEOUT_MS = 60_000;
const CALLBACK_URL = `${PROOF_AGENT_REDIRECT_URI}?code=fixture-code&state=fixture-state`;
/**
 * A consent page that behaves as the studio's does (web/screens/consent.ts): Allow posts the decision, and the browser goes to the
 * agent's callback only when that answers. The click has returned before the navigation begins.
 */
const CONSENT_PAGE = `<!doctype html>
<main data-screen="consent" data-ready="true"><section data-consent><button type="button" data-action="allow">Allow</button></section></main>
<script>
document.querySelector('[data-action="allow"]').addEventListener("click", () => {
  fetch("/decide", { method: "POST" }).then((reply) => reply.json()).then((reply) => window.location.assign(reply.redirect));
});
</script>`;

/** `count` turns of the event loop: what a promise chain started by an event does, it does within them. */
async function eventLoopTurns(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}

// The assistant step takes the shared consent step (proof/consent.ts). With the callback's request held, the step must not return, and
// the navigation after it must not be interrupted, until the browser has arrived. consent-browser.test.ts holds it for the helper's options.
describe("the connect-an-assistant step's consent flow", () => {
  test("returns only once the browser has arrived on the agent's callback, so the step's next navigation is not interrupted by it", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname === "/consent") return new Response(CONSENT_PAGE, { headers: { "content-type": "text/html" } });
        if (pathname === "/decide") return Response.json({ redirect: CALLBACK_URL });
        if (pathname === "/next") return new Response('<!doctype html><main data-ready="true">next</main>', { headers: { "content-type": "text/html" } });
        return new Response("not found", { status: 404 });
      },
    });
    const origin = `http://127.0.0.1:${server.port}`;
    const release = Promise.withResolvers<void>();
    await withBrowser(() => server.stop(true), () => openBrowserSession(), async (session) => {
      try {
        const { page } = session;
        // The callback's request is held until the test lets it go, so the browser cannot arrive on it before then. This route is
        // registered inside the authorize request, which the flow makes after it has registered its own route for the callback: it
        // runs first, and hands the request on to the flow's route when it is let go.
        await page.route(`${origin}/consent`, async (route) => {
          await page.route((url) => url.href.startsWith(PROOF_AGENT_REDIRECT_URI), async (callback) => {
            await release.promise;
            await callback.fallback();
          });
          await route.fallback();
        });
        // Registered before the flow's own wait, so it hears the request first.
        const seen = page.waitForRequest((request) => request.url().startsWith(PROOF_AGENT_REDIRECT_URI));
        void seen.catch(() => undefined);
        const flow = consentInBrowser(page)(`${origin}/consent`);
        let returned = false;
        void flow.then(() => { returned = true; }, () => { returned = true; });
        // The flow's own failure ends this wait with its reason.
        await Promise.race([seen, flow]);
        // Every chance to return early: a flow that goes on the sight of the callback's request returns within the turns of the event
        // loop that follow it. Nothing here waits on the clock, and the page cannot be asked anything while its navigation is held.
        await eventLoopTurns(20);
        expect(returned).toBe(false);
        release.resolve();
        expect(await flow).toBe(CALLBACK_URL);
        expect(page.url()).toBe(CALLBACK_URL);
        const next = await page.goto(`${origin}/next`, { waitUntil: "load" });
        expect(next?.status()).toBe(200);
      } finally {
        // The held request is let go before the session closes.
        release.resolve();
      }
    });
  }, BROWSER_TIMEOUT_MS);
});
