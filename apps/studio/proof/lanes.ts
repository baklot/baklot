import type { Page } from "playwright";
import { FRESH_WINDOW_MS, sessionCookieName } from "../server/session.ts";
import { readdir } from "node:fs/promises";
import type { BrowserSession } from "./browser.ts";
import { openBrowserSession } from "./browser.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../server/local-stack.ts";
import { seedLocalStarterProduction } from "./local-starter.ts";
import { requireLoopbackOnly } from "./loopback.ts";
import { noteCodeRequested, useSignInMail, waitForCodeWindow } from "./fresh-sign-in.ts";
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

// The heavy lanes: proven, but so slow (l-edit renders a cut and walks every editorial stage, about 20 minutes on a CI runner; l-agents about 22) that each runs in a job of
// its own (pr.yml's verify-lane-<name without the l- prefix>, `--lane <name>`) beside the others instead of serially behind them. The default run skips them; `--lane <name>`
// runs one and `--all` runs every proven lane, heavy ones included, in filename order, for a person at a desk. This is the one place the list is kept: a test derives the jobs
// pr.yml and scripts/ci-gate.ts must carry from it, and fails when they differ.
export const HEAVY_LANES: ReadonlySet<string> = new Set(["l-agents.ts", "l-edit.ts"]);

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

/** GitHub Actions sets CI and GITHUB_ACTIONS to "true" on every runner. */
export function inCi(env: Readonly<Record<string, string | undefined>>): boolean {
  return env["CI"] === "true" || env["GITHUB_ACTIONS"] === "true";
}

/** Switches that let a lane run without something it needs and report a partial result. They are for a person at a desk, never for CI, where a partial run must not read as proof. */
export const LANE_OVERRIDES: readonly string[] = ["STUDIO_LANE_ALLOW_NO_DRAWTEXT"];

/** In CI, a set override fails the run before any lane starts: a workflow that set one would otherwise produce partial runs that pass. */
export function refuseOverridesInCi(env: Readonly<Record<string, string | undefined>>): void {
  if (!inCi(env)) return;
  const set = LANE_OVERRIDES.filter((name) => (env[name] ?? "") !== "");
  if (set.length > 0) throw new Error(`${set.join(", ")} must not be set in CI: it lets a lane run partially, and a partial run is not proof`);
}

/** In CI, a lane that returned a partial result fails the run, whatever set it up. Outside CI the partial run still prints PARTIAL (not proof) and exits 0, for a person. */
export function requireCompleteInCi(name: string, result: StudioLaneResult, env: Readonly<Record<string, string | undefined>>): void {
  if (inCi(env) && "partial" in result) throw new Error(`lane ${name} returned a partial result in CI: a partial run is not proof`);
}

async function main(): Promise<void> {
  refuseOverridesInCi(process.env);
  const directory = new URL("./lanes/", import.meta.url);
  // --list prints the lanes the rest of the arguments select, one name a line, and starts nothing: pr.yml checks that each of them printed its OK line.
  const args = process.argv.slice(2);
  const listing = args.includes("--list");
  const files = selectLaneFiles(await readdir(directory), args.filter((argument) => argument !== "--list"));
  if (listing) {
    for (const file of files) console.log(file.slice(0, -3));
    return;
  }
  const providers = await createProviderLaneFakes();
  // The lanes prove the studio's flows, not the recognizer: the real whisper model takes tens of seconds a clip on a CPU-only runner, and inspection-transcribe.test.ts keeps proving it.
  const speech = await fakeSpeech();
  const local = await startStudioLocalStack({ accounts: [PERSON], wireFakes: providers.wireFakes, providerIo: providers.io, pricing: providers.pricing, providerAffiliates: providers.affiliates, inspectionSpawn: speech.spawn });
  // A step that hands out access (an invitation, an agent's connection) signs the owner in again when the lane's sign-in is no longer fresh.
  useSignInMail(local);
  let session: BrowserSession | undefined;
  try {
    session = await openBrowserSession();
    let page = session.page;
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
      const ownerCookie = (await page.context().cookies(local.origin)).filter((cookie) => cookie.name === sessionCookieName(local.deps.config));
      if (ownerCookie.length !== 1) throw new Error("the shared owner session cookie is missing");
      const stack: LaneStack = { local, session, accountId, productionId, providers, speech };
      try {
        // The selected filename came from the discovered lane directory.
        const lane: Lane = await import(new URL(file, directory).href);
        if (typeof lane.name !== "string" || lane.name !== file.slice(0, -3) || typeof lane.run !== "function") throw new Error(`${file} does not export the matching lane name and run`);
        const result = await lane.run(stack);
        requireLoopbackOnly(stack);
        for (const line of laneMessages(lane.name, result)) console.log(line);
        requireCompleteInCi(lane.name, result, process.env);
      } finally {
        providers.setAddress({ accountId, productionId });
        await providers.setSyntheticAudio(false);
        await session.close();
        session = undefined;
        await local.restartListener();
      }
      session = await openBrowserSession();
      page = session.page;
      await page.context().addCookies(ownerCookie);
      await page.goto(`${local.origin}/account/passkey`, { waitUntil: "load" });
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
  await waitForCodeWindow(PERSON);
  await page.context().clearCookies();
  await page.goto(`${local.origin}/signin`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="signin"][data-ready="true"]');
  await page.fill("#email", PERSON);
  await page.click('form[data-action="send-code"] button[type="submit"]');
  noteCodeRequested(PERSON);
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
