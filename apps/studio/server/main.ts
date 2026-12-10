import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { FieldPath, Firestore } from "@google-cloud/firestore";
import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { Storage } from "@google-cloud/storage";
import { GoogleAuth } from "google-auth-library";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCloudRunJobDispatcher } from "../../../packages/bridge/src/cloud-run-job.ts";
import { createHostedMediaDownloader } from "../../../packages/cli/src/hosted-media-fetch-client.ts";
import { signHostedProviderArtifact } from "../../../packages/cli/src/hosted-provider-assets.ts";
import { GcsArtifactStore } from "../../../packages/core/src/gcs-store.ts";
import { STUDIO_MEDIA_PREFIX } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import type { GcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { CloudGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { FirestoreStateDatabase } from "../../../packages/pipeline/src/hosted/firestore-state.ts";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioDatabaseIdentity } from "../../../packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";
import { loadStudioStageRegistry } from "../../../packages/pipeline/src/hosted/studio/stage-registry.ts";
import { createStudioApp } from "./app.ts";
import { STUDIO_AUTH_ACTIVATION_PATH, validateAuthActivation } from "./auth-database-uid.ts";
import type { StudioAppComposition } from "./composition.ts";
import { readDeployedConfig } from "./config.ts";
import type { StudioClock, StudioMail, StudioProviderIo, StudioSecretReader, StudioServerDeps, VendorFetch } from "./deps.ts";
import { STUDIO_DIST_DIR } from "../build.ts";
import { loadStudioBundle, studioAssetRoutes, studioShellRoutes } from "./static.ts";
import { deployedStudioMediaRuntime, STUDIO_ARTIFACT_CACHE } from "./media-runtime.ts";
import { deployedEditorialRuntime } from "./editorial-jobs.ts";
import { cloudRunDeliveryJobs } from "./delivery-jobs.ts";
import { cloudDeliverySigner } from "./delivery-signer.ts";
import { createStudioChecksRuntime } from "./checks-store.ts";

/** The vault master is 32 bytes (L68). */
const VAULT_MASTER_BYTES = 32;

/** What the deployed entry needs from its platform. Production passes the GCP clients; tests pass fakes. */
export interface DeployedInjection {
  /** Opens the one store every studio record lives in (L68). */
  readonly openDatabase: (projectId: string, databaseId: string) => StateDatabase;
  /** Reads the actual Firestore database UID, not its reusable project/name. */
  readonly readDatabaseUid?: (projectId: string, databaseId: string) => Promise<string>;
  readonly secrets: StudioSecretReader;
  readonly clock?: StudioClock;
  /** The fetch vendor clients and the Resend sender use. Deployed it is the platform fetch. */
  readonly vendorFetch?: VendorFetch;
  readonly mediaDriver?: GcsStorageDriver;
  readonly checksDriver?: GcsStorageDriver;
  readonly mediaToken?: () => Promise<string>;
  readonly providerIo?: StudioProviderIo;
  readonly providerStorage?: Storage;
  readonly providerToken?: (audience: string) => Promise<string>;
  readonly workToken?: () => Promise<string | null>;
  readonly workApiOrigin?: string;
  /** One deployed account-document page, or a local fake for a test. */
  readonly studioAccountsPage?: (projectId: string, databaseId: string, after: string | null, limit: number) => Promise<readonly string[]>;
}

export interface DeployedStudio {
  readonly server: Server;
  /** The bound address: 0.0.0.0 when deployed. */
  readonly address: string;
  readonly port: number;
  readonly deps: StudioServerDeps;
  /** What the listener was built over: its dependencies, its studio runtime and the sweep runtime it mounts. */
  composition(): StudioAppComposition;
  close(): Promise<void>;
}

/**
 * Starts the deployed entry. The environment is validated before any platform call, so a refused start reads no
 * secret and opens no store. The vault master is read once and must be 32 bytes. The Resend key is read only when
 * STUDIO_MAIL_FROM is set, and it stays in this process (L72, L101).
 */
export async function startDeployedStudio(env: Readonly<Record<string, string | undefined>>, injected: DeployedInjection): Promise<DeployedStudio> {
  const environment = readDeployedConfig(env);
  loadStudioStageRegistry();
  // The client bundle is checked before any secret is read or store is opened. STUDIO_BUNDLE_DIR names it in the image.
  const bundle = await loadStudioBundle(env.STUDIO_BUNDLE_DIR ?? STUDIO_DIST_DIR);
  if (environment.databaseUid !== undefined) {
    if (injected.readDatabaseUid === undefined
      || await injected.readDatabaseUid(environment.gcpProject, environment.firestoreDatabase) !== environment.databaseUid) {
      throw new Error("STUDIO_FIRESTORE_DATABASE_UID does not match the configured Firestore database");
    }
  }
  const vaultMaster = await injected.secrets.access(environment.vaultMasterSecret);
  if (vaultMaster.byteLength !== VAULT_MASTER_BYTES) throw new Error("the STUDIO_VAULT_MASTER_SECRET payload must be 32 bytes");
  let mail: StudioMail | undefined;
  if (environment.mail !== undefined) {
    const apiKey = Buffer.from(await injected.secrets.access(environment.mail.resendKeySecret)).toString("utf8").trim();
    if (apiKey === "") throw new Error("the STUDIO_RESEND_KEY_SECRET payload is empty");
    mail = { from: environment.mail.from, apiKey };
  }
  const database = injected.openDatabase(environment.gcpProject, environment.firestoreDatabase);
  validateAuthActivation(await database.get<unknown>(STUDIO_AUTH_ACTIVATION_PATH), environment.databaseUid);
  const baseDeps: StudioServerDeps = {
    config: environment.config,
    db: database,
    databaseIdentity: studioDatabaseIdentity(environment.gcpProject, environment.firestoreDatabase),
    ...(environment.databaseUid === undefined ? {} : { databaseUid: environment.databaseUid }),
    ...(environment.holdAttestationPublicKey === undefined ? {} : { holdAttestationPublicKey: environment.holdAttestationPublicKey }),
    ...(environment.holdWriterInventory === undefined ? {} : { holdWriterInventory: environment.holdWriterInventory }),
    ...(environment.holdAttestationSecretName === undefined ? {} : { holdAttestationSecretName: environment.holdAttestationSecretName }),
    clock: injected.clock ?? { now: () => Date.now() },
    vendorFetch: injected.vendorFetch ?? ((input, init) => fetch(input, init)),
    vaultMaster,
    ...(mail === undefined ? {} : { mail }),
    ...(environment.proof === undefined ? {} : { proof: environment.proof }),
    ...(environment.sweeperEmail === undefined ? {} : { sweeperEmail: environment.sweeperEmail }),
    ...(injected.studioAccountsPage === undefined ? {} : { studioAccountsPage: (after, limit) => injected.studioAccountsPage!(environment.gcpProject, environment.firestoreDatabase, after, limit) }),
    pricing: environment.pricing,
    ...(environment.work === undefined ? {} : {
      renderUrl: environment.work.renderUrl,
      workDispatcher: createCloudRunJobDispatcher({
        job: environment.work.job, fetch: injected.vendorFetch ?? fetch,
        ...(injected.workToken === undefined ? {} : { getAccessToken: injected.workToken }),
        ...(injected.workApiOrigin === undefined ? {} : { apiOrigin: injected.workApiOrigin }),
      }),
    }),
  };
  const mediaSettings = environment.media;
  const mediaFetchUrl = environment.mediaFetchUrl;
  let providerIo: StudioProviderIo | undefined;
  if (mediaSettings !== undefined && mediaFetchUrl !== undefined) {
    providerIo = injected.providerIo;
    if (providerIo === undefined) {
      const storage = injected.providerStorage ?? new Storage({ projectId: environment.gcpProject });
      let auth: GoogleAuth | undefined;
      const getIdToken = injected.providerToken ?? (async (audience: string) => {
        if (injected.vendorFetch !== undefined) throw new Error("Injected vendor fetch requires a broker token provider");
        auth ??= new GoogleAuth();
        const client = await auth.getIdTokenClient(audience);
        return client.idTokenProvider.fetchIdToken(audience);
      });
      providerIo = {
        content: new GcsArtifactStore({
          bucket: mediaSettings.bucket,
          ...(injected.mediaDriver === undefined ? {} : { storageDriver: injected.mediaDriver }),
          localCacheDir: join(tmpdir(), "baklot-studio-media"),
          prefix: STUDIO_MEDIA_PREFIX,
          immutableWrites: true,
          cache: STUDIO_ARTIFACT_CACHE,
        }),
        sign: (artifact, ttlMs, assertLeaseActive) => signHostedProviderArtifact({
          artifact, ttlMs, assertLeaseActive, bucket: mediaSettings.bucket, storage, clock: () => baseDeps.clock.now(),
        }),
        fetch: (policy, url, allowedMediaTypes, assertLeaseActive) => createHostedMediaDownloader({
          serviceUrl: mediaFetchUrl, maxBytes: 536_870_912, timeoutMs: 180_000, assertLeaseActive,
        }, { getIdToken, fetch: baseDeps.vendorFetch })(policy, url, allowedMediaTypes),
      };
    }
  }
  const mediaDeps: StudioServerDeps = mediaSettings === undefined ? baseDeps : {
    ...baseDeps,
    media: deployedStudioMediaRuntime(baseDeps, mediaSettings, { project: environment.gcpProject, ...(injected.mediaToken === undefined ? {} : { token: injected.mediaToken }), ...(injected.mediaDriver === undefined ? {} : { driver: injected.mediaDriver }) }),
    delivery: {
      signer: cloudDeliverySigner({ bucket: mediaSettings.bucket, storage: injected.providerStorage ?? new Storage({ projectId: environment.gcpProject }), driver: injected.mediaDriver ?? new CloudGcsStorageDriver() }),
      tool: null,
      jobs: cloudRunDeliveryJobs({ project: environment.gcpProject, ...mediaSettings.delivery, fetch: baseDeps.vendorFetch, ...(injected.mediaToken === undefined ? {} : { token: injected.mediaToken }) }),
    },
    ...(providerIo === undefined ? {} : { providerIo }),
  };
  const checksDeps: StudioServerDeps = environment.checksBucket === undefined || mediaSettings === undefined ? mediaDeps : {
    ...mediaDeps,
    checks: createStudioChecksRuntime(mediaDeps, {
      db: mediaDeps.db, bucket: environment.checksBucket,
      driver: injected.checksDriver ?? injected.mediaDriver ?? new CloudGcsStorageDriver(),
      cacheDir: join(tmpdir(), "baklot-studio-checks"), cache: STUDIO_ARTIFACT_CACHE,
      inspection: { decoderServiceUrl: mediaSettings.inspectionUrl },
    }),
  };
  const editorialSettings = environment.editorial;
  const deps: StudioServerDeps = editorialSettings === undefined ? checksDeps : {
    ...checksDeps,
    editorial: deployedEditorialRuntime({ project: environment.gcpProject, ...editorialSettings }, { fetch: baseDeps.vendorFetch }),
  };
  const { server, listener } = createStudioApp(deps, [studioAssetRoutes(bundle)], [studioShellRoutes(bundle)]);
  const bound = await listen(server, environment.port, environment.bindHost);
  return {
    server,
    address: bound.address,
    port: bound.port,
    deps,
    composition: () => listener.composition(),
    close: () => closeServer(server),
  };
}

function openFirestoreDatabase(projectId: string, databaseId: string): StateDatabase {
  return new FirestoreStateDatabase(new Firestore({ projectId, databaseId }));
}

/** The Admin API identifies the actual database even when its name is reused after a restore. */
function firestoreDatabaseUidReader(): NonNullable<DeployedInjection["readDatabaseUid"]> {
  const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/datastore"] });
  return async (projectId, databaseId) => {
    const client = await auth.getClient();
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}`;
    const response = await client.request<{ readonly uid?: unknown }>({ url });
    if (typeof response.data.uid !== "string") throw new Error("Firestore did not return a database UID");
    return response.data.uid;
  };
}

/** Reads one bounded page without scanning later account documents. */
export async function readStudioAccountsPage(firestore: Pick<Firestore, "collection">, after: string | null, limit: number): Promise<readonly string[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 ||
    (after !== null && (after.length === 0 || after.includes("/") || Buffer.byteLength(after, "utf8") > 1500))) throw new Error("Invalid account page");
  let query = firestore.collection("studioAccounts").orderBy(FieldPath.documentId()).select().limit(limit);
  if (after !== null) query = query.startAfter(after);
  const snapshot = await query.get();
  return snapshot.docs.map((document) => document.id);
}

/** Account documents are created with identities and survive removal from the sign-in allowlist. */
function studioAccountsReader(): NonNullable<DeployedInjection["studioAccountsPage"]> {
  let firestore: Firestore | undefined;
  return async (projectId, databaseId, after, limit) => {
    firestore ??= new Firestore({ projectId, databaseId });
    return readStudioAccountsPage(firestore, after, limit);
  };
}

/** Reads a Secret Manager version's payload as bytes. The name is a resource name, never a value. */
function secretManagerReader(): StudioSecretReader {
  const client = new SecretManagerServiceClient();
  return {
    async access(name) {
      const [version] = await client.accessSecretVersion({ name });
      const data = version.payload?.data;
      if (!data) throw new Error(`secret version ${name} has no payload`);
      return typeof data === "string" ? Buffer.from(data, "utf8") : data;
    },
  };
}

/** The deployed entry: the GCP clients, then the listener on 0.0.0.0 (L101). */
export async function main(env: Readonly<Record<string, string | undefined>> = process.env): Promise<void> {
  const studio = await startDeployedStudio(env, { openDatabase: openFirestoreDatabase, readDatabaseUid: firestoreDatabaseUidReader(),
    secrets: secretManagerReader(), studioAccountsPage: studioAccountsReader() });
  if (studio.deps.mail === undefined) console.log("studio mail off: STUDIO_MAIL_FROM is not set");
  console.log(`studio listening on ${studio.address}:${studio.port} at revision ${studio.deps.config.sourceRevision}`);
}

function listen(server: Server, port: number, host: string): Promise<AddressInfo> {
  const { promise, resolve, reject } = Promise.withResolvers<AddressInfo>();
  server.once("error", reject);
  server.listen(port, host, () => {
    server.off("error", reject);
    resolve(server.address() as AddressInfo);
  });
  return promise;
}

function closeServer(server: Server): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  server.close((error) => (error === undefined ? resolve() : reject(error)));
  server.closeAllConnections();
  return promise;
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "unknown error";
    console.error(`studio failed to start: ${message}`);
    process.exit(1);
  });
}
