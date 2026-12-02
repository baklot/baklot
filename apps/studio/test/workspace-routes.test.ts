import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath, type Json, type Production } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { publishJsonValue } from "../../../packages/pipeline/src/hosted/state-values.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { addStudioRecording } from "../../../packages/pipeline/src/hosted/studio/audio/recordings.ts";
import { studioHeadPath, studioProductionScope, type StudioControllerHead } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { recompileStudioPlan, startStudioIntent } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { loadStudioRun } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { importedStageHeadPath, readImportedRecordText, writeImportedProduction } from "../../../packages/pipeline/src/hosted/studio/imported.ts";
import { inviteToStudioProduction } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../../packages/pipeline/src/hosted/studio/title.ts";
import { audioRecordingFixture, AUDIO_CLOCK } from "../../../packages/pipeline/test/studio/fixtures/audio-recording.ts";
import { studioWorkspaceRoutes } from "../server/routes/workspace.ts";
import { signIn as signInDirect, withServer } from "./agent-support.ts";
import { loopbackRequest, testDeps } from "./support.ts";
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

/** A removed person's session is no longer admitted (their invitation is withdrawn), so it is signed out: 401, not a hidden page. */
function signedOut(res: { readonly status: number; readonly body: string }): void {
  expect(res.status).toBe(401);
  expect(JSON.parse(res.body)).toEqual({ error: "unauthenticated" });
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

  test("the owner removes the approver: the approver's next read answers 401, and Team lists the removal", async () => {
    const approver = people[APPROVER]!;
    expect((await get("/checkpoints/intent", approver.session)).status).toBe(404);
    expect((await get("", approver.session)).status).toBe(200);
    expect((await withdraw(owner, approver.invitationId)).status).toBe(200);
    // Their access ended with the answer: their invitation is gone, so the session is no longer admitted and the frame they could read a moment ago answers 401.
    signedOut(await get("", approver.session));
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
    signedOut(await get("/team", delegate.session));
    signedOut(await get("/settings", delegate.session));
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

test("workspace pages return metadata, not recording-derived documents or external mirror content", async () => {
  const w = await audioRecordingFixture({ locked: false });
  try {
    const headPath = studioHeadPath(w.address.accountId, w.address.productionId);
    const productionPath = hostedProductionPath(w.address.accountId, w.address.productionId);
    const production = await w.db.get<Production>(productionPath);
    if (!production || !production.state || typeof production.state !== "object" || Array.isArray(production.state)) throw new Error("audio production missing");
    await w.db.transaction(async (tx) => {
      tx.set(studioTitlePath(w.address.accountId, w.address.productionId), { format: STUDIO_TITLE_FORMAT, title: "A recorded conversation" });
      tx.delete(headPath);
      tx.set(productionPath, { ...production, state: { ...production.state as Record<string, Json>, engine: null } });
    });
    const compiled = await recompileStudioPlan(w.db, w.address, { clock: AUDIO_CLOCK });
    if (!compiled.pointer || compiled.failures.length) throw new Error(JSON.stringify(compiled.failures));
    await startStudioIntent(w.db, w.address, { clock: AUDIO_CLOCK });
    const head = await w.db.get<StudioControllerHead>(headPath);
    if (!head) throw new Error("audio head missing");
    const run = await loadStudioRun(w.db, w.address, head);
    const locked = { ...run, run: { ...run.run, stations: run.run.stations.map((station) => station.slug === "intent" ? { ...station, status: "locked" } : station) } };
    const runRef = await publishJsonValue(w.db, studioProductionScope(w.address.accountId, w.address.productionId), "studio-run", locked as unknown as Json);
    await w.db.transaction(async (tx) => tx.set(headPath, { ...head, runRef }));
    await w.grant();
    const added = await addStudioRecording(w.rt, w.address, w.input);
    const recording = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
    const secret = "Private transcript and recording-derived heading";
    const transcript = { schemaVersion: 1 as const, recordingId: "interview", recording, words: [{ text: secret, startMs: 0, endMs: 20 }], text: secret };
    const written = await writeStudioArtifact(w.db, {
      lineage: { from: "sources", refs: [recording] },
      ...w.address, artifactId: "transcript/interview/1", type: "transcript", baseRevision: null, content: transcript,
      author: { kind: "system", component: "studio.transcribe" }, origin: "transform", summary: secret,
      inputs: [recording], inputDigest: recording.digest,
    }, { clock: AUDIO_CLOCK });
    const script = await readStudioArtifact(w.db, { ...w.address, artifactId: "script" });
    if (!script || !script.content || typeof script.content !== "object" || Array.isArray(script.content) || !Array.isArray(script.content["scenes"])) throw new Error("script missing");
    const content = {
      ...script.content, scenes: script.content["scenes"].map((scene) => {
        if (!scene || typeof scene !== "object" || Array.isArray(scene)) throw new Error("scene missing");
        return { ...scene, heading: secret };
      })
    };
    await writeStudioArtifact(w.db, {
      lineage: { from: "sources", refs: [{ artifactId: written.artifactId, revision: written.revision, digest: written.digest }] },
      ...w.address, artifactId: "script", type: "script", baseRevision: script.pointer.revision, content,
      author: w.person, origin: "human_edit", summary: secret,
      inputs: [{ artifactId: written.artifactId, revision: written.revision, digest: written.digest }], inputDigest: written.digest,
    }, { clock: AUDIO_CLOCK });
    const deps = testDeps({ db: w.db, clock: { now: AUDIO_CLOCK } });
    const ownerSession = await signInDirect(deps, w.address.accountId);
    const delegateSession = await signInDirect(deps, "workspace_audio_delegate");
    await inviteToStudioProduction(w.rt, w.address, { owner: w.person, email: "workspace_audio_delegate@example.test", role: "delegate", mintAccount: async () => "workspace_audio_delegate" });

    const mirror = await writeImportedProduction(w.db, {
      owner: w.person, title: "External audio mirror", media: null,
      records: [{
        name: "Transcript", kind: "document", source: "transcript.json", recordedAt: null, mediaType: "application/json",
        bytes: null, sha256: "a".repeat(64), size: secret.length, content: { text: secret }, durationSeconds: null,
        summary: secret, views: [{ stageId: "pages", blocks: [{ type: "read", text: secret }] }], acceptance: null, checks: [], costMicros: null,
      }],
      state: {
        hostedAdmission: "imported-v1", stateFormat: "imported-state-v1", form: "podcast", story: "documentary/interview", medium: "audio", recordedAs: null,
        import: {
          source: { kind: "repository", path: "test/external-mirror", revision: "b".repeat(40) }, sourceDigest: `sha256:${"c".repeat(64)}`,
          importedAt: new Date(AUDIO_CLOCK()).toISOString(), importedBy: { kind: "system", component: "import" }, importId: "external-audio",
          costMicros: null, costs: [],
        },
      },
    }, { clock: AUDIO_CLOCK, dryRun: false });
    const mirrorAddress = { accountId: w.address.accountId, productionId: mirror.productionId };
    const mirrorHead = await w.db.get<{ readonly recordIds: readonly string[] }>(importedStageHeadPath(mirrorAddress, "pages"));
    if (!mirrorHead?.recordIds[0]) throw new Error("imported transcript missing");
    await withServer(deps, [studioWorkspaceRoutes(w.rt)], async (port) => {
      const paths = ["/team", "/settings", "/checkpoints/intent", "/checkpoints/produce", "/checkpoints/deliver"];
      for (const withdrawn of [false, true]) {
        if (withdrawn) await w.withdraw();
        for (const [productionId, sessions] of [
          [w.address.productionId, [ownerSession, delegateSession]],
          [mirror.productionId, [ownerSession]],
        ] as const) {
          for (const session of sessions) for (const path of paths) {
            const response = await loopbackRequest(port, { method: "GET", path: `/api/studio/productions/${productionId}${path}`, headers: { cookie: session.cookie } });
            expect([path, response.status]).toEqual([path, 200]);
            expect(response.body).not.toContain(secret);
            const view = JSON.parse(response.body) as Record<string, unknown>;
            if (path === "/team") {
              expect(Object.keys(view).sort()).toEqual(["agents", "changes", "imported", "mayManage", "owner", "people", "productionId", "title"]);
            } else if (path === "/settings") {
              expect(Object.keys(view).sort()).toEqual(["imported", "leftLine", "limitsLink", "productionId", "rows", "spend", "title"]);
            } else {
              expect(Object.keys(view).sort()).toEqual(["checkpoint", "heading", "line", "productionId", "stages", "stamp", "title", "word"]);
              for (const stage of view["stages"] as readonly Record<string, unknown>[]) expect(Object.keys(stage).sort()).toEqual(["id", "label", "stamp", "word"]);
            }
          }
        }
      }
      // An external mirror has no studio source reference: its own record remains readable, even after this grant was withdrawn.
      expect((await readImportedRecordText(w.db, mirrorAddress, "pages", mirrorHead.recordIds[0]!))?.text).toBe(secret);
    });
  } finally {
    await w.close();
  }
});
