import type { StudioPackCode } from "@baklot/pipeline/src/hosted/studio/pack/api.ts";
import { probe } from "./probe.ts";
export const inspection: StudioPackCode["inspection"] = { probe };
export const inspectionSkips: StudioPackCode["inspectionSkips"] = {};
export const decoder: StudioPackCode["decoder"] = {};
