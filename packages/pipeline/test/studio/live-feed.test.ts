import { studioGateControlsDir } from '../../src/hosted/studio/pack/load.ts';
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import { STUDIO_LIVE_RING, validateStudioLiveHead } from "../../../core/src/studio/live.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath, hostedProductionPath, type StateDatabase } from "../../src/hosted/production-state.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { readStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { studioDeliveryLinkHeadPath, studioDeliveryLinkRecordPath } from "../../src/hosted/studio/delivery/links.ts";
import { editorialRenderPath } from "../../src/hosted/studio/editorial/render-read.ts";
import { hasStudioHoldWriterCutover } from "../../src/hosted/studio/hold-writer-cutover.ts";
import {
  bumpStudioLive, cutStudioLiveEvent, readStudioLiveChanges, readStudioLiveHead, readStudioPresence, STUDIO_LIVE_FAMILIES, studioLiveHeadPath, studioLiveInner,
  studioLiveLastVisible, studioLiveRead, studioLiveTouchOf, studioPresencePath, withStudioLiveFeed, writeStudioPresence, type StudioLiveVisible,
} from "../../src/hosted/studio/live-feed.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { recordStageCall, type StageId } from "../../src/hosted/studio/stage-calls.ts";
import { studioShotAcceptancePath } from "../../src/hosted/studio/shot-acceptance.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { readStudioStageCallView, type StudioStageViewOptions } from "../../src/hosted/studio/stage-view.ts";
import { seedStudioStarter } from "../../src/hosted/studio/starter.ts";
import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";

const address = { accountId: "acct-owner", productionId: "prod-one" };
const production = hostedProductionPath(address.accountId, address.productionId);
const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64url");
/** Stages in the registry's order, which is the order an entry names them in. */
const inRegistryOrder = (...stages: StageId[]): StageId[] => {
  const order = loadStudioStageRegistry().inPhaseOrder.map((stage) => stage.id);
  return [...stages].sort((a, b) => order.indexOf(a) - order.indexOf(b));
};
const clock = (): number => Date.UTC(2026, 10, 20, 10, 0, 0);
const AT = "2026-11-20T10:00:00.000Z";
const seeing = (...stages: StageId[]): StudioLiveVisible => new Set(stages);

describe("which stages a write touches", () => {
  const primary = loadStudioStageRegistry().byId["storyboard"].artifacts.primary;

  test("an artifact touches the stages whose patterns claim it, and one nobody claims is the owner's alone", () => {
    expect(typeof primary).toBe("string");
    const touched = studioLiveTouchOf(`${production}/artifacts/${b64(String(primary))}`);
    expect(touched?.kind).toBe("artifact");
    expect(touched?.production).toEqual(address);
    expect(touched?.stages).not.toBe("all");
    expect(touched?.stages).toContain("storyboard");
    expect(studioLiveTouchOf(`${production}/artifacts/${b64("nothing/claims-this/at-all")}`)).toEqual({ production: address, stages: "owner", kind: "artifact" });
  });

  test("calls, notes and the records whose path names a stage touch that stage, and a stage nobody knows is the owner's alone", () => {
    expect(studioLiveTouchOf(`${production}/stageCalls/storyboard`)).toEqual({ production: address, stages: ["storyboard"], kind: "call" });
    expect(studioLiveTouchOf(`${production}/stageNotes/storyboard`)).toEqual({ production: address, stages: ["storyboard"], kind: "note" });
    for (const family of ["studyRequests", "agentCandidateHeads", "agentReadHeads"]) {
      expect(studioLiveTouchOf(`${production}/${family}/sources`)).toEqual({ production: address, stages: ["sources"], kind: "work" });
      expect(studioLiveTouchOf(`${production}/${family}/not-a-stage`)).toEqual({ production: address, stages: "owner", kind: "work" });
    }
    expect(studioLiveTouchOf(`${production}/stageCalls/not-a-stage`)).toEqual({ production: address, stages: "owner", kind: "call" });
  });

  test("a record that names its stage touches that stage, and one that names none, or an unknown one, is the owner's alone", () => {
    for (const family of ["agentWork", "agentCandidates", "agentReads"]) {
      expect(studioLiveTouchOf(`${production}/${family}/${b64("one")}`, { stageId: "brief", state: "claimed" })).toEqual({ production: address, stages: ["brief"], kind: "work" });
      for (const value of [{ stageId: "not-a-stage" }, { state: "claimed" }, null, "brief", undefined]) {
        expect(studioLiveTouchOf(`${production}/${family}/${b64("one")}`, value)).toEqual({ production: address, stages: "owner", kind: "work" });
      }
    }
    // The index of open work is bookkeeping: its changes come with the work records, which name their stages.
    expect(studioLiveTouchOf(`${production}/agentWorkIndex/current`, { open: [{ stageId: "brief" }] })).toBeNull();
  });

  test("policy is the team, an import is an import, the title and the review decide what everyone sees, and anything else is the owner's alone", () => {
    expect(studioLiveTouchOf(`${production}/policy/00000000000000000002`)).toEqual({ production: address, stages: "all", kind: "team" });
    expect(studioLiveTouchOf(`${production}/imported/index`)).toEqual({ production: address, stages: "all", kind: "import" });
    expect(studioLiveTouchOf(`${production}/title/current`)).toEqual({ production: address, stages: "all", kind: "work" });
    expect(studioLiveTouchOf(`${production}/reviewVersions/00000000000000000002`)).toEqual({ production: address, stages: "all", kind: "work" });
    expect(studioLiveTouchOf(`${production}/reviewDecisions/${b64("decision-one")}`)).toEqual({ production: address, stages: "all", kind: "work" });
    // A person's private preparation is no change anyone should see: a passkey challenge, and the marker that consumes it, tell nobody.
    expect(studioLiveTouchOf(`${production}/reviewChallenges/${b64("challenge-one")}`)).toBeNull();
    expect(studioLiveTouchOf(`${production}/reviewChallenges/${b64("challenge-one")}/consumed/current`)).toBeNull();
    expect(studioLiveTouchOf(`${production}/invitations/inv_one`)).toEqual({ production: address, stages: "owner", kind: "team" });
    expect(studioLiveTouchOf(`${production}/changeRequests/${b64("one")}`)).toEqual({ production: address, stages: "owner", kind: "work" });
    expect(STUDIO_LIVE_FAMILIES.animaticPrices).toMatchObject({ scope: "owner", kind: "work" });
    expect(studioLiveTouchOf(`${production}/animaticPrices/current`)).toEqual({ production: address, stages: "owner", kind: "work" });
    expect(studioLiveTouchOf(`${production}/controller/current`)).toEqual({ production: address, stages: "all", kind: "work" });
    // Fail closed: a family nobody listed, or a path that names none, tells the owner alone.
    expect(studioLiveTouchOf(`${production}/a-new-family/one`)).toEqual({ production: address, stages: "owner", kind: "work" });
    expect(studioLiveTouchOf(production)).toEqual({ production: address, stages: "owner", kind: "work" });
  });

  test("every family of record that studio source writes under a production says who is told of it, and says why", () => {
    const repository = join(import.meta.dir, "../../../..");
    const files = (dir: string): string[] => readdirSync(join(repository, dir), { withFileTypes: true }).flatMap((entry) => {
      const path = `${dir}/${entry.name}`;
      return entry.isDirectory() ? files(path) : entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
    });
    const named = /\$\{\s*(?:hostedProductionPath\([^)]*\)|[A-Za-z_.]*(?:roduction|ProductionPath|base|root)[A-Za-z_]*(?:\([^)]*\))?)\s*\}\/([A-Za-z]+)/g;
    const found = new Map<string, string>();
    for (const file of [...files("packages/pipeline/src/hosted/studio"), ...files("apps/studio/server")]) {
      for (const match of readFileSync(join(repository, file), "utf8").matchAll(named)) found.set(match[1]!, file);
    }
    // The scan reads the source: it must see the families that are known to be there, or it proves nothing.
    for (const known of ["stageCalls", "stageNotes", "agentWork", "agentWorkIndex", "artifacts", "policy", "reviewVersions", "title"]) expect(found.has(known)).toBe(true);
    // One family is left to the default on purpose: review-refusal-hook.test.ts pins which source files may name it, and this is not one.
    const defaulted = ["reviewRefusals"];
    expect([...found].filter(([family]) => !Object.hasOwn(STUDIO_LIVE_FAMILIES, family) && !defaulted.includes(family)).map(([family, file]) => `${family} (${file})`)).toEqual([]);
    for (const family of defaulted) expect(studioLiveTouchOf(`${production}/${family}/one`)).toEqual({ production: address, stages: "owner", kind: "work" });
    for (const [family, listed] of Object.entries(STUDIO_LIVE_FAMILIES)) expect([family, listed.reason.length > 20]).toEqual([family, true]);
    // A family that is a person's private preparation (a challenge, a passkey, an assertion, a credential, a token, a session, a consumption
    // marker) is never told to a member: it tells nobody or the owner alone. Found by name, so a family added later is held to it too.
    const privateName = /challenge|passkey|assertion|credential|token|session|consumed/i;
    const told = [...found.keys(), ...Object.keys(STUDIO_LIVE_FAMILIES)].filter((family) => privateName.test(family))
      .filter((family) => !["none", "owner"].includes(STUDIO_LIVE_FAMILIES[family]?.scope ?? "owner"));
    expect(told).toEqual([]);
    expect(STUDIO_LIVE_FAMILIES["reviewChallenges"]?.scope).toBe("none");
  });

  test("delivery link creation and revocation tell only the owner", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    const link = studioDeliveryLinkRecordPath(address, "link_000000000000000000000001");
    await live.transaction(async (tx) => {
      tx.create(link, { file: "private-file", revoked: null });
      tx.set(studioDeliveryLinkHeadPath(address), { linkIds: ["link_000000000000000000000001"] });
    });
    await live.flushLive();
    await live.transaction(async (tx) => { tx.set(link, { file: "private-file", revoked: { at: AT } }); });
    await live.flushLive();
    const head = await readStudioLiveHead(db, address);
    expect(head.events).toEqual([
      { seq: 1, at: AT, stages: "owner", kinds: ["work"] },
      { seq: 2, at: AT, stages: "owner", kinds: ["work"] },
    ]);
    expect(studioLiveRead(head, 0, seeing("destinations", "archive")).events).toEqual([]);
    expect(studioLiveRead(head, 0, "all").events).toEqual([
      { seq: 1, at: AT, stages: "all", kinds: ["work"] },
      { seq: 2, at: AT, stages: "all", kinds: ["work"] },
    ]);
    expect(JSON.stringify(head)).not.toContain("private-file");
  });

  test("history and its index share the controller head's stage-wide wake", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    const history = `${production}/history/00000000000000000001`;
    const index = `${production}/historyEventIds/a`;
    expect(studioLiveTouchOf(history)).toBeNull();
    expect(studioLiveTouchOf(index)).toBeNull();
    await live.transaction(async (tx) => {
      tx.create(history, { payload: "private-history" });
      tx.create(index, { sequence: 1 });
      tx.set(`${production}/controller/current`, { sequence: 1 });
    });
    await live.flushLive();
    const head = await readStudioLiveHead(db, address);
    expect(head.events).toEqual([{ seq: 1, at: AT, stages: "all", kinds: ["work"] }]);
    expect(studioLiveRead(head, 0, seeing("archive")).events).toEqual([{ seq: 1, at: AT, stages: "all", kinds: ["work"] }]);
    expect(JSON.stringify(head)).not.toContain("private-history");
  });

  test("editorial, technique and policy families are listed once with their intended audiences", () => {
    const source = readFileSync(join(import.meta.dir, "../../src/hosted/studio/live-feed.ts"), "utf8");
    const registry = source.slice(source.indexOf("export const STUDIO_LIVE_FAMILIES"), source.indexOf("\n]);", source.indexOf("export const STUDIO_LIVE_FAMILIES")));
    for (const name of ["mediaFacts", "editorialRenders", "editorialRenderIndex", "editorialStatus", "techniqueRuns"]) {
      expect(STUDIO_LIVE_FAMILIES[name]).toMatchObject({ scope: "owner", kind: "work" });
      expect(registry.split(`"${name}"`).length - 1).toBe(1);
    }
    expect(STUDIO_LIVE_FAMILIES.policy).toMatchObject({ scope: "all", kind: "team" });
    expect(registry.split('"policy"').length - 1).toBe(1);
    expect(STUDIO_LIVE_FAMILIES.deliveryWork).toMatchObject({ scope: "owner", kind: "work" });
    expect(studioLiveTouchOf(`${production}/deliveryWork/head`)).toEqual({ production: address, stages: "owner", kind: "work" });
  });

  test("the production's internal bookkeeping touches nothing, but the pause that a page shows is work", () => {
    for (const record of ["acts", "afterWork", "rendererWait", "sendPermits", "agentRetirement"]) {
      expect(studioLiveTouchOf(`${production}/studioWork/${record}`)).toBeNull();
    }
    expect(studioLiveTouchOf(`${production}/studioWork/resumeHold`)).toEqual({ production: address, stages: "all", kind: "work" });
  });

  test("the feed's own record, an action and everything outside a production touch nothing", () => {
    for (const path of [studioLiveHeadPath(address), hostedActionPath(address.accountId, "action-1"), "studioMembers/acct-member", studioPresencePath(address),
      "hostedAccounts/not+base64/productions/also+not", `hostedAccounts/${b64("a")}/productions`]) {
      expect(studioLiveTouchOf(path)).toBeNull();
    }
  });
});

