import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { ArchiveResumeObserver, type ObservedWrite } from "../proof/archive-resume-observer.ts";
import { PROOF_ATTESTATION_PUBLIC_KEY, PROOF_IMAGE_DIGEST, PROOF_ROLLOUT_ID, simulatedWriterAttestation } from "../proof/archive-readiness-fixture.ts";
import { checkDeployedOrigin, connectRunAgent, DeployedHeld, DeployedRefused, fieldOf, parseDeployedArgs, PROOF_TOTAL_MICROS, readProofEnvironment, REQUEST_MS, runDeployedPath, ScreenMeasures, startSession, withRequestTimeout, type DeployedBase, type DeployedContext, type DeployedStep } from "../proof/deployed.ts";
import { revokeProofAgent } from "../proof/agent.ts";
import * as holdStep from "../proof/deployed/hold.ts";
import { createCommission } from "../proof/deployed/l-auth.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { LOCAL_SOURCE_REVISION, type StudioProofEnvironment } from "../server/config.ts";
import type { VendorFetch } from "../server/deps.ts";
import { startStudioLocalStack, STUDIO_LOCAL_DATABASE_IDENTITY, type StudioLocalStack } from "../server/local-stack.ts";
import { createProviderLaneFakes, type ProviderLaneFakes } from "../proof/lanes/l-prov.ts";
import { studioWorkRuntime } from "../server/runtime.ts";
import { listAgentGrants } from "../server/oauth.ts";
import { productionBudgetPath } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { hostedAccountKey, hostedProductionPath } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { readAgentWorkIndex, readAgentWorkOpen } from "../../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { STUDIO_WRITER_ATTESTATION_PATH } from "../../../packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";
import { studioArchivedPath } from "../../../packages/pipeline/src/hosted/studio/production-listing.ts";
import { readStudioResumeHold } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { clearStudioOpenWork, nudgeStudioWork, readStudioOpenWork } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";
import { testBundleDirectory } from "./bundle.ts";
import { loopbackRequest } from "./support.ts";

const TIMEOUT_MS = 300_000;

/** A test operator key pair (Ed25519): the private half goes to the runner's environment, the public half to the studio. */
const operator = generateKeyPairSync("ed25519");
const OPERATOR_PEM = operator.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const PROOF: StudioProofEnvironment = {
  accountEmail: "proof@example.test",
  operatorPublicKeyPem: operator.publicKey.export({ type: "spki", format: "pem" }) as string,
};
const ENV = { STUDIO_PROOF_OPERATOR_PRIVATE_KEY: OPERATOR_PEM, STUDIO_PROOF_OPENAI_KEY: "test-openai-key", STUDIO_PROOF_GEMINI_KEY: "test-gemini-key" };
const KEYS = readProofEnvironment(ENV);

/**
 * The proof client's fetch over node:http. The deterministic suite blocks the global fetch for every host, this process's own
 * loopback listener included, so the local studio is reached the way the other local-stack tests reach it.
 */
function loopbackFetch(port: number): VendorFetch {
  return async (input, init) => {
    const target = new URL(input instanceof Request ? input.url : input);
    const raw = init?.headers;
    const headers: Record<string, string> = {};
    if (raw instanceof Headers) raw.forEach((value, name) => {
      headers[name] = value;
    });
    else Object.assign(headers, raw);
    const reply = await loopbackRequest(port, {
      method: init?.method ?? "GET",
      path: `${target.pathname}${target.search}`,
      headers,
      body: typeof init?.body === "string" ? Buffer.from(init.body, "utf8") : undefined,
    });
    const responseHeaders = new Headers();
    for (const [name, value] of Object.entries(reply.headers)) if (typeof value === "string") responseHeaders.set(name, value);
    return new Response(reply.body, { status: reply.status, headers: responseHeaders });
  };
}

/** A request the step sends to the studio, as a test's interceptor sees it. */
interface Seen {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  /** The body, when the step sent one as text. */
  readonly body: string | undefined;
}

/**
 * Lets a test answer one of the step's own requests with something the studio would not say. The handler gets the request, the
 * real send for it, the store, and the real send for any other request; it returns the response to give, or undefined to pass
 * the request through untouched. A handler that sends the real request must return a response. Only the requests the step sends
 * itself pass here: what the page does, it does in the browser.
 */
type Interceptor = (seen: Seen, real: () => Promise<Response>, db: ArchiveResumeObserver, send: VendorFetch) => Promise<Response | undefined>;
type Wrap = (send: VendorFetch, db: ArchiveResumeObserver) => VendorFetch;
function intercepting(handler: Interceptor): Wrap {
  return (send, db) => async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const raw = init?.headers;
    const headers: Record<string, string> = {};
    if (raw instanceof Headers) raw.forEach((value, name) => {
      headers[name] = value;
    });
    else Object.assign(headers, raw);
    const answered = await handler({ method: init?.method ?? "GET", path: url.pathname, headers, body: typeof init?.body === "string" ? init.body : undefined }, () => send(input, init), db, send);
    return answered ?? send(input, init);
  };
}

/** The production an act's path names: /api/studio/productions/<id>/<act>. */
function productionIdOf(path: string): string {
  return decodeURIComponent(path.split("/")[4] ?? "");
}

/**
 * The provider fakes every local studio here is given, made once. A sweep pass settles provider work through the studio's provider
 * I/O, and a studio without it fails the pass at that step and reclaims nothing, so the reclaim proofs run on the lane's own fakes.
 */
let providerFakes: Promise<ProviderLaneFakes> | undefined;

/** A local studio over an observed in-memory store, configured as a deployment is for the hold, with the writers attested or not. */
async function startHoldStudio(attested: boolean): Promise<{ readonly stack: StudioLocalStack; readonly db: ArchiveResumeObserver }> {
  const db = new ArchiveResumeObserver();
  providerFakes ??= createProviderLaneFakes();
  const providers = await providerFakes;
  const stack = await startStudioLocalStack({
    db,
    proof: PROOF,
    holdAttestationPublicKey: PROOF_ATTESTATION_PUBLIC_KEY,
    imageDigest: PROOF_IMAGE_DIGEST,
    rolloutId: PROOF_ROLLOUT_ID,
    bundleDir: await testBundleDirectory(),
    wireFakes: providers.wireFakes,
    providerIo: providers.io,
    pricing: providers.pricing,
    providerAffiliates: providers.affiliates,
  });
  if (attested) {
    await db.transaction(async (tx) => {
      tx.set(STUDIO_WRITER_ATTESTATION_PATH, simulatedWriterAttestation(STUDIO_LOCAL_DATABASE_IDENTITY, LOCAL_SOURCE_REVISION));
    });
  }
  return { stack, db };
}

interface HoldStack {
  readonly stack: StudioLocalStack;
  readonly db: ArchiveResumeObserver;
  readonly ctx: DeployedContext;
  readonly accountId: string;
  /** Every production the session's browser placed through New production, in order. */
  readonly placed: string[];
  close(): Promise<void>;
}

