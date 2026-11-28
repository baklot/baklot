import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StudioProductionFrameView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import type { StudioCheckpointView, StudioProductionSettingsView } from "../../../packages/pipeline/src/hosted/studio/workspace.ts";
import type { StudioTeamView } from "../../../packages/pipeline/src/hosted/studio/team.ts";
import type { StudioLocalStack } from "../server/local-stack.ts";
import { createProduction, jsonOf, LISTED, send, signIn, startChangeStack, textOf, type Session } from "./integration-change-support.ts";
import { OTHER_LISTED } from "./sign-in-harness.ts";
import type { StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";

/**
 * Team, Production settings and the Checkpoints on the real local stack (L-K 4.3 and 4.5): the owner reads them, an invited
 * delegate reads them without the controls, an approver, a screener and an outsider are answered 404, and removing someone is
 * the owner's alone. Every read leaves the store as it found it, and the only write on these pages is the invitation route's.
 */

const APPROVER = "approver@example.com";
const DELEGATE = "delegate@example.com";
const SCREENER = "screener@example.com";
const TIMEOUT_MS = 120_000;

/** The in-memory store, counting every write a committed transaction makes (the starter fixture needs a MemoryStateDatabase itself). */
class CountingStore extends MemoryStateDatabase {
  writes = 0;
  override transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    return super.transaction((tx) => body({
      get: tx.get.bind(tx),
      create: (path, value) => { this.writes += 1; tx.create(path, value); },
      set: (path, value) => { this.writes += 1; tx.set(path, value); },
      delete: (path) => { this.writes += 1; tx.delete(path); },
    }));
  }
}

let recorded: CountingStore;
let stack: StudioLocalStack;
let owner: Session;
let productionId = "";
const people: Record<string, { session: Session; invitationId: string }> = {};

beforeAll(async () => {
  recorded = new CountingStore();
  stack = await startChangeStack({ db: recorded, accounts: [LISTED, OTHER_LISTED] });
  owner = await signIn(stack, LISTED);
  productionId = await createProduction(stack, owner, "workspace-routes");
}, TIMEOUT_MS);

afterAll(async () => {
  await stack?.close();
});

const base = (): string => `/api/studio/productions/${productionId}`;
const get = (path: string, session?: Session) => send(stack, "GET", `${base()}${path}`, session === undefined ? {} : { cookie: session.cookie });

async function invite(email: string, role: "approver" | "delegate" | "screener"): Promise<void> {
  const sent = await send(stack, "POST", `${base()}/invitations`, { ...owner, json: { email, role } });
  expect(sent.status).toBe(200);
  const invitationId = textOf(sent, "invitationId");
  // The invited person signs in with the code the invitation made possible, as in the browser.
  people[email] = { session: await signIn(stack, email), invitationId };
}

function refused(res: { readonly status: number; readonly body: string }): void {
  expect(res.status).toBe(404);
  expect(JSON.parse(res.body)).toEqual({ error: "not_found" });
}

describe("the workspace pages", () => {
  test("the owner reads Team, Production settings and each checkpoint of a production with no one invited", async () => {
    const team = jsonOf(await get("/team", owner)) as StudioTeamView;
    expect(team).toMatchObject({ productionId, owner: { email: LISTED }, people: [], changes: [], mayManage: true, imported: false });
    expect(team.agents.length).toBeGreaterThan(0);
    const settings = jsonOf(await get("/settings", owner)) as StudioProductionSettingsView;
    expect(settings.rows.map(([label]) => label)).toEqual(["Title", "Form", "Story", "Series", "Episode"]);
    expect(settings).toMatchObject({ productionId, limitsLink: true, imported: null });
    expect(settings.spend?.line).toBe("No spending limit set. Nothing can be spent until you set one.");
    for (const checkpoint of ["intent", "produce", "deliver"] as const) {
      const view = jsonOf(await get(`/checkpoints/${checkpoint}`, owner)) as StudioCheckpointView;
      expect(view).toMatchObject({ productionId, checkpoint, heading: `Checkpoint: ${checkpoint}` });
      expect(view.stages.length).toBeGreaterThan(0);
    }
    expect((jsonOf(await get("/checkpoints/intent", owner)) as StudioCheckpointView).word).toBe("In progress");
    expect((jsonOf(await get("/checkpoints/produce", owner)) as StudioCheckpointView)).toMatchObject({ word: "Not started", line: "Not started." });
  }, TIMEOUT_MS);

  test("an invited delegate reads all three without the controls and without spend; an approver, a screener and an outsider are answered 404", async () => {
    await invite(APPROVER, "approver");
    await invite(DELEGATE, "delegate");
    await invite(SCREENER, "screener");
    const outsider = await signIn(stack, OTHER_LISTED);
    const delegate = people[DELEGATE]!.session;

    const team = jsonOf(await get("/team", delegate)) as StudioTeamView;
    expect(team).toMatchObject({ owner: { email: LISTED }, mayManage: false });
    expect(team.people.map((person) => [person.email, person.role]).sort()).toEqual([[APPROVER, "approver"], [DELEGATE, "delegate"], [SCREENER, "screener"]]);
    const settings = jsonOf(await get("/settings", delegate)) as StudioProductionSettingsView;
    expect(settings).toMatchObject({ spend: null, leftLine: null, limitsLink: false });
    expect(await get("/checkpoints/produce", delegate)).toMatchObject({ status: 200 });

    for (const path of ["/team", "/settings", "/checkpoints/intent"]) {
      refused(await get(path, people[APPROVER]!.session));
      refused(await get(path, people[SCREENER]!.session));
      refused(await get(path, outsider));
    }
    // A member's own frame still opens: the refusal is of these pages, not of the production.
    expect((await get("", people[APPROVER]!.session)).status).toBe(200);
  }, TIMEOUT_MS);

  test("a signed-out read is refused, a bearer token is refused, and an unknown checkpoint or production is not found", async () => {
    for (const path of ["/team", "/settings", "/checkpoints/intent"]) {
      expect((await get(path)).status).toBe(401);
      expect((await send(stack, "GET", `${base()}${path}`, { authorization: "Bearer not-a-session" })).status).toBe(401);
    }
    for (const unknown of ["Intent", "script", "deliver%2F", "__proto__"]) refused(await get(`/checkpoints/${unknown}`, owner));
    refused(await send(stack, "GET", "/api/studio/productions/studio-does-not-exist/team", { cookie: owner.cookie }));
    refused(await send(stack, "GET", "/api/studio/productions/studio-does-not-exist/settings", { cookie: owner.cookie }));
    refused(await send(stack, "GET", `/api/studio/productions/${encodeURIComponent("../x")}/team`, { cookie: owner.cookie }));
  }, TIMEOUT_MS);

  test("reading any of them writes nothing to the store", async () => {
    const before = recorded.writes;
    for (const person of [owner, people[DELEGATE]!.session]) {
      for (const path of ["/team", "/settings", "/checkpoints/intent", "/checkpoints/produce", "/checkpoints/deliver"]) expect((await get(path, person)).status).toBe(200);
    }
    for (const person of [people[APPROVER]!.session, people[SCREENER]!.session]) {
      for (const path of ["/team", "/settings", "/checkpoints/intent"]) expect((await get(path, person)).status).toBe(404);
    }
    expect(recorded.writes).toBe(before);
  }, TIMEOUT_MS);
});

