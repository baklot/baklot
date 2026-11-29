import type { Page } from "playwright";
import { FRESH_WINDOW_MS } from "../server/session.ts";
import { readdir } from "node:fs/promises";
import type { BrowserSession } from "./browser.ts";
import { openBrowserSession } from "./browser.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../server/local-stack.ts";
import { seedLocalStarterProduction } from "./local-starter.ts";
import { createProviderLaneFakes, type ProviderLaneFakes } from "./lanes/l-prov.ts";
import { fakeSpeech, type FakeSpeech } from "../test/fake-speech.ts";

const PERSON = "reader@example.com";

/** One fresh, signed-in production shared by every lane in filename order. */
export interface LaneStack {
  readonly local: StudioLocalStack;
  readonly session: BrowserSession;
  readonly accountId: string;
  readonly productionId: string;
  readonly providers: ProviderLaneFakes;
  readonly speech: FakeSpeech;
}

export type StudioLaneResult = readonly string[] | { readonly partial: true; readonly lines: readonly string[] };

interface Lane {
  readonly name: string;
  run(stack: LaneStack): Promise<StudioLaneResult>;
}

/** An opt-in partial run is visible, but cannot be mistaken for a completed proof. */
export function laneMessages(name: string, result: StudioLaneResult): string[] {
  const partial = "partial" in result;
  const lines = partial ? result.lines : result;
  return [...lines.map((line) => `STUDIO LANE ${name}: ${line}`), `STUDIO LANE ${name} ${partial ? "PARTIAL (not proof)" : "OK"}`];
}

// study-hold is not proven: its acceptance expects one storyboard study, but a direct request runs every study its plan names within one sweep. Opt-in: --lane study-hold selects it.
const UNPROVEN_BY_DEFAULT: ReadonlySet<string> = new Set(["study-hold.ts"]);

// The heavy lanes: proven, but so slow (l-edit renders a cut and walks every editorial stage, about 20 minutes on a CI runner) that they run in a job of their own
// (pr.yml's verify-lane-edit, `--lane l-edit`) instead of serially behind the others. The default run skips them; `--lane <name>` runs one and `--all` runs every proven lane,
// heavy ones included, in filename order, for a person at a desk. This is the one place the list is kept: pr.yml, ci-gate.ts and the tests read it from here.
export const HEAVY_LANES: ReadonlySet<string> = new Set(["l-edit.ts"]);

/** Select by discovered lane filename; no selector runs every proven, light lane in filename order. */
export function selectLaneFiles(filenames: readonly string[], argv: readonly string[]): string[] {
  const files = filenames.filter((file) => file.endsWith(".ts")).sort();
  if (files.length === 0) throw new Error("no lane proofs found");
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  if (args.length === 0 || (args.length === 1 && args[0] === "--all")) {
    const heavy = args.length === 0;
    const defaults = files.filter((file) => !UNPROVEN_BY_DEFAULT.has(file) && !(heavy && HEAVY_LANES.has(file)));
    if (defaults.length === 0) throw new Error("no default lane proofs: name one with --lane <name>");
    return defaults;
  }
  if (args.length !== 2 || args[0] !== "--lane" || !/^[a-z0-9][a-z0-9_-]*$/.test(args[1] ?? "")) throw new Error("usage: lanes.ts [--lane <name> | --all]");
  const wanted = `${args[1]}.ts`;
  if (!files.includes(wanted)) throw new Error(`unknown lane: ${args[1]}`);
  return [wanted];
}

async function main(): Promise<void> {
  const directory = new URL("./lanes/", import.meta.url);
  const files = selectLaneFiles(await readdir(directory), process.argv.slice(2));
  const providers = await createProviderLaneFakes();
  // The lanes prove the studio's flows, not the recognizer: the real whisper model takes tens of seconds a clip on a CPU-only runner, and inspection-transcribe.test.ts keeps proving it.
  const speech = await fakeSpeech();
  const local = await startStudioLocalStack({ accounts: [PERSON], wireFakes: providers.wireFakes, providerIo: providers.io, pricing: providers.pricing, providerAffiliates: providers.affiliates, inspectionSpawn: speech.spawn });
  let session: BrowserSession | undefined;
  try {
    session = await openBrowserSession();
    const page = session.page;
    await signInOwner(local, page);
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
    providers.setAddress({ accountId, productionId });
    const stack: LaneStack = { local, session, accountId, productionId, providers, speech };
    // Lane modules are discovered at runtime so future lanes need no central registry.
    let signedInAt = Date.now();
    for (const file of files) {
      // A passkey is enrolled only on a fresh sign-in, which closes FRESH_WINDOW_MS after the code was redeemed. A run on a slow runner reaches
      // its later lanes past that: the shared owner signs in again before a lane once half the window has gone, so every lane starts inside it.
      if (Date.now() - signedInAt > FRESH_WINDOW_MS / 2) {
        const aged = Math.round((Date.now() - signedInAt) / 1000);
        await signInOwner(local, page);
        signedInAt = Date.now();
        console.log(`STUDIO LANE sign-in: the owner signed in again before ${file.slice(0, -3)}, ${aged}s after the last sign-in, so its fresh window is open for the lane`);
      }
      // The selected filename came from the discovered lane directory.
      const lane: Lane = await import(new URL(file, directory).href);
      if (typeof lane.name !== "string" || lane.name !== file.slice(0, -3) || typeof lane.run !== "function") throw new Error(`${file} does not export the matching lane name and run`);
      const result = await lane.run(stack);
      const external = session.nonLoopbackRequests();
      if (external.length !== 0 || local.vendor.refused() !== 0) throw new Error(`lane proof made non-loopback requests: ${external.join(", ")}`);
      for (const line of laneMessages(lane.name, result)) console.log(line);
    }
  } finally {
    await session?.close().catch(() => undefined);
    await local.close();
    await speech.dispose();
  }
}

/** Signs the owner in through the form with the code in the local mail capture, ending on the passkey page the sign-in lands on. */
async function signInOwner(local: StudioLocalStack, page: Page): Promise<void> {
  // A browser that holds a session is sent on from the sign-in page, so the owner leaves the old one by dropping its cookie, as a person signing out does.
  await page.context().clearCookies();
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
}

if (import.meta.main) main().catch((error: unknown) => {
  console.error(`STUDIO LANE FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