const open: HoldStack[] = [];

/**
 * A local studio as a deployment is for the hold: it knows its store, commit, image, rollout and the operator's public key.
 * `attested` writes the one document that opens the hold, signed by the key the studio trusts, as the operator's attest does;
 * without it the studio answers Pause not_ready, as a deployment does until its writers are attested. Then the operator-issued
 * session and the browser the runner would hold. `wrap` puts a test's own fetch between the step and the studio.
 */
async function openHoldStack(options: { readonly attested: boolean; readonly wrap?: Wrap }): Promise<HoldStack> {
  const { stack, db } = await startHoldStudio(options.attested);
  const real = loopbackFetch(stack.port);
  const base: DeployedBase = {
    origin: checkDeployedOrigin(stack.origin),
    options: parseDeployedArgs(["--url", stack.origin]),
    keys: KEYS,
    send: withRequestTimeout(options.wrap === undefined ? real : options.wrap(real, db), REQUEST_MS),
    measures: new ScreenMeasures(),
    outside: [],
    sessions: [],
    savedKeys: new Map(),
    cookies: [],
    recent: [],
    mark: () => undefined,
    fail: () => undefined,
  };
  const session = await startSession(base);
  const placed: string[] = [];
  session.browser.page.on("response", (response) => {
    if (response.request().method() !== "POST" || new URL(response.url()).pathname !== "/api/studio/productions") return;
    void response.json().then((body: unknown) => {
      const id = typeof body === "object" && body !== null ? Reflect.get(body, "productionId") : undefined;
      if (typeof id === "string") placed.push(id);
    }, () => undefined);
  });
  const ctx: DeployedContext = {
    ...base,
    session,
    production: null,
    agentClient: null,
    reopen: async () => {
      ctx.session = await startSession(base);
      return ctx.session;
    },
  };
  const opened: HoldStack = {
    stack,
    db,
    ctx,
    accountId: session.account,
    placed,
    close: async () => {
      for (const browser of base.sessions) await browser.close().catch(() => undefined);
      await stack.close();
    },
  };
  open.push(opened);
  return opened;
}

afterEach(async () => {
  for (const stack of open.splice(0)) await stack.close();
});

interface RunnerRun {
  /** The lines the run printed that are the proof's: STUDIO PATH lines and GitHub annotations. */
  readonly printed: string[];
  /** What the runner threw, or null when it returned (OK or HELD). */
  readonly error: unknown;
  readonly db: ArchiveResumeObserver;
}

/** Runs the whole runner against a local studio, over the steps given (the files of deployed/ when none), and returns what it printed. */
async function runRunner(options: { readonly attested: boolean; readonly args?: readonly string[]; readonly steps?: readonly DeployedStep[]; readonly wrap?: Wrap; readonly env?: Record<string, string> }): Promise<RunnerRun> {
  const { stack, db } = await startHoldStudio(options.attested);
  const real = loopbackFetch(stack.port);
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  let error: unknown = null;
  try {
    await runDeployedPath(["--url", stack.origin, ...(options.args ?? [])], { ...ENV, ...(options.env ?? {}) }, options.wrap === undefined ? real : options.wrap(real, db), options.steps);
  } catch (thrown) {
    error = thrown;
  } finally {
    console.log = original;
    await stack.close();
  }
  return { printed: lines.filter((line) => line.startsWith("STUDIO PATH ") || line.startsWith("::warning")), error, db };
}

/** The document paths of the productions a run placed: the documents created at an account's productions path. */
function productionPathsCreated(db: ArchiveResumeObserver): string[] {
  return db.writesSince(0).filter((write) => write.kind === "create" && /^hostedAccounts\/[^/]+\/productions\/[^/]+$/.test(write.path)).map((write) => write.path);
}

/** The ids of the productions a run placed. */
function productionsCreated(db: ArchiveResumeObserver): string[] {
  return productionPathsCreated(db).map((path) => Buffer.from(path.slice(path.lastIndexOf("/") + 1), "base64url").toString("utf8"));
}

/** The documents of one production, as the store holds them. */
function documentsOf(db: ArchiveResumeObserver, accountId: string, productionId: string): string {
  const prefix = hostedProductionPath(accountId, productionId);
  const entries = JSON.parse(db.snapshot()) as [string, unknown][];
  return JSON.stringify(entries.filter(([path]) => path === prefix || path.startsWith(`${prefix}/`)));
}

/**
 * Where a committed write may land when the step runs: the proof account's own documents (the production it placed, and the
 * account's lists of productions, projects and agent work), the sweep's open-work index that Resume and New production write,
 * and the proof agent's own OAuth documents (its registration and the registration quota, its consent, grant and tokens), which
 * the agent that settles the fixture's work writes as l-prod's does. A key, a limit, a reservation, an operation or another
 * production is none of these.
 */
function strayWrites(writes: readonly ObservedWrite[], accountId: string, productionId: string): string[] {
  const account = `hostedAccounts/${hostedAccountKey(accountId)}/`;
  const production = hostedProductionPath(accountId, productionId);
  const accountLists = ["studioProductions/", "studioProjects/", "agentWorkOpen/"];
  const agentDocuments = /^(studioAgent[A-Za-z]*|studioAccountAgentGrants)\//;
  return writes.filter((write) => {
    if (write.path === "studioOpenWork/index" || write.path.startsWith("studioOpenWork/index/")) return false;
    if (agentDocuments.test(write.path)) return false;
    if (write.path === production || write.path.startsWith(`${production}/`)) return write.path.startsWith(`${production}/stationBudgets/`);
    return !(write.path.startsWith(account) && accountLists.some((list) => write.path.slice(account.length).startsWith(list)));
  }).map((write) => `${write.kind} ${write.path}`);
}

/** What a sweep sees of one production: its open agent work, the account's open index entries for it, and its discovery entry. */
async function workOf(db: ArchiveResumeObserver, accountId: string, productionId: string): Promise<{ readonly open: readonly unknown[]; readonly account: readonly unknown[]; readonly entries: readonly unknown[] }> {
  return {
    open: (await readAgentWorkIndex(db, { accountId, productionId })).open,
    account: (await readAgentWorkOpen(db, accountId)).items.filter((item) => item.productionId === productionId),
    entries: (await readStudioOpenWork(db)).filter((entry) => entry.accountId === accountId && entry.productionId === productionId),
  };
}

/** How many agent registrations the studio has counted against its quota: the issue times in its registration ledger (oauth.ts, SR1-SERVER-001). */
async function registrationsOf(db: ArchiveResumeObserver): Promise<number> {
  const ledger = await db.get<{ readonly issuedAt: readonly number[] }>("studioAgentRegistrationLedger/current");
  return ledger?.issuedAt.length ?? 0;
}

