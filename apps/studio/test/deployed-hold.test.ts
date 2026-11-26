import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { ArchiveResumeObserver, type ObservedWrite } from "../proof/archive-resume-observer.ts";
import { PROOF_ATTESTATION_PUBLIC_KEY, PROOF_IMAGE_DIGEST, PROOF_ROLLOUT_ID, simulatedWriterAttestation } from "../proof/archive-readiness-fixture.ts";
import { checkDeployedOrigin, DeployedHeld, DeployedRefused, parseDeployedArgs, readProofEnvironment, REQUEST_MS, runDeployedPath, ScreenMeasures, startSession, withRequestTimeout, type DeployedBase, type DeployedContext, type DeployedStep } from "../proof/deployed.ts";
import * as holdStep from "../proof/deployed/hold.ts";
import { createCommission } from "../proof/deployed/l-auth.ts";
import { LOCAL_SOURCE_REVISION, type StudioProofEnvironment } from "../server/config.ts";
import type { VendorFetch } from "../server/deps.ts";
import { startStudioLocalStack, STUDIO_LOCAL_DATABASE_IDENTITY, type StudioLocalStack } from "../server/local-stack.ts";
import { productionBudgetPath } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { hostedAccountKey, hostedProductionPath } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { STUDIO_WRITER_ATTESTATION_PATH } from "../../../packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";
import { studioArchivedPath } from "../../../packages/pipeline/src/hosted/studio/production-listing.ts";
import { readStudioResumeHold } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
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

/**
 * Lets a test answer one of the step's own requests with something the studio would not say. The handler gets the request and
 * the real send; it returns the response to give, or undefined to pass the request through untouched. A handler that sends the
 * real request must return a response.
 */
type Interceptor = (request: { readonly method: string; readonly path: string }, real: () => Promise<Response>) => Promise<Response | undefined>;
function intercepting(handler: Interceptor): (send: VendorFetch) => VendorFetch {
  return (send) => async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const answered = await handler({ method: init?.method ?? "GET", path: url.pathname }, () => send(input, init));
    return answered ?? send(input, init);
  };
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
 * A local studio over an observed in-memory store, configured as a deployment is for the hold: it knows its store, commit,
 * image, rollout and the operator's public key. `attested` writes the one document that opens the hold, signed by the key
 * the studio trusts, as the operator's attest does; without it the studio answers Pause not_ready, as a deployment does
 * until its writers are attested. Then the operator-issued session and the browser the runner would hold. `wrap` puts a
 * test's own fetch between the step and the studio.
 */
