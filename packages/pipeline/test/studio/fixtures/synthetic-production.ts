import type { StudioArtifactSnapshot } from "../../../src/hosted/studio/contract.ts";
import { studioDigest } from "../../../src/hosted/studio/contract.ts";
import type { StudioCompileDocument } from "../../../src/hosted/studio/plan-compile.ts";
import type { Json, StateDatabase } from "../../../src/hosted/production-state.ts";
import type { StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import { validateStudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import { controlMediumSchema } from "../../../../core/src/studio/common.ts";
import { STUDIO_DEPENDENCY_GRAPH, STUDIO_DEPENDENCY_GRAPH_SHA256 } from "../../../src/hosted/studio/dependency-graph.ts";
import type { StudioEvidenceNode } from "../../../src/hosted/studio/dependency-graph.ts";
import { fixtureCheckRun } from "./check-run.ts";

/**
 * Fixture F1 (DISPATCH S6): a synthetic production, every document built by hand. It holds one composite shot, two
 * generated shots with different present characters and canon keys, one shot with a narration range, one match
 * transition, one whole passage, and a production-scope series-state that the compile reads but does not compile.
 * It is complete for the binding parity proof and the controller tests: every film gate, the shot gates, and the
 * reported media are present. Test-only. Nothing under packages/*\/src reads it.
 */

export const F1_PRODUCTION_ID = "f1-synthetic";

const SERIES_STATE: Json = {
  schemaVersion: 1,
  scope: "episode",
  seriesId: "f1-series",
  episodeNumber: 1,
  inheritance: { kind: "genesis" },
  adds: ["el:room"],
  description: "A host and guest meet in a bright room.",
};

type Doc = { readonly artifactId: string; readonly type: StudioCompileDocument["type"]; readonly content: Json };

/** The compiled-type documents of F1, in a fixed order, with their digests computed from content. */
export function f1Documents(): StudioCompileDocument[] {
  return f1Authored().map((doc) => ({ artifactId: doc.artifactId, type: doc.type, revision: 1, digest: studioDigest(doc.content), content: doc.content }));
}

/** A media snapshot: no bytes exist, only the digest the binding verifies against its grant. Shared by F1 and F2. */
export function mediaSnapshot(artifactId: string, type: StudioArtifactSnapshot["type"]): StudioArtifactSnapshot {
  return { artifactId, type, revision: 1, digest: studioDigest({ media: artifactId }), content: null, inputDigest: null };
}

/** The media C1 reports for a production: one board study for each shot contract, then board and animatic. */
export function reportedMedia(shotContractIds: readonly string[]): StudioArtifactSnapshot[] {
  return [
    ...shotContractIds.map((artifactId) => mediaSnapshot(`board-study/${artifactId.slice("shot-contract/".length)}`, "board-study")),
    mediaSnapshot("board", "board"),
    mediaSnapshot("animatic", "animatic"),
  ];
}

/** Every F1 document as a binding snapshot, including the reported media and the production-scope series-state. */
export function f1Artifacts(): StudioArtifactSnapshot[] {
  const documents: StudioArtifactSnapshot[] = f1Authored().map((doc) => ({
    artifactId: doc.artifactId,
    type: doc.type,
    revision: 1,
    digest: studioDigest(doc.content),
    content: doc.content,
    inputDigest: null,
  }));
  const series = SERIES_STATE;
  const shotIds = documents.filter((doc) => doc.type === "shot-contract").map((doc) => doc.artifactId);
  return [...documents, { artifactId: "series-state", type: "series-state", revision: 1, digest: studioDigest(series), content: series, inputDigest: null }, ...reportedMedia(shotIds)];
}

type GateRecord = Record<string, unknown>;

/** The five film intent gates. Plan carries the agent authority the controller tests enqueue; the rest is as S9 completed it. */
const FILM_INTENT_GATES: readonly { readonly gate: string; readonly authorities: readonly string[]; readonly humanStage?: string; readonly minimumHumanApprovals?: number }[] = [
  { gate: "plan", authorities: ["instrument", "agent"] },
  { gate: "board", authorities: ["instrument"] },
  { gate: "greenlight", authorities: ["instrument", "human"], humanStage: "board", minimumHumanApprovals: 1 },
  { gate: "animatic", authorities: ["instrument"] },
  { gate: "screening", authorities: ["instrument", "human"], humanStage: "screening", minimumHumanApprovals: 1 },
];

/** The two produce shot gates the controller binds; both bind an approved still and are unavailable in C1. */
const SHOT_GATES: readonly { readonly gate: string; readonly authorities: readonly string[]; readonly instrument: string }[] = [
  { gate: "technical", authorities: ["instrument"], instrument: "technical_checks" },
  { gate: "review", authorities: ["agent"], instrument: "review_checks" },
];

/**
 * Completes a policy's gate records: each film intent gate is present, and the shot gates are added when absent. A
 * record the input already holds keeps its own values. The values of a record the fixture does not hold are fixed:
 * digests derived from the gate's name, no instruments. A gate record holds no implementation or control digest; those
 * come from the engine release (C2 decision L18).
 */
export function completeGateRecords(records: readonly GateRecord[]): GateRecord[] {
  const gates = records.map((record) => structuredClone(record));
  for (const film of FILM_INTENT_GATES) {
    let record = gates.find((item) => item.station === "intent" && item.unitKind === "intent" && item.gate === film.gate);
    if (record === undefined) {
      record = {
        station: "intent",
        unitKind: "intent",
        gate: film.gate,
        authorities: [...film.authorities],
        ...(film.humanStage === undefined ? {} : { humanStage: film.humanStage, minimumHumanApprovals: film.minimumHumanApprovals }),
        instruments: [],
        rubricDigest: studioDigest({ completion: "rubric", gate: film.gate }),
        configDigest: studioDigest({ completion: "config", gate: film.gate }),
      };
      gates.push(record);
    }
  }
  for (const shot of SHOT_GATES) {
    if (gates.some((item) => item.station === "produce" && item.unitKind === "shot" && item.gate === shot.gate)) continue;
    gates.push({
      station: "produce",
      unitKind: "shot",
      gate: shot.gate,
      authorities: [...shot.authorities],
      instruments: [{ id: shot.instrument, marking: "required" }],
      rubricDigest: `sha256:${"6".repeat(64)}`,
      configDigest: `sha256:${"7".repeat(64)}`,
    });
  }
  return gates;
}

/** An F1-shaped policy snapshot: the film intent gates, a produce gate with two media, a deliver gate, the shot gates. */
export function f1Policy(): StudioPolicySnapshot {
  const digest = (char: string) => `sha256:${char.repeat(64)}`;
  const gate = (overrides: Record<string, unknown>) => ({
    rubricDigest: digest("1"),
    configDigest: digest("2"),
    instruments: [],
    ...overrides,
  });
  const raw = {
    schemaVersion: 1,
    productionId: F1_PRODUCTION_ID,
    version: 1,
    createdAt: "2026-11-11T00:00:00.000Z",
    createdBy: { kind: "system", component: "f1-fixture" },
    memberships: [
      {
        schemaVersion: 1,
        scope: "production",
        scopeId: F1_PRODUCTION_ID,
        principal: { kind: "person", accountId: "f1-owner" },
        role: "approver",
        grantedBy: { kind: "system", component: "f1-fixture" },
        grantedAt: "2026-11-11T00:00:00.000Z",
      },
      {
        schemaVersion: 1,
        scope: "production",
        scopeId: F1_PRODUCTION_ID,
        principal: { kind: "invitee", email: "screener@example.com" },
        role: "screener",
        grantedBy: { kind: "system", component: "f1-fixture" },
        grantedAt: "2026-11-11T00:00:00.000Z",
      },
    ],
    gates: completeGateRecords([
      gate({
        station: "intent",
        unitKind: "intent",
        gate: "greenlight",
        authorities: ["instrument", "human"],
        minimumHumanApprovals: 1,
        humanStage: "board",
        instruments: [{ id: "plan_checks", marking: "required" }],
      }),
      gate({
        station: "intent",
        unitKind: "intent",
        gate: "screening",
        authorities: ["instrument", "human"],
        minimumHumanApprovals: 1,
        humanStage: "screening",
        instruments: [{ id: "screening_checks", marking: "required" }],
      }),
      gate({
        station: "produce",
        unitKind: "shot",
        gate: "still",
        authorities: ["instrument", "human"],
        minimumHumanApprovals: 1,
        humanStage: "still",
        instruments: [{ id: "still_checks", marking: "required" }],
      }),
      gate({
        station: "deliver",
        unitKind: "deliver",
        gate: "package",
        authorities: ["instrument"],
        instruments: [{ id: "package_checks", marking: "required" }],
      }),
    ]),
    minimumScreeners: 1,
    reviewMode: "hosted-model",
    stillAttemptBudget: 2,
    qualitySampleMinimum: 10,
    maxEvaluationsPerArtifact: 2,
    animaticSound: {
      music: { model: "suno/chirp-v6", style: "plain synthetic bed", negativeTags: "vocals", cueBreaks: [], requestPaddingSeconds: 6, crossfadeFrames: 30, maxAttemptsPerCue: 3 },
      effects: [],
      ambientBeds: [],
    },
  };
  const parsed = validateStudioPolicySnapshot(raw);
  if (!parsed.valid) throw new Error(`F1 policy does not validate: ${JSON.stringify(parsed.failures)}`);
  return parsed.value;
}

/** The control media every gate release names: the five the schema allows. */
const CONTROL_MEDIA = controlMediumSchema.options;

/**
 * The gate release value of one engine release, built from the graph constant: every non-human instrument has an
 * implementation digest and one control digest per control medium. The digests are placeholders derived from the label,
 * so two productions' releases differ. Test-only.
 */
export function gateReleaseFor(label: string): StudioGateRelease {
  const instruments: StudioGateRelease["instruments"] = {};
  for (const node of STUDIO_DEPENDENCY_GRAPH().evidence) {
    if (node.authority === "human" || instruments[node.instrument] !== undefined) continue;
    instruments[node.instrument] = {
      implementationDigest: studioDigest({ gateRelease: label, instrument: node.instrument, implementation: true }),
      controls: Object.fromEntries(CONTROL_MEDIA.map((medium) => [medium, studioDigest({ gateRelease: label, instrument: node.instrument, medium })])),
    };
  }
  return { schemaVersion: 1, graphSha256: STUDIO_DEPENDENCY_GRAPH_SHA256(), instruments };
}

/** Fixture F1's gate release value. */
export function f1Release(): StudioGateRelease {
  return gateReleaseFor(F1_PRODUCTION_ID);
}

/**
 * The document checks main released before confirmation records existed: the original five and authoring-checks
 * (RELEASED_DOCUMENT_CHECKS on main, control-standing.ts). They decided without a confirmation before D3(c), so the fixtures that
 * were written on main's release left them unarmed and confirmed every other required instrument.
 */
export const PRE_D3C_RELEASED_DOCUMENT_CHECKS: readonly string[] = ["plan-preflight", "plan-preflight-new-checks", "canon-guard", "series-inheritance-digest", "board-index", "authoring-checks"];

/**
 * Test-only accepted examples for the required picture reader on both possible subject media, and a fixture confirmation for each
 * required instrument medium. `armRequiredExcept` names the only instruments left unarmed; every other required instrument is
 * confirmed. It defaults to the six document checks that decided without a confirmation before D3(c): the release the F3 and
 * parity fixtures were measured on, which keeps the `armed` leaves of the other instruments under test. A release that carries
 * controls for every instrument (gateReleaseFor) would otherwise arm none, because each required tool check decides on its
 * committed controls alone (D3(c)).
 */
export function confirmedProduceRelease(base: StudioGateRelease, options: { readonly armRequiredExcept?: readonly string[] } = {}) {
  // The passage join instruments were when-armed on main and stayed unarmed in these fixtures; they are required now and decide on their committed controls (D3(c)).
  const unarmed = options.armRequiredExcept ?? [...PRE_D3C_RELEASED_DOCUMENT_CHECKS, "passage-join-instruments"];
  const instrument = "produce-assessment";
  const entry = base.instruments[instrument];
  if (entry === undefined) throw new Error("fixture release has no produce assessment");
  const judge = { model: { provider: "fixture", model: "reader" }, identity: null, instructionsDigest: studioDigest("fixture-reader-instructions") };
  const armed: NonNullable<StudioGateRelease["instruments"][string]["armed"]> = {};
  const confirmed = new Map<string, unknown>();
  const calls: { path: string; value: Json }[] = [];
  for (const medium of ["cel_animation", "photoreal"] as const) {
    const manifestDigest = entry.controls[medium];
    if (manifestDigest === undefined) throw new Error(`fixture has no ${medium} control digest`);
    const runId = `fixture-run-${medium}`;
    const checks: string[] = [];
    const run = fixtureCheckRun(instrument, medium, manifestDigest, runId, checks, judge);
    const { runDigest } = run.head;
    const recordDigest = studioDigest({ schema: "studio-check-confirmation-v1", instrument, medium, manifestDigest, runId, runDigest, checks, judge });
    const callId = `check-call-${studioDigest({ instrument, medium, manifestDigest })}`;
    const call = {
      format: "studio-check-call-v1", callId, call: "accept", instrument, medium, manifestDigest, runId, runDigest,
      checks, judge, recordDigest, actor: { kind: "person", accountId: "fixture-owner" }, credentialId: "fixture", challengeId: "fixture", at: "2026-11-16T00:00:00.000Z"
    };
    armed[medium] = { confirmation: { callId, recordDigest }, checks, judge };
    confirmed.set(`${instrument}\u0000${medium}`, { call, callHead: { callId }, head: run.head, run: run.run });
    calls.push({ path: `studioChecks/${instrument}~${medium}/calls/${Buffer.from(callId).toString("base64url")}`, value: call }, ...run.withCall(callId));
  }
  const instruments: StudioGateRelease["instruments"] = { ...base.instruments, [instrument]: { ...entry, armed } };
  for (const node of STUDIO_DEPENDENCY_GRAPH().evidence as unknown as readonly StudioEvidenceNode[]) {
    if (node.authority !== "instrument" || node.decides !== "required" || unarmed.includes(node.instrument)) continue;
    const existing = instruments[node.instrument];
    if (existing === undefined) continue;
    const controls = { ...existing.controls };
    const mediaArmed = { ...existing.armed };
    for (const medium of node.media) {
      const manifestDigest = controls[medium] ?? studioDigest({ instrument: node.instrument, medium, fixture: true });
      controls[medium] = manifestDigest;
      const runId = `fixture-${node.instrument}-${medium}`;
      const checks = ["fixture"];
      const run = fixtureCheckRun(node.instrument, medium, manifestDigest, runId, checks, null);
      const { runDigest } = run.head;
      const recordDigest = studioDigest({ schema: "studio-check-confirmation-v1", instrument: node.instrument, medium, manifestDigest, runId, runDigest, checks, judge: null });
      const callId = `check-call-${studioDigest({ instrument: node.instrument, medium, manifestDigest })}`;
      const call = {
        format: "studio-check-call-v1", callId, call: "accept", instrument: node.instrument, medium, manifestDigest, runId, runDigest,
        checks, judge: null, recordDigest, actor: { kind: "person", accountId: "fixture-owner" }, credentialId: "fixture", challengeId: "fixture", at: "2026-11-16T00:00:00.000Z"
      };
      mediaArmed[medium] = { confirmation: { callId, recordDigest }, checks, judge: null };
      confirmed.set(`${node.instrument}\u0000${medium}`, { call, callHead: { callId }, head: run.head, run: run.run });
      calls.push({ path: `studioChecks/${node.instrument}~${medium}/calls/${Buffer.from(callId).toString("base64url")}`, value: call }, ...run.withCall(callId));
    }
    if (Object.keys(mediaArmed).length === Object.keys(existing.armed ?? {}).length) continue;
    instruments[node.instrument] = { ...existing, implementationDigest: existing.implementationDigest ?? studioDigest({ instrument: node.instrument, fixture: true }), controls, armed: mediaArmed };
  }
  const release: StudioGateRelease = { ...base, instruments };
  return { release, confirmed, calls };
}

/** Installs test-only accepted check calls in the supplied fixture store. */
export async function seedCheckCalls(db: StateDatabase, calls: readonly { readonly path: string; readonly value: Json }[]): Promise<void> {
  await db.transaction(async (tx) => { for (const call of calls) tx.set(call.path, call.value); });
}

/** The F1 documents, authored. Ids are chosen so every cross-document reference resolves. */
function f1Authored(): Doc[] {
  const shots = {
    s1: {
      schemaVersion: 1,
      id: "f1-s1",
      sceneId: "s1",
      ordinal: 1,
      narrativePurpose: "Establish the room.",
      prompt: "A bright studio room, empty.",
      targetFrames: 48,
      handleFrames: 0,
      requiredVisible: ["the room"],
      prohibitions: [{ kind: "likeness", detail: "No recognisable faces." }],
      canonKeys: ["room", "look"],
      requiredDepartments: [],
      waivedDepartments: [],
      permittedSubstitutions: [],
      performance: { source: { kind: "composite" }, characters: { kind: "none" }, audio: { mode: "none" } },
      requirements: { capabilities: [], startFrame: "none" },
      narration: { start: { beatId: "b1", anchor: "start", offsetMs: 400 }, end: "programEnd" },
    },
    s2: {
      schemaVersion: 1,
      id: "f1-s2",
      sceneId: "s1",
      ordinal: 2,
      narrativePurpose: "The host speaks.",
      prompt: "The host speaks in the room.",
      targetFrames: 72,
      handleFrames: 0,
      requiredVisible: ["the host"],
      prohibitions: [],
      canonKeys: ["host", "look"],
      requiredDepartments: [],
      waivedDepartments: [],
      permittedSubstitutions: [],
      performance: {
        source: { kind: "generated" },
        characters: { kind: "present", ids: ["host"] },
        audio: { mode: "native_joint", sceneIntent: "The host welcomes.", dialogue: [{ id: "d2", speakerId: "host", text: "Welcome.", language: "en" }] },
      },
      requirements: { capabilities: ["imageToVideo"], startFrame: "required" },
    },
    s3: {
      schemaVersion: 1,
      id: "f1-s3",
      sceneId: "s2",
      ordinal: 1,
      narrativePurpose: "The guest answers.",
      prompt: "The guest answers in the room.",
      targetFrames: 72,
      handleFrames: 0,
      requiredVisible: ["the guest"],
      prohibitions: [],
      canonKeys: ["guest", "look"],
      requiredDepartments: [],
      waivedDepartments: [],
      permittedSubstitutions: [],
      performance: {
        source: { kind: "generated" },
        characters: { kind: "present", ids: ["guest"] },
        audio: { mode: "native_joint", sceneIntent: "The guest answers.", dialogue: [{ id: "d3", speakerId: "guest", text: "Thank you.", language: "en" }] },
      },
      requirements: { capabilities: ["imageToVideo"], startFrame: "required" },
    },
  };
  return [
    { artifactId: "brief", type: "brief", content: { schemaVersion: 1, title: "F1 synthetic production", purpose: "Prove the plan compile on a small production.", subject: "A two-person conversation in one room.", reason: "Phase C1 fixture.", decision: "Greenlight the synthetic film.", scope: "Three shots.", form: "film", story: "scripted fiction", container: "standalone" } },
    {
      artifactId: "constraints",
      type: "constraints",
      content: {
        schemaVersion: 1,
        timebase: { kind: "picture", aspect: "16:9", resolution: { width: 1920, height: 1080 }, fps: 24, envelope: { minFrames: 24, maxFrames: 2400 } },
        prohibitions: [{ kind: "text", detail: "No legible text in frame." }],
        rightsRequirements: [],
      },
    },
    {
      artifactId: "cast",
      type: "cast",
      content: {
        schemaVersion: 1,
        members: [
          { role: "character", id: "host", name: "Host", visualIdentity: "A host in a red coat." },
          { role: "character", id: "guest", name: "Guest", visualIdentity: "A guest in grey.", voiceDescription: "Low and measured." },
          { role: "narrator", id: "narrator", name: "Narrator", voiceId: "narrator-voice-1" },
        ],
      },
    },
    {
      artifactId: "canon",
      type: "canon",
      content: {
        schemaVersion: 1,
        scope: "production",
        entries: [
          { key: "look", domain: "style", body: { palette: "warm amber" } },
          { key: "host", domain: "character", body: { wardrobe: "red coat" } },
          { key: "guest", domain: "character", body: { wardrobe: "grey jumper" } },
          { key: "room", domain: "environment", body: { setting: "a bright studio room" } },
          { key: "unused", domain: "rule", body: { note: "referenced by no shot" } },
        ],
      },
    },
    {
      artifactId: "deliverables",
      type: "deliverables",
      content: {
        schemaVersion: 1,
        outputs: {
          "film/picture": { kind: "picture", aspect: "16:9", resolution: { width: 1920, height: 1080 }, fps: 24 },
          "film/mix": { kind: "sound", mixTarget: "-16 LUFS stereo" },
        },
      },
    },
    {
      artifactId: "references",
      type: "references",
      content: {
        schemaVersion: 1,
        seriesId: "f1-series",
        entries: [
          {
            id: "src-1",
            claim: "A studio room is bright.",
            classification: "jason_published",
            location: "fixture",
            revisionOrDigest: "fixture-1",
            supportingPassage: "Fixture passage.",
            sourceAccess: "reported",
            useLimit: "Fixture only.",
          },
        ],
      },
    },
    {
      artifactId: "beats",
      type: "beats",
      content: {
        schemaVersion: 1,
        beats: [
          { id: "b1", order: 1, purpose: "Open in the room." },
          { id: "b2", order: 2, purpose: "The host speaks." },
          { id: "b3", order: 3, purpose: "The guest answers." },
          { id: "b4", order: 4, purpose: "Hold on the room." },
        ],
      },
    },
    {
      artifactId: "script",
      type: "script",
      content: {
        schemaVersion: 1,
        scenes: [
          { id: "s1", heading: "Scene one", argumentPurpose: "Set the room.", beatIds: ["b1", "b2"] },
          { id: "s2", heading: "Scene two", argumentPurpose: "The answer.", beatIds: ["b3", "b4"] },
        ],
        lines: [
          { id: "l1", beatId: "b1", text: "The room is bright." },
          { id: "l2", beatId: "b2", text: "Welcome." },
          { id: "l3", beatId: "b3", text: "Thank you." },
        ],
      },
    },
    {
      artifactId: "voice-direction",
      type: "voice-direction",
      content: {
        schemaVersion: 1,
        lines: [
          { lineId: "l1", speakerId: "narrator", delivery: "Calm." },
          { lineId: "l2", speakerId: "host" },
          { lineId: "l3", speakerId: "guest" },
        ],
      },
    },
    {
      artifactId: "claims",
      type: "claims",
      content: { schemaVersion: 1, claims: [{ id: "c1", lineIds: ["l1"], assertion: "The room is bright.", sourceIds: ["src-1"] }] },
    },
    {
      artifactId: "direction-book",
      type: "direction-book",
      content: {
        schemaVersion: 1,
        look: "Warm and bright.",
        cameraLanguage: ["static", "push_in"],
        shotTypes: ["wide_shot", "medium_shot"],
        rules: ["Hold the room for one beat."],
        shotDefaults: ["Lens 35 mm."],
      },
    },
    { artifactId: "shot-contract/f1-s1", type: "shot-contract", content: shots.s1 },
    { artifactId: "shot-contract/f1-s2", type: "shot-contract", content: shots.s2 },
    { artifactId: "shot-contract/f1-s3", type: "shot-contract", content: shots.s3 },
    {
      artifactId: "transition/f1-s1~f1-s2",
      type: "transition",
      content: { schemaVersion: 1, id: "f1-s1~f1-s2", from: "f1-s1", to: "f1-s2", intent: "Match the room.", method: "match", frames: 12, correspondence: "graphic", audioRelation: "continuous_bed" },
    },
    {
      artifactId: "passage/p1",
      type: "passage",
      content: {
        schemaVersion: 1,
        id: "p1",
        intent: "The guest answer held.",
        segments: ["f1-s3"],
        construction: "whole",
        continuity: { subjects: ["guest"], geography: "the room", lighting: "bright", cameraPath: "static", audioBed: "room tone" },
      },
    },
  ];
}
