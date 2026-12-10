import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import type { StudioGateRelease } from "../../../packages/core/src/studio/gate-release.ts";
import type { StudioMediaRuntime } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import { localInspectionRunner } from "../../../packages/bridge/src/local-inspection.ts";
import { isRecord } from "../../../packages/bridge/src/validation.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import type { AffiliateLink } from "../../../packages/core/src/affiliate-links.ts";
import type { StudioEditorialRuntime, StudioPricing } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioAnimaticWake } from "../../../packages/pipeline/src/hosted/studio/animatic-make.ts";
import { closeStudioRecordingsForTest, openStudioRecordingsForTest } from "../../../packages/pipeline/src/hosted/studio/audio/recording-gate.ts";
import type { StudioAppComposition } from "./composition.ts";
import { createStudioRequestListener, studioRuntimeOf } from "./app.ts";
import { attachLocalReleaseScope, createLocalReleaseScope } from "./local-release.ts";
import { readStudioConfig, type StudioProofEnvironment } from "./config.ts";
import { validAuthDatabaseUid } from "./auth-database-uid.ts";
import { attachLocalAtlasProof, createVendorFetchGuard, type StudioClock, type StudioProviderIo, type StudioServerDeps, type VendorFetchMount } from "./deps.ts";
import type { StudioRouteModule } from "./http.ts";
import { createCapturedResend, type CapturedResend } from "./mail.ts";
import { STUDIO_DIST_DIR } from "../build.ts";
import { loadStudioBundle, studioAssetRoutes, studioShellRoutes } from "./static.ts";
import { localStudioMediaRuntime, localStudioMediaStorage, STUDIO_ARTIFACT_CACHE } from "./media-runtime.ts";
import { localDeliverySigner } from "./local-delivery-signer.ts";
import { localEditorialJobs, type LocalEditorialJobObserver } from "./editorial-jobs.ts";
import { localDeliveryJobs, studioMasterToolOf, type LocalDeliveryTestHooks } from "./delivery-jobs.ts";
import { closeLocalJobs, localWorkDispatcher, type LocalWorkDispatcher, type LocalWorkOptions } from "./local-jobs.ts";
import { createGeminiWireFake, GEMINI_HOST } from "../../../packages/providers/test/wire-fakes/gemini.ts";
import { createOpenAIWireFake, OPENAI_HOST } from "../../../packages/providers/test/wire-fakes/openai.ts";
import { localProgramRunner } from "../../../packages/bridge/src/program-client.ts";
import { createStudioChecksRuntime } from "./checks-store.ts";
import { createLocalSweeper } from "./local-sweeper.ts";
import { readIdentity } from "./identity.ts";
import { STUDIO_WORK_SWEEP_PATH } from "./routes/work.ts";
import type { StudioWorkSweep } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";

/** L74: the local stack binds this address and no other. */
const LOCAL_HOST = "127.0.0.1";

/** The store the local stack names for itself. A hold attestation written for it is accepted nowhere else. */
export const STUDIO_LOCAL_DATABASE_IDENTITY = "local:memory";

/**
 * The quote age the stock local stack gives a quote.
 * A lane that needs another value passes `pricing`.
 */
export const STUDIO_LOCAL_QUOTE_MAX_AGE_MS = 600_000;
const STUDIO_LOCAL_PRICING: StudioPricing = { trustedTariffKeys: {}, quoteMaxAgeMs: STUDIO_LOCAL_QUOTE_MAX_AGE_MS };

const PROBE_PAGE = [
  "<!doctype html>",
  '<html lang="en">',
  '<meta charset="utf-8">',
  "<title>Studio local stack</title>",
  "<main><p>Studio local stack</p></main>",
  "</html>",
  "",
].join("\n");

/** A loopback page the path drives the browser to. It runs no script. */
const probeRoutes: StudioRouteModule = [
  {
    method: "GET",
    path: "/probe",
    handle: (ctx) => ctx.send(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }, PROBE_PAGE),
  },
];

/** The accounts the allowlisted addresses name, as the deployed reader lists them: sorted, after the cursor, at most `limit`. */
async function localAccountsPage(db: StateDatabase, emails: readonly string[], after: string | null, limit: number): Promise<readonly string[]> {
  const ids = new Set<string>();
  for (const email of emails) {
    const accountId = await readIdentity(db, email);
    if (accountId !== null) ids.add(accountId);
  }
  return [...ids].sort().filter((id) => after === null || id > after).slice(0, limit);
}