/** One pass of the sweep over one production, as the studio's own work runtime runs it. */
async function sweepOne(stack: StudioLocalStack, accountId: string, productionId: string): Promise<void> {
  const worker = studioWorkRuntime(stack.deps, studioRuntimeOf(stack.deps), { log: () => undefined });
  await nudgeStudioWork(worker, { accountId, productionId }, { budgetMs: 10_000 });
}

/** Takes the readiness receipt of one production out of the store, as a production that was never checked would lack it. */
async function dropReadinessReceipt(db: ArchiveResumeObserver, productionId: string): Promise<void> {
  const suffix = `/productions/${Buffer.from(productionId, "utf8").toString("base64url")}/changeSends/readiness`;
  const receipts = (JSON.parse(db.snapshot()) as [string, unknown][]).map(([path]) => path).filter((path) => path.endsWith(suffix));
  expect(receipts.length).toBe(1);
  await db.transaction(async (tx) => {
    for (const path of receipts) tx.delete(path);
  });
}

const DRAIN_LINE = /^hold drain: studio-agent-\S+ settled the fixture's Brief work as work_[0-9a-f]{64} with a candidate nobody accepts, no model and no spend; the studio then lists no open work on the production, so its discovery entry can be reclaimed; its grant is revoked and refused at \/mcp$/;
/** Work the studio does not charge for, as Review waiting work lists it: a piece of connected-agent work, which a test puts in a list the studio itself would leave empty. */
const INJECTED = { id: "agent:work_injected", kind: "agent", label: "Injected: work", availability: "ready", cost: "external" } as const;
const INJECTED_WORDS = "Injected: work (ready, Outside Studio: your connected agent's own costs)";

describe("the hold step on a local stack with the writers attested", () => {
  test("Pause, Resume, Archive, Restore and Resume pass on the proof account, touch only its own placed production, and start nothing", async () => {
    const { ctx, stack, db, accountId, placed } = await openHoldStack({ attested: true });
    // Another production on the same account, placed before the step runs: the step must leave it exactly as it is.
    const bystander = await createCommission(ctx.session.browser.page, stack.origin);
    const bystanderBefore = documentsOf(db, accountId, bystander);
    const mark = db.mark();

    const lines = await holdStep.run(ctx);
    for (const line of lines) console.log(`STUDIO PATH ${line}`);

    const productionId = /^hold create: (\S+) placed through New production for this proof: active, no budget, spent 0, reserved 0, Activity says "Nothing has run yet\."$/.exec(lines[0] ?? "")?.[1];
    expect(productionId).toBeDefined();
    expect(placed).toEqual([bystander, productionId ?? ""]);
    expect(lines[1]).toMatch(DRAIN_LINE);
    expect(lines.slice(2)).toEqual([
      "hold pause: Pause answered paused and the production reads paused; a second Pause answered paused and changed nothing, and the production reads paused under the same hold",
      "hold resume: Review waiting work listed nothing waiting; Resume from the page released the hold, the production reads active, the same Resume sent again changed nothing, and the production still reads active with nothing spent or run",
      "hold archive: Archive from the productions list answered archived; the row left the list, Archived productions lists it, and its own address answers archived",
      "hold restore: Restore from its archived page answered not archived; the production is back in the productions list, paused, with its hold kept",
      "hold restore: Restore started nothing: Review waiting work still lists nothing waiting, and the production reads paused with no budget, spent 0, reserved 0 and Activity says \"Nothing has run yet.\"",
      "hold resume: Review waiting work listed nothing waiting; Resume released the hold Restore kept, the same Resume sent again changed nothing, and the production still reads active with nothing spent or run",
      "hold: after Pause, Resume, Archive, Restore and Resume the production has no budget, spent 0, reserved 0 and 0 runs",
    ]);
    // The step leaves the runner's production alone for the steps after it.
    expect(ctx.production).toBeNull();

    const pid = productionId ?? "";
    const writes = db.writesSince(mark);
    // Every write is the proof account's own, on the production the step placed, or the sweep's index: nothing of another production.
    expect(strayWrites(writes, accountId, pid)).toEqual([]);
    expect(documentsOf(db, accountId, bystander)).toBe(bystanderBefore);
    // Five acts, each recorded once: Pause, Resume, Archive, Restore, Resume.
    const acts = writes.filter((write) => write.kind === "create" && write.path.includes("/archiveActs/")).map((write) => /\/archiveActs\/(?:\d+-)?([a-z]+)-/.exec(write.path)?.[1]);
    expect(acts.sort()).toEqual(["archive", "pause", "restore", "resume", "resume"]);
    // The hold ended released and the production listed, not archived; its budget is the zero one New production made.
    expect((await readStudioResumeHold(db, { accountId, productionId: pid }))?.state).toBe("released");
    expect(await db.get(studioArchivedPath(accountId))).toMatchObject({ productions: [] });
    expect(await db.get(productionBudgetPath(accountId, pid))).toMatchObject({ limitMicros: 0, spentMicros: 0, reservedMicros: 0 });
    const budgetWrites = writes.filter((write) => write.path === productionBudgetPath(accountId, pid));
    expect(budgetWrites.map((write) => write.kind)).toEqual(["create"]);
    // No request reached a provider, and the browser stayed on the studio.
    expect(stack.vendor.served()).toBe(0);
    expect(stack.vendor.text()).toBe(0);
    expect(ctx.session.browser.nonLoopbackRequests()).toEqual([]);
  }, TIMEOUT_MS);
});

describe("the hold step on a local stack with the writers not attested", () => {
  test("Pause answers not_ready, the lane is HELD and never a pass, and the refusal left the studio as it was", async () => {
    const { ctx, stack, db, accountId, placed } = await openHoldStack({ attested: false });
    const mark = db.mark();
    const error = await holdStep.run(ctx).then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(DeployedHeld);
    const message = error instanceof Error ? error.message : "";
    expect(message).toContain("hold not active: Pause answered http 409 not_ready");
    expect(message).toContain("are not proven on this revision");
    expect(message).toContain("studio-hold-readiness");
    // The one production the step placed is all it wrote: no hold, no act, nothing archived.
    expect(placed.length).toBe(1);
    const productionId = placed[0] ?? "";
    const writes = db.writesSince(mark);
    expect(strayWrites(writes, accountId, productionId)).toEqual([]);
    // The settled Brief work wrote its own continuation to the act journal (studioWork/acts); a hold, an act or an archive is none of that.
    expect(writes.filter((write) => write.path.includes("/archiveActs/") || write.path.includes("/studioWork/resumeHold") || write.path === studioArchivedPath(accountId))).toEqual([]);
    expect(await readStudioResumeHold(db, { accountId, productionId })).toBeNull();
    expect(stack.vendor.served()).toBe(0);
    expect(ctx.production).toBeNull();
  }, TIMEOUT_MS);

  test("the held answer says what not_ready can mean, since the studio gives it for more than an unattested deploy, and what to do", async () => {
    const { ctx, placed } = await openHoldStack({ attested: false });
    const error = await holdStep.run(ctx).then(() => null, (thrown: unknown) => thrown);
    const message = error instanceof Error ? error.message : "";
    expect(message).toContain(`hold not active: Pause answered http 409 not_ready on ${placed[0] ?? ""} and changed nothing`);
    expect(message).toContain("when the writers are not attested for this deploy (run studio-hold-readiness: dry run, write, attest)");
    expect(message).toContain("and also when the production has no readiness receipt or its work state cannot be read, and the answer does not say which");
    expect(message).toContain("Run this proof again with hold_attested (--require-hold) once the writers are attested, so that this answer fails the run");
  }, TIMEOUT_MS);
});

