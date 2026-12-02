import { randomBytes } from "node:crypto";
import type { StudioDeliverySigner } from "../../../packages/pipeline/src/hosted/studio/delivery-ports.ts";
import { studioStoredBytesOf, studioStoredObjectPath } from "../../../packages/pipeline/src/hosted/studio/delivery/stored-bytes.ts";
import { downloadDisposition } from "./delivery-signer.ts";
import type { LocalStudioMediaStorage } from "./media-runtime.ts";

const TOKEN = /^[0-9a-f]{32}$/;
const CHUNK_BYTES = 8 * 1024 * 1024;

/** The local stack's signer: its "storage address" is a loopback address of its own, good until the time it was asked for. */
export interface LocalDeliverySigner extends StudioDeliverySigner {
  /** Stops the loopback listener, if one was started. */
  close(): Promise<void>;
}

interface Grant {
  readonly digest: string;
  readonly generation: string;
  readonly filename: string;
  readonly mediaType: string;
  readonly expiresAtMs: number;
}

/**
 * Serves `GET /delivery/<32 hex>` on 127.0.0.1 from the stack's own in-memory bucket, for one generation of one object, until the expiry the studio asked
 * for; after that, and for any token it never issued, the answer is 404. The listener starts with the first address handed out, so a stack that
 * never opens a link opens no extra socket.
 */
export function localDeliverySigner(input: { readonly storage: LocalStudioMediaStorage; readonly clock: () => number }): LocalDeliverySigner {
  const { driver, bucket } = input.storage;
  const grants = new Map<string, Grant>();
  let server: Bun.Server<undefined> | undefined;

  async function serve(request: Request): Promise<Response> {
    const token = /^\/delivery\/([^/]+)$/.exec(new URL(request.url).pathname)?.[1];
    const grant = request.method === "GET" && token !== undefined && TOKEN.test(token) ? grants.get(token) : undefined;
    if (grant === undefined) return new Response("not found", { status: 404 });
    if (input.clock() >= grant.expiresAtMs) {
      grants.delete(token!);
      return new Response("not found", { status: 404 });
    }
    const path = studioStoredObjectPath(grant.digest);
    const meta = path === null ? null : await driver.stat(bucket, path);
    if (path === null || meta === null || String(meta.generation) !== grant.generation) return new Response("not found", { status: 404 });
    const parts: Uint8Array[] = [];
    for (let start = 0; start < meta.size; start += CHUNK_BYTES) {
      const end = Math.min(meta.size, start + CHUNK_BYTES) - 1;
      const chunk = await driver.downloadRange(bucket, path, { start, end }, meta.generation);
      if (chunk === null || chunk.byteLength !== end - start + 1) return new Response("not found", { status: 404 });
      parts.push(chunk);
    }
    return new Response(Buffer.concat(parts), { status: 200, headers: {
      "content-type": grant.mediaType, "content-disposition": downloadDisposition(grant.filename), "content-length": String(meta.size),
      "cache-control": "private, no-store", "x-content-type-options": "nosniff",
    } });
  }

  return {
    ...studioStoredBytesOf(driver, bucket),
    async sign(request) {
      server ??= Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: serve });
      const token = randomBytes(16).toString("hex");
      grants.set(token, { digest: request.digest, generation: request.generation, filename: request.filename, mediaType: request.mediaType, expiresAtMs: request.expiresAtMs });
      return `http://127.0.0.1:${server.port}/delivery/${token}`;
    },
    async close() {
      const running = server;
      server = undefined;
      grants.clear();
      await running?.stop(true);
    },
  };
}
