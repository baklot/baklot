import type { StudioPackCode } from "@baklot/pipeline/src/hosted/studio/pack/api.ts";
import { instruments } from "./checks/instruments/index.ts";
import { techniques } from "./checks/techniques/index.ts";
import { hooks } from "./checks/hooks/index.ts";
import { inspection, inspectionSkips, decoder } from "./checks/inspection/index.ts";
import { render } from "./checks/render/index.ts";
import { review } from "./checks/review/index.ts";
import providers from "./catalog/providers.json";
import affiliates from "./catalog/affiliates.json";

const providerData: StudioPackCode["providerData"] = {
 records: providers.providers,
 affiliates: affiliates.links,
 categories: [],
 oxen: [],
 text: { candidates: [], sources: {} },
};

export const pack: StudioPackCode = { instruments, techniques, hooks, inspection, inspectionSkips, decoder, render, review, providerData };
