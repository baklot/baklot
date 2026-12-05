import type { StudioGatePackCode } from "@baklot/pipeline/src/hosted/studio/pack/api.ts";
import { planSchemaInstrument } from "./checks/plan-schema.ts";

export const pack: StudioGatePackCode = {
 instruments: { "basic-plan-schema": planSchemaInstrument },
};
