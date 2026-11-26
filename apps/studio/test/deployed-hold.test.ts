import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { ArchiveResumeObserver } from "../proof/archive-resume-observer.ts";
import { PROOF_ATTESTATION_PUBLIC_KEY, PROOF_IMAGE_DIGEST, PROOF_ROLLOUT_ID, simulatedWriterAttestation } from "../proof/archive-readiness-fixture.ts";
import { checkDeployedOrigin, parseDeployedArgs, readProofEnvironment, REQUEST_MS, ScreenMeasures, startSession, withRequestTimeout, type DeployedBase, type DeployedContext } from "../proof/deployed.ts";
import * as holdStep from "../proof/deployed/hold.ts";
import { LOCAL_SOURCE_REVISION, type StudioProofEnvironment } from "../server/config.ts";
import type { VendorFetch } from "../server/deps.ts";
import type { StudioRouteModule } from "../server/http.ts";
import { startStudioLocalStack, STUDIO_LOCAL_DATABASE_IDENTITY, type StudioLocalStack } from "../server/local-stack.ts";
import { STUDIO_WRITER_ATTESTATION_PATH } from "../../../packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";
import { testBundleDirectory } from "./bundle.ts";
import { loopbackRequest } from "./support.ts";

const TIMEOUT_MS = 300_000;

/** A test operator key pair (Ed25519): the private half goes to the runner's environment, the public half to the studio. */
const operator = generateKeyPairSync("ed25519");
const PROOF: StudioProofEnvironment = {
  accountEmail: "proof@example.test",
  operatorPublicKeyPem: operator.publicKey.export({ type: "spki", format: "pem" }) as string,
};
const KEYS = readProofEnvironment({
  STUDIO_PROOF_OPERATOR_PRIVATE_KEY: operator.privateKey.export({ type: "pkcs8", format: "pem" }) as string,
  STUDIO_PROOF_OPENAI_KEY: "test-openai-key",
  STUDIO_PROOF_GEMINI_KEY: "test-gemini-key",
});

/**
 * The proof client's fetch over node:http. The deterministic suite blocks the global fetch for every host, this process's own
 * loopback listener included, so the local studio is reached the way the other local-stack tests reach it.
 */
function loopbackFetch(port: number): VendorFetch {
  return async (input, init) => {
    const target = new URL(input instanceof Request ? input.url : input);
    const raw = init?.headers;
    const headers: Record<string, string> = {};
    if (raw instanceof Headers) raw.forEach((value, name) => {
      headers[name] = value;
    });
    else Object.assign(headers, raw);
    const reply = await loopbackRequest(port, {
      method: init?.method ?? "GET",
      path: `${target.pathname}${target.search}`,
      headers,
      body: typeof init?.body === "string" ? Buffer.from(init.body, "utf8") : undefined,
    });
    const responseHeaders = new Headers();
    for (const [name, value] of Object.entries(reply.headers)) if (typeof value === "string") responseHeaders.set(name, value);
    return new Response(reply.body, { status: reply.status, headers: responseHeaders });
  };
}

interface HoldStack {
  readonly stack: StudioLocalStack;
  readonly db: ArchiveResumeObserver;
  readonly base: DeployedBase;
  readonly ctx: DeployedContext;
  readonly failures: string[];
  close(): Promise<void>;
}

const open: HoldStack[] = [];

/**
 * A local studio over an observed in-memory store, configured as a deployment is for the hold: it knows its store, commit,
 * image, rollout and the operator's public key. `attested` writes the one document that opens the hold, signed by the key
 * the studio trusts, as the operator's attest does; without it the studio answers Pause not_ready, as a deployment does
 * until its writers are attested. Then the operator-issued session and the browser the runner would hold.
 */
async function openHoldStack(options: { readonly attested: boolean; readonly routes?: readonly StudioRouteModule[] }): Promise<HoldStack> {
  const db = new ArchiveResumeObserver();
  const stack = await startStudioLocalStack({
    db,
    proof: PROOF,
    holdAttestationPublicKey: PROOF_ATTESTATION_PUBLIC_KEY,
    imageDigest: PROOF_IMAGE_DIGEST,
    rolloutId: PROOF_ROLLOUT_ID,
    bundleDir: await testBundleDirectory(),
    ...(options.routes === undefined ? {} : { routes: options.routes }),
  });
  if (options.attested) {
    await db.transaction(async (tx) => {
      tx.set(STUDIO_WRITER_ATTESTATION_PATH, simulatedWriterAttestation(STUDIO_LOCAL_DATABASE_IDENTITY, LOCAL_SOURCE_REVISION));
    });
  }
  const failures: string[] = [];
  const base: DeployedBase = {
    origin: checkDeployedOrigin(stack.origin),
    options: parseDeployedArgs(["--url", stack.origin]),
    keys: KEYS,
    send: withRequestTimeout(loopbackFetch(stack.port), REQUEST_MS),
    measures: new ScreenMeasures(),
    outside: [],
    sessions: [],
    savedKeys: new Map(),
    cookies: [],
    recent: [],
    mark: () => undefined,
    fail: (message) => {
      failures.push(message);
    },
  };
  const session = await startSession(base);
  const ctx: DeployedContext = {
    ...base,
    session,
    production: null,
    reopen: async () => {
      ctx.session = await startSession(base);
      return ctx.session;
    },
  };
  const opened: HoldStack = {
    stack,
    db,
    base,
    ctx,
    failures,
    close: async () => {
      for (const browser of base.sessions) await browser.close().catch(() => undefined);
      await stack.close();
    },
  };
  open.push(opened);
  return opened;
}

afterEach(async () => {
  for (const stack of open.splice(0)) await stack.close();
});

describe("deployed hold step on a local stack", () => {
  test("with the writers attested, Pause, Resume, Archive, Restore and Resume pass on the proof account and say what the studio answered", async () => {
    const { ctx, stack } = await openHoldStack({ attested: true });
    const lines = await holdStep.run(ctx);
    for (const line of lines) console.log(`STUDIO PATH ${line}`);
    expect(lines.length).toBeGreaterThan(5);
    expect(stack.vendor.served()).toBe(0);
  }, TIMEOUT_MS);
});