describe("the live feed around a database", () => {
  async function entries(db: StateDatabase) {
    return (await readStudioLiveHead(db, address)).events;
  }

  test("editorial render and refusal changes reach the owner feed, not a stage-limited member", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    await live.transaction(async (tx) => {
      tx.set(editorialRenderPath(address, "render_test"), { stageId: "qc", state: "complete" });
    });
    await live.transaction(async (tx) => {
      tx.set(`${production}/editorialStatus/current`, { reason: "owner-only refusal" });
    });
    await live.flushLive();
    const head = await readStudioLiveHead(db, address);
    expect(head.events).toEqual([
      { seq: 1, at: AT, stages: "owner", kinds: ["work"] },
      { seq: 2, at: AT, stages: "owner", kinds: ["work"] },
    ]);
    expect(studioLiveRead(head, 0, seeing("qc")).events).toEqual([]);
    expect(studioLiveRead(head, 0, new Set(loadStudioStageRegistry().inPhaseOrder.map((stage) => stage.id))).events).toEqual([]);
    expect(studioLiveRead(head, 0, "all").events).toEqual([
      { seq: 1, at: AT, stages: "all", kinds: ["work"] },
      { seq: 2, at: AT, stages: "all", kinds: ["work"] },
    ]);
  });

  test("animatic price wake is registered and reaches only the owner", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    expect(STUDIO_LIVE_FAMILIES.animaticPrices).toMatchObject({ scope: "owner", kind: "work" });
    await live.transaction(async (tx) => {
      tx.set(`${production}/animaticPrices/current`, { ceilingMicros: 4000, allocations: [{ budgetId: "private" }] });
    });
    await live.flushLive();
    const head = await readStudioLiveHead(db, address);
    expect(studioLiveRead(head, 0, seeing("animatic")).events).toEqual([]);
    expect(studioLiveRead(head, 0, new Set(loadStudioStageRegistry().inPhaseOrder.map((stage) => stage.id))).events).toEqual([]);
    expect(studioLiveRead(head, 0, "all").events).toEqual([{ seq: 1, at: AT, stages: "all", kinds: ["work"] }]);
  });

  test("shot acceptance changes refresh the owner without exposing the quote to a stage-limited member", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    const path = studioShotAcceptancePath(address, `cand_${"1".repeat(32)}`);
    await live.transaction(async (tx) => { tx.create(path, { state: "pending", ceilingMicros: 3000 }); });
    await live.flushLive();
    await live.transaction(async (tx) => { tx.set(path, { state: "recorded", ceilingMicros: 3000 }); });
    await live.flushLive();
    await live.transaction(async (tx) => { tx.delete(path); });
    await live.flushLive();
    const head = await readStudioLiveHead(db, address);
    expect(head.events.map(({ stages, kinds }) => ({ stages, kinds }))).toEqual([
      { stages: "owner", kinds: ["work"] }, { stages: "owner", kinds: ["work"] }, { stages: "owner", kinds: ["work"] },
    ]);
    expect(studioLiveRead(head, 0, seeing("shot-plan")).events).toEqual([]);
    expect(studioLiveRead(head, 0, "all").events).toHaveLength(3);
  });

  test("stale picture result markers are internal while the finished hold refreshes only the owner", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    const path = `${production}/stalePictureResults/op_picture`;
    const marker = { format: "studio-stale-picture-result-v1", productionId: address.productionId, actionId: "action_picture", operationId: "op_picture", digest: "private-digest" };
    for (const method of ["create", "set", "delete"] as const) {
      await live.transaction(async (tx) => {
        if (method === "delete") tx.delete(path);
        else tx[method](path, marker);
      });
      await live.flushLive();
    }
    let head = await readStudioLiveHead(db, address);
    expect(head.events).toEqual([]);
    for (const audience of ["all" as const, seeing("shot-plan"), seeing("storyboard"), seeing("shot-review")]) {
      expect(studioLiveRead(head, 0, audience)).toEqual({ events: [], position: 0, reset: false });
    }
    // Finishing the media action writes the production as well as the action, which is outside the production path.
    await live.transaction(async (tx) => {
      tx.set(production, { revision: 2 });
      tx.set(hostedActionPath(address.accountId, marker.actionId), { result: { outcome: "held", reason: "prohibition" } });
    });
    await live.flushLive();
    head = await readStudioLiveHead(db, address);
    expect(studioLiveRead(head, 0, "all").events).toEqual([{ seq: 1, at: AT, stages: "all", kinds: ["work"] }]);
    expect(studioLiveRead(head, 0, seeing("storyboard")).events).toEqual([]);
    expect(studioLiveRead(head, 0, new Set(loadStudioStageRegistry().inPhaseOrder.map((stage) => stage.id))).events).toEqual([]);
  });

  test("the shot acceptance indexes are internal while its stage call and owner record notify their audiences", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    const callId = `call_${"a".repeat(32)}`;
    const candidateId = `cand_${"b".repeat(32)}`;
    const index = `${production}/shotAcceptanceCalls/${callId}`;
    const link = { format: "studio-shot-acceptance-call-v1", productionId: address.productionId, callId, candidateId };
    const fence = `${production}/shotAcceptanceState/readFence`;
    const fenceValue = { format: "studio-shot-acceptance-read-fence-v1", candidateId };
    for (const method of ["create", "set", "delete"] as const) {
      await live.transaction(async (tx) => {
        if (method === "delete") { tx.delete(index); tx.delete(fence); }
        else { tx[method](index, link); tx[method](fence, fenceValue); }
      });
      await live.flushLive();
    }
    let head = await readStudioLiveHead(db, address);
    expect(head.events).toEqual([]);
    for (const audience of ["all" as const, seeing("shot-plan"), seeing("storyboard")]) {
      expect(studioLiveRead(head, 0, audience)).toEqual({ events: [], position: 0, reset: false });
    }
    // The finalizer creates these records in the same transaction; only the stage call and owner acceptance are visible.
    await live.transaction(async (tx) => {
      tx.create(`${production}/stageCalls/shot-plan/records/${callId}`, { id: callId });
      tx.set(`${production}/stageCalls/shot-plan`, { callIds: [callId] });
      tx.create(index, link);
      tx.set(studioShotAcceptancePath(address, candidateId), { state: "recorded", ceilingMicros: 3000 });
    });
    await live.flushLive();
    head = await readStudioLiveHead(db, address);
    expect(studioLiveRead(head, 0, seeing("shot-plan")).events).toEqual([{ seq: 1, at: AT, stages: ["shot-plan"], kinds: ["call"] }]);
    expect(studioLiveRead(head, 0, seeing("storyboard")).events).toEqual([]);
    expect(studioLiveRead(head, 0, "all").events).toEqual([
      { seq: 1, at: AT, stages: ["shot-plan"], kinds: ["call"] },
      { seq: 2, at: AT, stages: "all", kinds: ["work"] },
    ]);
    expect(studioLiveRead(head, 0, new Set(loadStudioStageRegistry().inPhaseOrder.map((stage) => stage.id))).events)
      .toEqual([{ seq: 1, at: AT, stages: ["shot-plan"], kinds: ["call"] }]);
  });

  test("callExecutors records are registered as non-notifying and ride silently alongside their stage call", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    const callId = `call_${"c".repeat(32)}`;
    const executorPath = `${production}/callExecutors/${callId}`;
    const record = { format: "studio-call-executor-v1", productionId: address.productionId, callId, stageId: "shot-plan", executor: { choice: "assistant", revision: 0 } };
    expect(STUDIO_LIVE_FAMILIES.callExecutors).toMatchObject({ scope: "none", kind: "work" });
    expect(studioLiveTouchOf(executorPath, record)).toBeNull();
    for (const method of ["create", "set", "delete"] as const) {
      await live.transaction(async (tx) => {
        if (method === "delete") tx.delete(executorPath);
        else tx[method](executorPath, record);
      });
      await live.flushLive();
    }
    let head = await readStudioLiveHead(db, address);
    expect(head.events).toEqual([]);
    await live.transaction(async (tx) => {
      tx.create(`${production}/stageCalls/shot-plan/records/${callId}`, { id: callId });
      tx.set(`${production}/stageCalls/shot-plan`, { callIds: [callId] });
      tx.create(executorPath, record);
    });
    await live.flushLive();
    head = await readStudioLiveHead(db, address);
    expect(studioLiveRead(head, 0, seeing("shot-plan")).events).toEqual([{ seq: 1, at: AT, stages: ["shot-plan"], kinds: ["call"] }]);
    expect(studioLiveRead(head, 0, seeing("storyboard")).events).toEqual([]);
    expect(studioLiveRead(head, 0, "all").events).toEqual([{ seq: 1, at: AT, stages: ["shot-plan"], kinds: ["call"] }]);
  });

  test("C-D: decision-price creates, replacements and deletions invalidate only the named stage without record data", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    const path = `${production}/decisionPrices/shot-review-choose`;
    await live.transaction(async (tx) => { tx.create(path, { ceilingMicros: 3_000_000, secret: "private record" }); });
    await live.flushLive();
    await live.transaction(async (tx) => { tx.set(path, { ceilingMicros: 4_000_000, secret: "private replacement" }); });
    await live.flushLive();
    await live.transaction(async (tx) => { tx.delete(path); });
    await live.flushLive();
    await live.transaction(async (tx) => { tx.set(`${production}/decisionPrices/not-a-stage-accept`, { ceilingMicros: 5_000_000 }); });
    await live.flushLive();
    const head = await readStudioLiveHead(db, address);
    const member = studioLiveRead(head, 0, seeing("shot-review"));
    expect(member.events.map(({ stages, kinds }) => ({ stages, kinds }))).toEqual([
      { stages: ["shot-review"], kinds: ["work"] }, { stages: ["shot-review"], kinds: ["work"] }, { stages: ["shot-review"], kinds: ["work"] },
    ]);
    expect(studioLiveRead(head, 0, seeing("sources")).events).toEqual([]);
    expect(JSON.stringify(member)).not.toMatch(/ceilingMicros|private|3000000|4000000/);
    expect(head.events.filter((event) => event.stages === "owner")).toHaveLength(4);
  });

  test("a transaction leaves an entry for each set of stages it wrote to, kinds that wrote the same stages together, and a read or a failed write leaves none", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    await live.transaction(async (tx) => {
      tx.set(`${production}/stageNotes/storyboard`, { note: 1 });
      tx.set(`${production}/stageCalls/storyboard`, { call: 1 });
      tx.set(`${production}/stageCalls/sources`, { call: 2 });
      tx.set(`${production}/policy/00000000000000000002`, { team: 1 });
    });
    await live.flushLive();
    // Kinds are in the contract's order, an entry's stages in the registry's; a kind that touched two stages is one entry for both.
    expect(await entries(db)).toEqual([
      { seq: 1, at: AT, stages: inRegistryOrder("sources", "storyboard"), kinds: ["call"] },
      { seq: 2, at: AT, stages: ["storyboard"], kinds: ["note"] },
      { seq: 3, at: AT, stages: "all", kinds: ["team"] },
    ]);
    await live.transaction(async (tx) => { await tx.get(`${production}/stageNotes/storyboard`); });
    await expect(live.transaction(async (tx) => { tx.set(`${production}/stageNotes/storyboard`, { note: 2 }); throw new Error("refused"); })).rejects.toThrow("refused");
    await live.flushLive();
    expect((await entries(db)).length).toBe(3);
    await live.transaction(async (tx) => {
      tx.set(`${production}/stageNotes/storyboard`, { note: 3 });
      tx.set(`${production}/stageCalls/storyboard`, { call: 3 });
    });
    await live.flushLive();
    const events = await entries(db);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
    expect(events[3]).toEqual({ seq: 4, at: AT, stages: ["storyboard"], kinds: ["call", "note"] });
  });

  test("a call on one stage with its journal entry is one entry for that stage, and a write to bookkeeping alone leaves none", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    await live.transaction(async (tx) => {
      tx.set(`${production}/stageCalls/brief`, { call: 1 });
      tx.set(`${production}/studioWork/acts`, { journal: 1 });
    });
    await live.transaction(async (tx) => { tx.set(`${production}/studioWork/afterWork`, { scheduled: 1 }); });
    await live.flushLive();
    expect(await entries(db)).toEqual([{ seq: 1, at: AT, stages: ["brief"], kinds: ["call"] }]);
  });

  test("an agent claim on one stage is one entry for that stage and its index leaves none, and a record nobody understands is the owner's alone", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    // What a claim writes (agent-work.ts): the work record, which names its stage, and the index of open work.
    await live.transaction(async (tx) => {
      tx.set(`${production}/agentWork/${b64("work_one")}`, { stageId: "brief", state: "claimed" });
      tx.set(`${production}/agentWorkIndex/current`, { open: [{ stageId: "brief" }] });
    });
    await live.transaction(async (tx) => {
      tx.set(`${production}/stageNotes/storyboard`, { note: 1 });
      tx.set(`${production}/invitations/inv_one`, { invited: 1 });
      tx.set(`${production}/a-new-family/one`, { anything: 1 });
    });
    await live.flushLive();
    const head = await readStudioLiveHead(db, address);
    expect(head.events).toEqual([
      { seq: 1, at: AT, stages: ["brief"], kinds: ["work"] },
      { seq: 2, at: AT, stages: ["storyboard"], kinds: ["note"] },
      { seq: 3, at: AT, stages: "owner", kinds: ["team", "work"] },
    ]);
    // A person who sees storyboard and not brief is told of the note on storyboard, and of nothing the claim or the owner's own did.
    expect(studioLiveRead(head, 0, seeing("storyboard"))).toEqual({ events: [{ seq: 2, at: AT, stages: ["storyboard"], kinds: ["note"] }], position: 2, reset: false });
    expect(studioLiveRead(head, null, seeing("sources"))).toEqual({ events: [], position: 0, reset: false });
    expect(studioLiveRead(head, 0, "all").events.map((event) => [event.stages, event.kinds])).toEqual([[["brief"], ["work"]], [["storyboard"], ["note"]], ["all", ["team", "work"]]]);
  });

  test("kinds that changed different stages are different entries, so a person is never told a kind that only a stage they may not see changed", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    await live.transaction(async (tx) => {
      tx.set(`${production}/stageNotes/brief`, { note: 1 });
      tx.set(`${production}/stageCalls/storyboard`, { call: 1 });
    });
    await live.flushLive();
    const head = await readStudioLiveHead(db, address);
    expect(head.events).toEqual([
      { seq: 1, at: AT, stages: ["storyboard"], kinds: ["call"] },
      { seq: 2, at: AT, stages: ["brief"], kinds: ["note"] },
    ]);
    const approver = studioLiveRead(head, null, seeing("storyboard"));
    expect(approver).toEqual({ events: [], position: 1, reset: false });
    const told = studioLiveRead(head, 0, seeing("storyboard"));
    expect(told.events).toEqual([{ seq: 1, at: AT, stages: ["storyboard"], kinds: ["call"] }]);
    expect(JSON.stringify(told)).not.toContain("note");
    expect(JSON.stringify(told)).not.toContain("brief");
  });

  test("only the attempt that committed is kept when the store runs the body again", async () => {
    const db = new MemoryStateDatabase();
    const retrying: StateDatabase = {
      get: db.get.bind(db), listActions: db.listActions.bind(db),
      transaction: async (body) => {
        try { return await db.transaction(body); } catch { return db.transaction(body); }
      },
    };
    const live = withStudioLiveFeed(retrying, { clock });
    let attempt = 0;
    await live.transaction(async (tx) => {
      attempt++;
      if (attempt === 1) {
        tx.set(`${production}/stageNotes/storyboard`, { first: true });
        throw new Error("conflict");
      }
      tx.set(`${production}/stageCalls/sources`, { second: true });
    });
    await live.flushLive();
    expect(await entries(db)).toEqual([{ seq: 1, at: AT, stages: ["sources"], kinds: ["call"] }]);
  });

  test("a change to two productions leaves an entry in each, and the entries never record themselves", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    const other = { accountId: "acct-owner", productionId: "prod-two" };
    await live.transaction(async (tx) => {
      tx.set(`${production}/stageNotes/storyboard`, 1);
      tx.set(`${hostedProductionPath(other.accountId, other.productionId)}/stageNotes/sources`, 1);
    });
    await live.flushLive();
    expect((await entries(db)).map((event) => event.stages)).toEqual([["storyboard"]]);
    expect((await readStudioLiveHead(db, other)).events.map((event) => event.stages)).toEqual([["sources"]]);
  });

  test("an entry stays while it is among the newest twenty of any place it names, and the newest that left each place is recorded", async () => {
    const db = new MemoryStateDatabase();
    for (let index = 0; index < STUDIO_LIVE_RING + 5; index++) await bumpStudioLive(db, address, { stages: ["storyboard"], kinds: ["note"] }, { clock });
    await bumpStudioLive(db, address, { stages: ["brief"], kinds: ["note"] }, { clock });
    await bumpStudioLive(db, address, { stages: ["storyboard", "sources"], kinds: ["artifact"] }, { clock });
    const head = await readStudioLiveHead(db, address);
    expect(head.seq).toBe(STUDIO_LIVE_RING + 7);
    // Storyboard was named by entries 1 to 25 and by 27: the newest twenty are 7 to 25 and 27, so 1 to 6 left. Brief and sources hold theirs.
    expect(head.events.map((event) => event.seq)).toEqual(Array.from({ length: STUDIO_LIVE_RING + 1 }, (_, index) => index + 7));
    expect(head.evicted).toEqual({ all: 0, owner: 0, stages: { storyboard: 6 } });
    expect(validateStudioLiveHead(head).valid).toBe(true);
  });

  test("an entry that names two places stays for the quieter one, and a head that records that is still valid", async () => {
    const db = new MemoryStateDatabase();
    await bumpStudioLive(db, address, { stages: ["storyboard", "sources"], kinds: ["artifact"] }, { clock });
    for (let index = 0; index < STUDIO_LIVE_RING + 5; index++) await bumpStudioLive(db, address, { stages: ["storyboard"], kinds: ["note"] }, { clock });
    const head = await readStudioLiveHead(db, address);
    // Entries 2 to 6 left storyboard, so storyboard's position is 6; entry 1 is older than that and is still held, for sources.
    expect(head.events[0]!.seq).toBe(1);
    expect(head.evicted).toEqual({ all: 0, owner: 0, stages: { storyboard: 6 } });
    expect(validateStudioLiveHead(head).valid).toBe(true);
    expect(studioLiveRead(head, 0, seeing("sources"))).toEqual({ events: [{ seq: 1, at: AT, stages: ["sources"], kinds: ["artifact"] }], position: 1, reset: false });
    // Someone who sees storyboard, and has missed more than twenty entries of it, reads afresh; that the oldest is still held changes nothing.
    expect(studioLiveRead(head, 0, seeing("storyboard")).reset).toBe(true);
  });

  test("a head that is not valid is an error, never an empty ring", async () => {
    const db = new MemoryStateDatabase();
    const head = { schemaVersion: 1, format: "studio-live-head-v1", seq: 3, evicted: { all: 0, owner: 0, stages: {} }, events: [] };
    await db.transaction(async (tx) => { tx.set(studioLiveHeadPath(address), { ...head, events: [{ seq: 3, at: AT, stages: "all", kinds: ["work"] }] }); });
    await expect(readStudioLiveHead(db, address)).resolves.toMatchObject({ seq: 3 });
    await db.transaction(async (tx) => { tx.set(studioLiveHeadPath(address), { ...head, seq: 4, events: [{ seq: 3, at: AT, stages: "all", kinds: ["work"] }] }); });
    await expect(readStudioLiveHead(db, address)).rejects.toThrow("the live head is invalid");
    const { evicted: _evicted, ...old } = head;
    await db.transaction(async (tx) => { tx.set(studioLiveHeadPath(address), old); });
    await expect(readStudioLiveHead(db, address)).rejects.toThrow("the live head is invalid");
  });

  test("a bump that fails three times is logged once without the production's name and never fails the write", async () => {
    const db = new MemoryStateDatabase();
    let calls = 0;
    const flaky: StateDatabase = {
      get: db.get.bind(db), listActions: db.listActions.bind(db),
      transaction: (body) => (++calls === 1 ? db.transaction(body) : Promise.reject(new Error("the store is down"))),
    };
    const live = withStudioLiveFeed(flaky, { clock });
    const lines: string[] = [];
    const original = console.log;
    console.log = (...parts: unknown[]) => { lines.push(parts.join(" ")); };
    try {
      await live.transaction(async (tx) => { tx.set(`${production}/stageNotes/storyboard`, 1); });
      await live.flushLive();
    } finally {
      console.log = original;
    }
    expect(calls).toBe(4);
    expect(lines.length).toBe(1);
    const logged = JSON.parse(lines[0]!) as { event: string; production: string };
    expect(logged.event).toBe("live_bump_failed");
    expect(logged.production).toMatch(/^[0-9a-f]{12}$/);
    expect(lines[0]).not.toContain(address.productionId);
  });

  test("the body a caller passes keeps its name at the store, and a store wrapped twice is wrapped once", async () => {
    const db = new MemoryStateDatabase();
    const names: string[] = [];
    const watching: StateDatabase = {
      get: db.get.bind(db), listActions: db.listActions.bind(db),
      transaction: (body) => { names.push(body.name); return db.transaction(body); },
    };
    const live = withStudioLiveFeed(watching, { clock });
    await live.transaction(async function pinStageNoteMutation(tx) { tx.set(`${production}/stageNotes/storyboard`, 1); });
    await live.flushLive();
    expect(names[0]).toBe("pinStageNoteMutation");
    // The entry is itself a transaction at the store, under its own name, and records nothing.
    expect(names.length).toBe(2);
    expect(withStudioLiveFeed(live, { clock: () => 0 })).toBe(live);
    await withStudioLiveFeed(live, { clock }).transaction(async (tx) => { tx.set(`${production}/stageNotes/sources`, 1); });
    await live.flushLive();
    expect((await entries(db)).map((event) => event.seq)).toEqual([1, 2]);
  });

  test("what the feed wraps is still reachable, and a check on the kind of store sees through it", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    expect(studioLiveInner(live)).toBe(db);
    expect(studioLiveInner(db)).toBe(db);
    const simulated = async () => true;
    const runtime = (store: StateDatabase): StudioRuntime => ({ db: store, testOnlySimulatedHoldWriterCutover: simulated }) as unknown as StudioRuntime;
    expect(await live.transaction((tx) => hasStudioHoldWriterCutover(runtime(live), tx))).toBe(true);
    const notMemory: StateDatabase = { get: db.get.bind(db), listActions: db.listActions.bind(db), transaction: db.transaction.bind(db) };
    expect(await withStudioLiveFeed(notMemory, { clock }).transaction((tx) => hasStudioHoldWriterCutover(runtime(withStudioLiveFeed(notMemory, { clock })), tx))).toBe(false);
  });
});

