import { studioPolicyDefSchemas, type StudioPolicySnapshot } from "../../../../../core/src/studio/policy.ts";
import { studioDigest } from "../contract.ts";

type GateRecord = StudioPolicySnapshot["gates"][number];

const intentGates: readonly Pick<GateRecord, "gate" | "authorities" | "humanStage" | "minimumHumanApprovals">[] = [
 { gate: "plan", authorities: ["instrument", "agent"] },
 { gate: "greenlight", authorities: ["human"], humanStage: "plan", minimumHumanApprovals: 1 },
 { gate: "animatic", authorities: ["instrument"] },
 { gate: "screening", authorities: ["instrument", "human"], humanStage: "screening", minimumHumanApprovals: 1 },
];

/** Sound policies bind their recording plan and listening review to their own intent template. */
export const STUDIO_AUDIO_INTENT_GATE_RECORDS: readonly GateRecord[] = intentGates.map((record) =>
 studioPolicyDefSchemas.gate.parse({
  ...record,
  station: "intent",
  unitKind: "intent",
  instruments: [],
  rubricDigest: studioDigest({ template: "studio-audio-v1", gate: record.gate, part: "rubric" }),
  configDigest: studioDigest({ template: "studio-audio-v1", gate: record.gate, part: "config" }),
 }),
);
