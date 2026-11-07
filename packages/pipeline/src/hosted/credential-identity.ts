import { createHash } from "node:crypto";

/** Must match CredentialVault's length-framed account/provider document ID. */
export function hostedCredentialDocumentId(accountId: string, provider: string): string {
 const framed: Buffer[] = [];
 for (const part of ["backlot-provider-credential-v1", accountId, provider]) {
  const bytes = Buffer.from(part); const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length); framed.push(length, bytes);
 }
 return createHash("sha256").update(Buffer.concat(framed)).digest("hex");
}
