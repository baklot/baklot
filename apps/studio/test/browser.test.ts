import { describe, expect, test } from "bun:test";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";
import { startStudioLocalStack } from "../server/local-stack.ts";
import { testBundleDirectory } from "./bundle.ts";

const BROWSER_TIMEOUT_MS = 60_000;
const BUNDLE = testBundleDirectory();

async function withSession<T>(options: Parameters<typeof openBrowserSession>[0], body: (session: BrowserSession) => Promise<T>): Promise<T> {
  const session = await openBrowserSession(options);
  try {
    return await body(session);
  } finally {
    await session.close();
  }
}

describe("studio browser runner", () => {
  test("the browser runner launches chrome-headless-shell with a throwaway profile", async () => {
    await withSession({}, async (session) => {
      expect(session.version.startsWith("HeadlessChrome/")).toBe(true);
      const processes = Bun.spawnSync(["ps", "-axo", "command="]).stdout.toString();
      const shellWithProfile = processes.split("\n").some((line) => line.includes("chrome-headless-shell") && line.includes("--user-data-dir="));
      expect(shellWithProfile).toBe(true);
    });
  }, BROWSER_TIMEOUT_MS);

  test("adds a virtual authenticator with user verification", async () => {
    await withSession({}, async (session) => {
      expect(session.authenticator.authenticatorId.length).toBeGreaterThan(0);
      expect(session.authenticator.options).toMatchObject({
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
      });
      const credentials = (await session.cdp.send("WebAuthn.getCredentials", { authenticatorId: session.authenticator.authenticatorId })) as { credentials: unknown[] };
      expect(credentials.credentials).toEqual([]);
    });
  }, BROWSER_TIMEOUT_MS);

  test("loads a loopback test page served by the local stack, and counts zero non-loopback requests", async () => {
    const stack = await startStudioLocalStack({ bundleDir: await BUNDLE });
    try {
      await withSession({}, async (session) => {
        const response = await session.page.goto(`${stack.origin}/probe`, { waitUntil: "load" });
        expect(response?.status()).toBe(200);
        expect(await session.page.title()).toBe("Studio local stack");
        expect(session.nonLoopbackRequests()).toEqual([]);
      });
    } finally {
      await stack.close();
    }
  }, BROWSER_TIMEOUT_MS);

  test("the network counter sees a non-loopback request that the page makes", async () => {
    await withSession({}, async (session) => {
      const external = "http://203.0.113.7";
      await session.context.route(`${external}/**`, (route) => route.fulfill({ status: 200, contentType: "image/png", body: Buffer.alloc(0) }));
      await session.page.setContent(`<!doctype html><img src="${external}/pixel.png" alt="">`, { waitUntil: "load" });
      expect(session.nonLoopbackRequests()).toContain(external);
    });
  }, BROWSER_TIMEOUT_MS);
});
