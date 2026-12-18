import { describe, expect, test } from "bun:test";
import type { StageNoteAnchor } from "../../../core/src/studio/stage-note.ts";
import type { StudioReviewSource } from "../../../core/src/studio/review-media.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { STUDIO_STAGE_NOTE_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { studioMediaRef } from "../../src/hosted/studio/media-store.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { scopeStudioStageView, studioMemberViewDigest } from "../../src/hosted/studio/scope.ts";
import { answerStageNote, noteStates, readStageBinding, readStageCalls, readStageNoteSends, readStageNotes, recordStageCall, studioStageNotePath, studioStageNotesHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { readStudioProductionFrame, readStudioStageCallView, readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { STUDIO_STAGE_MODULES } from "../../src/hosted/studio/stages/index.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import type { StudioStageModule } from "../../src/hosted/studio/stages/generic.ts";
import { ADDRESS, OWNER, clock, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";

const options = { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
const still = { artifactId: "shot-still/SH001/v1", revision: 1, digest: studioDigest("still") };
const source = (version: number): StudioReviewSource => ({
  schemaVersion: 1, productionId: ADDRESS.productionId, stageId: "pages", version, label: `Version ${version}`, title: "Script",
  rate: 30, frames: 30, programs: [{ key: "DEFAULT_MEDIA", digest: studioDigest("program"), mediaType: "video/mp4" }],
  tracks: [{
    id: "V1", kind: "Video", label: "Picture", items: [{
      id: "SH001", label: "Shot one", description: null, start: 0, duration: 30,
      source: { artifactId: "take/SH001", revision: 1, digest: studioDigest(version < 3 ? "take-one" : "take-two"), start: 0, duration: 30 }
    }]
  }],
  markers: [], joins: null,
});

describe("note words in stage projections", () => {
  test("stored anchor kinds, revision comparison, unanswered lines and the member digest", async () => {
    const db = await startedProduction();
    await db.transaction(async (tx) => {
      tx.create(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Review notes" });
    });
    const rt = runtimeOver(db, null);
    const call = await readStudioStageCallView(rt, ADDRESS, OWNER, "pages", options);
    const anchors: readonly [string, StageNoteAnchor | null, string][] = [
      ["none", null, "Not pinned"],
      ["frame", { kind: "frame", frame: 42 }, "Frame 42"],
      ["time", { kind: "time", ms: 61000 }, "1:01"],
      ["region", { kind: "region", frame: 0, x: 0.1, y: 0.2, width: 0.3, height: 0.4, artifact: still }, "Part of the still for SH001"],
      ["object", { kind: "object", objectId: "SH001", digest: still.digest }, "SH001"],
      ["line", { kind: "line", artifactId: "script", revision: 1, path: "/lines/0/text", range: { from: 0, to: 6 } }, 'Line 1: "Mornin"'],
      ["moment", { kind: "timeline", start: 15, duration: 1, rate: 30, track: null, trackLabel: null, item: null, itemLabel: null }, "00:00:00:15"],
      ["shot", { kind: "timeline", start: 0, duration: 30, rate: 30, track: "V1", trackLabel: "Picture", item: "SH001", itemLabel: "Shot one" }, "Shot one, picture, 00:00:00:00 to 00:00:00:29"],
    ];
    await db.transaction(async (tx) => {
      for (const [id, anchor] of anchors) tx.create(studioStageNotePath(ADDRESS, "pages", `note_${id}`), {
        schemaVersion: 1, id: `note_${id}`, productionId: ADDRESS.productionId, stageId: "pages",
        madeOn: { version: call.version, bindingDigest: call.binding.digest }, anchor, author: OWNER,
        body: `Review ${id}`, createdAt: new Date(clock() - 1).toISOString(),
      });
      tx.create(studioStageNotesHeadPath(ADDRESS, "pages"), {
        format: STUDIO_STAGE_NOTE_HEAD_FORMAT,
        productionId: ADDRESS.productionId, stageId: "pages", notes: anchors.map(([id]) => ({ id: `note_${id}`, answer: false, withdrawal: false }))
      });
    });
    const modules = STUDIO_STAGE_MODULES as Record<string, StudioStageModule>;
    const original = modules["pages"]!;
    modules["pages"] = { ...original, reviewSource: async (_rt, _address, version) => source(version) };
    try {
      const first = await readStudioStageView(rt, ADDRESS, OWNER, "pages", options);
      for (const [id, , words] of anchors) expect(first.notes.find((item) => item.id === `note_${id}`)?.anchorWords).toBe(words);
      expect(first.notes.find((note) => note.id === "note_line")).toMatchObject({ pointsAt: "same", pointsAtLine: null, unansweredLine: null });
      const beforeSend = await readStudioStageCallView(rt, ADDRESS, OWNER, "pages", options);
      await recordStageCall(rt, ADDRESS, { person: OWNER, call: "send_back", clientViewDigest: beforeSend.viewDigest, view: beforeSend });
      const script = await readStudioArtifact(db, { ...ADDRESS, artifactId: "script" });
      if (script?.content === null || script === null || Array.isArray(script.content) || typeof script.content !== "object") throw new Error("starter script missing");
      const scenes = script.content["scenes"];
      if (!Array.isArray(scenes) || !scenes[0] || typeof scenes[0] !== "object" || Array.isArray(scenes[0])) throw new Error("starter scene missing");
      const content: Json = { ...script.content, scenes: [{ ...scenes[0], heading: "A revised heading" }, ...scenes.slice(1)] };
      await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "script", type: "script", baseRevision: 1, content, author: OWNER, origin: "human_edit", summary: "Revised heading." }, { clock: () => clock() + 1 });
      const second = await readStudioStageView(rt, ADDRESS, OWNER, "pages", options);
      const line = second.notes.find((note) => note.id === "note_line")!;
      const shot = second.notes.find((note) => note.id === "note_shot")!;
      expect(line).toMatchObject({ anchorWords: "Line 1", pointsAt: "same", pointsAtLine: "Version 2 still shows what this points at.", unansweredIn: 2, unansweredLine: "Not answered in version 2" });
      expect(shot.pointsAtLine).toBe("Version 2 still shows what this points at.");
      expect(second.notes.find((note) => note.id === "note_moment")?.pointsAtLine).toBeNull();

      const calls = await readStageCalls(db, ADDRESS, "pages");
      const notes = noteStates(await readStageNotes(db, ADDRESS, "pages"), await readStageNoteSends(db, ADDRESS, "pages", calls));
      const current = await readStudioStageCallView(rt, ADDRESS, OWNER, "pages", options);
      const frame = await readStudioProductionFrame(rt, ADDRESS, OWNER, options);
      const member = { kind: "person" as const, accountId: "delegate-test" };
      const input = {
        access: {
          address: ADDRESS, person: member, viewer: { kind: "member" as const, role: "delegate" as const }, ownerEmail: "owner@example.test",
          authorization: { kind: "member" as const, email: "delegate@example.test", invitationId: "inv_delegate", policyVersion: 1 }
        },
        registry: loadStudioStageRegistry(), stage: second, frame, binding: current.binding, notes, shown: [], versionAuthors: new Map([[1, OWNER], [2, OWNER]]),
        callActor: null, memberDecision: null, hasPasskey: true, madeAuthor: OWNER, timeZone: "UTC"
      };
      const scoped = scopeStudioStageView(input);
      expect(scoped.notes.find((note) => note.id === "note_line")).toMatchObject({ pointsAtLine: line.pointsAtLine, unansweredLine: line.unansweredLine });
      expect("spend" in scoped).toBe(false);
      const changedLines = scopeStudioStageView({ ...input, stage: { ...second, notes: second.notes.map((note) => note.id === "note_line" ? { ...note, pointsAtLine: "different", unansweredLine: "different" } : note) } });
      expect(studioMemberViewDigest(changedLines, input)).not.toBe(studioMemberViewDigest(scoped, input));

      const lines = content["lines"];
      if (!Array.isArray(lines) || !lines[0] || typeof lines[0] !== "object" || Array.isArray(lines[0])) throw new Error("starter line missing");
      const changed: Json = { ...content, lines: [{ ...lines[0], text: "A different sentence." }, ...lines.slice(1)] };
      await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "script", type: "script", baseRevision: 2, content: changed, author: OWNER, origin: "human_edit", summary: "Revised line." }, { clock: () => clock() + 2 });
      const third = await readStudioStageView(rt, ADDRESS, OWNER, "pages", options);
      expect(third.notes.find((note) => note.id === "note_line")).toMatchObject({ anchorWords: "Line 1", pointsAt: "changed", pointsAtLine: "What this points at changed in version 3.", unansweredLine: "Not answered in version 3" });
      expect(third.notes.find((note) => note.id === "note_shot")?.pointsAtLine).toBe("What this points at changed in version 3.");
      await answerStageNote(rt, ADDRESS, { expectedEpoch: null, stageId: "pages", noteId: "note_line", author: OWNER, body: "Revised.", version: 3 });
      const answered = await readStudioStageView(rt, ADDRESS, OWNER, "pages", options);
      expect(answered.notes.find((note) => note.id === "note_line")).toMatchObject({ state: "answered", unansweredIn: null, unansweredLine: null });
    } finally { modules["pages"] = original; }
  }, 300_000);
});

test("cross-stage players refresh source and page pins and scope their authors", async () => {
  const db = await startedProduction();
  await db.transaction(async (tx) => {
    tx.create(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Review notes" });
  });
  const rt = runtimeOver(db, null);
  const registry = loadStudioStageRegistry();
  const member = { kind: "person" as const, accountId: "delegate-test" };
  const moment: StageNoteAnchor = { kind: "timeline", start: 15, duration: 1, rate: 30, track: null, trackLabel: null, item: null, itemLabel: null };
  const binding = {
    animatic: (await readStageBinding(db, ADDRESS, registry.byId.animatic)).binding,
    screening: (await readStageBinding(db, ADDRESS, registry.byId.screening)).binding,
  };
  await db.transaction(async (tx) => {
    for (const [stageId, entries] of [
      ["animatic", [{ id: "note_source", anchor: moment, author: OWNER }, { id: "note_frame", anchor: { kind: "frame", frame: 2 }, author: OWNER }]],
      ["screening", [{ id: "note_page", anchor: moment, author: member }, { id: "note_region", anchor: { kind: "region", frame: 0, x: 0, y: 0, width: 0.5, height: 0.5 }, author: OWNER }]],
    ] as const) {
      for (const entry of entries) tx.create(studioStageNotePath(ADDRESS, stageId, entry.id), {
        schemaVersion: 1, id: entry.id, productionId: ADDRESS.productionId, stageId,
        madeOn: { version: 1, bindingDigest: binding[stageId].digest }, anchor: entry.anchor, author: entry.author,
        body: `Review ${entry.id}`, createdAt: new Date(clock() - 1).toISOString(),
      });
      tx.create(studioStageNotesHeadPath(ADDRESS, stageId), {
        format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId,
        notes: entries.map((entry) => ({ id: entry.id, answer: false, withdrawal: false }))
      });
    }
  });
  const recordId = `rm_${"a".repeat(40)}`, timelineDigest = studioDigest("visible animatic timeline");
  const timeline = studioMediaRef({
    productionId: ADDRESS.productionId, stageId: "animatic", artifactId: recordId,
    revision: 1, digest: timelineDigest, kind: "timeline"
  });
  const made = {
    kind: "player" as const, madeBy: { maker: { kind: "system" as const, label: "Studio" }, at: new Date(clock()).toISOString() },
    player: {
      stageId: "animatic" as const, title: "Animatic", focus: "screening" as const, emphasize: [], shotDetails: false,
      range: null, current: 1, timelines: [{ version: 1, label: "Version 1", otio: timeline, media: {} }],
      pins: [], state: "ready" as const, line: "", records: []
    }, blocks: []
  };
  const modules = STUDIO_STAGE_MODULES as Record<string, StudioStageModule>;
  const previous = modules["screening"]!;
  modules["screening"] = { ...previous, made: async () => made };
  try {
    const page = await readStudioStageView(rt, ADDRESS, OWNER, "screening", options);
    if (page.made.kind !== "player") throw new Error("screening player missing");
    expect(page.made.player.pins.map((note) => note.id)).toEqual(["note_source", "note_page"]);
    expect(page.made.player.pins.map((note) => note.anchorWords)).toEqual(["00:00:00:15", "00:00:00:15"]);
    const again = await readStudioStageView(rt, ADDRESS, OWNER, "screening", options);
    if (again.made.kind !== "player") throw new Error("screening player missing after refresh");
    expect(again.made.player.pins.map((note) => note.id)).toEqual(["note_source", "note_page"]);
    const sourceView = await readStudioStageView(rt, ADDRESS, OWNER, "animatic", options);
    const sourceCalls = await readStageCalls(db, ADDRESS, "animatic");
    const sourceNotes = noteStates(await readStageNotes(db, ADDRESS, "animatic"), await readStageNoteSends(db, ADDRESS, "animatic", sourceCalls));
    const pageCalls = await readStageCalls(db, ADDRESS, "screening");
    const pageNotes = noteStates(await readStageNotes(db, ADDRESS, "screening"), await readStageNoteSends(db, ADDRESS, "screening", pageCalls));
    const frame = await readStudioProductionFrame(rt, ADDRESS, OWNER, options);
    const access = {
      address: ADDRESS, person: member, viewer: { kind: "member" as const, role: "delegate" as const }, ownerEmail: "owner@example.test",
      authorization: { kind: "member" as const, email: "delegate@example.test", invitationId: "inv_delegate", policyVersion: 1 }
    };
    const input = {
      access, registry, stage: page, frame, binding: binding.screening, notes: pageNotes, shown: [],
      playerSource: {
        address: ADDRESS, stageId: "animatic" as const,
        versions: [{ version: 1, recordId, digests: [timelineDigest], eligible: true }], notes: sourceView.notes, noteRecords: sourceNotes
      },
      versionAuthors: new Map(), callActor: null, memberDecision: null, hasPasskey: true, madeAuthor: null, timeZone: "UTC"
    };
    const delegate = scopeStudioStageView(input);
    if (delegate.made.kind !== "player") throw new Error("delegate player missing");
    expect(delegate.made.player.pins.map((note) => [note.id, note.author])).toEqual([
      ["note_source", "owner@example.test"], ["note_page", "You"],
    ]);
    const hidden = scopeStudioStageView({
      ...input, playerSource: {
        ...input.playerSource,
        versions: input.playerSource.versions.map((version) => ({ ...version, eligible: false }))
      }
    });
    expect(hidden.made.kind).toBe("nothing");
    expect(JSON.stringify(hidden)).not.toContain("note_source");
    expect(JSON.stringify(hidden)).not.toContain("note_page");
    const screener = scopeStudioStageView({ ...input, access: { ...access, viewer: { kind: "member", role: "screener" } } });
    expect(screener.made.kind).toBe("nothing");
  } finally { modules["screening"] = previous; }
}, 300_000);