/** The summary the sweep route answers: the counts, and the release refresh's state with its counts. */
function isSweepSummary(value: unknown): value is StudioWorkSweep {
  if (!isRecord(value) || !isRecord(value["refresh"])) return false;
  const refresh = value["refresh"];
  return ["productions", "steps", "settled", "released", "orphansRemoved"].every((key) => typeof value[key] === "number")
    && (refresh["state"] === "unavailable" || refresh["state"] === "partial" || refresh["state"] === "complete" || refresh["state"] === "superseded")
    && typeof refresh["refreshed"] === "number" && typeof refresh["failed"] === "number";
}

/**
 * The text vendors' wire fakes (IN1), so a change interpretation never leaves loopback. A host the caller mounts itself is
 * answered by the caller's fake, not by this one.
 */
interface TextWireFakes {
  readonly mounts: readonly VendorFetchMount[];
  /** The requests the text fakes answered. A host the caller mounts itself is not counted here. */
  requests(): number;
  /** The metered sends the text fakes accepted: the requests that cost money, not the free token counts. */
  sends(): number;
}

/**
 * The text vendors' wire fakes (IN1), so a change interpretation never leaves loopback. A host the caller mounts itself is
 * answered by the caller's fake, not by this one.
 */
function textWireFakes(mounted: readonly VendorFetchMount[]): TextWireFakes {
  const hosts = new Set(mounted.map((mount) => mount.host.toLowerCase()));
  const openai = createOpenAIWireFake();
  const gemini = createGeminiWireFake();
  const served = [
    { host: OPENAI_HOST, fake: openai },
    { host: GEMINI_HOST, fake: gemini },
  ].filter((entry) => !hosts.has(entry.host));
  return {
    mounts: served.map((entry) => ({ host: entry.host, fetch: entry.fake.fetch })),
    requests: () => served.reduce((total, entry) => total + entry.fake.requests.length, 0),
    sends: () => served.reduce((total, entry) => total + entry.fake.generations.length, 0),
  };
}

export interface StudioLocalStackOptions {
  readonly port?: number;
  /** When given it must be 127.0.0.1. Any other address is refused before a socket opens. */
  readonly host?: string;
  /** Share one store between two instances to model a restart. Default: a new MemoryStateDatabase. */
  readonly db?: StateDatabase;
  /** Exercise database-bound admission only against the in-memory local store. */
  readonly testOnlyDatabaseUid?: string;
  /** Hooks used only by in-memory delivery proofs. */
  readonly testOnlyDelivery?: LocalDeliveryTestHooks;
  /** Explicit in-memory simulation for Archive and Restore tests; never deployment evidence. */
  readonly testOnlySimulatedHoldWriterCutover?: NonNullable<StudioServerDeps["testOnlySimulatedHoldWriterCutover"]>;
  /** In-memory single-account proof only; admits the fixed fake Atlas result routes, never a deployed route. */
  readonly testOnlyAtlasProof?: true;
  /**
   * Guest recording. Absent means closed, as on the deployed studio: a new take is refused and every take already stored is held.
   * "open" needs an in-memory store. A second stack over the same store without it closes recording again, as a deploy does.
   */
  readonly recordings?: "open";
  /** The operator public key attestations are verified against. Without it no attestation opens a hold, as in a deployed process. */
  readonly holdAttestationPublicKey?: string;
  readonly holdWriterInventory?: StudioServerDeps["holdWriterInventory"];
  readonly holdAttestationSecretName?: string;
  /** Addresses allowed to sign in (STUDIO_ACCOUNTS). */
  readonly accounts?: readonly string[];
  /** In-process wire fakes, each serving one vendor host. */
  readonly wireFakes?: readonly VendorFetchMount[];
  /** Test routes, mounted after the production table. */
  readonly routes?: readonly StudioRouteModule[];
  /** The commit reported in x-studio-revision. Default: LOCAL_SOURCE_REVISION, which is not a deployed commit. */
  readonly sourceRevision?: string;
  /** The image digest reported in x-studio-image, as STUDIO_IMAGE_DIGEST is on a deployment. Without it no attestation opens a hold. */
  readonly imageDigest?: string;
  /** The rollout id reported in x-studio-rollout, as STUDIO_ROLLOUT_ID is on a deployment. Without it no attestation opens a hold. */
  readonly rolloutId?: string;
  /** The built client the stack serves. Default: apps/studio/dist, which studio:build writes. */
  readonly bundleDir?: string;
  /** The vault master. Default: a random one. A second instance over the same store passes the first one's, as a restart does. */
  readonly vaultMaster?: Uint8Array;
  /** Optional in-process provider I/O, constructed after the local media store exists. */
  readonly providerIo?: (deps: StudioServerDeps) => StudioProviderIo;
  /** The quotes' tariff keys and age bound. Default: the deployed studio's quote age and no trusted tariff key. */
  readonly pricing?: StudioPricing;
  readonly providerAffiliates?: Readonly<Record<string, AffiliateLink | null>>;
  /** Runs the decoder with a different spawn, so a test that is not about recognition can put a deterministic recognizer on its path. */
  readonly inspectionSpawn?: typeof import("node:child_process").spawn;
  /** The in-process work dispatcher the studio's work runs through. The deployed studio runs the same work in its studio-work job. */
  readonly workDispatcher?: StudioServerDeps["workDispatcher"];
  /** The studio's clock. A test that has to stand time past a sign-in's fresh window passes one it moves; the stack copies its deps when it starts serving, so a clock swapped into `deps` afterwards is never read. */
  readonly clock?: StudioClock;
  /** The proof environment (L75). When given, the operator proof route is mounted, as on a deployment that configures it. */
  readonly proof?: StudioProofEnvironment;
  readonly checks?: { readonly candidatesDir: string; readonly releasedDir?: string; readonly confirmationsDir?: string; readonly confirmers: unknown; readonly releaseOverride?: StudioGateRelease };
  /** Test-only override for a local in-memory stack; absent uses the shipped release. */
  readonly release?: StudioGateRelease;
  /** Test-only: the provider catalog the runtime offers escalation models from. Absent uses the shipped catalog. */
  readonly catalog?: StudioServerDeps["catalog"];
  /** A second stack over the same store reuses the first one's media runtime, as a restarted process reads the same bucket. Default: a new in-memory one. */
  readonly media?: StudioMediaRuntime;
  /** `false` leaves the scheduler's sweep route unmounted, as a deployment with no sweeper identity does. Default: mounted, over the account directory the stack's allowlist names. */
  readonly sweeper?: false;
  /** Runs queued hosted agent work in this process through the deployed work job's entry, as the deployed dispatcher starts the job. */
  readonly inProcessWork?: true | LocalWorkOptions;
  /** Test-only: the local editorial launcher refuses this many starts before it starts one, as a deployed launch that Cloud Run refused. */
  readonly testOnlyEditorialLaunchRefusals?: number;
  /** Observe one local editorial job through its continuation, for an in-memory proof. */
  readonly testOnlyEditorialJobObserver?: LocalEditorialJobObserver;
}