describe("removing someone", () => {
  const withdraw = (session: Session, invitationId: string) => send(stack, "POST", `${base()}/invitations/${invitationId}/withdraw`, { ...session, json: {} });

  test("a delegate, an approver and a screener are refused what the owner may do, and nothing changes", async () => {
    const before = jsonOf(await get("/team", owner)) as StudioTeamView;
    const writes = recorded.writes;
    for (const email of [DELEGATE, APPROVER, SCREENER]) {
      const refusal = await withdraw(people[email]!.session, people[APPROVER]!.invitationId);
      expect([403, 404]).toContain(refusal.status);
      expect(JSON.parse(refusal.body)).toMatchObject({ error: expect.stringMatching(/^(not_an_owner|not_found)$/) });
      const invitation = await send(stack, "POST", `${base()}/invitations`, { ...people[email]!.session, json: { email: "late@example.com", role: "delegate" } });
      expect([403, 404]).toContain(invitation.status);
    }
    expect(recorded.writes).toBe(writes);
    expect(jsonOf(await get("/team", owner))).toEqual(before);
  }, TIMEOUT_MS);

  test("the owner removes the approver: the approver's next read answers 404, and Team lists the removal", async () => {
    const approver = people[APPROVER]!;
    expect((await get("/checkpoints/intent", approver.session)).status).toBe(404);
    expect((await get("", approver.session)).status).toBe(200);
    expect((await withdraw(owner, approver.invitationId)).status).toBe(200);
    // Their access ended with the answer: the frame itself, which they could read a moment ago, is refused.
    refused(await get("", approver.session));
    for (const person of [owner, people[DELEGATE]!.session]) {
      const team = jsonOf(await get("/team", person)) as StudioTeamView;
      expect(team.people.map((entry) => entry.email).sort()).toEqual([DELEGATE, SCREENER]);
      expect(team.changes[0]?.text).toMatch(new RegExp(`^\\d+ \\w+: ${LISTED.replace(".", "\\.")} removed ${APPROVER.replace(".", "\\.")}\\.$`));
    }
    const replay = await withdraw(owner, approver.invitationId);
    expect([404, 409]).toContain(replay.status);
  }, TIMEOUT_MS);

  test("the delegate the owner removes loses Team at once", async () => {
    const delegate = people[DELEGATE]!;
    expect((await get("/team", delegate.session)).status).toBe(200);
    expect((await withdraw(owner, delegate.invitationId)).status).toBe(200);
    refused(await get("/team", delegate.session));
    refused(await get("/settings", delegate.session));
    const team = jsonOf(await get("/team", owner)) as StudioTeamView;
    expect(team.people.map((entry) => entry.email)).toEqual([SCREENER]);
  }, TIMEOUT_MS);
});

/** The checkpoint route reads the same stages the rail does. */
test("a checkpoint's stages are the frame's stages of the same phases", async () => {
  const frame = jsonOf(await send(stack, "GET", base(), { cookie: owner.cookie })) as StudioProductionFrameView;
  const intent = jsonOf(await get("/checkpoints/intent", owner)) as StudioCheckpointView;
  const phases = new Set(["commission", "concept", "world", "structure", "script", "direction"]);
  expect(intent.stages.map(({ id, stamp, word }) => ({ id, stamp, word }))).toEqual(frame.phases.filter((phase) => phases.has(phase.id)).flatMap((phase) => phase.stages.map(({ id, stamp, word }) => ({ id, stamp, word }))));
}, TIMEOUT_MS);
