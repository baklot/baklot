import type { StateDatabase } from "../../../src/hosted/production-state.ts";
import type { StudioRecordingInput } from "../../../src/hosted/studio/audio/recordings.ts";
import type { StudioPerson, StudioRuntime } from "../../../src/hosted/studio/contract.ts";
import type { StudioAddress } from "../../../src/hosted/studio/controller-core.ts";

/** The parts of an audio recording fixture the consent tests read: its database, runtime, production address, owner and rights helpers. */
export interface AudioWorld {
 readonly db: StateDatabase;
 readonly rt: StudioRuntime;
 readonly address: StudioAddress;
 readonly person: StudioPerson;
 readonly input: StudioRecordingInput;
 grant(subject?: string): Promise<unknown>;
 withdraw(subject?: string): Promise<void>;
 close(): Promise<void>;
}