describe("what a person is told of the log", () => {
  /** A production whose log has seen these entries, in order. `brief` is a stage the person under test may not see. */
  async function logged(changes: readonly { readonly stages: "all" | "owner" | readonly StageId[]; readonly kinds: readonly ("artifact" | "call" | "note" | "team" | "work" | "import")[] }[]) {
    const db = new MemoryStateDatabase();
    for (const change of changes) await bumpStudioLive(db, address, change, { clock });
    return db;
  }
  const quiet: StudioLiveVisible = seeing("storyboard", "sources");

  test("a person who has been told nothing stands at the newest entry that concerns them and is sent none", async () => {
    const db = await logged([{ stages: ["brief"], kinds: ["note"] }, { stages: ["storyboard"], kinds: ["artifact"] }, { stages: ["brief"], kinds: ["call"] }]);
    expect(await readStudioLiveChanges(db, address, null, quiet)).toEqual({ events: [], position: 2, reset: false });
    expect(await readStudioLiveChanges(db, address, null, seeing("brief"))).toEqual({ events: [], position: 3, reset: false });
    expect(await readStudioLiveChanges(db, address, null, "all")).toEqual({ events: [], position: 3, reset: false });
    expect(await readStudioLiveChanges(db, address, null, seeing("sources"))).toEqual({ events: [], position: 0, reset: false });
  });

  test("a write the person may not see moves nothing they are sent: not their position, not an entry, not a reset, however many there are", async () => {
    const db = await logged([{ stages: ["storyboard"], kinds: ["artifact"] }]);
    const before = await readStudioLiveChanges(db, address, 1, quiet);
    expect(before).toEqual({ events: [], position: 1, reset: false });
    const baseline = await readStudioLiveChanges(db, address, null, quiet);
    const unread = await readStudioLiveChanges(db, address, 0, quiet);
    expect(unread).toEqual({ events: [{ seq: 1, at: AT, stages: ["storyboard"], kinds: ["artifact"] }], position: 1, reset: false });
    for (let index = 0; index < STUDIO_LIVE_RING * 10; index++) await bumpStudioLive(db, address, { stages: ["brief"], kinds: ["note"] }, { clock });
    // Two hundred writes they cannot see have gone by: the log holds twenty of them, and their entry is still held and still sent.
    expect((await readStudioLiveHead(db, address)).events.filter((event) => event.stages !== "all" && event.stages[0] === "brief").length).toBe(STUDIO_LIVE_RING);
    expect(await readStudioLiveChanges(db, address, 1, quiet)).toEqual(before);
    expect(await readStudioLiveChanges(db, address, null, quiet)).toEqual(baseline);
    expect(await readStudioLiveChanges(db, address, 0, quiet)).toEqual(unread);
  });

  test("what a person is told, and whether they are told to read afresh, is the same with or without the writes they may not see", async () => {
    const plain = new MemoryStateDatabase();
    const noisy = new MemoryStateDatabase();
    const writes = STUDIO_LIVE_RING + 10;
    const hidden = 7;
    for (let index = 0; index < writes; index++) {
      await bumpStudioLive(plain, address, { stages: ["storyboard"], kinds: ["note"] }, { clock });
      await bumpStudioLive(noisy, address, { stages: ["storyboard"], kinds: ["note"] }, { clock });
      for (let extra = 0; extra < hidden; extra++) await bumpStudioLive(noisy, address, { stages: ["brief"], kinds: ["note"] }, { clock });
    }
    const [plainHead, noisyHead] = [await readStudioLiveHead(plain, address), await readStudioLiveHead(noisy, address)];
    // The person was last told the entry for the k-th write they may see, whose number in each log is theirs to have.
    const lastToldAfter = (log: "plain" | "noisy", written: number): number => (written === 0 ? 0 : log === "plain" ? written : (written - 1) * (hidden + 1) + 1);
    const outcomes: string[] = [];
    for (const missed of [0, 1, 5, STUDIO_LIVE_RING - 1, STUDIO_LIVE_RING, STUDIO_LIVE_RING + 1, writes]) {
      const asPlain = studioLiveRead(plainHead, lastToldAfter("plain", writes - missed), seeing("storyboard"));
      const asNoisy = studioLiveRead(noisyHead, lastToldAfter("noisy", writes - missed), seeing("storyboard"));
      expect([missed, asNoisy.reset, asNoisy.events.map((event) => [event.stages, event.kinds])])
        .toEqual([missed, asPlain.reset, asPlain.events.map((event) => [event.stages, event.kinds])]);
      // And what they are told is exactly what concerns them: twenty missed are sent, twenty-one are a reset.
      expect(asPlain.reset).toBe(missed > STUDIO_LIVE_RING);
      expect(asPlain.events.length).toBe(asPlain.reset ? 0 : missed);
      outcomes.push(`${missed}:${asPlain.reset}`);
    }
    expect(outcomes.length).toBe(7);
  });

  test("an entry for the owner alone is told, as one that names every stage, to a person who may see every stage and to nobody else", async () => {
    const db = await logged([{ stages: ["storyboard"], kinds: ["artifact"] }, { stages: "owner", kinds: ["work"] }]);
    for (let index = 0; index < STUDIO_LIVE_RING * 3; index++) await bumpStudioLive(db, address, { stages: "owner", kinds: ["team"] }, { clock });
    const head = await readStudioLiveHead(db, address);
    expect(head.events.filter((event) => event.stages === "owner").length).toBe(STUDIO_LIVE_RING);
    expect(head.evicted.owner).toBeGreaterThan(0);
    expect(validateStudioLiveHead(head).valid).toBe(true);
    // The member's position and what they are sent are those of the one entry that concerns them, however many the owner's own are.
    expect(studioLiveRead(head, 0, quiet)).toEqual({ events: [{ seq: 1, at: AT, stages: ["storyboard"], kinds: ["artifact"] }], position: 1, reset: false });
    expect(studioLiveRead(head, 1, quiet)).toEqual({ events: [], position: 1, reset: false });
    expect(JSON.stringify(studioLiveRead(head, 0, quiet))).not.toContain("owner");
    // The owner is told the ones that are held, as entries for every stage, and told to read afresh for the ones that left.
    const told = studioLiveRead(head, head.seq - 3, "all");
    expect(told.events.map((event) => [event.stages, event.kinds])).toEqual([["all", ["team"]], ["all", ["team"]], ["all", ["team"]]]);
    expect(studioLiveRead(head, 1, "all").reset).toBe(true);
  });

  test("the next entry they may see arrives as an entry, not a reset, however many they may not see came between", async () => {
    const db = await logged([{ stages: ["storyboard"], kinds: ["artifact"] }]);
    for (let index = 0; index < STUDIO_LIVE_RING * 2; index++) await bumpStudioLive(db, address, { stages: ["brief"], kinds: ["note"] }, { clock });
    await bumpStudioLive(db, address, { stages: ["sources"], kinds: ["call"] }, { clock });
    const head = await readStudioLiveHead(db, address);
    expect(studioLiveRead(head, 1, quiet)).toEqual({ events: [{ seq: head.seq, at: AT, stages: ["sources"], kinds: ["call"] }], position: head.seq, reset: false });
  });

  test("an entry they had not been told is a reset once more than twenty that concern them came after it, and only then", async () => {
    const db = await logged([{ stages: ["storyboard"], kinds: ["artifact"] }, { stages: ["sources"], kinds: ["call"] }]);
    for (let index = 0; index < STUDIO_LIVE_RING; index++) await bumpStudioLive(db, address, { stages: ["storyboard"], kinds: ["note"] }, { clock });
    const head = await readStudioLiveHead(db, address);
    // Storyboard was named by entry 1 and by 3 to 22: twenty-one, so entry 1 has left. Sources holds entry 2.
    expect(head.events[0]!.seq).toBe(2);
    expect(head.evicted).toEqual({ all: 0, owner: 0, stages: { storyboard: 1 } });
    // The person at 0 missed entry 1, which is gone. The person at 1 missed twenty-one that are held: more than twenty. The person at 2 missed twenty.
    expect(studioLiveRead(head, 0, quiet)).toEqual({ events: [], position: 22, reset: true });
    expect(studioLiveRead(head, 1, quiet)).toEqual({ events: [], position: 22, reset: true });
    expect(studioLiveRead(head, 2, quiet).events.length).toBe(STUDIO_LIVE_RING);
    expect(studioLiveRead(head, 2, quiet).reset).toBe(false);
    // The one who sees only storyboard missed twenty at 1, and lost entry 1 at 0.
    expect(studioLiveRead(head, 1, seeing("storyboard")).events.length).toBe(STUDIO_LIVE_RING);
    expect(studioLiveRead(head, 0, seeing("storyboard")).reset).toBe(true);
  });

  test("a cursor ahead of the log, such as one made up, is a reset", async () => {
    const db = await logged([{ stages: ["storyboard"], kinds: ["artifact"] }]);
    expect(await readStudioLiveChanges(db, address, 9, quiet)).toEqual({ events: [], position: 1, reset: true });
    expect(await readStudioLiveChanges(db, address, 2, "all")).toEqual({ events: [], position: 1, reset: true });
    expect(await readStudioLiveChanges(db, address, 1, "all")).toEqual({ events: [], position: 1, reset: false });
  });

  test("an entry that names every stage reaches every person, and one that names several is cut to the ones they may see", async () => {
    const db = await logged([{ stages: "all", kinds: ["team"] }, { stages: ["brief", "storyboard"], kinds: ["artifact"] }, { stages: ["brief"], kinds: ["note"] }]);
    const head = await readStudioLiveHead(db, address);
    expect(studioLiveRead(head, 0, quiet).events).toEqual([
      { seq: 1, at: AT, stages: "all", kinds: ["team"] },
      { seq: 2, at: AT, stages: ["storyboard"], kinds: ["artifact"] },
    ]);
    expect(studioLiveRead(head, 0, "all").events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(studioLiveRead(head, 0, seeing("brief")).events.map((event) => event.stages)).toEqual(["all", ["brief"], ["brief"]]);
    expect(studioLiveLastVisible(head, seeing("sources"))).toBe(1);
    expect(cutStudioLiveEvent({ seq: 2, at: AT, stages: ["brief"], kinds: ["note"] }, quiet)).toBeNull();
    expect(cutStudioLiveEvent({ seq: 2, at: AT, stages: "all", kinds: ["team"] }, quiet)).toEqual({ seq: 2, at: AT, stages: "all", kinds: ["team"] });
    // An entry for the owner alone is told to nobody who may not see every stage, and to those who may, as one that names them all.
    expect(cutStudioLiveEvent({ seq: 3, at: AT, stages: "owner", kinds: ["work"] }, quiet)).toBeNull();
    expect(cutStudioLiveEvent({ seq: 3, at: AT, stages: "owner", kinds: ["work"] }, "all")).toEqual({ seq: 3, at: AT, stages: "all", kinds: ["work"] });
  });

  test("the position of a person who has been told nothing is the newest entry that concerns them, whatever else was written", async () => {
    const db = await logged([{ stages: ["sources"], kinds: ["call"] }]);
    for (let index = 0; index < STUDIO_LIVE_RING + 1; index++) await bumpStudioLive(db, address, { stages: ["brief"], kinds: ["note"] }, { clock });
    const head = await readStudioLiveHead(db, address);
    expect(studioLiveLastVisible(head, seeing("sources"))).toBe(1);
    expect(studioLiveLastVisible(head, "all")).toBe(head.seq);
    expect(studioLiveRead(head, 1, seeing("sources"))).toEqual({ events: [], position: 1, reset: false });
  });
});

describe("a call recorded by the engine", () => {
  const viewOptions: StudioStageViewOptions = { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: false, timeZone: "UTC" };

  test("is one entry for the stage it was made on, and the act journal written with it is bookkeeping that tells no one anything", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    const owner = { kind: "person" as const, accountId: "acct_live_owner" };
    const where = { accountId: owner.accountId, productionId: "studio-live-call" };
    await seedStudioStarter(db, where, owner, { clock });
    await ensureStudioTitle(db, where, "A production");
    const rt = {
      db: live, agentReadiness: fixedAgentReadiness(), interpreter: null, isProven: createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir())),
      clock, leaseMs: 60_000, maxClockSkewMs: 1_000,
    } as StudioRuntime;
    const view = await readStudioStageCallView(rt, where, owner, "brief", viewOptions);
    await recordStageCall(rt, where, { person: owner, call: "accept", clientViewDigest: view.viewDigest, view });
    await live.flushLive();
    // The call really did write the act journal in the same transaction, and the journal is the only thing that is not the stage's own.
    expect(await readStudioActJournal(db, where)).not.toBeNull();
    const head = await readStudioLiveHead(db, where);
    expect(head.events).toEqual([{ seq: 1, at: AT, stages: ["brief"], kinds: ["call"] }]);
    // A person who may not see the brief is told nothing, and stands where they stood.
    expect(studioLiveRead(head, 0, seeing("storyboard"))).toEqual({ events: [], position: 0, reset: false });
    expect(studioLiveRead(head, null, seeing("storyboard"))).toEqual({ events: [], position: 0, reset: false });
    expect(studioLiveRead(head, 0, seeing("brief")).events).toEqual([{ seq: 1, at: AT, stages: ["brief"], kinds: ["call"] }]);
  });
});