describe("the hold step when Pause is refused with the writers attested", () => {
  /** A Pause refused as not_ready on a studio whose writers are attested: the production's readiness receipt is gone when Pause reads it. */
  const receiptGone = (): Wrap => {
    let dropped = false;
    return intercepting(async ({ method, path }, real, db) => {
      if (dropped || method !== "POST" || !path.endsWith("/pause")) return undefined;
      dropped = true;
      await dropReadinessReceipt(db, productionIdOf(path));
      return real();
    });
  };

  test("the studio answers not_ready though it is attested, and the step reports HELD: the answer cannot tell the causes apart", async () => {
    const { ctx, placed } = await openHoldStack({ attested: true, wrap: receiptGone() });
    const error = await holdStep.run(ctx).then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(DeployedHeld);
    expect(error instanceof Error ? error.message : "").toContain(`Pause answered http 409 not_ready on ${placed[0] ?? ""}`);
  }, TIMEOUT_MS);

  test("run by default, that refusal ends the run HELD with exit 0 and an annotation, and the steps after it still run", async () => {
    const after: DeployedStep = { name: "after", run: async () => ["after: proved"] };
    const { printed, error } = await runRunner({ attested: true, wrap: receiptGone(), steps: [holdStep, after], env: { GITHUB_ACTIONS: "true" } });
    expect(error).toBeNull();
    expect(printed.some((line) => line.startsWith("STUDIO PATH hold: HELD, not proven: hold not active: Pause answered http 409 not_ready"))).toBe(true);
    expect(printed.some((line) => line.startsWith("::warning title=Studio proof::hold is held and not proven"))).toBe(true);
    expect(printed).toContain("STUDIO PATH after: proved");
    expect(printed.at(-1)).toBe("STUDIO PATH HELD: hold not proven on this revision; every other step passed");
  }, TIMEOUT_MS);

  test("run with --require-hold, the same refusal fails the run at once: the step after it never runs and nothing more is placed", async () => {
    let ran = false;
    const after: DeployedStep = { name: "after", run: async () => { ran = true; return ["after: proved"]; } };
    const { printed, error, db } = await runRunner({ attested: true, args: ["--require-hold"], wrap: receiptGone(), steps: [holdStep, after] });
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(DeployedHeld);
    expect(error).not.toBeInstanceOf(DeployedRefused);
    const message = error instanceof Error ? error.message : "";
    expect(message).toContain("step hold is held, and --require-hold says the hold is expected to be active on this deployment");
    expect(message).toContain("Pause answered http 409 not_ready");
    expect(ran).toBe(false);
    expect(printed.some((line) => line.startsWith("STUDIO PATH HELD:") || line === "STUDIO PATH OK" || line.includes("after: proved"))).toBe(false);
    expect(productionsCreated(db).length).toBe(1);
  }, TIMEOUT_MS);

  test("with --require-hold, a hold that is active passes, and the run ends OK", async () => {
    const { printed, error } = await runRunner({ attested: true, args: ["--require-hold"], steps: [holdStep] });
    expect(error).toBeNull();
    expect(printed.at(-1)).toBe("STUDIO PATH OK");
    expect(printed.some((line) => line.startsWith("STUDIO PATH hold create:"))).toBe(true);
  }, TIMEOUT_MS);

  test("with --require-hold, a hold that is dark fails the run too, and its fixture's queued work was settled first", async () => {
    const { error, db } = await runRunner({ attested: false, args: ["--require-hold"], steps: [holdStep] });
    expect(error instanceof Error ? error.message : "").toContain("step hold is held, and --require-hold says the hold is expected to be active");
    const paths = productionPathsCreated(db);
    expect(paths.length).toBe(1);
    expect((await db.get<{ open: unknown[] }>(`${paths[0]}/agentWorkIndex/current`))?.open).toEqual([]);
  }, TIMEOUT_MS);
});

