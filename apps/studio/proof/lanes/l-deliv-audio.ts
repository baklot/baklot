import { readFileSync } from "node:fs";
import type { Page } from "playwright";
import { readStudioArtifact, writeStudioArtifact } from "../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import type { StudioBindingState } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { readStudioProductionView } from "../../../../packages/pipeline/src/hosted/studio/controller.ts";
import { readLatestStudioDeliveryWork } from "../../../../packages/pipeline/src/hosted/studio/delivery/work.ts";
import { studioMastersStart } from "../../../../packages/pipeline/src/hosted/studio/delivery/masters.ts";
import { studioPackageCheckPassed } from "../../../../packages/pipeline/src/hosted/studio/delivery/package-check.ts";
import { readStudioRelease } from "../../../../packages/pipeline/src/hosted/studio/delivery/release.ts";
import { graphStateOf } from "../../../../packages/pipeline/src/hosted/studio/evaluation.ts";
import { studioArtifactCurrency, studioArtifactInputDigest } from "../../../../packages/pipeline/src/hosted/studio/graph.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { runStudioReviewMedia, studioReviewMediaFor } from "../../../../packages/pipeline/src/hosted/studio/review-media.ts";
import type { StudioStageView } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { studioRuntimeOf } from "../../server/app.ts";
import { assertPasskey } from "../browser.ts";
import type { LaneStack } from "../lanes.ts";
import { stageJson } from "../stages.ts";
import { runWithAudioWorld, type AudioLockedWorld } from "./l-ij-audio.ts";

export const name = "l-deliv-audio";
const WAIT_MS = 180_000;
const SPEC = JSON.parse(readFileSync(new URL("../../../../contracts/studio/documents/master-spec/valid-podcast-sound.json", import.meta.url), "utf8")) as Record<string, unknown>;

function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function post(page: Page, path: string, body: unknown): Promise<{ status: number; body: unknown }> {
  return page.evaluate(async ({ path, body }) => {
    const session = await (await fetch("/auth/session")).json() as { csrfToken: string };
    const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": session.csrfToken }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => null) };
  }, { path, body });
}

async function get(page: Page, path: string): Promise<{ status: number; body: unknown }> {
  return page.evaluate(async (target) => {
    const response = await fetch(target);
    return { status: response.status, body: await response.json().catch(() => null) };
  }, path);
}

/** Polls, running the mounted sweep each time, until the read is ready or the deadline passes. */
async function sweepUntil<T>(stack: LaneStack, read: () => Promise<T>, ready: (value: T) => boolean, step: string): Promise<T> {
  const deadline = Date.now() + WAIT_MS;
  let value = await read();
  while (!ready(value) && Date.now() < deadline) {
    await stack.local.sweep();
    await Bun.sleep(200);
    value = await read();
  }
  requireThat(ready(value), `${step}: ${JSON.stringify(value)}`);
  return value;
}

