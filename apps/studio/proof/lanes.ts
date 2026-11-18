import { readdir } from "node:fs/promises";
import type { BrowserSession } from "./browser.ts";
import { openBrowserSession } from "./browser.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../server/local-stack.ts";
import { seedLocalStarterProduction } from "./local-starter.ts";

const PERSON = "reader@example.com";

/** One fresh, signed-in production shared by every lane in filename order. */
export interface LaneStack {
  readonly local: StudioLocalStack;
  readonly session: BrowserSession;
  readonly accountId: string;
  readonly productionId: string;
}

interface Lane {
  readonly name: string;
  run(stack: LaneStack): Promise<readonly string[]>;
}

async function main(): Promise<void> {
  const local = await startStudioLocalStack({ accounts: [PERSON] });
  let session: BrowserSession | undefined;
  try {
    session = await openBrowserSession();
    const page = session.page;
    await page.goto(`${local.origin}/signin`, { waitUntil: "load" });
    await page.waitForSelector('main[data-screen="signin"][data-ready="true"]');
    await page.fill("#email", PERSON);
    await page.click('form[data-action="send-code"] button[type="submit"]');
    await page.waitForSelector('form[data-action="sign-in"]:not([hidden])');
    const message = local.resend.messages().filter((entry) => entry.to === PERSON).at(-1);
    const code = message === undefined ? undefined : /\b(\d{8})\b/.exec(message.text)?.[1];
    if (code === undefined) throw new Error("the local sign-in message has no code");
    await page.fill("#code", code);
    await page.click('form[data-action="sign-in"] button[type="submit"]');
    await page.waitForURL(/\/account\/passkey(?:\?.*)?$/);
    const accountId = await page.evaluate(async () => {
      const response = await fetch("/auth/session");
      if (!response.ok) throw new Error(`session: http ${response.status}`);
      const body = await response.json() as { accountId?: unknown };
      if (typeof body.accountId !== "string") throw new Error("session has no account id");
      return body.accountId;
    });
    // The lanes read the starter episode's records, so the shared production is the starter, seeded into this stack's store.
    const productionId = await seedLocalStarterProduction(local, accountId, "Battery storage card");
    await page.goto(`${local.origin}/studio/${encodeURIComponent(productionId)}/brief`, { waitUntil: "load" });
    await page.waitForSelector('main[data-screen="brief"][data-ready="true"]');
    const stack: LaneStack = { local, session, accountId, productionId };
    const directory = new URL("./lanes/", import.meta.url);
    const files = (await readdir(directory)).filter((file) => file.endsWith(".ts")).sort();
    if (files.length === 0) throw new Error("no lane proofs found");
    for (const file of files) {
      // Lane modules are discovered at runtime so future lanes need no central registry.
      const lane: Lane = await import(new URL(file, directory).href);
      if (typeof lane.name !== "string" || lane.name === "" || typeof lane.run !== "function") throw new Error(`${file} does not export a lane name and run`);
      const lines = await lane.run(stack);
      const external = session.nonLoopbackRequests();
      if (external.length !== 0 || local.vendor.refused() !== 0) throw new Error(`lane proof made non-loopback requests: ${external.join(", ")}`);
      for (const line of lines) console.log(`STUDIO LANE ${lane.name}: ${line}`);
      console.log(`STUDIO LANE ${lane.name} OK`);
    }
  } finally {
    await session?.close().catch(() => undefined);
    await local.close();
  }
}

if (import.meta.main) main().catch((error: unknown) => {
  console.error(`STUDIO LANE FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