describe("the hold step settles its fixture's Brief work, on the active path and on the held path", () => {
  test("active: the queued Brief work is settled by the proof agent, and a sweep reclaims the fixture's discovery entry while an unsettled production's stays", async () => {
    const { ctx, stack, db, accountId, placed } = await openHoldStack({ attested: true });
    const bystander = await createCommission(ctx.session.browser.page, stack.origin);
    expect((await workOf(db, accountId, bystander)).open.length).toBe(1);

    const lines = await holdStep.run(ctx);
    expect(lines[1]).toMatch(DRAIN_LINE);
    const fixture = placed.at(-1) ?? "";
    expect(fixture).not.toBe(bystander);

    // Nothing the sweep waits for is left on the fixture: no open work in its own index, none in the account's.
    const settled = await workOf(db, accountId, fixture);
    expect(settled.open).toEqual([]);
    expect(settled.account).toEqual([]);
    await sweepOne(stack, accountId, fixture);
    expect((await workOf(db, accountId, fixture)).entries).toEqual([]);
    // An unsettled production is the control: its queued work holds its entry through the same sweep, so the entry above was reclaimed for a reason.
    await sweepOne(stack, accountId, bystander);
    expect((await workOf(db, accountId, bystander)).entries.length).toBe(1);
    expect(await clearStudioOpenWork(db, { accountId, productionId: bystander })).toBe(false);
    expect(stack.vendor.served()).toBe(0);
  }, TIMEOUT_MS);

  test("held: the same fixture is settled before the lane is reported HELD, and its entry is reclaimable the same way", async () => {
    const { ctx, stack, db, accountId, placed } = await openHoldStack({ attested: false });
    const bystander = await createCommission(ctx.session.browser.page, stack.origin);
    const error = await holdStep.run(ctx).then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(DeployedHeld);
    expect(error instanceof Error ? error.message : "").toContain("Its queued Brief work was settled first");
    const fixture = placed.at(-1) ?? "";
    expect(fixture).not.toBe(bystander);

    const settled = await workOf(db, accountId, fixture);
    expect(settled.open).toEqual([]);
    expect(settled.account).toEqual([]);
    await sweepOne(stack, accountId, fixture);
    expect((await workOf(db, accountId, fixture)).entries).toEqual([]);
    await sweepOne(stack, accountId, bystander);
    expect((await workOf(db, accountId, bystander)).entries.length).toBe(1);
    expect(stack.vendor.served()).toBe(0);
  }, TIMEOUT_MS);

  test("a fixture the studio still lists open work on after the drain fails the step, and the agent's grant is revoked all the same", async () => {
    let lists = 0;
    const { ctx, db, accountId } = await openHoldStack({
      attested: true,
      wrap: intercepting(async ({ method, path, body }, real) => {
        if (method !== "POST" || path !== "/mcp" || body === undefined || !body.includes('"studio_work_list"')) return undefined;
        // The agent's own submit lists the work first; the step's read of the production's open work is the second list. The studio's
        // list there carries one more queued piece of work on the production the step asked about.
        if (++lists !== 2) return undefined;
        const productionId = String(fieldOf(fieldOf(fieldOf(JSON.parse(body), "params"), "arguments"), "productionId"));
        const reply = await real();
        const answer: unknown = await reply.json();
        const result = fieldOf(answer, "result");
        const content = fieldOf(result, "content");
        const listed: unknown = JSON.parse(String(fieldOf(Array.isArray(content) ? content[0] : null, "text")));
        const items = fieldOf(listed, "items");
        const queued = { productionId, stageId: "brief", kind: "make", workId: "work_still_queued", state: "queued" };
        const patched = Object.assign({}, listed, { items: [...(Array.isArray(items) ? items : []), queued] });
        const text = JSON.stringify(patched);
        return Response.json(Object.assign({}, answer, { result: Object.assign({}, result, { content: [{ type: "text", text }] }) }), { status: reply.status });
      }),
    });
    const error = await holdStep.run(ctx).then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(DeployedHeld);
    expect(error instanceof Error ? error.message : "").toContain("hold: the fixture still has open work after its Brief work was settled: brief make");
    const grants = await listAgentGrants({ db }, accountId);
    expect(grants.length).toBeGreaterThan(0);
    expect(grants.filter((grant) => grant.revokedAt === null)).toEqual([]);
  }, TIMEOUT_MS);

  test("the hold step registers one OAuth client for the run, leaves it on the context for the next step, and its own grant is revoked", async () => {
    const { ctx, db, accountId } = await openHoldStack({ attested: true });
    expect(ctx.agentClient).toBeNull();
    expect(await registrationsOf(db)).toBe(0);
    await holdStep.run(ctx);
    expect(await registrationsOf(db)).toBe(1);
    const grants = await listAgentGrants({ db }, accountId);
    expect(grants.map((grant) => grant.clientId)).toEqual([ctx.agentClient ?? ""]);
    expect(grants.filter((grant) => grant.revokedAt === null)).toEqual([]);
  }, TIMEOUT_MS);

  test("when the run's agent is already registered, the hold step registers no additional OAuth client: it reuses it with a grant of its own", async () => {
    const { ctx, db, accountId } = await openHoldStack({ attested: true });
    // What an earlier step does: connect the run's agent, then revoke its grant when its work is done.
    const earlier = await connectRunAgent(ctx);
    await revokeProofAgent(earlier);
    expect(await registrationsOf(db)).toBe(1);
    expect(ctx.agentClient).toBe(earlier.clientId);

    const lines = await holdStep.run(ctx);
    expect(lines[1]).toContain(`hold drain: ${earlier.clientId} settled the fixture's Brief work`);
    expect(await registrationsOf(db)).toBe(1);
    const grants = await listAgentGrants({ db }, accountId);
    expect(grants.length).toBe(2);
    expect([...new Set(grants.map((grant) => grant.clientId))]).toEqual([earlier.clientId]);
    expect(grants.filter((grant) => grant.revokedAt === null)).toEqual([]);
  }, TIMEOUT_MS);

  test("openWorkOf lists the queued and running work the studio names on the production, and nothing for another production", () => {
    const item = (productionId: string, stageId: string, kind: string) => ({ productionId, stageId, kind, workId: `work_${stageId}`, state: "queued" });
    expect(holdStep.openWorkOf({ items: [] }, "p1")).toEqual([]);
    expect(holdStep.openWorkOf({ items: [item("p2", "brief", "make")] }, "p1")).toEqual([]);
    expect(holdStep.openWorkOf({ items: [item("p1", "brief", "make"), item("p2", "audience", "make"), item("p1", "audience", "read")] }, "p1")).toEqual(["brief make", "audience read"]);
    expect(() => holdStep.openWorkOf({}, "p1")).toThrow("carries no items");
    expect(() => holdStep.openWorkOf(null, "p1")).toThrow("carries no items");
  });
});

describe("the hold step reads the production back after every replay", () => {
  test("a Resume sent again that answers changed false but leaves the production paused fails the step at once", async () => {
    const { ctx } = await openHoldStack({
      attested: true,
      wrap: intercepting(async ({ method, path, headers }, real, _db, send) => {
        if (method !== "POST" || !path.endsWith("/resume")) return undefined;
        // Only the step's own replay passes here. The genuine answer is changed false; behind it the studio pauses the production again.
        const genuine = await real();
        const paused = await send(new URL(path.replace(/\/resume$/, "/pause"), "http://localhost"), { method: "POST", headers, body: "{}" });
        expect(paused.status).toBe(200);
        return genuine;
      }),
    });
    const error = await holdStep.run(ctx).then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof Error ? error.message : "").toContain("hold: after the same Resume sent again (Resume after Pause): the production reads paused, not active");
  }, TIMEOUT_MS);

  test("a Resume sent again after which the production has spent anything fails the step", async () => {
    let replayed = false;
    const { ctx } = await openHoldStack({
      attested: true,
      wrap: intercepting(async ({ method, path }, real) => {
        if (method === "POST" && path.endsWith("/resume")) {
          replayed = true;
          return undefined;
        }
        if (!replayed || method !== "GET" || !/^\/api\/studio\/productions\/[^/]+$/.test(path)) return undefined;
        replayed = false;
        const body = (await (await real()).json()) as { spend: Record<string, unknown> };
        return Response.json({ ...body, spend: { ...body.spend, spentMicros: 5 } });
      }),
    });
    const error = await holdStep.run(ctx).then(() => null, (thrown: unknown) => thrown);
    expect(error instanceof Error ? error.message : "").toContain("hold: after the same Resume sent again (Resume after Pause): the production started work: it has spent 5 micro-USD");
  }, TIMEOUT_MS);

  test("a second Pause after which the production does not read paused fails the step", async () => {
    let pauses = 0;
    let afterSecond = false;
    const { ctx } = await openHoldStack({
      attested: true,
      wrap: intercepting(async ({ method, path }, real) => {
        if (method === "POST" && path.endsWith("/pause")) {
          if (++pauses === 2) afterSecond = true;
          return undefined;
        }
        if (!afterSecond || method !== "GET" || !/^\/api\/studio\/productions\/[^/]+$/.test(path)) return undefined;
        afterSecond = false;
        return Response.json({ ...((await (await real()).json()) as Record<string, unknown>), paused: false });
      }),
    });
    const error = await holdStep.run(ctx).then(() => null, (thrown: unknown) => thrown);
    expect(error instanceof Error ? error.message : "").toContain("hold: after the second Pause: the production reads active, not paused");
  }, TIMEOUT_MS);

  test("a second Pause that answers changed false but moves the production's hold fails the step", async () => {
    let reads = 0;
    const { ctx } = await openHoldStack({
      attested: true,
      wrap: intercepting(async ({ method, path }, real) => {
        if (method !== "GET" || !path.endsWith("/resume") || ++reads !== 2) return undefined;
        // The second read of Review waiting work is the one after the second Pause: the studio names another hold there.
        return Response.json({ ...((await (await real()).json()) as Record<string, unknown>), holdId: "11111111-2222-4333-8444-555555555555" });
      }),
    });
    const error = await holdStep.run(ctx).then(() => null, (thrown: unknown) => thrown);
    expect(error instanceof Error ? error.message : "").toContain("hold: the second Pause moved the hold: it was ");
  }, TIMEOUT_MS);
});

