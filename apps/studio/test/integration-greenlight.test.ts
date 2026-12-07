import { afterEach, describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { readStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { studioReviewDecisionPath } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { gateStatusOf, readStudioWorkflow } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { STUDIO_GATE_RELEASE } from "../../../packages/pipeline/src/hosted/studio/release-data.ts";
import type { StudioLocalStack } from "../server/local-stack.ts";
import { storedText } from "./browser-acts.ts";
import { acceptedProduction, assertionFor, greenlightOf, preparedOf, prepareWith, recordWith } from "./greenlight-support.ts";
import { enrollPasskey, jsonOf, LISTED, pagesOf, send, signIn, startChangeStack, type Session } from "./integration-change-support.ts";

/**
 * The greenlight over a real loopback server, through the real routes, with the software authenticator as the passkey:
 * a change is accepted, the proof agent assesses the plan, the owner prepares and records a passkey decision, and a second
 * server instance over the same store reads it back. A refused assertion (no user verification) leaves the store as it was.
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

/** The actual greenlight gate, independently of the Storyboard view. */
async function greenlightStatusOf(db: MemoryStateDatabase, session: Session, productionId: string): Promise<string | undefined> {
  const workflow = await readStudioWorkflow(db, { accountId: session.accountId, productionId }, { release: STUDIO_GATE_RELEASE() });
  if (workflow.graph === null) throw new Error("the intent workflow is not running");
  return gateStatusOf(workflow.graph, "intent", "greenlight");
}

describe("a greenlight over a real loopback server (M4)", () => {
  test("prepared, recorded with a passkey, read back through a second server instance over the same store", async () => {
    const db = new MemoryStateDatabase();
    const first = await start({ db, accounts: [LISTED] });
    const session = await signIn(first, LISTED);
    const auth = await enrollPasskey(first, session);
    const productionId = await acceptedProduction(first, session, auth, "integration-greenlight-1");

    const before = await greenlightOf(first, session, productionId);
    expect(before.call).toMatchObject({ kind: "decide", accept: { enabled: true, passkey: true, hasPasskey: true } });

    const prepared = preparedOf(await prepareWith(first, session, productionId, before.viewDigest));
    const recorded = await recordWith(first, session, productionId, prepared.challengeId, assertionFor(first, auth, prepared.webAuthnChallenge));
    expect(recorded.status).toBe(200);
    const { callId, decisionIds }: { readonly callId: null; readonly decisionIds: readonly string[] } = JSON.parse(recorded.body);
    expect(callId).toBeNull();
    expect(decisionIds).toHaveLength(1);
    const decision = await db.get(studioReviewDecisionPath(session.accountId, productionId, decisionIds[0]!));
    expect(decision).toMatchObject({ decision: "approve", credentialId: auth.credentialId, challengeId: prepared.challengeId });

    const decided = await greenlightOf(first, session, productionId);
    expect(decided.call).toMatchObject({ kind: "made", outcome: "accepted", by: "you", passkey: true });
    const pages = await pagesOf(first, session, productionId);
    expect(pages).toMatchObject({ version: 2, change: { target: { artifactId: "script", baseRevision: 2 } } });
    const script = await readStudioArtifact(db, { accountId: session.accountId, productionId, artifactId: "script", revision: 2 });
    expect(script?.revision).toMatchObject({ revision: 2, origin: "change_request" });
    expect(await greenlightStatusOf(db, session, productionId)).toBe("passed");

    // The same records through a second instance: a new server over the same store and vault master.
    const second = await start({ db, accounts: [LISTED], vaultMaster: first.deps.vaultMaster });
    const again: Session = await signIn(second, LISTED);
    expect(await greenlightOf(second, again, productionId)).toEqual(decided);
    expect(await greenlightStatusOf(db, again, productionId)).toBe("passed");

    // The challenge is consumed by the decision: a second record of it writes nothing and is refused.
    const replayed = await recordWith(second, again, productionId, prepared.challengeId, assertionFor(second, auth, prepared.webAuthnChallenge));
    expect(replayed.status).toBe(409);
    expect(jsonOf(replayed)).toEqual({ error: "challenge_consumed" });
  });

  test("an assertion without user verification is refused invalid_assertion, and the store is unchanged by the refusal", async () => {
    const db = new MemoryStateDatabase();
    const stack = await start({ db, accounts: [LISTED] });
    const session = await signIn(stack, LISTED);
    const auth = await enrollPasskey(stack, session);
    const productionId = await acceptedProduction(stack, session, auth, "integration-greenlight-miss");

    const shown = await greenlightOf(stack, session, productionId);
    const prepared = preparedOf(await prepareWith(stack, session, productionId, shown.viewDigest));
    const beforeRefusal = storedText(db);

    const refused = await recordWith(stack, session, productionId, prepared.challengeId, assertionFor(stack, auth, prepared.webAuthnChallenge, false));
    expect(refused.status).toBe(403);
    expect(jsonOf(refused)).toEqual({ error: "invalid_assertion" });
    expect(storedText(db)).toBe(beforeRefusal);

    const after = await greenlightOf(stack, session, productionId);
    expect(after.call).toMatchObject({ kind: "decide" });
    expect(after.viewDigest).toBe(shown.viewDigest);
    expect(await greenlightStatusOf(db, session, productionId)).toBe("pending");
  });
});
