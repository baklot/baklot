import { hostedProductionPath } from "../production-state.ts";

/** `format` of a production's title record at `<production>/title/current`. */
export const STUDIO_TITLE_FORMAT = "studio-title-v1";

/** The path of a production's title record. */
export function studioTitlePath(accountId: string, productionId: string): string {
 return `${hostedProductionPath(accountId, productionId)}/title/current`;
}

/** Reads a title record, checking its format. Throws on any other value. */
export function parseStudioTitle(value: unknown): string {
 if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("title record is not an object");
 const fields = value as Record<string, unknown>;
 if (fields.format !== STUDIO_TITLE_FORMAT) throw new Error("title record has an unknown format");
 const title = fields.title;
 if (typeof title !== "string") throw new Error("title is not a string");
 return title;
}