export interface StudioLocalStack {
  /** The origin the browser uses, http://localhost:<port>. */
  readonly origin: string;
  /** The bound address. Always 127.0.0.1. */
  readonly address: string;
  readonly port: number;
  readonly deps: StudioServerDeps;
  /** The requests the process made to a text vendor, all answered by the wire fakes on loopback. */
  readonly vendor: { served(): number; refused(): number; text(): number; sends(): number };
  /** The sign-in mail the local leg captured. Nothing left the process (L72, L74). */
  readonly resend: CapturedResend;
  /** The in-process work dispatcher, present when `inProcessWork` is set. Its `settled()` resolves once every job it started has ended. */
  readonly work?: LocalWorkDispatcher;
  /** Installs an in-memory test release until the returned restore function is called. */
  setRelease(release: StudioGateRelease | null): () => void;
  /** Runs one sweep through the mounted `POST /__work/sweep` route, signed in as the scheduler. The route is the one the deployed app serves. */
  sweep(): Promise<StudioWorkSweep>;
  /** What the current listener was built over: its dependencies, its studio runtime and the sweep runtime it mounts. Read again after `restartListener`. */
  composition(): StudioAppComposition;
  /** Recreates the in-process HTTP instance over the same store, like a server restart. */
  restartListener(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Starts the studio on the local leg: in-memory stores, a random vault master unless one is given, the guarded vendor
 * fetch, and the built client (L73). The bundle is read and checked before a socket opens, so a missing or altered
 * bundle refuses to start.
 */
export async function startStudioLocalStack(options: StudioLocalStackOptions = {}): Promise<StudioLocalStack> {
  if ((options.host ?? "127.0.0.1") !== "127.0.0.1") throw new Error("the studio local stack binds 127.0.0.1 only");
  const db = options.db ?? new MemoryStateDatabase();
  if (options.testOnlySimulatedHoldWriterCutover !== undefined && !(db instanceof MemoryStateDatabase)) {
    throw new Error("hold cutover simulation requires an in-memory store");
  }
  if (options.testOnlyDatabaseUid !== undefined && (!(db instanceof MemoryStateDatabase) || !validAuthDatabaseUid(options.testOnlyDatabaseUid))) {
    throw new Error("test database UID requires an in-memory store and a valid UID");
  }
  if (options.testOnlyAtlasProof) {
    const hosts = new Set((options.wireFakes ?? []).map((mount) => mount.host.toLowerCase()));
    if (!(db instanceof MemoryStateDatabase) || process.env.NODE_ENV === "production" || options.accounts?.length !== 1
      || !hosts.has("api.atlascloud.ai") || !hosts.has("atlas-output.fake.invalid") || options.providerIo === undefined) {
      throw new Error("the Atlas proof requires one account, an in-memory store, and both fake Atlas hosts");
    }
  }
  if (options.recordings === "open") openStudioRecordingsForTest(db);
  else closeStudioRecordingsForTest(db);
  const releaseScope = createLocalReleaseScope(db, options.release);
  const bundle = await loadStudioBundle(options.bundleDir ?? STUDIO_DIST_DIR);
  const server = createServer();
  const { port, address } = await listen(server, options.port ?? 0);
  try {
    const origin = `http://localhost:${port}`;
    const resend = createCapturedResend();
    const textFakes = textWireFakes(options.wireFakes ?? []);
    const sweeper = options.sweeper === false ? undefined : createLocalSweeper();
    const guard = createVendorFetchGuard([resend.mount, ...textFakes.mounts, ...(sweeper === undefined ? [] : [sweeper.certs]), ...(options.wireFakes ?? [])]);
    const baseDeps: StudioServerDeps = {
      config: readStudioConfig({ STUDIO_PUBLIC_ORIGIN: origin, STUDIO_ACCOUNTS: (options.accounts ?? []).join(","), STUDIO_SOURCE_REVISION: options.sourceRevision, STUDIO_IMAGE_DIGEST: options.imageDigest, STUDIO_ROLLOUT_ID: options.rolloutId }),
      db,
      databaseIdentity: STUDIO_LOCAL_DATABASE_IDENTITY,
      ...(options.testOnlyDatabaseUid === undefined ? {} : { databaseUid: options.testOnlyDatabaseUid }),
      ...(options.testOnlySimulatedHoldWriterCutover === undefined ? {} : { testOnlySimulatedHoldWriterCutover: options.testOnlySimulatedHoldWriterCutover }),
      ...(options.holdAttestationPublicKey === undefined ? {} : { holdAttestationPublicKey: options.holdAttestationPublicKey }),
      ...(options.holdWriterInventory === undefined ? {} : { holdWriterInventory: options.holdWriterInventory }),
      ...(options.holdAttestationSecretName === undefined ? {} : { holdAttestationSecretName: options.holdAttestationSecretName }),
      clock: options.clock ?? { now: () => Date.now() },
      vendorFetch: guard.fetch,
      ...(sweeper === undefined ? {} : { sweeperEmail: sweeper.email, studioAccountsPage: (after, limit) => localAccountsPage(db, options.accounts ?? [], after, limit) }),
      vaultMaster: options.vaultMaster ?? randomBytes(32),
      mail: { from: "Baklot Studio <sign-in@baklot.ai>", apiKey: "local-mail" },
      ...(options.proof === undefined ? {} : { proof: options.proof }),
      ...(options.catalog === undefined ? {} : { catalog: options.catalog }),
    };
    if (db instanceof MemoryStateDatabase) attachLocalReleaseScope(baseDeps, releaseScope);
    const media = options.media ?? localStudioMediaRuntime(baseDeps, options.inspectionSpawn === undefined ? {} : { inspectionSpawn: options.inspectionSpawn });
    const mediaDeps: StudioServerDeps = { ...baseDeps, media };
    // The stack's links open on a loopback address of its own, served from the same in-memory bucket the media store writes.
    const mediaStorage = localStudioMediaStorage(media);
    const deliverySigner = mediaStorage === null ? null : localDeliverySigner({ storage: mediaStorage, clock: () => baseDeps.clock.now() });
    if (db instanceof MemoryStateDatabase) attachLocalReleaseScope(mediaDeps, releaseScope);
    const checks = createStudioChecksRuntime(mediaDeps, {
      db, bucket: "studio-local-checks", driver: new MemoryGcsStorageDriver(),
      cacheDir: join(tmpdir(), `baklot-studio-local-checks-${randomUUID()}`), cache: STUDIO_ARTIFACT_CACHE,
      inspection: { localRunner: localInspectionRunner(options.inspectionSpawn === undefined ? {} : { spawnChild: options.inspectionSpawn }) },
      ...(options.checks ?? {}),
    });
    const editorialWorker = localProgramRunner();
    const localEditorial = localEditorialJobs(() => deps, studioAnimaticWake(() => studioRuntimeOf(deps)), options.testOnlyEditorialJobObserver);
    let refusals = options.testOnlyEditorialLaunchRefusals ?? 0;
    const editorialJobs: StudioEditorialRuntime["jobs"] = {
      start: async (target) => {
        if (refusals > 0) { refusals--; return false; }
        return localEditorial.start(target);
      },
    };
    const work = options.inProcessWork === undefined ? undefined : localWorkDispatcher(() => deps, options.inProcessWork === true ? {} : options.inProcessWork);
    const deps: StudioServerDeps = {
      ...mediaDeps,
      checks,
      editorial: { worker: editorialWorker, jobs: editorialJobs },
      delivery: { signer: deliverySigner, jobs: localDeliveryJobs(() => deps, options.testOnlyDelivery), tool: studioMasterToolOf(media) },
      ...(work === undefined ? {} : { workDispatcher: work }),
      ...(options.providerIo === undefined ? {} : { providerIo: options.providerIo(mediaDeps) }),
      pricing: options.pricing ?? STUDIO_LOCAL_PRICING,
      ...(options.providerAffiliates === undefined ? {} : { providerAffiliates: options.providerAffiliates }),
      ...(options.workDispatcher === undefined ? {} : { workDispatcher: options.workDispatcher }),
    };
    if (db instanceof MemoryStateDatabase) attachLocalReleaseScope(deps, releaseScope);
    if (options.testOnlyAtlasProof) attachLocalAtlasProof(deps);
    const makeListener = () => createStudioRequestListener(deps, [probeRoutes, studioAssetRoutes(bundle), ...(options.routes ?? [])], [studioShellRoutes(bundle)]);
    let listener = makeListener();
    server.on("request", listener);
    const sweep: StudioLocalStack["sweep"] = async () => {
      if (sweeper === undefined) throw new Error("the local stack was started with sweeper: false, so it mounts no sweep route");
      // Node's own client: the route is reached over the loopback socket the stack listens on, whatever the process does to global fetch.
      const { promise, resolve, reject } = Promise.withResolvers<{ readonly status: number; readonly body: string }>();
      const req = httpRequest({
        host: LOCAL_HOST, port, method: "POST", path: STUDIO_WORK_SWEEP_PATH, agent: false,
        headers: { authorization: `Bearer ${sweeper.token(`${deps.config.publicOrigin}${STUDIO_WORK_SWEEP_PATH}`, deps.clock.now())}` },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      });
      req.on("error", reject);
      req.end();
      const answer = await promise;
      if (answer.status !== 200) throw new Error(`the local sweep route answered ${answer.status}`);
      const summary: unknown = JSON.parse(answer.body);
      if (!isSweepSummary(summary)) throw new Error("the local sweep route answered something that is not a sweep summary");
      return summary;
    };
    return {
      origin,
      address,
      port,
      deps,
      vendor: { served: guard.served, refused: guard.refused, text: textFakes.requests, sends: textFakes.sends },
      resend,
      ...(work === undefined ? {} : { work }),
      setRelease: (release) => releaseScope.set(release),
      sweep,
      composition: () => listener.composition(),
      // Stop new launches, then drain what runs (editorial renders, the fallback dispatcher, then the stack's own work jobs), then dispose.
      close: async () => { await closeLocalJobs(deps); await work?.close(); await deliverySigner?.close(); releaseScope.close(); await close(server); await checks.store.dispose(); },
      restartListener: async () => {
        await listener.flushLive();
        server.removeListener("request", listener);
        listener = makeListener();
        server.on("request", listener);
      },
    };
  } catch (error) {
    releaseScope.close();
    server.close();
    throw error;
  }
}

async function listen(server: Server, port: number): Promise<{ port: number; address: string }> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  server.once("error", reject);
  server.listen(port, LOCAL_HOST, () => {
    server.off("error", reject);
    resolve();
  });
  await promise;
  const bound = server.address() as AddressInfo;
  return { port: bound.port, address: bound.address };
}

function close(server: Server): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  server.close((error) => (error === undefined ? resolve() : reject(error)));
  server.closeAllConnections();
  return promise;
}