import type { StateTransaction } from "../../production-state.ts";
import type { StudioAddress } from "../controller-core.ts";
import { writeStudioDecision } from "../audio/consent-fence.ts";
export const buildRawWrite = (tx: StateTransaction) => { tx.set("hosted/control/raw", { ok: true }); };
export const buildCapabilityWrite = (tx: StateTransaction, address: StudioAddress) => writeStudioDecision(tx, address, () => { tx.set("hosted/control/capability", { ok: true }); });