describe("the hold step refuses and fails where it must", () => {
  const refusals: readonly (readonly [string, (body: Record<string, unknown>) => Record<string, unknown>])[] = [
    ["no operator-proof marker", (body) => ({ ...body, proofAccount: false })],
    ["another account than the session was issued for", (body) => ({ ...body, accountId: "acct_SOMEOTHERACCOUNTNOTTHESESSION" })],
  ];
  for (const [name, change] of refusals) {
    test(`a session with ${name} is refused before anything is written`, async () => {
      let changed = false;
      const { ctx, db } = await openHoldStack({
        attested: true,
        wrap: intercepting(async ({ path }, real) => {
          if (!changed || path !== "/auth/session") return undefined;
          return Response.json(change((await (await real()).json()) as Record<string, unknown>));
        }),
      });
      changed = true;
      const mark = db.mark();
      await expect(holdStep.run(ctx)).rejects.toBeInstanceOf(DeployedRefused);
      expect(db.writesSince(mark)).toEqual([]);
    }, TIMEOUT_MS);
  }

  test("a not_ready from a later act is a failure, not a held lane: a hold that answered Pause and refuses Archive is a defect", async () => {
    const { ctx } = await openHoldStack({ attested: true });
    await ctx.session.browser.page.route("**/archive", (route) => route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({ error: "not_ready", message: "Archive is unavailable until this production's existing work has been checked." }),
    }));
    const error = await holdStep.run(ctx).then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(DeployedHeld);
    expect(error instanceof Error ? error.message : "").toContain("hold: Archive answered http 409");
  }, TIMEOUT_MS);

  test("a Pause refused as not_ready that nevertheless paused the production is a failure, not a held lane", async () => {
    let pauses = 0;
    const { ctx } = await openHoldStack({
      attested: true,
      wrap: intercepting(async ({ method, path }, real) => {
        if (method !== "POST" || !path.endsWith("/pause") || pauses++ > 0) return undefined;
        await real();
        return Response.json({ error: "not_ready", message: "Pause is unavailable right now." }, { status: 409 });
      }),
    });
    const error = await holdStep.run(ctx).then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(DeployedHeld);
    expect(error instanceof Error ? error.message : "").toContain("after the refused Pause: the production reads paused, not active");
  }, TIMEOUT_MS);

  test("work an act started fails the step: a production whose Activity lists a run after Restore is not idle", async () => {
    let restored = false;
    const { ctx } = await openHoldStack({
      attested: true,
      wrap: intercepting(async ({ method, path }, real) => {
        if (!restored || method !== "GET" || !path.endsWith("/activity")) return undefined;
        const body = (await (await real()).json()) as Record<string, unknown>;
        return Response.json({ ...body, runs: [{ what: "A still", who: "A model", when: "26 Nov", cost: "$0.01" }], empty: null });
      }),
    });
    ctx.session.browser.page.on("response", (response) => {
      if (response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/restore") && response.status() === 200) restored = true;
    });
    const error = await holdStep.run(ctx).then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof Error ? error.message : "").toContain("after Restore: the production started work: its Activity lists 1 run");
  }, TIMEOUT_MS);

  test("Resume is not pressed over work the studio charges for", async () => {
    let reads = 0;
    const { ctx, db, accountId, placed } = await openHoldStack({
      attested: true,
      wrap: intercepting(async ({ method, path }, real) => {
        if (method !== "GET" || !path.endsWith("/resume") || reads++ > 0) return undefined;
        const body = (await (await real()).json()) as { items: unknown[] };
        return Response.json({ ...body, items: [...body.items, { id: "agent:work_paid", kind: "agent", label: "Shots: work", availability: "ready", cost: "priced_at_start" }] });
      }),
    });
    const mark = db.mark();
    const error = await holdStep.run(ctx).then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof Error ? error.message : "").toContain("Resume would release work the studio charges for, Shots: work (priced_at_start), so it was not pressed");
    // Nothing was released: the hold is still held and no Resume act was written.
    expect((await readStudioResumeHold(db, { accountId, productionId: placed[0] ?? "" }))?.state).toBe("held");
    expect(db.writesSince(mark).some((write) => write.path.includes("/archiveActs/resume-"))).toBe(false);
  }, TIMEOUT_MS);

  test("work that Restore started or changed fails the step: what the hold kept must be listed exactly as it was before Archive", async () => {
    let restored = false;
    const { ctx } = await openHoldStack({
      attested: true,
      wrap: intercepting(async ({ method, path }, real) => {
        if (!restored || method !== "GET" || !path.endsWith("/resume")) return undefined;
        const body = (await (await real()).json()) as Record<string, unknown>;
        return Response.json({ ...body, items: [INJECTED] });
      }),
    });
    ctx.session.browser.page.on("response", (response) => {
      if (response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/restore") && response.status() === 200) restored = true;
    });
    const error = await holdStep.run(ctx).then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof Error ? error.message : "").toContain(`hold: Restore changed the waiting work: it was nothing waiting, and is now ${INJECTED_WORDS}`);
  }, TIMEOUT_MS);

  /** Puts one piece of work in the list Review waiting work shows the browser, as the studio's own list would carry it. */
  const pageLists = (item: Record<string, unknown>) => async (ctx: DeployedContext): Promise<void> => {
    await ctx.session.browser.page.route(/\/api\/studio\/productions\/[^/]+\/resume$/, async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      return route.fulfill({ response, json: { ...((await response.json()) as Record<string, unknown>), items: [item] } });
    });
  };
  /** The same piece of work in the list the step reads from the studio. */
  const studioLists = (): Wrap => intercepting(async ({ method, path }, real) => (method === "GET" && path.endsWith("/resume")
    ? Response.json({ ...((await (await real()).json()) as Record<string, unknown>), items: [INJECTED] }) : undefined));

  test("when the studio lists work that costs it nothing, the page lists that work at that cost, and Resume is pressed over it", async () => {
    const { ctx } = await openHoldStack({ attested: true, wrap: studioLists() });
    await pageLists(INJECTED)(ctx);
    const lines = await holdStep.run(ctx);
    expect(lines).toContain(`hold resume: Review waiting work listed ${INJECTED_WORDS}; Resume from the page released the hold, the production reads active, the same Resume sent again changed nothing, and the production still reads active with nothing spent or run`);
  }, TIMEOUT_MS);

  test("the page must show the cost the studio gives each piece of work", async () => {
    const { ctx } = await openHoldStack({ attested: true, wrap: studioLists() });
    await pageLists({ ...INJECTED, cost: "no_studio_charge" })(ctx);
    const error = await holdStep.run(ctx).then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof Error ? error.message : "").toContain("the page lists");
  }, TIMEOUT_MS);

  test("the page must say nothing is waiting when the studio lists nothing", async () => {
    const { ctx } = await openHoldStack({ attested: true });
    await pageLists(INJECTED)(ctx);
    const error = await holdStep.run(ctx).then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof Error ? error.message : "").toContain("the page does not say nothing is waiting");
  }, TIMEOUT_MS);

  test("a second Pause that changes something, and a second Resume that changes something, fail the step", async () => {
    let pauses = 0;
    const second = await openHoldStack({
      attested: true,
      wrap: intercepting(async ({ method, path }, real) => {
        if (method !== "POST" || !path.endsWith("/pause") || ++pauses !== 2) return undefined;
        return Response.json({ ...((await (await real()).json()) as Record<string, unknown>), changed: true });
      }),
    });
    const pauseError = await holdStep.run(second.ctx).then(() => null, (thrown: unknown) => thrown);
    expect(pauseError instanceof Error ? pauseError.message : "").toContain("hold: a second Pause answered");

    const replayed = await openHoldStack({
      attested: true,
      wrap: intercepting(async ({ method, path }, real) => {
        if (method !== "POST" || !path.endsWith("/resume")) return undefined;
        return Response.json({ ...((await (await real()).json()) as Record<string, unknown>), changed: true });
      }),
    });
    const resumeError = await holdStep.run(replayed.ctx).then(() => null, (thrown: unknown) => thrown);
    expect(resumeError instanceof Error ? resumeError.message : "").toContain("hold: Resume after Pause: a second Resume answered");
  }, TIMEOUT_MS);

  test("the lists must agree: Archived productions names the archived production and not the restored one, and the productions list shows the restored one once", async () => {
    let calls = 0;
    let ids: readonly string[] = [];
    const missing = await openHoldStack({
      attested: true,
      wrap: intercepting(async ({ method, path }) => (method === "GET" && path === "/api/studio/archived" ? Response.json({ items: [] }) : undefined)),
    });
    expect((await holdStep.run(missing.ctx).then(() => null, (thrown: unknown) => thrown) as Error).message).toContain("hold: Archived productions does not list the archived production");

    const stale = await openHoldStack({
      attested: true,
      wrap: intercepting(async ({ method, path }, real) => {
        if (method !== "GET" || path !== "/api/studio/archived" || ++calls < 2) return undefined;
        const body = (await (await real()).json()) as Record<string, unknown>;
        return Response.json({ ...body, items: [{ productionId: ids.at(-1) }] });
      }),
    });
    ids = stale.placed;
    expect((await holdStep.run(stale.ctx).then(() => null, (thrown: unknown) => thrown) as Error).message).toContain("hold: Archived productions still lists the restored production");

    const gone = await openHoldStack({
      attested: true,
      wrap: intercepting(async ({ method, path }, real) => {
        if (method !== "GET" || path !== "/api/studio/home") return undefined;
        return Response.json({ ...((await (await real()).json()) as Record<string, unknown>), items: [] });
      }),
    });
    expect((await holdStep.run(gone.ctx).then(() => null, (thrown: unknown) => thrown) as Error).message).toContain("hold: the productions list does not show the restored production once");
  }, TIMEOUT_MS);

  test("the productions list the page draws after Archive must no longer show the production", async () => {
    const { ctx } = await openHoldStack({ attested: true });
    let first: unknown;
    // The list the browser reads again after the archive is the stale one it read before.
    await ctx.session.browser.page.route(/\/api\/studio\/home/, async (route) => {
      if (first === undefined) {
        const response = await route.fetch();
        first = await response.json();
        return route.fulfill({ response, json: first });
      }
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(first) });
    });
    const error = await holdStep.run(ctx).then(() => null, (thrown: unknown) => thrown);
    expect(error instanceof Error ? error.message : "").toContain("hold: the productions list still shows the archived production");
  }, TIMEOUT_MS);
});

