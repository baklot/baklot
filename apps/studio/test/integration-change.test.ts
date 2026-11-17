import { afterEach, describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { storedText } from "./browser-acts.ts";
import type { StudioLocalStack } from "../server/local-stack.ts";
import {
 GEMINI_KEY,
 LISTED,
 LITERAL_TEXT,
 OPENAI_KEY,
 OTHER_LISTED,
 pagesOf,
 proposalOf,
 quoteChange,
 readyProduction,
 sendQuotedChange,
 saveKey,
 send,
 enrollPasskey,
 signIn,
 startChangeStack,
 textOf,
 jsonOf,
 type Session,
} from "./integration-change-support.ts";

/**
 * The M2 flow over a real loopback server with the local wire fakes: sign in, enroll a passkey, save both keys, set the
 * limits, create a production, request a change, preview it, accept it, then read it back through a second server instance
 * over the same store. The keys are checked against every stored record and every reply.
 */

const started: StudioLocalStack[] = [];

afterEach(async () => {
 for (const stack of started.splice(0)) await stack.close();
});

async function start(options: Parameters<typeof startChangeStack>[0]): Promise<StudioLocalStack> {
 const stack = await startChangeStack(options);
 started.push(stack);
 return stack;
}

describe("a hosted change over a real loopback server (M2)", () => {
 test("quoted, sent, previewed, accepted and read back after a restart; no key reaches a record or a reply; the vendor is only the fakes", async () => {
  const db = new MemoryStateDatabase();
  const first = await start({ db, accounts: [LISTED] });
  const session = await signIn(first, LISTED);
  const auth = await enrollPasskey(first, session);
  const productionId = await readyProduction(first, session, auth, "change-flow-1");

  const before = await pagesOf(first, session, productionId);
  expect(before).toMatchObject({ version: 1, change: { target: { artifactId: "script", baseRevision: 1 } }, made: { kind: "document", blocks: [{ type: "page" }] } });
  expect(before.versions).toEqual(expect.arrayContaining([expect.objectContaining({ version: 1, summary: expect.any(String), by: "you" })]));

  const quoted = await quoteChange(first, session, productionId, "script", 1, LITERAL_TEXT);
  expect(quoted.status).toBe(200);
  expect(jsonOf(quoted)).toMatchObject({ kind: "quoted" });
  const requestId = textOf(quoted, "requestId");
  const quoteView = await send(first, "GET", `/api/studio/productions/${productionId}/requests/${requestId}`, { cookie: session.cookie });
  expect(quoteView.status).toBe(200);
  expect(jsonOf(quoteView)).toMatchObject({
   requestId, stageId: "pages", text: LITERAL_TEXT, target: { artifactId: "script", baseRevision: 1 }, sent: null,
  });
  const requested = await sendQuotedChange(first, session, productionId, requestId);
  expect(requested.status).toBe(200);
  expect(jsonOf(requested)).toMatchObject({ kind: "proposal" });
  const proposalId = textOf(requested, "proposalId");
  const sentView = await send(first, "GET", `/api/studio/productions/${productionId}/requests/${requestId}`, { cookie: session.cookie });
  expect(jsonOf(sentView)).toMatchObject({ sent: { kind: "proposal", proposalId } });

  const preview = await proposalOf(first, session, productionId, proposalId);
  expect(preview.diff).toEqual([expect.objectContaining({ op: "set", path: "/lines/0/text" })]);
  expect(preview.interpreterLine).toMatch(/^Hosted · (openai|gemini) /);
  expect(preview.interpreterLine).not.toContain("reserved up to $");
  expect(preview.interpreterLine).toMatch(/· cost \$/);
  expect(preview.interpreterLine).toContain("(provisional, from the listed rate)");
  expect(preview.interpreterLine).not.toContain("cost pending");
  expect(preview.status).toBe("proposed");

  const accepted = await send(first, "POST", `/api/studio/productions/${productionId}/proposals/${proposalId}/accept`, { ...session, json: {} });
  expect(accepted.status).toBe(200);
  expect(jsonOf(accepted)).toEqual({ revision: 2 });

  const after = await pagesOf(first, session, productionId);
  expect(after).toMatchObject({ version: 2, change: { target: { artifactId: "script", baseRevision: 2 } }, made: { kind: "document", blocks: [{ type: "page" }] } });
  expect(JSON.stringify(after.made)).toContain("95 percent");
  const revision = after.versions.find((version) => version.version === 2);
  expect(revision).toMatchObject({ version: 2, origin: "change_request", proposalId, by: "you" });

  // Every vendor request the process made was answered by a wire fake on loopback.
  expect(first.vendor.refused()).toBe(0);
  expect(first.vendor.text()).toBeGreaterThanOrEqual(2);

  // A key reaches no stored record and no reply.
  for (const key of [OPENAI_KEY, GEMINI_KEY]) {
   expect(storedText(db)).not.toContain(key);
   for (const reply of [quoted, quoteView, requested, sentView, accepted]) expect(reply.body).not.toContain(key);
  }
  await first.close();
  started.splice(started.indexOf(first), 1);

  const second = await start({ db, accounts: [LISTED], vaultMaster: first.deps.vaultMaster });
  const again: Session = await signIn(second, LISTED);
  const reread = await pagesOf(second, again, productionId);
  expect(reread).toMatchObject({ version: 2, change: { target: { artifactId: "script", baseRevision: 2 } } });
  expect(reread.versions).toEqual(expect.arrayContaining([expect.objectContaining({ version: 2, summary: revision?.summary, by: "you" })]));
  const decided = await proposalOf(second, again, productionId, proposalId);
  expect(decided.status).toBe("accepted");
 });

 test("a change requested before the keys are saved is held: nothing is written and no vendor request is made", async () => {
  const db = new MemoryStateDatabase();
  const stack = await start({ db, accounts: [LISTED] });
  const session = await signIn(stack, LISTED);
  const auth = await enrollPasskey(stack, session);
  const created = await send(stack, "POST", "/api/studio/productions", { ...session, json: { title: "Held card", createToken: "held-1" } });
  const productionId = textOf(created, "productionId");

  const requested = await quoteChange(stack, session, productionId, "script", 1, LITERAL_TEXT);
  expect(requested.status).toBe(200);
  expect(jsonOf(requested)).toMatchObject({ kind: "held" });
  expect(stack.vendor.text()).toBe(0);
  expect(stack.vendor.refused()).toBe(0);

  expect((await saveKey(stack, session, auth, "openai", OPENAI_KEY)).status).toBe(200);
  expect(storedText(db)).not.toContain(OPENAI_KEY);
 });

 test("another account's production and proposal answer 404 on the real server", async () => {
  const db = new MemoryStateDatabase();
  const stack = await start({ db, accounts: [LISTED, OTHER_LISTED] });
  const owner = await signIn(stack, LISTED);
  const stranger = await signIn(stack, OTHER_LISTED);
  const auth = await enrollPasskey(stack, owner);
  const productionId = await readyProduction(stack, owner, auth, "isolated-1");
  const quoted = await quoteChange(stack, owner, productionId, "script", 1, LITERAL_TEXT);
  expect(jsonOf(quoted)).toMatchObject({ kind: "quoted" });
  const requestId = textOf(quoted, "requestId");
  const requested = await sendQuotedChange(stack, owner, productionId, requestId);
  const proposalId = textOf(requested, "proposalId");

  const change = await quoteChange(stack, stranger, productionId, "script", 1, LITERAL_TEXT);
  expect(change.status).toBe(404);
  expect(jsonOf(change)).toEqual({ error: "not_found" });
  const requestView = await send(stack, "GET", `/api/studio/productions/${productionId}/requests/${requestId}`, { cookie: stranger.cookie });
  expect(requestView.status).toBe(404);
  const requestSend = await sendQuotedChange(stack, stranger, productionId, requestId);
  expect(requestSend.status).toBe(404);
  const view = await send(stack, "GET", `/api/studio/productions/${productionId}/proposals/${proposalId}`, { cookie: stranger.cookie });
  expect(view.status).toBe(404);
  const accept = await send(stack, "POST", `/api/studio/productions/${productionId}/proposals/${proposalId}/accept`, { ...stranger, json: {} });
  expect(accept.status).toBe(404);
  const reject = await send(stack, "POST", `/api/studio/productions/${productionId}/proposals/${proposalId}/reject`, { ...stranger, json: {} });
  expect(reject.status).toBe(404);
  expect(jsonOf(reject)).toEqual({ error: "not_found" });

  const still = await proposalOf(stack, owner, productionId, proposalId);
  expect(still.status).toBe("proposed");
 });
});
