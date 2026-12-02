import { describe, expect, test } from "bun:test";
import { validateDeliveryLink, type DeliveryLink } from "../../../core/src/studio/delivery-link.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import type { StudioDeliverySigner } from "../../src/hosted/studio/delivery-ports.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import {
  openStudioDeliveryLink, studioDeliveryLinkHeadPath, studioDeliveryLinkRecordPath, StudioDeliveryRefused, type StudioDeliveryRefusal,
} from "../../src/hosted/studio/delivery/links.ts";
import { audioRecordingFixture, AUDIO_NOW } from "./fixtures/audio-recording.ts";

const LINK_ID = `link_${"a".repeat(24)}`;
const GENERATION = "1001";

/** The bucket holds the recording's bytes at one generation. */
function signerFor(digest: string, bytes: number): StudioDeliverySigner & { readonly signed: number } {
  const state = { signed: 0 };
  return {
    get signed() { return state.signed; },
    stat: async () => ({ generation: GENERATION, bytes }),
    hash: async () => digest,
    sign: async () => { state.signed++; return "https://storage.example/object?generation=1001&X-Goog-Signature=0123456789abcdef"; },
  };
}

async function refusal(promise: Promise<unknown>): Promise<StudioDeliveryRefusal | "no refusal"> {
  try { await promise; } catch (error) {
    if (error instanceof StudioDeliveryRefused) return error.code;
    throw error;
  }
  return "no refusal";
}

describe("a link to a file made from a recording", () => {
  test("stops opening when the recording's consent is withdrawn, though the store's own stat still answers", async () => {
    const w = await audioRecordingFixture();
    try {
      await w.grant();
      await addStudioRecording(w.rt, w.address, w.input);
      const digest = `sha256:${w.input.hex}`;
      const bytes = w.input.bytes.byteLength;
      const link: DeliveryLink = {
        schemaVersion: 1, format: "studio-delivery-link-v1", linkId: LINK_ID, productionId: w.address.productionId,
        file: { key: "master:16x9", label: "The 16x9 master", digest, bytes, mediaType: "audio/wav", generation: GENERATION, filename: "the-master.wav" },
        release: { decisionId: "decision-1", manifest: { revision: 1, digest } }, export: null,
        madeBy: { kind: "person", accountId: w.address.accountId }, madeAt: new Date(AUDIO_NOW).toISOString(), expiresAt: new Date(AUDIO_NOW + 3_600_000).toISOString(), revoked: null,
      };
      const checked = validateDeliveryLink(link);
      if (!checked.valid) throw new Error("the fixture link is not a link");
      await w.db.transaction(async (tx) => {
        tx.create(studioDeliveryLinkRecordPath(w.address, LINK_ID), checked.value);
        tx.set(studioDeliveryLinkHeadPath(w.address), { format: "studio-delivery-links-head-v1", linkIds: [LINK_ID] });
      });
      const signer = signerFor(digest, bytes);
      const rt = { ...w.rt, delivery: { signer, jobs: { start: async () => false }, tool: null } } as unknown as StudioRuntime;

      expect(await refusal(openStudioDeliveryLink(rt, w.address, { linkId: LINK_ID }))).toBe("no refusal");
      expect(signer.signed).toBe(1);

      await w.withdraw();
      // The grant is untouched: only the consent moved.
      expect(await w.media.store.stat(w.address, digest)).toMatchObject({ digest, bytes });
      expect(await refusal(openStudioDeliveryLink(rt, w.address, { linkId: LINK_ID }))).toBe("file_unverified");
      expect(signer.signed).toBe(1);
    } finally { await w.close(); }
  });
});