describe("the checks the hold step stands on, each shown to be able to fail", () => {
  const idle = { standing: "active", spentMicros: 0, reservedMicros: 0, budgetMicros: null, runs: 0, activity: "Nothing has run yet." } as const;

  test("startedWork names whatever makes a production not the idle one: a budget, spend, a reservation, a run, or any other Activity words", () => {
    expect(holdStep.startedWork(idle)).toBeNull();
    expect(holdStep.startedWork({ ...idle, standing: "archived" })).toBeNull();
    expect(holdStep.startedWork({ ...idle, budgetMicros: 0 })).toBe("it has a budget of 0 micro-USD");
    expect(holdStep.startedWork({ ...idle, budgetMicros: 200_000 })).toBe("it has a budget of 200000 micro-USD");
    expect(holdStep.startedWork({ ...idle, spentMicros: 7 })).toBe("it has spent 7 micro-USD");
    expect(holdStep.startedWork({ ...idle, reservedMicros: 9 })).toBe("it has 9 micro-USD reserved");
    expect(holdStep.startedWork({ ...idle, runs: 1 })).toBe("its Activity lists 1 run");
    expect(holdStep.startedWork({ ...idle, runs: 3 })).toBe("its Activity lists 3 runs");
    expect(holdStep.startedWork({ ...idle, activity: null })).toContain("its Activity says null");
    expect(holdStep.startedWork({ ...idle, activity: "Earlier work is counted in the total and is not listed here yet." })).toContain("its Activity says");
  });

  test("paidWork names the first piece of waiting work that is not free of studio charge", () => {
    const work = (id: string, cost: string) => ({ id, label: `Work ${id}`, availability: "ready", cost });
    expect(holdStep.paidWork([])).toBeNull();
    expect(holdStep.paidWork([work("a", "external"), work("b", "no_studio_charge")])).toBeNull();
    expect(holdStep.paidWork([work("a", "external"), work("b", "priced_at_start"), work("c", "priced_at_start")])?.id).toBe("b");
    // A cost the step does not know is not free: it is never released on a guess.
    expect(holdStep.paidWork([work("a", "something_new")])?.id).toBe("a");
  });

  test("isNotReady is the studio's 409 not_ready and nothing else", () => {
    expect(holdStep.isNotReady({ status: 409, body: { error: "not_ready", message: "x" } })).toBe(true);
    expect(holdStep.isNotReady({ status: 409, body: { error: "busy" } })).toBe(false);
    expect(holdStep.isNotReady({ status: 404, body: { error: "not_ready" } })).toBe(false);
    expect(holdStep.isNotReady({ status: 200, body: { paused: true } })).toBe(false);
    expect(holdStep.isNotReady({ status: 409, body: null })).toBe(false);
  });

  test("the write classifier flags a key, a limit, a reservation, an operation, another production and another account", () => {
    const account = "acct_PROOFACCOUNTPROOFACCOUNT";
    const mine = hostedProductionPath(account, "studio-mine");
    const other = hostedProductionPath(account, "studio-other");
    const root = `hostedAccounts/${hostedAccountKey(account)}`;
    const write = (path: string): ObservedWrite => ({ kind: "set", path });
    const allowed = [`${mine}/accounting/budget`, `${mine}/archiveActs/1-pause-x`, `${root}/studioProductions/archived`, `${root}/studioProjects/index`, `${root}/agentWorkOpen/current`, "studioOpenWork/index", "studioOpenWork/index/entries/abc"];
    expect(strayWrites(allowed.map(write), account, "studio-mine")).toEqual([]);
    const stray = [`${other}/studioWork/resumeHold`, `${mine}/stationBudgets/pages`, `${root}/reservations/abc`, `${root}/operations/abc`, `${root}/providerKeys/b3BlbmFp`, `${root}/accounting/budget`, "providerCredentials/abc", `hostedAccounts/${hostedAccountKey("acct_ANOTHERACCOUNTANOTHERACC")}/studioProductions/index`];
    expect(strayWrites(stray.map(write), account, "studio-mine")).toEqual(stray.map((path) => `set ${path}`));
  });
});

