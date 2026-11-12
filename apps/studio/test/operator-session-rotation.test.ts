import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { operatorPasskeyOf, operatorProofRequest } from "../proof/operator-client.ts";
import type { OperatorPasskey } from "../server/operator-proof.ts";
import { loadSession } from "../server/session.ts";
import { fieldOf, parse, withServer } from "./agent-support.ts";
import { manualClock } from "./browser-acts.ts";
import { strictStateDatabase } from "./strict-state.ts";
import { loopbackRequest, testDeps, type LoopbackResponse } from "./support.ts";

/** SR1-SERVER-003: a new proof session replaces every operator session the account holds, not only the passkey. */

const START = 1_700_000_000_000;
const PROOF_EMAIL = "proof@example.test";
const operatorKey = generateKeyPairSync("ed25519");
const PROOF = { accountEmail: PROOF_EMAIL, operatorPublicKeyPem: operatorKey.publicKey.export({ type: "spki", format: "pem" }) as string };

function passkey(): OperatorPasskey {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return operatorPasskeyOf({ credentialId: randomBytes(32).toString("base64url"), publicKey: pair.publicKey as KeyObject });
}

async function issue(port: number, key: OperatorPasskey, now: number): Promise<LoopbackResponse> {
  const request = operatorProofRequest({ privateKey: operatorKey.privateKey, passkey: key, timestamp: now });
  return loopbackRequest(port, { method: "POST", path: request.path, headers: request.headers, body: Buffer.from(request.body, "utf8") });
}

describe("operator sessions rotate with the proof passkey (SR1-SERVER-003)", () => {
  test("issuing a second proof session revokes the first session as well as its passkey", async () => {
    const clock = manualClock(START);
    const deps = testDeps({ db: strictStateDatabase(new MemoryStateDatabase()), clock, proof: PROOF });
    await withServer(deps, [], async (port) => {
      const firstKey = passkey();
      const secondKey = passkey();
      const first = await issue(port, firstKey, START);
      expect(first.status).toBe(200);
      const firstToken = fieldOf(parse(first), "cookieValue");
      expect(await loadSession(deps, firstToken, START)).toMatchObject({ operatorIssued: true });

      clock.set(START + 1_000);
      const second = await issue(port, secondKey, START + 1_000);
      expect(second.status).toBe(200);
      const secondToken = fieldOf(parse(second), "cookieValue");

      expect(await loadSession(deps, firstToken, START + 1_000)).toBeNull();
      expect(await loadSession(deps, secondToken, START + 1_000)).toMatchObject({ operatorIssued: true });
    });
  });
});
