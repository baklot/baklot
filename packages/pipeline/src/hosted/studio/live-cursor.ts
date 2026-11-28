import { createCipheriv, createDecipheriv, createHmac } from "node:crypto";
import { STUDIO_LIVE_CURSOR } from "../../../../core/src/studio/live.ts";

/**
 * A person's position in a production's change log, as their page is given it. The log numbers its events for the whole
 * production, so a number that went to a person who may not see every event would tell them how many they may not see
 * and when (L-K 3.2, findings of the K5 review). A cursor seals the number instead: it is the same for the same position,
 * it can be given back to ask for what came after, and it says nothing about the events around it. It is good for one
 * person in one production: another's is refused as if it were made up.
 */
const LABEL = "studio-live-cursor/v1";
const NONCE_BYTES = 12;
const SEALED_BYTES = 8;
const TAG_BYTES = 16;

export interface LiveCursorKey {
  readonly aes: Buffer;
  readonly nonce: Buffer;
}

/** The keys one person's cursors in one production are sealed with, taken from the server's master secret. */
export function liveCursorKey(master: Uint8Array, owner: string, production: string, viewer: string): LiveCursorKey {
  if (master.byteLength < 16) throw new RangeError("the live cursor secret is too short");
  const context = JSON.stringify([owner, production, viewer]);
  const derive = (purpose: string): Buffer => createHmac("sha256", master).update(`${LABEL}/${purpose}\n${context}`).digest();
  return { aes: derive("aes"), nonce: derive("nonce") };
}

function positionBytes(seq: number): Buffer {
  if (!Number.isSafeInteger(seq) || seq < 0) throw new RangeError("a cursor seals a non-negative safe integer");
  const bytes = Buffer.alloc(SEALED_BYTES);
  bytes.writeBigUInt64BE(BigInt(seq));
  return bytes;
}

/**
 * Seals a position. The nonce is a keyed function of the position, so the same position always gives the same cursor and a
 * page can compare two of them; AES-256-GCM seals the position under it, so nothing about the position shows.
 */
export function sealLiveCursor(key: LiveCursorKey, seq: number): string {
  const bytes = positionBytes(seq);
  const nonce = createHmac("sha256", key.nonce).update(bytes).digest().subarray(0, NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key.aes, nonce);
  const sealed = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return Buffer.concat([nonce, sealed, cipher.getAuthTag()]).toString("base64url");
}

/** The position a cursor seals, or null when it is not one this key sealed (another person's, another production's, altered, made up). */
export function openLiveCursor(key: LiveCursorKey, cursor: string): number | null {
  if (!STUDIO_LIVE_CURSOR.test(cursor)) return null;
  const bytes = Buffer.from(cursor, "base64url");
  if (bytes.length !== NONCE_BYTES + SEALED_BYTES + TAG_BYTES) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key.aes, bytes.subarray(0, NONCE_BYTES));
    decipher.setAuthTag(bytes.subarray(NONCE_BYTES + SEALED_BYTES));
    const position = Buffer.concat([decipher.update(bytes.subarray(NONCE_BYTES, NONCE_BYTES + SEALED_BYTES)), decipher.final()]).readBigUInt64BE(0);
    return position <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(position) : null;
  } catch {
    return null;
  }
}
