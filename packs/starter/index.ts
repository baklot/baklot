import type { StudioPackCode } from "@baklot/pipeline/src/hosted/studio/pack/api.ts";
import { instruments } from "./checks/instruments/index.ts";
import { techniques } from "./checks/techniques/index.ts";
import { hooks } from "./checks/hooks/index.ts";
import { inspection, inspectionSkips, decoder } from "./checks/inspection/index.ts";
import { render } from "./checks/render/index.ts";
import { review } from "./checks/review/index.ts";

export const pack: StudioPackCode = { instruments, techniques, hooks, inspection, inspectionSkips, decoder, render, review };
