import type { Principal } from "../../../../core/src/studio/common.ts";
import type { StateDatabase } from "../../../src/hosted/production-state.ts";
import { placeStudioProduction } from "../../../src/hosted/studio/projects.ts";
import { f1Artifacts } from "./synthetic-production.ts";

/** Places an F1-derived fixture under the series named by its unchanged episode document. */
export async function placeF1Fixture(db: StateDatabase, address: { accountId: string; productionId: string }, by: Principal, clock: () => number): Promise<void> {
 const content = f1Artifacts().find((artifact) => artifact.type === "series-state")?.content;
 if (content === null || content === undefined || typeof content !== "object" || Array.isArray(content) || content.scope !== "episode" || typeof content.seriesId !== "string") throw new Error("F1 series-state is not an episode");
 const seriesId = content.seriesId;
 await placeStudioProduction(db, address, by, { client: { projectId: "own" }, part: { projectId: seriesId } }, null, { clock, seedSeries: { seriesId, title: "Studio conversations", plannedEpisodes: 1 } });
}