describe("the runner and a held step", () => {
  const proved = (name: string): DeployedStep => ({ name, run: async () => [`${name}: proved`] });
  const held: DeployedStep = { name: "dark", run: async () => { throw new DeployedHeld("the dark feature is not active"); } };

  test("a held step is printed HELD, the other steps still run, and the run ends HELD where it would end OK", async () => {
    const { printed, error } = await runRunner({ attested: true, steps: [proved("first"), held, proved("last")] });
    expect(error).toBeNull();
    const lines = printed.filter((line) => !line.startsWith("STUDIO PATH revision:") && !line.startsWith("STUDIO PATH screens:") && !line.startsWith("STUDIO PATH total:"));
    expect(lines).toEqual([
      "STUDIO PATH first: proved",
      "STUDIO PATH dark: HELD, not proven: the dark feature is not active",
      "STUDIO PATH last: proved",
      expect.stringMatching(/^STUDIO PATH network: 0 browser requests outside /),
      "STUDIO PATH HELD: dark not proven on this revision; every other step passed",
    ] as string[]);
    expect(printed).not.toContain("STUDIO PATH OK");
  }, TIMEOUT_MS);

  test("on GitHub Actions a held step is also an annotation, so a green run is never read as its proof", async () => {
    const { printed } = await runRunner({ attested: true, steps: [held], env: { GITHUB_ACTIONS: "true" } });
    expect(printed).toContain("::warning title=Studio proof::dark is held and not proven on this revision: the dark feature is not active");
    const quiet = await runRunner({ attested: true, steps: [held] });
    expect(quiet.printed.some((line) => line.startsWith("::warning"))).toBe(false);
  }, TIMEOUT_MS);

  test("a failing step still fails the run, after a held one, and prints neither OK nor HELD", async () => {
    const failing: DeployedStep = { name: "broken", run: async () => { throw new Error("the studio answered http 500"); } };
    const { printed, error } = await runRunner({ attested: true, steps: [held, failing, proved("never")] });
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof Error ? error.message : "").toBe("the studio answered http 500");
    expect(printed).toContain("STUDIO PATH dark: HELD, not proven: the dark feature is not active");
    expect(printed.some((line) => line === "STUDIO PATH OK" || line.startsWith("STUDIO PATH HELD:") || line.includes("never: proved"))).toBe(false);
  }, TIMEOUT_MS);

  test("a run in which nothing is held still ends OK", async () => {
    const { printed, error } = await runRunner({ attested: true, steps: [proved("first"), proved("last")] });
    expect(error).toBeNull();
    expect(printed.at(-1)).toBe("STUDIO PATH OK");
    expect(printed.some((line) => line.startsWith("STUDIO PATH HELD:"))).toBe(false);
  }, TIMEOUT_MS);

  test("--require-hold fails a run at its first held step, whatever step holds, and the steps after it do not run", async () => {
    let ran = false;
    const after: DeployedStep = { name: "after", run: async () => { ran = true; return []; } };
    const { error } = await runRunner({ attested: true, args: ["--require-hold"], steps: [proved("first"), held, after] });
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof Error ? error.message : "").toBe("step dark is held, and --require-hold says the hold is expected to be active on this deployment: the dark feature is not active");
    expect(ran).toBe(false);
  }, TIMEOUT_MS);
});

describe("the spend preflight comes before the first lane", () => {
  /** The proof account's providers read, as an account that has spent all but `leftMicros` of A1's total would answer it. */
  const spentExceptFor = (leftMicros: number): Wrap => intercepting(async ({ method, path }, real) => {
    if (method !== "GET" || path !== "/api/studio/account/providers") return undefined;
    const body = (await (await real()).json()) as { spend: Record<string, unknown> };
    return Response.json({ ...body, spend: { ...body.spend, spentMicros: PROOF_TOTAL_MICROS - leftMicros, reservedMicros: 0 } });
  });

  test("an account with no room for the run's allocation is refused before the hold step places anything: no commission is placed", async () => {
    const { printed, error, db } = await runRunner({ attested: true, wrap: spentExceptFor(100_000) });
    expect(error).toBeInstanceOf(DeployedRefused);
    expect(error instanceof Error ? error.message : "").toContain("less than this run's production budget of 200000");
    expect(productionsCreated(db)).toEqual([]);
    expect(printed.some((line) => line.startsWith("STUDIO PATH hold"))).toBe(false);
    expect(printed.map((line) => line.split(":")[0])).toEqual(["STUDIO PATH revision"]);
  }, TIMEOUT_MS);

  test("an account with room for it passes the preflight, whose line is printed before the first lane's", async () => {
    const { printed, error, db } = await runRunner({ attested: true, steps: [holdStep], wrap: spentExceptFor(200_000) });
    expect(error).toBeNull();
    const total = printed.findIndex((line) => line.startsWith("STUDIO PATH total: "));
    const first = printed.findIndex((line) => line.startsWith("STUDIO PATH hold create:"));
    expect(total).toBeGreaterThanOrEqual(0);
    expect(first).toBeGreaterThan(total);
    expect(printed[total]).toBe("STUDIO PATH total: 99800000 of 100000000 micro-USD spent or reserved before this run, 200000 left; this run allocates 200000");
    expect(productionsCreated(db).length).toBe(1);
  }, TIMEOUT_MS);
});
