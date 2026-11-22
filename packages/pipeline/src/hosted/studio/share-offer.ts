import { sharedAssetDefinitionOf } from "../../../../core/src/studio/shared-assets.ts";
import { hostedProductionPath, type Json, type Production, type StateDatabase } from "../production-state.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import type { StudioAddress } from "./controller-core.ts";
import { readStudioPlacement } from "./projects.ts";
import { loadStudioLayers } from "./effective.ts";
import { readStudioLayerArtifact } from "./scope-store.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import type { StageId, StudioShareOffer } from "./stage-view.ts";

function object(value: Json | null): value is Record<string, Json> {
 return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Offer only an own-layer document and an ancestor that the share-up writer can actually select. */
export async function readStudioShareOffer(db: StateDatabase, address: StudioAddress, stageId: StageId): Promise<StudioShareOffer | null> {
 const artifactId = loadStudioStageRegistry().byId[stageId]?.artifacts.primary;
 if (artifactId === null || artifactId === undefined || !["cast", "canon", "references", "direction-book"].includes(artifactId)) return null;
 const [placement, production, own, layers] = await Promise.all([
  readStudioPlacement(db, address), db.get<Production>(hostedProductionPath(address.accountId, address.productionId)),
  readStudioArtifact(db, { ...address, artifactId }), loadStudioLayers(db, address),
 ]);
 if (placement === null || production === null || (production.status !== "active" && production.status !== "awaiting_review") || layers.freeze !== null || own === null || !object(own.content)) return null;
 const definition = sharedAssetDefinitionOf(own.revision.type);
 if (definition === undefined) return null;
 const project = [...placement.chain].reverse().find((candidate) => definition.layers.includes(candidate.kind));
 if (project === undefined) return null;
 const current = await readStudioLayerArtifact(db, address.accountId, { kind: "project", projectId: project.projectId }, artifactId);
 let names: string[];
 if (definition.merge === "keyed_union") {
  const entries = definition.collection === undefined ? null : own.content[definition.collection.slice(1)];
  if (!Array.isArray(entries) || entries.length === 0) return null;
  if (definition.assets === "domain") names = [...new Set(entries.filter(object).flatMap((entry) => typeof entry.domain === "string" && definition.domains?.[entry.domain] !== undefined ? [definition.domains[entry.domain]!.name] : []))];
  else if (definition.assets === "whole") names = [definition.name ?? artifactId];
  else names = entries.filter(object).map((entry) => typeof entry.name === "string" ? entry.name : typeof entry.id === "string" ? entry.id : "").filter(Boolean);
 } else {
  if (current !== null) return null;
  names = [definition.name ?? (typeof own.content.name === "string" ? own.content.name : artifactId)];
 }
 if (names.length === 0) return null;
 const noun = project.kind === "series" ? "episode" : project.kind === "campaign" ? "piece" : "production";
 const place = project.kind === "series" ? "series" : project.kind === "campaign" ? "campaign" : "project";
 return { question: `Share these with every ${noun} in ${project.title}?`, button: `Share with the ${place}`, names };
}