describe("who is on the stages", () => {
  test("a person stays 75 seconds, once, and the ones whose time runs out first go when more than twenty are there", async () => {
    const db = new MemoryStateDatabase();
    let now = clock();
    const options = { clock: () => now };
    await writeStudioPresence(db, address, { accountId: "viewer-a", stageId: "storyboard" }, options);
    now += 30_000;
    await writeStudioPresence(db, address, { accountId: "viewer-b", stageId: null }, options);
    await writeStudioPresence(db, address, { accountId: "viewer-a", stageId: "sources" }, options);
    expect(await readStudioPresence(db, address, now)).toEqual([{ accountId: "viewer-b", stageId: null }, { accountId: "viewer-a", stageId: "sources" }]);
    now += 20_000;
    await writeStudioPresence(db, address, { accountId: "viewer-c", stageId: null }, options);
    // The first two ran out at 105 seconds; the third was there at 50 and has until 125.
    now += 56_000;
    expect((await readStudioPresence(db, address, now)).map((viewer) => viewer.accountId)).toEqual(["viewer-c"]);
    now += 20_000;
    expect(await readStudioPresence(db, address, now)).toEqual([]);
    for (let index = 0; index < 25; index++) {
      now += 1000;
      await writeStudioPresence(db, address, { accountId: `crowd-${String(index).padStart(2, "0")}`, stageId: null }, options);
    }
    const crowd = await readStudioPresence(db, address, now);
    expect(crowd.length).toBe(20);
    expect(crowd[0]?.accountId).toBe("crowd-05");
    expect(crowd.at(-1)?.accountId).toBe("crowd-24");
  });

  test("a record that is not valid names nobody, and presence is kept outside the production's records", async () => {
    const db = new MemoryStateDatabase();
    await db.transaction(async (tx) => { tx.set(studioPresencePath(address), { viewers: "everyone" }); });
    expect(await readStudioPresence(db, address, clock())).toEqual([]);
    expect(studioPresencePath(address)).toMatch(/^studioPresence\/[0-9a-f]{64}$/);
    expect(studioLiveTouchOf(studioPresencePath(address))).toBeNull();
  });
});
