import { readFileSync } from "node:fs";
import type { StudioArtifactSnapshot } from "../../../src/hosted/studio/contract.ts";
import { studioDigest } from "../../../src/hosted/studio/contract.ts";
import type { StudioCompileDocument } from "../../../src/hosted/studio/plan-compile.ts";
import type { Json } from "../../../src/hosted/production-state.ts";
import { validateStudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import { f3Policy } from "./produce-production.ts";
import { gateReleaseFor, reportedMedia } from "./synthetic-production.ts";

export const SAMPLE_PRODUCTION_ID = "f1-e01";
export const SAMPLE_ACCOUNT_ID = "acct-example";
export const SAMPLE_OWNER_ID = "sample-owner";

const documentsRoot = new URL("../../../../../contracts/studio/documents/", import.meta.url);
function document(dir: string, suffix: string): Json {
  return JSON.parse(readFileSync(new URL(`${dir}/valid-sample-ep01-${suffix}.json`, documentsRoot), "utf8")) as Json;
}

/** A fictional episode assembled from public sample documents. */
export function sampleCompileDocuments(): StudioCompileDocument[] {
  const types = ["brief", "constraints", "deliverables", "cast", "canon", "direction-book"] as const;
  const docs: { artifactId: string; type: StudioCompileDocument["type"]; content: Json }[] = types.map((type) => ({ artifactId: type, type, content: document(type, type) }));
  docs.push({ artifactId: "references", type: "references", content: document("references", "references-sample") });
  for (const type of ["beats", "script", "voice-direction", "claims"] as const) docs.push({ artifactId: type, type, content: document(type, `${type}-sc10`) });
  for (const name of ["in01", "sh065", "sh082"]) {
    const content = document("shot-contract", name);
    if (content === null || typeof content !== "object" || Array.isArray(content) || typeof content.id !== "string") throw new Error(`sample shot ${name} has no id`);
    docs.push({ artifactId: `shot-contract/${content.id}`, type: "shot-contract", content });
  }
  // These stand-alone schema examples need a catalog shot type and a home for the narrator line when composed.
  return docs.map((doc) => {
    let content = doc.content;
    if (doc.type === "direction-book" || doc.artifactId === "shot-contract/in01") {
      if (!content || typeof content !== "object" || Array.isArray(content)) throw new Error(`invalid ${doc.artifactId} sample`);
      content = doc.type === "direction-book"
        ? { ...content, shotTypes: ["wide_shot"] }
        : { ...content, narration: { start: { beatId: "beat-1", anchor: "start", offsetMs: 0 }, end: "programEnd" } };
    }
    return { ...doc, content, revision: 1, digest: studioDigest(content) };
  });
}

export function sampleArtifacts(): StudioArtifactSnapshot[] {
  const documents = sampleCompileDocuments().map((doc) => ({ ...doc, inputDigest: null }));
  const content = document("series-state", "episode-1");
  const series = { artifactId: "series-state", type: "series-state" as const, revision: 1, digest: studioDigest(content), content, inputDigest: null };
  return [...documents, series, ...reportedMedia(documents.filter((doc) => doc.type === "shot-contract").map((doc) => doc.artifactId))];
}

export function samplePolicy() {
  const policy = f3Policy({ kind: "person", accountId: SAMPLE_OWNER_ID });
  const memberships = policy.memberships.map((membership) => ({ ...membership, scopeId: membership.scope === "account" ? SAMPLE_ACCOUNT_ID : SAMPLE_PRODUCTION_ID }));
  const parsed = validateStudioPolicySnapshot({ ...policy, productionId: SAMPLE_PRODUCTION_ID, memberships });
  if (!parsed.valid) throw new Error(`sample policy does not validate: ${JSON.stringify(parsed.failures)}`);
  return parsed.value;
}

export function sampleRelease() {
  return gateReleaseFor(SAMPLE_PRODUCTION_ID);
}
