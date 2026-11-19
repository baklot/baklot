import { hostedAccountKey } from "./production-state.ts";

/** The durable operation document for an authenticated account. */
export function hostedOperationPath(accountId: string, id: string): string {
 if (typeof id !== "string" || !id.trim() || Buffer.byteLength(id, "utf8") > 500) throw new Error("invalid operation id");
 return `hostedAccounts/${hostedAccountKey(accountId)}/operations/${Buffer.from(id, "utf8").toString("base64url")}`;
}
