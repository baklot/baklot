import { describe, expect, test } from "bun:test";
import type { StudioArtifactSnapshot, StudioBindingState, StudioQualifiedEntry, StudioQualifiedTable, StudioQualifier } from "../../src/hosted/studio/contract.ts";
import { studioArtifactCurrency, studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { buildStudioBindingState } from "../../src/hosted/studio/binding-state.ts";
import { F1_PRODUCTION_ID, f1Artifacts, f1Policy, f1Release, mediaSnapshot } from "./fixtures/synthetic-production.ts";

/**
 * Phase C3 and C4 slice S3: a take's input digest includes the still it was made from, so it moves when a newer still is
 * approved, and a take made from a prior still is not current. Proven on F1, with the approval given as a qualified table.
 */

const F1 = F1_PRODUCTION_ID;
const DOCUMENTS = f1Artifacts();
const POLICY = f1Policy();
const TAKE = "take/f1-s2/1";
const STILL_ONE: StudioQualifiedEntry = { artifactId: "shot-still/f1-s2/1", digest: mediaSnapshot("shot-still/f1-s2/1", "shot-still").digest };
const STILL_TWO: StudioQualifiedEntry = { artifactId: "shot-still/f1-s2/2", digest: mediaSnapshot("shot-still/f1-s2/2", "shot-still").digest };

function passState(artifacts: readonly StudioArtifactSnapshot[]): StudioBindingState {
  return buildStudioBindingState({ productionId: F1, artifacts, policy: POLICY, release: f1Release() });
}

/** The qualified table holding only the approved still of the shot, with no accepted or locked entries. */
function approvedBy(still: StudioQualifiedEntry): StudioQualifiedTable {
  return new Map<StudioQualifier, ReadonlyMap<string, StudioQualifiedEntry>>([
    ["approved", new Map([["shot/f1-s2", still]])],
    ["accepted", new Map()],
    ["locked", new Map()],
  ]);
}

const STILLS = [mediaSnapshot("shot-still/f1-s2/1", "shot-still"), mediaSnapshot("shot-still/f1-s2/2", "shot-still")];

/** The state with the take recorded under the still approved: the take's recorded input digest is that approval's digest. */
function takeRecordedUnder(still: StudioQualifiedEntry): StudioBindingState {
  const unrecorded = passState([...DOCUMENTS, ...STILLS, mediaSnapshot(TAKE, "take")]);
  const input = studioArtifactInputDigest({ ...unrecorded, qualified: approvedBy(still) }, TAKE);
  if (!input.ok) throw new Error(`take has no input digest: ${input.reasons.join("; ")}`);
  return passState([...DOCUMENTS, ...STILLS, { ...mediaSnapshot(TAKE, "take"), inputDigest: input.digest }]);
}

function digestUnder(still: StudioQualifiedEntry): string {
  const input = studioArtifactInputDigest({ ...passState([...DOCUMENTS, ...STILLS, mediaSnapshot(TAKE, "take")]), qualified: approvedBy(still) }, TAKE);
  if (!input.ok) throw new Error(`no input digest: ${input.reasons.join("; ")}`);
  return input.digest;
}

describe("a take's input digest includes its approved still (L21, L24)", () => {
  test("the take's input digest is unavailable without an approved still, and the reason names the approval", () => {
    const state = passState([...DOCUMENTS, ...STILLS, mediaSnapshot(TAKE, "take")]);
    const result = studioArtifactInputDigest(state, TAKE);
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.reasons.join(" ")).toContain("shot-still/f1-s2@approved");
  });

  test("the input digest moves when a newer still is approved", () => {
    expect(digestUnder(STILL_TWO)).not.toBe(digestUnder(STILL_ONE));
  });

  test("the take made from the prior still is current under that still, and not current once a newer still is approved", () => {
    const state = takeRecordedUnder(STILL_ONE);
    expect(studioArtifactCurrency({ ...state, qualified: approvedBy(STILL_ONE) }, TAKE)).toMatchObject({ current: true, reasons: [] });

    const currency = studioArtifactCurrency({ ...state, qualified: approvedBy(STILL_TWO) }, TAKE);
    expect(currency.current).toBe(false);
    expect(currency.reasons).toEqual(["recorded input digest differs from the current inputs"]);
  });
});
