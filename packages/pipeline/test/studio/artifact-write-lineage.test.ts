import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { artifactTypeSchema, type ArtifactRef, type ArtifactType } from "../../../core/src/studio/common.ts";
import { validateStudioRevision } from "../../../core/src/studio/revision.ts";
import type { StateTransaction } from "../../src/hosted/production-state.ts";
import { sealStudioArtifactRevision, type StudioPreparedArtifactRevision } from "../../src/hosted/studio/artifact-store.ts";
import { STUDIO_RECORDING_LINEAGE, STUDIO_SOURCELESS_LINEAGE, type StudioArtifactLineage } from "../../src/hosted/studio/audio/lineage-classes.ts";
import { studioRecordingRefsIn } from "../../src/hosted/studio/audio/lineage.ts";

// The lowest writer's lineage check, run on shared revisions: a shared revision has no production address, so the seal reads nothing. The visible
// refs are the ones the store computes from the content it writes (`studioRecordingRefsIn`).

const ACCOUNT = "lineage-account";
const CREATED = "2026-11-16T12:00:00.000Z";
const sha = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const TAKE: ArtifactRef = { artifactId: "recording/R01/1", revision: 1, digest: sha("take") };
const OTHER: ArtifactRef = { artifactId: "recording/R02/1", revision: 1, digest: sha("other take") };
const BASE: ArtifactRef = { artifactId: "canon", revision: 1, digest: sha("canon 1") };
const PERSON = { kind: "person" as const, accountId: ACCOUNT };
const PLAIN = { note: "text with no recording ref" };
const NAMES_TAKE = { note: "text that names a take", take: TAKE };

/** A transaction that holds nothing: a shared revision reads nothing in the seal. */
const EMPTY_TX: StateTransaction = {
  get: async <T>(_path: string): Promise<T | null> => null,
  create: () => { },
  set: () => { },
  delete: () => { },
};

interface Shape {
  readonly content: unknown;
  readonly lineage: StudioArtifactLineage | undefined;
  readonly inputs?: readonly ArtifactRef[];
  readonly origin?: "human_edit" | "change_request";
  readonly revision?: number;
}

/** A shared revision as the store prepares one, with the declaration exactly as stated, or omitted. */
function prepared(type: ArtifactType, shape: Shape): StudioPreparedArtifactRevision {
  const revision = shape.revision ?? 1;
  const origin = shape.origin ?? "human_edit";
  const checked = validateStudioRevision({
    artifactId: type, type, revision, digest: sha(`${type}:${revision}:${JSON.stringify(shape.content)}`),
    parentRevision: revision === 1 ? null : revision - 1, baseDigest: revision === 1 ? null : sha("base"),
    schemaVersion: null, createdAt: CREATED, author: PERSON, origin, summary: "Lineage check",
    ...(origin === "change_request" ? { proposalId: "proposal-1" } : {}),
    ...(shape.inputs === undefined ? {} : { inputs: [...shape.inputs] }),
  });
  if (!checked.valid) throw new Error(`fixture revision is invalid: ${JSON.stringify(checked.failures)}`);
  const pointerPath = `hostedAccounts/${ACCOUNT}/studioProjects/own/studioArtifacts/${type}`;
  return {
    record: checked.value,
    lineage: shape.lineage as StudioArtifactLineage,
    revisionPath: `${pointerPath}/revisions/${revision}`,
    pointerPath,
    pointer: { schemaVersion: 1, artifactId: type, type, revision, digest: checked.value.digest },
    previousPointer: null,
    indexPath: `hostedAccounts/${ACCOUNT}/studioArtifactIndex/${type}`,
    previousIndex: null,
  };
}

/** The store's path: the refs the content names are the visible refs, then the lowest writer seals the revision. */
function seal(type: ArtifactType, shape: Shape): Promise<StudioPreparedArtifactRevision> {
  return sealStudioArtifactRevision(EMPTY_TX, prepared(type, shape), studioRecordingRefsIn(shape.content), null);
}

test("the declaration forms that name no source revisions are exactly four", () => {
  expect([...STUDIO_SOURCELESS_LINEAGE].sort()).toEqual(["human_input", "no_recording_content", "recording_intake", "seed"]);
});

for (const type of artifactTypeSchema.options) {
  describe(type, () => {
    if (STUDIO_RECORDING_LINEAGE[type].from === "recording") {
      test("a take is never written without an audio production's intake", async () => {
        await expect(seal(type, { content: PLAIN, lineage: undefined })).rejects.toThrow("artifact lineage declaration is required");
        await expect(seal(type, { content: null, lineage: { from: "recording_intake" } })).rejects.toThrow("a recording is written only as an audio intake");
        await expect(seal(type, { content: PLAIN, lineage: { from: "sources", refs: [TAKE] } })).rejects.toThrow("a recording is written only as an audio intake");
      });
      return;
    }

    test("an unlineaged revision is refused", async () => {
      await expect(seal(type, { content: PLAIN, lineage: undefined })).rejects.toThrow("artifact lineage declaration is required");
    });

    test("a sourceless declaration is accepted when the content names no take", async () => {
      await seal(type, { content: PLAIN, lineage: { from: "human_input" } });
      await seal(type, { content: PLAIN, lineage: { from: "no_recording_content" } });
    });

    test("a sourceless declaration is refused when the content names a take", async () => {
      await expect(seal(type, { content: NAMES_TAKE, lineage: { from: "human_input" } })).rejects.toThrow("omits a content-visible source");
    });

    test("a sourceless declaration is refused when the revision records a take as an input", async () => {
      await expect(seal(type, { content: PLAIN, inputs: [TAKE], lineage: { from: "no_recording_content" } })).rejects.toThrow("omits a content-visible source");
    });

    test("sources that name every take the content names are accepted", async () => {
      await seal(type, { content: NAMES_TAKE, inputs: [TAKE], lineage: { from: "sources", refs: [TAKE] } });
    });

    test("sources that do not name a take the content names are refused", async () => {
      await expect(seal(type, { content: NAMES_TAKE, inputs: [TAKE], lineage: { from: "sources", refs: [OTHER] } })).rejects.toThrow("omits a content-visible source");
    });

    test("a declaration of sources with no refs is refused", async () => {
      await expect(seal(type, { content: PLAIN, lineage: { from: "sources", refs: [] } })).rejects.toThrow("needs its source revisions");
    });

    test("recording_intake is refused for anything but a take", async () => {
      await expect(seal(type, { content: PLAIN, lineage: { from: "recording_intake" } })).rejects.toThrow("recording intake lineage belongs only to a recording");
    });
  });
}

describe("a shared change request names the revision it changes", () => {
  test("a person's first proposal may declare no sources", async () => {
    await seal("canon", { content: PLAIN, origin: "change_request", lineage: { from: "human_input" } });
  });

  test("a later revision that declares no sources is refused", async () => {
    await expect(seal("canon", { content: PLAIN, origin: "change_request", revision: 2, lineage: { from: "human_input" } }))
      .rejects.toThrow("names the revision it changes");
  });

  test("a later revision that declares its base is accepted", async () => {
    await seal("canon", { content: PLAIN, origin: "change_request", revision: 2, inputs: [BASE], lineage: { from: "sources", refs: [BASE] } });
  });
});
