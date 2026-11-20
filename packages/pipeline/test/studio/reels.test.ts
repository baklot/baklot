import { describe, expect, test } from "bun:test";
import { validateReviewSource } from "../../../core/src/studio/review-media.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { studioPolicyPath, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import type { StudioMediaStore } from "../../src/hosted/studio/media-ports.ts";
import { buildStudioReviewTimeline } from "../../src/hosted/studio/review-timeline.ts";
import { studioReelPlan, studioReelReviewSource, studioReelSegments, type StudioReelItem, type StudioReelPlan } from "../../src/hosted/studio/reels.ts";
import { f3Policy, seedF3 } from "./fixtures/produce-production.ts";
import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";

const ADDRESS = { accountId: "reel-account", productionId: "reel-production" };
const digest = (hex: string) => `sha256:${hex.repeat(64)}`;
const PLAN = { artifactId: "production-plan", revision: 1, digest: digest("a") };
const TAKE = { artifactId: "take/SH01/1", revision: 1, digest: digest("b") };
const source = { ...TAKE, bytes: 100, mediaType: "video/mp4" as const, start: 3, duration: 10 };
const item = (id: string, start: number, present: boolean): StudioReelItem => ({
  id, label: id, description: "The room", start, duration: 10, source: present ? { ...source, artifactId: `take/${id}/1` } : null,
});

function plan(): StudioReelPlan {
  const items = [item("SH01", 0, true), item("SH02", 10, false), item("SH03", 20, true)];
  return {
    stage: "takes", title: "A room", fps: 24, frames: 30, width: 320, height: 180, plan: PLAN,
    inputs: [PLAN, TAKE], inputDigest: digest("c"), items, segments: studioReelSegments(items, 30),
    markers: [{ kind: "line", id: "line1", label: "Line 1", text: "A room.", start: 1, duration: 1 }],
  };
}

function inertStore(): StudioMediaStore {
  return {
    async stat() { throw new Error("unexpected media read"); },
    async readRange() { throw new Error("unexpected media read"); },
    async put() { throw new Error("unexpected media write"); },
    artifactStore() { throw new Error("unexpected media write"); },
  };
}

async function f3Runtime(): Promise<{ rt: StudioRuntime; address: { accountId: string; productionId: string } }> {
  const db = new MemoryStateDatabase();
  const now = () => Date.UTC(2026, 10, 19);
  const seeded = await seedF3(db, { clock: now });
  return {
    address: seeded.address,
    rt: { db, clock: now, leaseMs: 30000, maxClockSkewMs: 1000, interpreter: null, isProven: () => false,
      agentReadiness: fixedAgentReadiness(), release: seeded.release,
      media: { store: inertStore(), tool: null, jobs: { async start() { throw new Error("unexpected job"); } }, async notify() { throw new Error("unexpected notification"); } } },
  };
}

describe("production reel planning", () => {
  test("puts missing takes in plan-order gaps", async () => {
    const { rt, address } = await f3Runtime();
    const result = await studioReelPlan(rt, address, "takes");
    expect(result.items.map((entry) => entry.id)).toEqual(["SH01", "SH02", "SH03", "SH04"]);
    expect(result.items.every((entry) => entry.source === null)).toBe(true);
    expect(result.items.map((entry) => entry.start)).toEqual([0, 48, 96, 144]);
  });

  test("uses two bounded levels above fifteen clips and retains missing intervals", () => {
    const items = Array.from({ length: 17 }, (_, index) => item(`SH${index + 1}`, index * 10, index !== 1));
    const segments = studioReelSegments(items, 170);
    expect(segments).toHaveLength(2);
    expect(segments.map((segment) => segment.items.filter((entry) => entry.source !== null).length)).toEqual([15, 1]);
    expect(segments[0]?.items[1]?.source).toBeNull();
    expect(segments.map((segment) => segment.duration).reduce((sum, value) => sum + value, 0)).toBe(170);
    expect(() => studioReelSegments(Array.from({ length: 241 }, (_, index) => item(`SH${index + 1}`, index * 10, true)), 2410)).toThrow("240 media items");
  });

  test("refuses a score whose authored hold breaks lack measured animatic timing", async () => {
    const { rt, address } = await f3Runtime();
    const policy = f3Policy();
    await rt.db.transaction(async (tx) => {
      tx.set(studioPolicyPath(address.accountId, address.productionId, policy.version), {
        ...policy, animaticSound: { ...policy.animaticSound, music: { cueBreaks: ["hold-1"] } },
      });
    });
    await expect(studioReelPlan(rt, address, "score", { animatic: null })).rejects.toThrow("waits for the animatic's timing");
  });

  test("review source validates, carries exact revisions, and generates an OTIO gap", () => {
    const reelPlan = plan();
    const reel = { revision: 2, digest: digest("d"), mediaType: "video/mp4", inputs: reelPlan.inputs, inputDigest: reelPlan.inputDigest };
    const review = studioReelReviewSource(reelPlan, reel, ADDRESS, "shot-review");
    expect(validateReviewSource(review).valid).toBe(true);
    expect(review.itemClips).toBe(true);
    expect(review.tracks[0]?.items.map((entry) => entry.label)).toEqual(["SH01", "SH03"]);
    expect(review.tracks[0]?.items[0]?.source?.revision).toBe(1);
    const timeline = buildStudioReviewTimeline({ source: review, sourceDigest: digest("e"), frames: 30, rate: 24,
      proxies: [{ key: "DEFAULT_MEDIA", digest: reel.digest, mediaType: "video/mp4", bytes: 100, frames: 30, keyframeInterval: 12 }], windows: [] });
    expect(timeline.tracks.children[0]?.children.map((entry) => entry.OTIO_SCHEMA)).toEqual(["Clip.2", "Gap.1", "Clip.2"]);
    expect(() => studioReelReviewSource(reelPlan, { ...reel, inputs: [PLAN, { ...TAKE, revision: 2 }] }, ADDRESS, "takes")).toThrow("current media revisions");
    expect(() => studioReelReviewSource(reelPlan, { ...reel, inputDigest: digest("f") }, ADDRESS, "takes")).toThrow("current media revisions");
  });
});
