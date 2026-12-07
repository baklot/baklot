/**
 * Studio start-frame publication (E7): the take's approved still is published as a signed URL under the take's claim. A
 * MemoryStateDatabase on fixture F3, a test signer that counts its calls, and a memory artifact store. No network.
 *
 * The take action is enqueued through the production repository, as a non-paid action with a take payload. Publication
 * reads the action's kind and payload and nothing else of the studio's gates, so intent and review are not installed here.
 */
import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import type { ArtifactDigest } from "../../../core/src/domain.ts";
import type { ArtifactStore, StoredArtifact } from "../../../core/src/ports.ts";
import { syntheticPng } from "../../../providers/test/wire-fakes/png.ts";
import { createOwnedArtifactStore, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-registry-v2.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, type Json, ProductionRepository, StateConflict } from "../../src/hosted/production-state.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { type StudioBindingState, shotUnit, studioDigest, type StudioStartFrame } from "../../src/hosted/studio/contract.ts";
import type { StudioAddress } from "../../src/hosted/studio/controller-core.ts";
import type { StudioGenerationClaim } from "../../src/hosted/studio/generation.ts";
import { STUDIO_GENERATE_ACTION_FORMAT, STUDIO_GENERATE_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { publishStudioStartFrame, type StudioArtifactSigner, type StudioStartFrameOptions } from "../../src/hosted/studio/provider-asset.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, seedF3 } from "./fixtures/produce-production.ts";

const ACCOUNT = F3_ACCOUNT_ID;
const PRODUCTION = F3_PRODUCTION_ID;
const ADDRESS: StudioAddress = { accountId: ACCOUNT, productionId: PRODUCTION };
const SHOT = "SH02";
const TAKE_ACTION = "take-SH02-1";
const HOST = "storage.googleapis.com";
/** Long enough that the claim outlives the expiry case, which moves the clock forward. */
const LEASE_MS = 600_000;
const TTL_MS = 120_000;
const MIN_VALIDITY_MS = 60_000;
const SKEW_MS = 1_000;

let now = Date.UTC(2026, 10, 12, 9, 0, 0);
const clock = () => now;

/** An in-memory artifact store, keyed by the digest of the bytes it holds. */
class MemoryArtifacts implements ArtifactStore {
  private readonly blobs = new Map<string, { readonly bytes: Uint8Array; readonly mediaType: string }>();

  async put(source: Uint8Array | string, mediaType: string): Promise<StoredArtifact> {
    const bytes = typeof source === "string" ? new TextEncoder().encode(source) : source;
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;
    this.blobs.set(digest, { bytes, mediaType });
    return { digest, mediaType, bytes: bytes.byteLength, path: `memory:${digest}` };
  }

  async get(digest: ArtifactDigest): Promise<StoredArtifact | null> {
    const blob = this.blobs.get(digest);
    return blob === undefined ? null : { digest, mediaType: blob.mediaType, bytes: blob.bytes.byteLength, path: `memory:${digest}` };
  }

  async verify(digest: ArtifactDigest): Promise<boolean> {
    const blob = this.blobs.get(digest);
    return blob !== undefined && `sha256:${createHash("sha256").update(blob.bytes).digest("hex")}` === digest;
  }
}

interface World {
  readonly db: MemoryStateDatabase;
  readonly store: MemoryArtifacts;
  readonly still: StoredArtifact;
  readonly claim: StudioGenerationClaim;
}

/** Fixture F3, one owned still, and a claimed take action for SH02. */
async function world(): Promise<World> {
  const db = new MemoryStateDatabase();
  await seedF3(db, { clock });
  const store = new MemoryArtifacts();
  const owned = createOwnedArtifactStore({
    accountId: ACCOUNT,
    source: { productionId: PRODUCTION, unitId: "still-fixture", operation: "studio.transform" },
    state: db,
    store,
  });
  const still = await owned.put(syntheticPng(320, 180, "gradient"), "image/png");
  await writeStudioArtifact(db, { lineage: { from: "no_recording_content" }, ...ADDRESS, artifactId: `shot-still/${SHOT}/1`, type: "shot-still", baseRevision: null, content: null, digest: still.digest, author: { kind: "system", component: "test" }, origin: "transform", summary: "Approved still", inputs: [], inputDigest: studioDigest({ still: true }) }, { clock });

  const repository = new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: 0, clock });
  const production = await db.get<{ readonly revision: number; readonly state: Json }>(hostedProductionPath(ACCOUNT, PRODUCTION));
  if (production === null) throw new Error("the fixture production is missing");
  const queued = await repository.enqueue({
    productionId: PRODUCTION,
    expectedRevision: production.revision,
    nextStatus: "active",
    nextState: production.state,
    action: {
      id: TAKE_ACTION,
      kind: STUDIO_GENERATE_ACTION_KIND,
      paid: false,
      payload: { format: STUDIO_GENERATE_ACTION_FORMAT, shotId: SHOT, artifact: "take", operationClass: "shot-video" },
    },
  });
  const lease = await repository.claim(PRODUCTION, TAKE_ACTION, queued.production.revision, "worker", `claim-${TAKE_ACTION}`, LEASE_MS);
  if (lease === null) throw new Error("the take action did not claim");
  return { db, store, still, claim: { lease, expectedRevision: queued.production.revision } };
}

