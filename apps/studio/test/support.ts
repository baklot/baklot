import { randomBytes } from "node:crypto";
import { request, type IncomingHttpHeaders, type Server } from "node:http";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { readStudioConfig } from "../server/config.ts";
import { createVendorFetchGuard, type StudioServerDeps } from "../server/deps.ts";
import type { CreateStudioProductionInput } from "../../../packages/pipeline/src/hosted/studio/front-door.ts";

/**
 * The deterministic suite replaces globalThis.fetch with a guard that throws (packages/core/test/setup.ts). These
 * helpers use node:http, which the guard does not touch, so a test can reach its own loopback server.
 */
export function testDeps(overrides: Partial<StudioServerDeps> = {}): StudioServerDeps {
  return {
    config: readStudioConfig({ STUDIO_PUBLIC_ORIGIN: "http://localhost:4317" }),
    db: new MemoryStateDatabase(),
    clock: { now: () => Date.now() },
    vendorFetch: createVendorFetchGuard([]).fetch,
    vaultMaster: randomBytes(32),
    ...overrides,
  };
}

/**
 * A real commission's create fields, as New production sends them: a film on its own in the person's own work. For the
 * HTTP body as it is, and in process with the account and person added. Tests that need the starter episode's records
 * seed the starter instead (proof/local-starter.ts, packages/pipeline/test/studio/fixtures/starter-production.ts).
 */
export function commissionBody(title: string, createToken: string): Omit<CreateStudioProductionInput, "accountId" | "person"> {
  return { from: "brief", title, createToken, form: "film", medium: "picture", story: "factual essay", ask: `Make a film about ${title}.`, choice: { client: { projectId: "own" }, part: null } };
}

export interface LoopbackResponse {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

export interface LoopbackRequest {
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: Uint8Array | undefined;
}

export function loopbackRequest(port: number, input: LoopbackRequest): Promise<LoopbackResponse> {
  const options = { host: "127.0.0.1", port, method: input.method, path: input.path, headers: input.headers, agent: false };
  const { promise, resolve, reject } = Promise.withResolvers<LoopbackResponse>();
  const req = request(options, (res) => {
    const chunks: Buffer[] = [];
    res.on("data", (chunk: Buffer) => chunks.push(chunk));
    res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    res.on("error", reject);
  });
  req.on("error", reject);
  req.end(input.body);
  return promise;
}

/** Listens on 127.0.0.1 with an ephemeral port and returns the port. */
export function listenLoopback(server: Server): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (address === null || typeof address === "string") reject(new Error("no loopback address"));
    else resolve(address.port);
  });
  return promise;
}

export function closeServer(server: Server): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  server.close((error) => (error === undefined ? resolve() : reject(error)));
  server.closeAllConnections();
  return promise;
}
