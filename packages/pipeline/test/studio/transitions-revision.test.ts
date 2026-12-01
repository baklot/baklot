import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { validateTransitionIntent } from "../../../core/src/studio/documents/transition-intent.ts";
import { syntheticPng } from "../../../providers/test/wire-fakes/png.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { publishJsonValue } from "../../src/hosted/state-values.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { assembleAgentContext } from "../../src/hosted/studio/agent-context.ts";
import { readStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { completeAgentCandidate } from "../../src/hosted/studio/agent-candidates.ts";
import { instructionsFor, loadStudioAgentTasks } from "../../src/hosted/studio/agent-instructions.ts";
import type { StudioAgentOutput } from "../../src/hosted/studio/agent-ports.ts";
import { readAgentWork, readAgentWorkIndex } from "../../src/hosted/studio/agent-records.ts";
import { agentWorkChallenge, claimAgentWork, recordAgentWorkSend } from "../../src/hosted/studio/agent-work.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { deriveStudioBoard } from "../../src/hosted/studio/board.ts";
import { studioArtifactIndexPath, studioArtifactPointerPath, studioArtifactRevisionPath, studioDigest, studioProductionScope, studioReviewDecisionPath, studioReviewHeadPath, studioReviewVersionPath, studioReviewVersionStatePath, studioSubjectKey, type StudioArtifactIndex } from "../../src/hosted/studio/contract.ts";
import { loadStudioBindingState, recompileStudioPlan } from "../../src/hosted/studio/controller.ts";
import { checkEditorialCandidate, editorialTransitionsAccepted } from "../../src/hosted/studio/editorial/candidate-check.ts";
import { studioPinStageNote, studioStageCall } from "../../src/hosted/studio/front-door.ts";
import { studioArtifactInputDigest, studioDecisionBinding } from "../../src/hosted/studio/graph.ts";
import { STUDIO_REVIEW_HEAD_FORMAT, STUDIO_REVIEW_VERSION_STATE_FORMAT } from "../../src/hosted/studio/kind.ts";
import { studioJoinRepairs } from "../../src/hosted/studio/joins/applicability.ts";
import { studioJoinsOf } from "../../src/hosted/studio/joins/joins.ts";
import { createStudioMediaStore } from "../../src/hosted/studio/media-store.ts";
import type { StudioReviewMediaTool } from "../../src/hosted/studio/media-ports.ts";
import { requestStudioReviewMedia, runStudioReviewMedia } from "../../src/hosted/studio/review-media.ts";
import { loadStudioReviewState } from "../../src/hosted/studio/review.ts";
import { readStageBinding, readStageCalls, stageCallState } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { studioStageModuleFor } from "../../src/hosted/studio/stages/modules.ts";
import { readStudioStageCallView, readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { ADDRESS, OWNER, clock, runtimeOver } from "./fixtures/change-harness.ts";
import { editorialFixture } from "./fixtures/editorial-engine.ts";
import { seedJoinsProduction } from "./fixtures/joins-world.ts";
import { f3Documents, seedF3 } from "./fixtures/produce-production.ts";
import { lockIntent } from "./fixtures/produce-flow.ts";

const id = "SH01~SH02", artifactId = `transition-intent/${id}`;
const legacy = { schemaVersion: 1, id, from: "SH01", to: "SH02", intent: "Let the next line start before the cut.", method: "cut", frames: 0, audioRelation: "j_cut" } as const;

test.each(["legacy", "match"] as const)("%s: a Transitions revision is accepted through the owner call", async (scenario) => {
  const db = new MemoryStateDatabase();
  const release = await seedJoinsProduction(db, ADDRESS.accountId, ADDRESS, "human");
  const store = createStudioMediaStore({
    db, bucket: "transitions-revision-test", driver: new MemoryGcsStorageDriver(), cacheDir: tmpdir(), probe: async (_source, _type, boundary) => {
    if (boundary) { await boundary.authorize(); boundary.signal().throwIfAborted(); await boundary.complete?.(); }
    return { durationSeconds: 6 };
    }
  });
  const tool: StudioReviewMediaTool = {
    async derive(input) {
      await input.send.authorize();
      input.send.signal().throwIfAborted();
      await input.send.complete?.();
      const copy = await store.put(input.owner, Buffer.from("review-copy"), "video/mp4", input.guard, input.send);
      const preview = await store.put(input.owner, Buffer.from("review-preview"), "image/jpeg", input.guard);
      const strip = await store.put(input.owner, Buffer.from("review-strip"), "image/jpeg", input.guard);
      const windows = [];
      for (const [index, item] of input.windows.entries()) {
        const file = await store.put(input.owner, Buffer.from(`review-window-${index}`), "video/mp4", input.guard, input.send);
        windows.push({ digest: file.digest, bytes: file.bytes, start: item.start, duration: Math.min(item.duration, 180 - item.start) });
      }
      return {
        kind: "review-media", sourceDigest: input.program.digest, probe: { frames: 180, rate: 30, width: 320, height: 180, audio: false, durationSeconds: 6 },
        sound: null, copy: { digest: copy.digest, bytes: copy.bytes, mediaType: "video/mp4", frames: 180, keyframeInterval: 15, bFrames: 0, moovFirst: true },
        windows, preview: { digest: preview.digest, bytes: preview.bytes, mediaType: "image/jpeg", width: 320, height: 180 },
        strip: { digest: strip.digest, bytes: strip.bytes, mediaType: "image/jpeg", width: 320, height: 180, frames: [0, 60, 120] }, tool: { name: "ffmpeg", version: "fixture" }
      };
    },
    async transcribe() { throw new Error("No audio to transcribe"); },
  };
  const rt = { ...runtimeOver(db, null), release, media: { store, tool, jobs: { async start() { return true; } }, async notify() {} } };
  const options = { reads: { release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
  try {
    const first = (await readStudioArtifact(db, { ...ADDRESS, artifactId: "shot-contract/SH01" }))!;
    const second = (await readStudioArtifact(db, { ...ADDRESS, artifactId: "shot-contract/SH02" }))!;
    const firstContent = first.content as Record<string, Json>, secondContent = second.content as Record<string, Json>;
    const { narration, ...withoutNarration } = firstContent;
    if (narration === undefined) throw new Error("fixture narration missing");
    for (const [shot, content] of [[first, withoutNarration], [second, { ...secondContent, narration }]] as const) {
      await writeStudioArtifact(db, {
        ...ADDRESS, artifactId: shot.revision.artifactId, type: "shot-contract", baseRevision: shot.revision.revision,
        content, author: OWNER, origin: "human_edit", summary: "Place narration on the incoming shot"
      }, { clock });
    }
    let matchDigest: string | null = null;
    if (scenario === "match") {
      const match = await writeStudioArtifact(db, {
        ...ADDRESS, artifactId: `transition/${id}`, type: "transition", baseRevision: null,
        content: { schemaVersion: 1, id, from: "SH01", to: "SH02", intent: "Match the shapes.", method: "match", frames: 0, correspondence: "graphic", audioRelation: "none" },
        author: OWNER, origin: "human_edit", summary: "Contract match"
      }, { clock });
      matchDigest = match.digest;
    }
    await recompileStudioPlan(db, ADDRESS, { clock });
    for (const shot of ["SH01", "SH02", "SH03", "SH04"]) {
      const artifact = `board-study/${shot}`, prior = await readStudioArtifact(db, { ...ADDRESS, artifactId: artifact });
      const input = studioArtifactInputDigest(await loadStudioBindingState(db, ADDRESS, release), artifact);
      if (!prior || !input.ok) throw new Error(`missing board input ${artifact}`);
      const image = await store.put({ ...ADDRESS, unitId: shot, operation: "join-test" }, syntheticPng(320, 180, "gradient"), "image/png");
      await writeStudioArtifact(db, {
        ...ADDRESS, artifactId: artifact, type: "board-study", baseRevision: prior.revision.revision, content: null,
        digest: image.digest, inputDigest: input.digest, inputs: [], author: { kind: "system", component: "join-test" }, origin: "transform", summary: "Study"
      }, { clock });
    }
    if (!await deriveStudioBoard(rt, ADDRESS, null)) throw new Error("board not derived");
    const subject = { kind: "production" } as const;
    const boardBinding = studioDecisionBinding(await loadStudioBindingState(db, ADDRESS, release), "board", subject);
    if (!boardBinding.ok) throw new Error(`board decision unavailable: ${boardBinding.reasons.join(", ")}`);
    const review = await loadStudioReviewState(db, ADDRESS), version = review.head?.nextVersion ?? 1;
    const sequence = (review.head?.sequence ?? 0) + 1, at = new Date(clock()).toISOString();
    await db.transaction(async (tx) => {
      tx.set(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Join revision" });
      tx.set(studioReviewHeadPath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_REVIEW_HEAD_FORMAT, productionId: ADDRESS.productionId, sequence, nextVersion: version + 1, current: { ...review.head?.current, [studioSubjectKey("board", subject)]: version } });
      tx.set(studioReviewVersionPath(ADDRESS.accountId, ADDRESS.productionId, version), { schemaVersion: 1, productionId: ADDRESS.productionId, stage: "board", subject, version, binding: boardBinding.binding, eligibleReviewersByRole: { approver: [OWNER] }, viewingDigests: [], workingDocumentsShown: [], policySnapshotVersion: 1, createdAt: at });
      tx.set(studioReviewVersionStatePath(ADDRESS.accountId, ADDRESS.productionId, version), { format: STUDIO_REVIEW_VERSION_STATE_FORMAT, version, openedAtProductionRevision: 0, decisionIds: ["board_approve_fixture"] });
      tx.set(studioReviewDecisionPath(ADDRESS.accountId, ADDRESS.productionId, "board_approve_fixture"), { schemaVersion: 1, id: "board_approve_fixture", version, digests: boardBinding.binding, actor: OWNER, createdAt: at, committedSequence: sequence, subject, stage: "board", policySnapshotVersion: 1, eligibilityAtDecision: { role: "approver", scope: "production", grantedAt: at }, credentialId: "test-key", challengeId: "challenge_1", decision: "approve" });
    });
    const oldAnimatic = (await readStudioArtifact(db, { ...ADDRESS, artifactId: "animatic" }))!;
    const program = await store.put({ ...ADDRESS, unitId: "animatic", operation: "join-test" }, Buffer.from("animatic program"), "video/mp4");
    const animatic = await writeStudioArtifact(db, {
      ...ADDRESS, artifactId: "animatic", type: "animatic", baseRevision: oldAnimatic.revision.revision,
      content: null, digest: program.digest, author: OWNER, origin: "human_edit", summary: "Animatic"
    }, { clock });
    const source = await studioStageModuleFor("bridges", "picture").reviewSource!(rt, ADDRESS, animatic.revision, "bridges", (address, digest) => store.stat(address, digest));
    if (source === null) throw new Error("animatic review source unavailable");
    const requested = await requestStudioReviewMedia(rt, ADDRESS, source, null);
    const reviewMedia = await runStudioReviewMedia(rt, ADDRESS, requested.id, { runner: "review-fixture" });
    expect(reviewMedia).toMatchObject({ state: "finished" });
    const previous = scenario === "legacy" ? legacy : { ...legacy, audioRelation: "none" as const };
    await writeStudioArtifact(db, { ...ADDRESS, artifactId, type: "transition-intent", baseRevision: null,
      content: scenario === "legacy" ? { ...legacy, audioOverlapFrames: 6 } : previous,
      author: OWNER, origin: "human_edit", summary: "Join" }, { clock });
    if (scenario === "legacy") {
      const published = await publishJsonValue(db, studioProductionScope(ADDRESS.accountId, ADDRESS.productionId), "studio-document", legacy);
      await db.transaction(async (tx) => {
        const pointerPath = studioArtifactPointerPath(ADDRESS.accountId, ADDRESS.productionId, artifactId);
        const pointer = (await tx.get<{ revision: number; digest: string }>(pointerPath))!;
        const revisionPath = studioArtifactRevisionPath(ADDRESS.accountId, ADDRESS.productionId, artifactId, pointer.revision);
        const revision = (await tx.get<Record<string, unknown>>(revisionPath))!;
        const indexPath = studioArtifactIndexPath(ADDRESS.accountId, ADDRESS.productionId, "transition-intent");
        const index = (await tx.get<StudioArtifactIndex>(indexPath))!;
        tx.set(pointerPath, { ...pointer, digest: published.digest }); tx.set(revisionPath, { ...revision, digest: published.digest });
        tx.set(indexPath, { ...index, entries: { ...index.entries, [artifactId]: { ...index.entries[artifactId]!, digest: published.digest } } });
      });
    } else {
      const before = await loadStudioBindingState(db, ADDRESS, release);
      if (!before.plan.ok || matchDigest === null) throw new Error("contract match missing");
      const selected = studioJoinsOf(before.plan.plan, before.artifacts);
      expect(selected.joins.find((join) => join.from === "SH01" && join.to === "SH02")?.kind).toBe("contract");
      expect(studioJoinRepairs(before).some((repair) => repair.joinId === id)).toBe(false);
      for (const origin of ["human_edit", "agent_proposal", "change_request", "transform"] as const) {
        await expect(writeStudioArtifact(db, { ...ADDRESS, artifactId, type: "transition-intent", baseRevision: 1,
          content: { ...previous, replacesContractDigest: matchDigest }, author: OWNER, origin, summary: "Forged replacement" }, { clock }))
          .rejects.toThrow("only an accepted Transitions revision may replace a contract match");
      }
    }
    let page = await readStudioStageView(rt, ADDRESS, OWNER, "bridges", options);
    if (scenario === "legacy") {
      expect(studioJoinRepairs(await loadStudioBindingState(db, ADDRESS, release)).map((repair) => repair.reason)).toContain("overlap_missing");
      expect(validateTransitionIntent(legacy).valid).toBe(false);
    }
    const note = await studioPinStageNote(rt, ADDRESS, { person: OWNER, stageId: "bridges", viewDigest: page.viewDigest,
      body: scenario === "legacy" ? `${id}: make the J-cut six frames.` : `${id}: replace the match with a six-frame dissolve.`, expectedEpoch: null }, options);
    let view = await readStudioStageCallView(rt, ADDRESS, OWNER, "bridges", options);
    if (view.startsDigest === undefined) throw new Error("Transitions revision has no price digest");
    await studioStageCall(rt, ADDRESS, { person: OWNER, stageId: "bridges", call: "send_back", viewDigest: view.viewDigest, startsDigest: view.startsDigest }, options);
    expect(await editorialTransitionsAccepted(rt, ADDRESS, await loadStudioBindingState(db, ADDRESS, release))).toBe(false);
    const workEntry = (await readAgentWorkIndex(db, ADDRESS)).open.find((entry) => entry.stageId === "bridges" && entry.kind === "revise");
    if (!workEntry) throw new Error(`Send back did not queue an editor revision: ${JSON.stringify({ journal: await readStudioActJournal(db, ADDRESS), calls: await readStageCalls(db, ADDRESS, "bridges"), binding: (await readStageBinding(db, ADDRESS, loadStudioStageRegistry().byId.bridges, release)).binding })}`);
    const proposed = (await readAgentWork(db, ADDRESS, workEntry.workId))!;
    expect(proposed.noteIds).toEqual([note.noteId]);
    const claimed = await claimAgentWork(rt, ADDRESS, { workId: proposed.workId, owner: "assistant:editor", taskFor: (stage) => loadStudioAgentTasks()[stage] });
    if (!claimed?.lease) throw new Error("the editor could not claim the revision");
    const assembled = await assembleAgentContext(rt, ADDRESS, claimed);
    if (assembled.kind !== "ready") throw new Error(`editor context held: ${assembled.detail}`);
    const sent = await recordAgentWorkSend(rt, ADDRESS, { workId: claimed.workId, lease: claimed.lease, instructionsDigest: instructionsFor(claimed).digest, context: assembled.context });
    const repaired = scenario === "legacy" ? { ...legacy, audioOverlapFrames: 6 }
      : { ...previous, method: "dissolve" as const, frames: 6 };
    expect(validateTransitionIntent(repaired).valid).toBe(true);
    const made: NonNullable<StudioAgentOutput["made"]> = { documents: [{ artifactId, operations: [{ op: "set", path: "", before: previous, value: repaired }] }], expectedEffects: ["Revise the join."] };
    const answers = [{ noteId: note.noteId, body: "The join is revised." }];
    const digestOf = (output: NonNullable<StudioAgentOutput["made"]>) => studioDigest({ ...output, documents: output.documents.map((document) => ({ ...document, operations: document.operations.map((operation) => ({ ...operation, from: operation.from ?? null })) })), answers });
    if (scenario === "match") {
      const forged: NonNullable<StudioAgentOutput["made"]> = { ...made, documents: [{ artifactId, operations: [{ op: "set", path: "", before: previous, value: { ...repaired, replacesContractDigest: matchDigest } }] }] };
      await expect(completeAgentCandidate(rt, ADDRESS, { lease: claimed.lease, output: {
        workId: claimed.workId, kind: "made", made: forged, answers, answerDigest: digestOf(forged),
        executor: { kind: "connected", provider: null, model: null, clientId: "editor", promptDigest: agentWorkChallenge(sent)! }
      } })).rejects.toThrow("candidate: invalid_join");
    }
    const answerDigest = digestOf(made);
    const candidate = await completeAgentCandidate(rt, ADDRESS, {
      lease: claimed.lease, output: {
        workId: claimed.workId, kind: "made", made, answers, answerDigest,
        executor: { kind: "connected", provider: null, model: null, clientId: "editor", promptDigest: agentWorkChallenge(sent)! }
      }
    });
    if (scenario === "match") {
      const beforeAccept = await loadStudioBindingState(db, ADDRESS, release);
      if (!beforeAccept.plan.ok) throw new Error("plan unavailable");
      expect(studioJoinsOf(beforeAccept.plan.plan, beforeAccept.artifacts).joins.find((join) => join.from === "SH01" && join.to === "SH02")?.kind).toBe("contract");
      expect((await readStudioArtifact(db, { ...ADDRESS, artifactId }))?.content).toEqual(previous);
    }
    page = await readStudioStageView(rt, ADDRESS, OWNER, "bridges", options);
    if (!page.candidate || page.candidate.candidateId !== candidate.candidateId) throw new Error("revision candidate not shown");
    view = await readStudioStageCallView(rt, ADDRESS, OWNER, "bridges", options);
    await studioStageCall(rt, ADDRESS, {
      person: OWNER, stageId: "bridges", call: "accept", viewDigest: view.viewDigest,
      ...(view.startsDigest === undefined ? {} : { startsDigest: view.startsDigest }), candidate: { candidateId: candidate.candidateId, viewDigest: page.candidate.viewDigest }
    }, options);
    expect((await readStudioArtifact(db, { ...ADDRESS, artifactId }))?.content).toEqual(scenario === "legacy" ? repaired : { ...repaired, replacesContractDigest: matchDigest });
    expect(studioJoinRepairs(await loadStudioBindingState(db, ADDRESS, release))).toEqual([]);
    view = await readStudioStageCallView(rt, ADDRESS, OWNER, "bridges", options);
    expect(view.waiting).toBe(true);
    expect(stageCallState(await readStageCalls(db, ADDRESS, "bridges"), view.binding.digest)).toBeNull();
    expect(await editorialTransitionsAccepted(rt, ADDRESS, await loadStudioBindingState(db, ADDRESS, release))).toBe(false);
    expect(JSON.stringify(await readStudioStageView(rt, ADDRESS, OWNER, "cut", options))).toContain("First cut waits for Transitions to be accepted.");
    await studioStageCall(rt, ADDRESS, { person: OWNER, stageId: "bridges", call: "accept", viewDigest: view.viewDigest }, options);
    expect(stageCallState(await readStageCalls(db, ADDRESS, "bridges"), view.binding.digest)?.call).toBe("accept");
    expect(await editorialTransitionsAccepted(rt, ADDRESS, await loadStudioBindingState(db, ADDRESS, release))).toBe(true);
    if (scenario === "match") {
      const state = await loadStudioBindingState(db, ADDRESS, release);
      if (!state.plan.ok) throw new Error("plan unavailable");
      const selected = studioJoinsOf(state.plan.plan, state.artifacts);
      expect(selected.joins.find((join) => join.from === "SH01" && join.to === "SH02")).toMatchObject({ kind: "intent", document: repaired });
      expect(selected.replaced).toContainEqual(expect.objectContaining({ id, method: "match" }));
      const { timeline, sound } = editorialFixture();
      const rename = (shot: string) => shot.replace("SH00", "SH0");
      for (const item of timeline.items) if (item.kind === "take") item.shotId = rename(item.shotId);
      for (const join of timeline.transitions) { join.from = rename(join.from); join.to = rename(join.to); }
      for (const placement of Object.values(sound.placements)) placement.anchor.shotId = rename(placement.anchor.shotId);
      timeline.transitions[0] = { from: "SH01", to: "SH02", method: "dissolve", frames: 6, audioRelation: "none" };
      const plan = { ...state.plan.plan, fps: 30, shots: state.plan.plan.shots.slice(0, 3),
        narration: [{ id: "L2", text: "Narration", placement: { shotId: "SH02", offsetFrames: 0 } }],
        passages: [], transitions: state.plan.plan.transitions.filter((transition) => transition.id === id) };
      const cutState = { ...state, plan: { ok: true, plan } };
      const takes = new Map(timeline.items.map((item) => {
        if (item.kind !== "take") throw new Error("expected take");
        return [item.shotId, item.take] as const;
      }));
      const media = { takes, voice: new Map([["L2", sound.placements.L2!.artifact]]), music: [sound.placements.M1!.artifact], sounds: [] };
      const facts = new Map([...takes.values(), ...media.voice.values(), ...media.music].map((ref) => [ref.digest, {
        frames: ref.artifactId.startsWith("score-take/") ? 180 : ref.artifactId.startsWith("voice-take/") ? 30 : 60, rate: 30, durationSeconds: 6
      }]));
      const candidate = (picture: typeof timeline) => ({ work: { stageId: "cut", kind: "make", noteIds: [], notesStageId: null }, base: [],
        documents: [{ artifactId: "timeline", content: picture }, { artifactId: "sound-edit", content: sound }], answers: [] }) as never;
      const ports = { production: async () => ({ state: cutState }), media: () => media, facts: async () => facts, transitions: async () => true } as never;
      expect(await checkEditorialCandidate(rt, ADDRESS, candidate(timeline), ports)).toEqual([]);
      const wrong = structuredClone(timeline);
      wrong.transitions[0] = { from: "SH01", to: "SH02", method: "cut", frames: 0, audioRelation: "none" };
      expect(await checkEditorialCandidate(rt, ADDRESS, candidate(wrong), ports)).toContain(`join_differs:${id}`);
      await writeStudioArtifact(db, {
        ...ADDRESS, artifactId: `transition/${id}`, type: "transition", baseRevision: 1,
        content: { schemaVersion: 1, id, from: "SH01", to: "SH02", intent: "A new approved match.", method: "match", frames: 0, correspondence: "action", audioRelation: "none" },
        author: OWNER, origin: "human_edit", summary: "Change the contract match"
      }, { clock });
      await recompileStudioPlan(db, ADDRESS, { clock });
      const changed = await loadStudioBindingState(db, ADDRESS, release);
      if (!changed.plan.ok) throw new Error("recompiled plan unavailable");
      const current = studioJoinsOf(changed.plan.plan, changed.artifacts);
      expect(current.joins.find((join) => join.from === "SH01" && join.to === "SH02")).toMatchObject({ kind: "contract", document: { correspondence: "action" } });
      expect(current.replaced).toContainEqual(expect.objectContaining({ id, method: "dissolve" }));
    }
  } finally {
    await store.dispose?.();
  }
});

test("an unarmed animatic check cannot strand a revised ordinary transition", async () => {
  const db = new MemoryStateDatabase();
  const seeded = await seedF3(db, {
    clock, ownerAccountId: ADDRESS.accountId, editorialPolicy: true, custom: {
      address: ADDRESS, documents: f3Documents(), shotIds: ["SH01", "SH02", "SH03", "SH04"], cueIds: ["l1"], mediaDigest: async () => null,
    }
  });
  await lockIntent(db, seeded.release, OWNER, ADDRESS);
  await db.transaction(async (tx) => tx.set(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Transition status" }));
  const join = { ...legacy, audioRelation: "none" as const };
  await writeStudioArtifact(db, {
    ...ADDRESS, artifactId, type: "transition-intent", baseRevision: null, content: join,
    author: OWNER, origin: "human_edit", summary: "Working join"
  }, { clock });
  const rt = { ...runtimeOver(db, null), release: seeded.release };
  const options = { reads: { release: seeded.release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
  const view = await readStudioStageView(rt, ADDRESS, OWNER, "bridges", options);
  expect(view.status.word).toBe("Waiting for you");
  expect(view.call.kind === "decide" && view.call.accept.enabled).toBe(true);
  const animatic = await readStudioStageView(rt, ADDRESS, OWNER, "animatic", options);
  expect(animatic.status.word).toBe("Out of date");
  await studioStageCall(rt, ADDRESS, { person: OWNER, stageId: "bridges", call: "accept", viewDigest: view.viewDigest }, options);
  expect((await readStageCalls(db, ADDRESS, "bridges")).at(-1)?.call).toBe("accept");
});