/** The approved still is the only start frame: approvedStartFrame reads the qualified table and nothing else. */
function readStateWith(digest: string): () => Promise<{ readonly state: StudioBindingState }> {
  return async () => {
    const qualified = new Map([["approved", new Map([[shotUnit(SHOT).id, { artifactId: `shot-still/${SHOT}/1`, digest }]])]]);
    return { state: { qualified } as unknown as StudioBindingState };
  };
}

function optionsFor(digest: string): StudioStartFrameOptions {
  return { clock, maxClockSkewMs: SKEW_MS, minValidityMs: MIN_VALIDITY_MS, maxValidityMs: TTL_MS, allowedHosts: [HOST], readState: readStateWith(digest) };
}

/** A signer that counts its calls and returns a fresh URL each time, valid for the full time to live. */
function countingSigner(): { readonly calls: Pick<StoredArtifact, "digest" | "bytes" | "mediaType">[]; readonly sign: StudioArtifactSigner } {
  const calls: Pick<StoredArtifact, "digest" | "bytes" | "mediaType">[] = [];
  const sign: StudioArtifactSigner = async (artifact) => {
    calls.push(artifact);
    return { url: `https://${HOST}/private-signed/${calls.length}?X-Goog-Expires=120`, expiresAtMs: now + TTL_MS };
  };
  return { calls, sign };
}

function startFrameOf(w: World): StudioStartFrame {
  return { artifactId: `shot-still/${SHOT}/1`, digest: w.still.digest };
}

function startFrameHeadPath(digest: string): string {
  const key = createHash("sha256").update(JSON.stringify([TAKE_ACTION, digest])).digest("hex");
  return `${hostedProductionPath(ACCOUNT, PRODUCTION)}/studioProviderAssets/${key}`;
}

async function replaceStill(w: World): Promise<void> {
  const owned = createOwnedArtifactStore({ accountId: ACCOUNT, source: { productionId: PRODUCTION, unitId: "replacement", operation: "fixture" }, state: w.db, store: w.store });
  const next = await owned.put(syntheticPng(320, 180, "blank"), "image/png");
  await writeStudioArtifact(w.db, { lineage: { from: "no_recording_content" }, ...ADDRESS, artifactId: `shot-still/${SHOT}/1`, type: "shot-still", baseRevision: 1, content: null, digest: next.digest, author: { kind: "system", component: "test" }, origin: "transform", summary: "Replacement still", inputs: [], inputDigest: studioDigest({ replacement: true }) }, { clock });
}