async function openHoldStack(options: { readonly attested: boolean; readonly wrap?: (send: VendorFetch) => VendorFetch }): Promise<HoldStack> {
  const db = new ArchiveResumeObserver();
  const stack = await startStudioLocalStack({
    db,
    proof: PROOF,
    holdAttestationPublicKey: PROOF_ATTESTATION_PUBLIC_KEY,
    imageDigest: PROOF_IMAGE_DIGEST,
    rolloutId: PROOF_ROLLOUT_ID,
    bundleDir: await testBundleDirectory(),
  });
  if (options.attested) {
    await db.transaction(async (tx) => {
      tx.set(STUDIO_WRITER_ATTESTATION_PATH, simulatedWriterAttestation(STUDIO_LOCAL_DATABASE_IDENTITY, LOCAL_SOURCE_REVISION));
    });
  }
  const real = loopbackFetch(stack.port);
  const base: DeployedBase = {
    origin: checkDeployedOrigin(stack.origin),
    options: parseDeployedArgs(["--url", stack.origin]),
    keys: KEYS,
    send: withRequestTimeout(options.wrap === undefined ? real : options.wrap(real), REQUEST_MS),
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

/** The documents of one production, as the store holds them. */
function documentsOf(db: ArchiveResumeObserver, accountId: string, productionId: string): string {
  const prefix = hostedProductionPath(accountId, productionId);
  const entries = JSON.parse(db.snapshot()) as [string, unknown][];
  return JSON.stringify(entries.filter(([path]) => path === prefix || path.startsWith(`${prefix}/`)));
}

/**
 * Where a committed write may land when the step runs: the proof account's own documents, which are the production it placed
 * and the account's lists of productions, projects and agent work, or the sweep's open-work index that every Resume writes. A
 * key, a limit, a reservation, an operation or another production is none of these.
 */
function strayWrites(writes: readonly ObservedWrite[], accountId: string, productionId: string): string[] {
  const account = `hostedAccounts/${hostedAccountKey(accountId)}/`;
  const production = hostedProductionPath(accountId, productionId);
  const accountLists = ["studioProductions/", "studioProjects/", "agentWorkOpen/"];
  return writes.filter((write) => {
    if (write.path === "studioOpenWork/index" || write.path.startsWith("studioOpenWork/index/")) return false;
    if (write.path === production || write.path.startsWith(`${production}/`)) return write.path.startsWith(`${production}/stationBudgets/`);
    return !(write.path.startsWith(account) && accountLists.some((list) => write.path.slice(account.length).startsWith(list)));
  }).map((write) => `${write.kind} ${write.path}`);
}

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
    expect(lines.slice(1)).toEqual([
      "hold pause: Pause answered paused and the production reads paused; a second Pause answered paused and changed nothing",
      "hold resume: Review waiting work listed Brief: work (ready, Outside Studio: your connected agent's own costs); Resume from the page released the hold, the production reads active, and the same Resume sent again changed nothing",
      "hold archive: Archive from the productions list answered archived; the row left the list, Archived productions lists it, and its own address answers archived",
      "hold restore: Restore from its archived page answered not archived; the production is back in the productions list, paused, with its hold kept",
      "hold restore: Restore started nothing: Review waiting work still lists Brief: work (ready, Outside Studio: your connected agent's own costs), and the production reads paused with no budget, spent 0, reserved 0 and Activity says \"Nothing has run yet.\"",
      "hold resume: Review waiting work listed Brief: work (ready, Outside Studio: your connected agent's own costs); Resume released the hold Restore kept, and the production reads active",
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
    expect(writes.filter((write) => write.path.includes("/archiveActs/") || write.path.includes("/studioWork/") || write.path === studioArchivedPath(accountId))).toEqual([]);
    expect(await readStudioResumeHold(db, { accountId, productionId })).toBeNull();
    expect(stack.vendor.served()).toBe(0);
    expect(ctx.production).toBeNull();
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

  test("work that Restore changed fails the step: what the hold kept must be listed exactly as it was before Archive", async () => {
    let restored = false;
    const { ctx } = await openHoldStack({
      attested: true,
      wrap: intercepting(async ({ method, path }, real) => {
        if (!restored || method !== "GET" || !path.endsWith("/resume")) return undefined;
        const body = (await (await real()).json()) as Record<string, unknown>;
        return Response.json({ ...body, items: [] });
      }),
    });
    ctx.session.browser.page.on("response", (response) => {
      if (response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/restore") && response.status() === 200) restored = true;
    });
    const error = await holdStep.run(ctx).then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof Error ? error.message : "").toContain("hold: Restore changed the waiting work: it was Brief: work (ready, Outside Studio: your connected agent's own costs), and is now nothing waiting");
  }, TIMEOUT_MS);

  test("the page must list the work and the cost the studio's own read lists", async () => {
    const { ctx } = await openHoldStack({ attested: true });
    await ctx.session.browser.page.route(/\/api\/studio\/productions\/[^/]+\/resume$/, async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      const body = (await response.json()) as { items: { cost: string }[] };
      return route.fulfill({ response, json: { ...body, items: body.items.map((item) => ({ ...item, cost: "priced_at_start" })) } });
    });
    const error = await holdStep.run(ctx).then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof Error ? error.message : "").toContain("the page lists");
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
  /** Runs the runner over steps of a test's own, against a local studio that issues the operator session, and returns what it printed. */
  async function runOver(steps: readonly DeployedStep[], env: Record<string, string>): Promise<{ readonly printed: string[]; readonly error: unknown }> {
    const stack = await startStudioLocalStack({ proof: PROOF, bundleDir: await testBundleDirectory() });
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    let error: unknown = null;
    try {
      await runDeployedPath(["--url", stack.origin], { ...ENV, ...env }, loopbackFetch(stack.port), steps);
    } catch (thrown) {
      error = thrown;
    } finally {
      console.log = original;
      await stack.close();
    }
    return { printed: lines.filter((line) => line.startsWith("STUDIO PATH ") || line.startsWith("::warning")), error };
  }

  const proved = (name: string): DeployedStep => ({ name, run: async () => [`${name}: proved`] });
  const held: DeployedStep = { name: "dark", run: async () => { throw new DeployedHeld("the dark feature is not active"); } };

  test("a held step is printed HELD, the other steps still run, and the run ends HELD where it would end OK", async () => {
    const { printed, error } = await runOver([proved("first"), held, proved("last")], {});
    expect(error).toBeNull();
    const lines = printed.filter((line) => !line.startsWith("STUDIO PATH revision:") && !line.startsWith("STUDIO PATH screens:"));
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
    const { printed } = await runOver([held], { GITHUB_ACTIONS: "true" });
    expect(printed).toContain("::warning title=Studio proof::dark is held and not proven on this revision: the dark feature is not active");
    const quiet = await runOver([held], {});
    expect(quiet.printed.some((line) => line.startsWith("::warning"))).toBe(false);
  }, TIMEOUT_MS);

  test("a failing step still fails the run, after a held one, and prints neither OK nor HELD", async () => {
    const failing: DeployedStep = { name: "broken", run: async () => { throw new Error("the studio answered http 500"); } };
    const { printed, error } = await runOver([held, failing, proved("never")], {});
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof Error ? error.message : "").toBe("the studio answered http 500");
    expect(printed).toContain("STUDIO PATH dark: HELD, not proven: the dark feature is not active");
    expect(printed.some((line) => line === "STUDIO PATH OK" || line.startsWith("STUDIO PATH HELD:") || line.includes("never: proved"))).toBe(false);
  }, TIMEOUT_MS);

  test("a run in which nothing is held still ends OK", async () => {
    const { printed, error } = await runOver([proved("first"), proved("last")], {});
    expect(error).toBeNull();
    expect(printed.at(-1)).toBe("STUDIO PATH OK");
    expect(printed.some((line) => line.startsWith("STUDIO PATH HELD:"))).toBe(false);
  }, TIMEOUT_MS);
});