/** The delivery leg of a locked podcast: Master format to a Release, through the deployed delivery job entry, the mounted sweep and the stage routes. */
async function deliver(world: AudioLockedWorld): Promise<readonly string[]> {
  const { stack, address, root } = world;
  const lines: string[] = [];
  const { page } = stack.session;
  const db = stack.local.deps.db;
  const rt = { ...studioRuntimeOf(stack.local.deps), release: STUDIO_GATE_RELEASE() };
  const stateOf = async (): Promise<StudioBindingState> => (await readStudioProductionView(db, address, STUDIO_GATE_RELEASE())).state;

  // The first question: the audio form produces what masters need.
  const before = await stateOf();
  const captions = before.artifacts.get("captions"), script = before.artifacts.get("script"), mix = before.artifacts.get("program-mix");
  requireThat(captions !== undefined && script !== undefined && mix !== undefined, `the locked podcast lacks what masters read: captions=${captions !== undefined} script=${script !== undefined} program-mix=${mix !== undefined}`);
  const stale = ["captions", "program-mix"].map((id) => studioArtifactCurrency(graphStateOf(before), id)).filter((item) => !item.current);
  requireThat(stale.length === 0, `not current: ${JSON.stringify(stale)}`);
  // The script type has no graph inputs, so it carries no currency; masters read it as the current pointer.
  lines.push(`the locked podcast holds captions r${captions.revision}, script r${script.revision} and program-mix r${mix.revision}, captions and program-mix current`);

  // The one sound output the deliverables name, and its specification (the committed podcast sound sample, for this deliverable).
  const deliverables = before.artifacts.get("deliverables");
  requireThat(deliverables !== undefined, "the podcast has no deliverables");
  const spec = { ...SPEC, deliverableId: "audio" };
  const binding = studioArtifactInputDigest(before, "master-spec/audio");
  requireThat(binding.ok, `master-spec/audio has no binding: ${binding.ok ? "" : binding.reasons.join("; ")}`);
  await writeStudioArtifact(db, {
    lineage: { from: "human_input" }, ...address, artifactId: "master-spec/audio", type: "master-spec", baseRevision: null,
    content: spec as never, author: { kind: "person", accountId: address.accountId }, origin: "human_edit", inputDigest: binding.digest,
    inputs: [{ artifactId: "deliverables", revision: deliverables.revision, digest: deliverables.digest }], summary: "The podcast sound format"
  });
  requireThat(await studioMastersStart(rt, address) === null, "masters can start before the owner accepted Master format");
  lines.push("master-spec/audio written from valid-podcast-sound.json; masters wait for the owner's accept");

  // Master format accepted as the owner through the stage call route: the delivery job entry makes the master.
  const format = await stageJson<StudioStageView>(page, `${root}/stages/master-spec`);
  const accepted = await post(page, `${root}/stages/master-spec/calls`, { viewDigest: format.viewDigest, call: "accept", tz: "UTC" });
  requireThat(accepted.status === 200, `Master format accept: HTTP ${accepted.status} ${JSON.stringify(accepted.body)}`);
  requireThat(await studioMastersStart(rt, address) !== null, "masters cannot start after the owner accepted Master format");
  const masters = await sweepUntil(stack, () => readLatestStudioDeliveryWork(db, address, "masters"), (work) => work?.state === "finished" || work?.state === "failed", "masters");
  requireThat(masters?.state === "finished" && masters.outputs?.kind === "masters", `masters did not finish: ${JSON.stringify(masters)}`);
  requireThat(masters.outputs.masters.length === 1, `expected one master: ${JSON.stringify(masters.outputs.masters.map((item) => item.deliverableId))}`);
  const made = masters.outputs.masters[0]!;
  requireThat(made.deliverableId === "audio" && made.facts.videoCodec === null && made.files.some((file) => file.kind === "transcript") && made.files.some((file) => file.kind === "chapters"),
    `the master is not one sound master with a transcript and chapters: ${JSON.stringify(made)}`);
  const afterMasters = await stateOf();
  requireThat(studioArtifactCurrency(graphStateOf(afterMasters), "master/audio").current, "master/audio is not current after the masters finished");
  lines.push(`masters finished through the delivery job entry: master/audio r${made.master.revision}, ${made.facts.sampleRate} Hz, ${made.facts.channels} channels, sidecars ${made.files.map((file) => file.kind).join(" and ")}`);

  // The sweep delivers the journal act the settled work wrote and queues the package.
  const packed = await sweepUntil(stack, () => readLatestStudioDeliveryWork(db, address, "package"), (work) => work?.state === "finished" || work?.state === "failed", "package");
  requireThat(packed?.state === "finished" && packed.outputs?.kind === "package", `the package did not finish: ${JSON.stringify(packed)}`);
  const manifestRevision = packed.outputs.manifest.revision;
  requireThat(packed.outputs.handoff.clips === 1, `the handoff has ${packed.outputs.handoff.clips} clips, not one sound clip`);
  const timeline = await get(page, `${root}/delivery/timeline/${packed.outputs.manifest.revision}`);
  const text = JSON.stringify(timeline.body);
  requireThat(timeline.status === 200 && !text.includes('"kind":"Video"') && text.includes('"kind":"Audio"'), `the handoff timeline has a picture track or no sound track: HTTP ${timeline.status} ${text.slice(0, 400)}`);
  lines.push(`handoff packed: delivery-manifest r${packed.outputs.manifest.revision}, ${packed.outputs.handoff.tracks} tracks, ${packed.outputs.handoff.clips} clip, no picture track`);

  // The package check decides without an arming for the document medium; it must pass here, unarmed.
  requireThat(packed.outputs.gate?.result === "pass", `the package check did not pass: ${JSON.stringify(packed.outputs.gate)}`);
  requireThat(studioPackageCheckPassed(await readStudioProductionView(db, address, STUDIO_GATE_RELEASE())), "the live production view does not read the package check as passed");
  requireThat(STUDIO_GATE_RELEASE().instruments["package-inspection"]?.armed?.document === undefined, "package-inspection is armed for the document medium; the proof is of the unarmed check");
  lines.push("package check: passed, and package-inspection is unarmed for the document medium");

  // The handoff's review copy, as a person waits for it, then Handoff and Release.
  const copyOf = () => studioReviewMediaFor(db, address, "package", manifestRevision);
  const requested = await copyOf();
  requireThat(requested !== null, "the handoff review copy was not requested");
  if (rt.media) await runStudioReviewMedia({ db, media: rt.media }, address, requested.record.id, { runner: "l-deliv-audio" });
  const copy = await sweepUntil(stack, copyOf, (value) => value?.state.state === "finished" || value?.state.state === "failed", "handoff review copy");
  requireThat(copy?.state.state === "finished", `the handoff review copy failed: ${JSON.stringify(copy?.state)}`);
  const handoff = await stageJson<StudioStageView>(page, `${root}/stages/package`);
  const handoffCall = await post(page, `${root}/stages/package/calls`, { viewDigest: handoff.viewDigest, call: "accept", tz: "UTC" });
  requireThat(handoffCall.status === 200, `Handoff accept: HTTP ${handoffCall.status} ${JSON.stringify(handoffCall.body)}`);
  const releaseView = await stageJson<StudioStageView>(page, `${root}/stages/release`);
  const prepared = await post(page, `${root}/stages/release/calls/prepare`, { viewDigest: releaseView.viewDigest, call: "accept", tz: "UTC" });
  const step = prepared.body as { challengeId?: unknown; webAuthnChallenge?: unknown };
  requireThat(prepared.status === 200 && typeof step.challengeId === "string" && typeof step.webAuthnChallenge === "string", `release prepare: HTTP ${prepared.status} ${JSON.stringify(prepared.body)}`);
  const recorded = await post(page, `${root}/stages/release/calls/record`, { challengeId: step.challengeId, response: await assertPasskey(page, step.webAuthnChallenge) });
  requireThat(recorded.status === 200, `release record: HTTP ${recorded.status} ${JSON.stringify(recorded.body)}`);
  const release = await readStudioRelease(db, address);
  requireThat(release !== null, "no release is in force after the decision");
  const manifest = await readStudioArtifact(db, { ...address, artifactId: "delivery-manifest", revision: release.manifest.revision });
  const outputs = (manifest?.content as { outputs?: Record<string, { kind?: string; master?: { artifactId?: string } }> } | null)?.outputs;
  requireThat(outputs?.["audio"]?.kind === "sound" && outputs["audio"].master?.artifactId === "master/audio" && Object.keys(outputs).length === 1,
    `the release's manifest does not name the one sound master: ${JSON.stringify(outputs)}`);
  lines.push(`released: decision ${release.decisionId}, manifest r${release.manifest.revision} names the sound master master/audio and its sidecars`);
  return lines;
}

export async function run(stack: LaneStack): Promise<readonly string[]> {
  return runWithAudioWorld(stack, name, deliver);
}
