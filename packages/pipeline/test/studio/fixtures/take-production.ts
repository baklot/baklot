import { generateKeyPairSync, sign, type KeyLike, type KeyObject } from "node:crypto";
import { MemoryStateDatabase } from "../../../src/hosted/memory-state.ts";
import { StateConflict, type StateDatabase } from "../../../src/hosted/production-state.ts";
import { studioDigest } from "../../../src/hosted/studio/contract.ts";
import type { StudioCompileDocument } from "../../../src/hosted/studio/plan-compile.ts";
import { TariffRepository, tariffDigest, tariffSigningBytes, type SignedTariff, type VerifiedTariffStatement } from "../../../src/hosted/tariff-state.ts";
import { F3_ACCOUNT_ID, f3Documents, seedF3, type F3Resolution, type F3Seeded } from "./produce-production.ts";

/**
 * Fixture F4 (DISPATCH slice F4, decision L58): F3 with its take shot SH02 at 120 frames (5 s at 24 fps), plus the signed
 * tariffs a take quotes from. Every tariff is an operator-attested maximum signed by TEST_TARIFF_KEY, a test-only key, so
 * nothing here is a vendor price. The fal still tariff is the still prerequisite of the take, not its subject.
 * Test-only: nothing under packages/*\/src reads this file.
 */

export const TAKE_SHOT_ID = "SH02";
export const TAKE_FRAMES = 120;
export const TAKE_FPS = 24;
export const TAKE_DURATION_SECONDS = 5;

/** The capability each endpoint serves. A tariff names its capability, and one whose capability is not its endpoint's fails. */
export const TAKE_ENDPOINT_CAPABILITY = { "kie.video": "video", "oxen.video": "video", "fal.flux": "image" } as const;
export type TakeEndpointId = keyof typeof TAKE_ENDPOINT_CAPABILITY;

export interface TakeTariffSpec {
  readonly endpointId: TakeEndpointId;
  readonly provider: string;
  readonly model: string;
  readonly maximumMicros: number;
}

/**
 * The take fixture's tariffs. The KIE and Oxen maxima are 800 000 and 900 000 micro-USD (decision L58 and the E6 pins).
 * The fal still maximum is a fixture value that admits one still. Atlas has no tariff: its quote is a recorded calculate call.
 */
export const TAKE_TARIFF_SPECS: readonly TakeTariffSpec[] = [
  { endpointId: "kie.video", provider: "kie.video", model: "kling-3.0/video", maximumMicros: 800_000 },
  { endpointId: "oxen.video", provider: "oxen.video", model: "kling-video-v4-0-image-to-video", maximumMicros: 900_000 },
  { endpointId: "fal.flux", provider: "fal.flux", model: "fal-ai/flux/dev", maximumMicros: 50_000 },
];

export const TEST_TARIFF_SIGNER_ID = "f4-test-tariff-signer";
const TEST_KEYS = generateKeyPairSync("ed25519");

/** The test-only tariff key. It signs the take fixture's tariffs; its public half is the fixture's trusted verifier key. */
export const TEST_TARIFF_KEY: { readonly signerId: string; readonly publicKey: KeyObject; readonly privateKey: KeyObject } = {
  signerId: TEST_TARIFF_SIGNER_ID,
  publicKey: TEST_KEYS.publicKey,
  privateKey: TEST_KEYS.privateKey,
};

/** The trusted verifier keys a take quotes under: the fixture's signer and its public key. */
export const TEST_TARIFF_TRUSTED_KEYS: Readonly<Record<string, KeyLike>> = { [TEST_TARIFF_SIGNER_ID]: TEST_KEYS.publicKey };

const VALID_FROM_MS = 0;
const VALID_UNTIL_MS = Date.UTC(2100, 0, 1);

/** The statement of one tariff. Its capability defaults to its endpoint's; the negative control passes another. */
export function takeTariffStatement(spec: TakeTariffSpec, capability: string = TAKE_ENDPOINT_CAPABILITY[spec.endpointId]): VerifiedTariffStatement {
  return {
    schema: 1,
    accountId: F3_ACCOUNT_ID,
    provider: spec.provider,
    model: spec.model,
    revision: 1,
    capability,
    maximumMicros: spec.maximumMicros,
    coverage: "all-provider-accepted-requests",
    validFromMs: VALID_FROM_MS,
    validUntilMs: VALID_UNTIL_MS,
    evidenceUrl: `https://fixtures.example/f4/pricing/${spec.provider}`,
    evidenceDigest: studioDigest({ f4Tariff: spec.provider, model: spec.model, maximumMicros: spec.maximumMicros }),
    signerId: TEST_TARIFF_SIGNER_ID,
  };
}

