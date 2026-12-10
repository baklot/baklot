import { describe, expect, test } from "bun:test";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { studioShotAcceptanceSchema, studioShotAcceptedWorkMatches, studioShotAcceptedWorkSlotSchema, studioShotAcceptedWorkSubset, type StudioShotAcceptedWorkSlot } from "../../src/hosted/studio/shot-acceptance.ts";

const digest = studioDigest("accepted work");
const study: StudioShotAcceptedWorkSlot = { kind: "study", stageId: "storyboard", operationClass: "board-study", artifactId: "board-study/SH01", workDigest: digest, attemptLimit: 1, maximumMicros: 100 };
const read: StudioShotAcceptedWorkSlot = { kind: "revision_read", stageId: "shot-plan", operationClass: "model-review", subject: { artifactId: "shot-contract/SH01", revision: 2, digest }, role: "continuity", taskDigest: digest, attemptLimit: 2, maximumMicros: 50 };
const acceptance = {
 format: "studio-shot-acceptance-v1", state: "pending", productionId: "film", candidateId: `cand_${"a".repeat(32)}`, callId: `call_${"b".repeat(32)}`,
 owner: { kind: "person", accountId: "owner" }, authorizedEpoch: null, acceptedAt: "2026-12-08T00:00:00.000Z",
 shotRefs: [{ artifactId: "shot-contract/SH01", revision: 2, digest }], studies: [{ artifactId: "board-study/SH01", workDigest: digest }],
 studiesReady: true, offerDigest: digest, forecastDigest: digest, quoteDigest: digest, startsDigest: digest, ceilingMicros: 150, items: [], slots: [study, read], executor: { choice: "studio", revision: 1 },
};

describe("accepted shot work slots", () => {
 test("matches only the same subject, work, bound and attempts", () => {
  expect(studioShotAcceptedWorkMatches(study, study)).toBe(true);
  expect(studioShotAcceptedWorkMatches(read, { ...read, subject: { ...read.subject, revision: 3 } })).toBe(false);
  expect(studioShotAcceptedWorkMatches(study, { ...study, workDigest: studioDigest("changed") })).toBe(false);
  expect(studioShotAcceptedWorkMatches(read, { ...read, attemptLimit: 1 })).toBe(false);
  expect(studioShotAcceptedWorkMatches(read, { ...read, maximumMicros: 51 })).toBe(false);
  expect(studioShotAcceptedWorkSubset([study, read], [study])).toBe(true);
  expect(studioShotAcceptedWorkSubset([study], [study, read])).toBe(false);
 });
 test("refuses duplicate identities, invalid bounds and ceilings that cannot contain the slots", () => {
  expect(studioShotAcceptanceSchema.safeParse(acceptance).success).toBe(true);
  expect(studioShotAcceptanceSchema.safeParse({ ...acceptance, slots: [study, { ...study, maximumMicros: 49 }] }).success).toBe(false);
  expect(studioShotAcceptanceSchema.safeParse({ ...acceptance, ceilingMicros: 149 }).success).toBe(false);
  expect(studioShotAcceptanceSchema.safeParse({ ...acceptance, ceilingMicros: null }).success).toBe(false);
  expect(studioShotAcceptanceSchema.safeParse({ ...acceptance, studies: [] }).success).toBe(false);
  expect(studioShotAcceptedWorkSlotSchema.safeParse({ ...read, attemptLimit: 3 }).success).toBe(false);
  expect(studioShotAcceptedWorkSlotSchema.safeParse({ ...read, maximumMicros: Number.MAX_SAFE_INTEGER + 1 }).success).toBe(false);
  expect(studioShotAcceptedWorkSlotSchema.safeParse({ ...study, operationClass: "shot-video" }).success).toBe(false);
  expect(studioShotAcceptedWorkSubset([study, study], [study])).toBe(false);
  expect(studioShotAcceptedWorkSubset([study], [study, study])).toBe(false);
 });
});
