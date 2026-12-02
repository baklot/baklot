import type { StateTransaction } from "../../../src/hosted/production-state.ts";
import { withStudioConsentClearance, writeStudioDecision, type StudioConsentFence } from "../../../src/hosted/studio/audio/consent-fence.ts";

// This file is included by the root tsconfig. It is a compile-only capability boundary, not a runtime fixture.
export async function consentWriteBoundary(raw: StateTransaction, fence: StudioConsentFence): Promise<void> {
  const address = { accountId: "account", productionId: "production" };
  await withStudioConsentClearance(raw, address, "2026-01-01T00:00:00.000Z", fence, async (clearance, tx) => {
    await tx.get("record");
    writeStudioDecision(tx, address, clearance, (writer) => {
      writer.set("record", { accepted: true });
      writer.create("journal", { accepted: true });
      writer.delete("old");
    });
    // @ts-expect-error The cleared reader has no raw second set.
    tx.set("record", {});
    const builder = () =>
      // @ts-expect-error An arrow builder cannot write through the cleared reader either.
      tx.set("record", {});
    // @ts-expect-error StateTransaction has no unguarded update.
    tx.update("record", {});
    // @ts-expect-error The cleared reader has no raw delete.
    tx.delete("record");
    // @ts-expect-error The cleared reader has no raw create.
    tx.create("record", {});
    // @ts-expect-error The cleared reader has no batch escape hatch.
    tx.batch();
    const alias = tx;
    // @ts-expect-error An alias is still only a cleared reader.
    alias.set("record", {});
    void builder;
  });
}