/** Signs one statement. The default key is TEST_TARIFF_KEY; a test passes another to prove that it is refused. */
export function signTakeTariff(statement: VerifiedTariffStatement, privateKey: KeyObject = TEST_TARIFF_KEY.privateKey): SignedTariff {
  return { statement, signature: sign(null, tariffSigningBytes(statement), privateKey).toString("base64") };
}

/** The signed tariffs of the take fixture, in TAKE_TARIFF_SPECS order. */
export function signedTakeTariffs(): Array<{ readonly spec: TakeTariffSpec; readonly tariff: SignedTariff }> {
  return TAKE_TARIFF_SPECS.map((spec) => ({ spec, tariff: signTakeTariff(takeTariffStatement(spec)) }));
}

/**
 * Verifies one signed tariff for an endpoint. The tariff must name the endpoint's provider and capability, and the
 * repository's own check must then pass: a trusted signer, a valid signature, and a statement in its window at `nowMs`.
 * Rejects on any failure. Writes only to a throwaway database.
 */
export async function verifyTakeTariff(tariff: SignedTariff, endpointId: string, trustedKeys: Readonly<Record<string, KeyLike>>, nowMs: number): Promise<void> {
  const spec = TAKE_TARIFF_SPECS.find((item) => item.endpointId === endpointId);
  if (spec === undefined) throw new Error(`no take tariff for endpoint ${endpointId}`);
  const capability = TAKE_ENDPOINT_CAPABILITY[spec.endpointId];
  if (tariff.statement.capability !== capability) throw new Error(`tariff capability ${tariff.statement.capability} is not ${capability}, the capability of ${endpointId}`);
  if (tariff.statement.provider !== spec.provider) throw new Error(`tariff provider ${tariff.statement.provider} is not ${spec.provider}, the provider of ${endpointId}`);
  await new TariffRepository(new MemoryStateDatabase(), F3_ACCOUNT_ID, trustedKeys, () => nowMs).install(tariff, 0);
}

/** The take production's documents: F3's, with SH02 at TAKE_FRAMES. */
export function f4Documents(): StudioCompileDocument[] {
  return f3Documents({ takeFrames: TAKE_FRAMES });
}

/** Stores each signed tariff as the current tariff of its route, unless it is there already with the same digest. */
async function installTakeTariffs(db: StateDatabase, clock: () => number): Promise<void> {
  const repo = new TariffRepository(db, F3_ACCOUNT_ID, TEST_TARIFF_TRUSTED_KEYS, clock);
  for (const { spec, tariff } of signedTakeTariffs()) {
    const stored = await db.transaction(async (tx) => {
      try {
        return await repo.currentInTransaction(tx, spec.provider, spec.model);
      } catch (error) {
        if (error instanceof StateConflict && error.message === "verified tariff unavailable") return null;
        throw error;
      }
    });
    if (stored === null) await repo.install(tariff, 0);
    else if (tariffDigest(stored) !== tariffDigest(tariff)) throw new Error(`${spec.provider} ${spec.model} holds a different tariff`);
  }
}

export interface F4Seeded extends F3Seeded {
  readonly takeShotId: string;
  readonly targetFrames: number;
  readonly tariffs: readonly TakeTariffSpec[];
}

/** Seeds fixture F4: F3 with SH02 at TAKE_FRAMES, then the three signed tariffs. Replay-safe, as F3 is. */
export async function seedF4(db: StateDatabase, options: { readonly clock: () => number; readonly resolution?: F3Resolution }): Promise<F4Seeded> {
  const seeded = await seedF3(db, { clock: options.clock, takeFrames: TAKE_FRAMES, ...(options.resolution === undefined ? {} : { resolution: options.resolution }) });
  await installTakeTariffs(db, options.clock);
  return { ...seeded, takeShotId: TAKE_SHOT_ID, targetFrames: TAKE_FRAMES, tariffs: TAKE_TARIFF_SPECS };
}