describe("studio start-frame publication", () => {
  test("the URL is signed once per action and digest; a second publish under the claim reuses it with no signer call", async () => {
    const w = await world();
    const { calls, sign } = countingSigner();
    const options = optionsFor(w.still.digest);

    const first = await publishStudioStartFrame(w.db, ADDRESS, w.claim, startFrameOf(w), sign, options);
    const second = await publishStudioStartFrame(w.db, ADDRESS, w.claim, startFrameOf(w), sign, options);

    expect(second).toEqual(first);
    expect(calls.length).toBe(1);
    expect(first).toMatchObject({ accountId: ACCOUNT, productionId: PRODUCTION, actionId: TAKE_ACTION, artifactDigest: w.still.digest });
    expect(await w.db.get(startFrameHeadPath(w.still.digest))).not.toBeNull();
  });

  for (const changed of ["pointer", "grant"] as const) {
    test(`a cached start frame is refused after its ${changed} changes`, async () => {
      const w = await world();
      const { calls, sign } = countingSigner();
      const options = optionsFor(w.still.digest);
      await publishStudioStartFrame(w.db, ADDRESS, w.claim, startFrameOf(w), sign, options);
      if (changed === "pointer") await replaceStill(w);
      else await w.db.transaction(async (tx) => tx.delete(hostedArtifactProductionGrantPath(ACCOUNT, w.still.digest, PRODUCTION)));
      await expect(publishStudioStartFrame(w.db, ADDRESS, w.claim, startFrameOf(w), sign, options)).rejects.toThrow();
      expect(calls).toHaveLength(1);
    });

    test(`a start frame ${changed} changed during signing cannot be published`, async () => {
      const w = await world();
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const sign: StudioArtifactSigner = async () => {
        entered.resolve();
        await resume.promise;
        return { url: `https://${HOST}/private-signed/1`, expiresAtMs: now + TTL_MS };
      };
      const options = optionsFor(w.still.digest);
      const publishing = publishStudioStartFrame(w.db, ADDRESS, w.claim, startFrameOf(w), sign, options);
      await Promise.race([entered.promise, publishing.then(() => { throw new Error("publication completed before signing"); })]);
      if (changed === "pointer") await replaceStill(w);
      else await w.db.transaction(async (tx) => tx.delete(hostedArtifactProductionGrantPath(ACCOUNT, w.still.digest, PRODUCTION)));
      resume.resolve();
      await expect(publishing).rejects.toThrow();
      expect(await w.db.get(startFrameHeadPath(w.still.digest))).toBeNull();
    });
  }

  test("a cached start frame cannot be reused after the claim expires", async () => {
    const w = await world();
    const { calls, sign } = countingSigner();
    const options = optionsFor(w.still.digest);
    await publishStudioStartFrame(w.db, ADDRESS, w.claim, startFrameOf(w), sign, options);
    now += LEASE_MS + 1;
    try {
      await expect(publishStudioStartFrame(w.db, ADDRESS, w.claim, startFrameOf(w), sign, options)).rejects.toThrow(/lease/);
      expect(calls).toHaveLength(1);
    } finally {
      now -= LEASE_MS + 1;
    }
  });

  test("a digest that is not the action's approved still is refused with no signer call", async () => {
    const w = await world();
    const { calls, sign } = countingSigner();
    const wrong: StudioStartFrame = { artifactId: `shot-still/${SHOT}/1`, digest: `sha256:${"e".repeat(64)}` };

    await expect(publishStudioStartFrame(w.db, ADDRESS, w.claim, wrong, sign, optionsFor(w.still.digest))).rejects.toBeInstanceOf(StateConflict);
    await expect(publishStudioStartFrame(w.db, ADDRESS, w.claim, wrong, sign, optionsFor(w.still.digest))).rejects.toThrow(/not the take's approved still/);
    expect(calls.length).toBe(0);
  });

  test("a claim that is not the take's running action is refused with no signer call", async () => {
    const w = await world();
    const { calls, sign } = countingSigner();
    const stale: StudioGenerationClaim = { lease: { ...w.claim.lease, actionId: "not-a-running-action" }, expectedRevision: w.claim.expectedRevision };

    await expect(publishStudioStartFrame(w.db, ADDRESS, stale, startFrameOf(w), sign, optionsFor(w.still.digest))).rejects.toThrow();
    expect(calls.length).toBe(0);
  });

  test("an expired binding is replaced by a fresh signature", async () => {
    const w = await world();
    const { calls, sign } = countingSigner();
    const options = optionsFor(w.still.digest);
    const first = await publishStudioStartFrame(w.db, ADDRESS, w.claim, startFrameOf(w), sign, options);

    const advance = TTL_MS - MIN_VALIDITY_MS - SKEW_MS + 1;
    now += advance;
    try {
      const second = await publishStudioStartFrame(w.db, ADDRESS, w.claim, startFrameOf(w), sign, options);
      expect(calls.length).toBe(2);
      expect(second.url).not.toBe(first.url);
      expect(await publishStudioStartFrame(w.db, ADDRESS, w.claim, startFrameOf(w), sign, options)).toEqual(second);
      expect(calls.length).toBe(2);
    } finally {
      now -= advance;
    }
  });

  test("a host outside the allowed list is refused and nothing is stored", async () => {
    const w = await world();
    const sign: StudioArtifactSigner = async () => ({ url: "https://evil.invalid/private-signed/1", expiresAtMs: now + TTL_MS });
    const options = optionsFor(w.still.digest);

    await expect(publishStudioStartFrame(w.db, ADDRESS, w.claim, startFrameOf(w), sign, options)).rejects.toThrow(/expired or not authorized/);
    expect(await w.db.get(startFrameHeadPath(w.still.digest))).toBeNull();
  });

  test("an expiry inside minValidityMs plus skew is refused", async () => {
    const w = await world();
    const sign: StudioArtifactSigner = async () => ({ url: `https://${HOST}/private-signed/1`, expiresAtMs: now + MIN_VALIDITY_MS });

    await expect(publishStudioStartFrame(w.db, ADDRESS, w.claim, startFrameOf(w), sign, optionsFor(w.still.digest))).rejects.toThrow(/expired or not authorized/);
  });
});
