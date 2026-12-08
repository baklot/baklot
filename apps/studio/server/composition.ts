import type { StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/front-door.ts";
import type { StudioWorkRuntime } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";
import type { StudioServerDeps } from "./deps.ts";
import type { StudioLocalStackOptions } from "./local-stack.ts";
import type { StudioWorkMountOptions } from "./runtime.ts";

/**
 * The composition parity guard. Every server dependency, sweep option, sweep hook and local-stack option is classified here, so a
 * key added to any of them is a type error until it has a row, and the rows are checked against the compositions the local stack and
 * the deployed entry actually build. A row's reason names the line that makes the difference safe. Paths are from the repository root.
 */

export type StudioProcess = "studio" | "studio-work" | "studio-editorial" | "studio-media" | "studio-delivery";

export type StudioParity =
  /** Present in the local stack and deployed. */
  | { readonly kind: "both" }
  /** Absent in both. */
  | { readonly kind: "neither"; readonly reason: string }
  /** A fixture or a fake: the deployed composition never has it. The stock local stack may or may not. */
  | { readonly kind: "local-only"; readonly reason: string }
  /** Absent from the stock local stack and present deployed. */
  | { readonly kind: "deployed-only"; readonly reason: string }
  /** Depends on configuration or on what a lane injects. */
  | { readonly kind: "optional"; readonly reason: string };

type OptionalMethods<T> = { [K in keyof T]-?: undefined extends T[K] ? K : never }[keyof T];

const BOTH: StudioParity = { kind: "both" };
const neither = (reason: string): StudioParity => ({ kind: "neither", reason });
const localOnly = (reason: string): StudioParity => ({ kind: "local-only", reason });
const deployedOnly = (reason: string): StudioParity => ({ kind: "deployed-only", reason });
const optional = (reason: string): StudioParity => ({ kind: "optional", reason });

/** The app's server dependencies (apps/studio/server/deps.ts:34-78), classified against the stock local stack and the deployed entry. */
export const STUDIO_APP_DEPS_PARITY: { readonly [K in keyof StudioServerDeps]-?: StudioParity } = {
  config: BOTH,
  db: BOTH,
  databaseIdentity: BOTH,
  databaseUid: optional("the deployed entry validates STUDIO_FIRESTORE_DATABASE_UID against Firestore when configured; local fixtures may inject one (apps/studio/server/main.ts)"),
  testOnlySimulatedHoldWriterCutover: localOnly("test simulation, never deployment evidence (apps/studio/server/deps.ts:40-41); only a lane that passes it to the stack has it, and the deployed entry sets no such key (apps/studio/server/main.ts:82-103)"),
  holdWriterInventory: optional("supplied by local options or deployment configuration (apps/studio/server/local-stack.ts:238, apps/studio/server/main.ts:89)"),
  holdAttestationSecretName: optional("supplied by local options or deployment configuration (apps/studio/server/local-stack.ts:239, apps/studio/server/config.ts:267)"),
  holdAttestationPublicKey: optional("set only by operator configuration: STUDIO_HOLD_ATTESTATION_PUBLIC_KEY is optional in apps/studio/server/config.ts"),
  clock: BOTH,
  vendorFetch: BOTH,
  vaultMaster: BOTH,
  mail: BOTH,
  proof: optional("set only with an operator proof account (apps/studio/server/config.ts:257)"),
  catalog: neither("neither sets one: the sweep and the loop take the compiled catalog when the runtime has none (packages/pipeline/src/hosted/studio/loop.ts:199-200)"),
  measure: neither("neither sets one: the runtime takes the media runtime's measure (apps/studio/server/app.ts:81)"),
  media: BOTH,
  checks: BOTH,
  editorial: BOTH,
  delivery: optional("the local stack supplies delivery; the deployed entry supplies it when media and STUDIO_DELIVERY_JOB are configured (apps/studio/server/main.ts:140-147)"),
  sweeperEmail: BOTH,
  pricing: BOTH,
  workDispatcher: optional("deployed from STUDIO_WORK_JOB with STUDIO_RENDER_URL (apps/studio/server/main.ts:95-102); local only with `inProcessWork` or a `workDispatcher` option, because hosted agent work needs model keys (apps/studio/server/local-stack.ts:262,268,272)"),
  renderUrl: deployedOnly("the stock local stack has no render service: it sets no render URL (apps/studio/server/local-stack.ts:229-242); the deployed entry sets it with the work job (apps/studio/server/main.ts:95-96)"),
  renderTool: optional("an injected client of the render tool port renderUrl configures: it replaces how the port is served, never whether it is bound (apps/studio/server/deps.ts:65-66). Only the studio-work job's local injection sets one (apps/studio/server/local-jobs.ts:103-104)"),
  providerIo: deployedOnly("no paid provider I/O in the stock local stack; lanes inject loopback fixtures (apps/studio/server/local-stack.ts:269). The deployed entry builds it from the media settings and STUDIO_MEDIA_FETCH_URL (apps/studio/server/main.ts:106-139)"),
  providerInputHosts: localOnly("in-process proof override of the signed-storage host (apps/studio/server/deps.ts:68-73); the deployed entries never set it"),
  providerAffiliates: localOnly("in-process registry for local proof (apps/studio/server/deps.ts:74-75); production uses the catalog's affiliate registry"),
  studioAccountsPage: BOTH,
};

/**
 * The options the app's sweep is built from (apps/studio/server/runtime.ts:724-738, and `keys` from the mount's intersection type). The app composes them in one
 * place, `studioDeployedWorkOptions`, which supplies exactly the options classified `both`.
 */
export const STUDIO_WORK_OPTIONS_PARITY: { readonly [K in keyof StudioWorkMountOptions]-?: StudioParity } = {
  accountsPage: neither("test injection: the app reads deps.studioAccountsPage (apps/studio/server/runtime.ts:792)"),
  refreshChecks: BOTH,
  refreshFence: BOTH,
  renderer: neither("queued transforms are avoided in the final productions; `archive-resume` injects a bounded renderer directly (apps/studio/proof/lanes/archive-resume.ts:713)"),
  oxenTarget: neither("the Oxen route is avoided in the final productions; the app resolves no repository target (apps/studio/server/runtime.ts:917-918)"),
  directAudioSpool: neither("test injection of the process-local spool budget; the app uses the process's own (apps/studio/server/runtime.ts:795)"),
  log: neither("test injection; the app logs to the console (apps/studio/server/runtime.ts:953)"),
  keys: neither("test injection; the app verifies the scheduler's token against Google's certificates over deps.vendorFetch (apps/studio/server/runtime.ts:980)"),
};

/** The sweep runtime's optional hooks (packages/pipeline/src/hosted/studio/work-index.ts:224-266). The required members are present whenever a runtime is. */
export const STUDIO_WORK_RUNTIME_PARITY: { readonly [K in OptionalMethods<StudioWorkRuntime>]-?: StudioParity } = {
  deliverJournalAct: BOTH,
  deliverReviewNotices: BOTH,
  resumeGates: BOTH,
  resumeDelivery: BOTH,
  dispatchAgentWork: BOTH,
  retireAgentReads: BOTH,
  resumeRendererWait: neither("built only with a renderer (apps/studio/server/runtime.ts:889-892), and neither composition has one; it follows the `renderer` option"),
  resumeStudyRequest: BOTH,
  resumeAnimatic: BOTH,
  resumeEditorialRenders: BOTH,
  resumeTranscriptions: BOTH,
  reclaimStaging: BOTH,
  refreshChecks: BOTH,
  refreshFence: BOTH,
  refreshIncarnation: BOTH,
  refreshIncarnationId: neither("never installed by a process: `refreshStudioReleases` sets it on the copy of the runtime it scans with, once per scan (packages/pipeline/src/hosted/studio/work-index.ts:1109), and no composition supplies one"),
  accountsPage: BOTH,
};

/**
 * One local-stack option and what stands for it deployed: the environment variable (or variables, comma separated) that decides it, or null when the
 * deployed process has no such decision. Every non-null name is an environment name Terraform or the platform supplies to the studio.
 */
export const STUDIO_LOCAL_OPTIONS: { readonly [K in keyof StudioLocalStackOptions]-?: { readonly deployed: string | null; readonly reason: string } } = {
  port: { deployed: "PORT", reason: "the deployed listener binds the platform's port (apps/studio/server/config.ts:133-134)" },
  host: { deployed: null, reason: "the local stack binds 127.0.0.1 only (apps/studio/server/local-stack.ts:40,212); the deployed entry binds 0.0.0.0 (apps/studio/server/main.ts:156)" },
  db: { deployed: "STUDIO_GCP_PROJECT,STUDIO_FIRESTORE_DATABASE", reason: "the deployed entry opens Firestore named by these (apps/studio/server/main.ts:84)" },
  testOnlyDatabaseUid: { deployed: null, reason: "test-only UID injection is restricted to the in-memory local stack (apps/studio/server/local-stack.ts); deployed UID comes from Firestore metadata (apps/studio/server/main.ts)" },
  testOnlyDelivery: { deployed: null, reason: "hooks for in-memory delivery proofs (apps/studio/server/local-stack.ts:128-129)" },
  testOnlySimulatedHoldWriterCutover: { deployed: null, reason: "in-memory simulation, never deployment evidence (apps/studio/server/deps.ts:40-41)" },
  recordings: { deployed: null, reason: "a deployed studio's recording gate is closed and has no environment switch (apps/studio/server/local-stack.ts:133-136)" },
  holdWriterInventory: { deployed: "STUDIO_HOLD_WRITER_INVENTORY", reason: "the local option and deployment configuration supply the writer inventory (apps/studio/server/local-stack.ts:238, apps/studio/server/config.ts:266)" },
  holdAttestationSecretName: { deployed: "STUDIO_HOLD_ATTESTATION_SECRET_NAME", reason: "the local option and deployment configuration supply the attestation secret name (apps/studio/server/local-stack.ts:239, apps/studio/server/config.ts:267)" },
  holdAttestationPublicKey: { deployed: "STUDIO_HOLD_ATTESTATION_PUBLIC_KEY", reason: "apps/studio/server/config.ts:209-218" },
  accounts: { deployed: "STUDIO_ACCOUNTS", reason: "apps/studio/server/config.ts:240" },
  wireFakes: { deployed: null, reason: "in-process vendor fakes behind the guarded fetch; deployed uses the platform fetch (apps/studio/server/main.ts:88)" },
  routes: { deployed: null, reason: "test routes mounted after the production table; the deployed entry mounts the bundle's asset and shell routes only (apps/studio/server/main.ts:155)" },
  sourceRevision: { deployed: "STUDIO_SOURCE_REVISION", reason: "apps/studio/server/config.ts:149" },
  imageDigest: { deployed: "STUDIO_IMAGE_DIGEST", reason: "apps/studio/server/config.ts:377-382" },
  rolloutId: { deployed: "STUDIO_ROLLOUT_ID", reason: "read by apps/studio/server/config.ts" },
  bundleDir: { deployed: "STUDIO_BUNDLE_DIR", reason: "apps/studio/server/main.ts:73; the image sets it" },
  vaultMaster: { deployed: "STUDIO_VAULT_MASTER_SECRET", reason: "read once from Secret Manager (apps/studio/server/main.ts:74-75)" },
  providerIo: { deployed: "STUDIO_MEDIA_FETCH_URL", reason: "built from the media settings and the broker URL (apps/studio/server/main.ts:106-139)" },
  pricing: { deployed: "STUDIO_QUOTE_MAX_AGE_MS,STUDIO_TARIFF_PUBLIC_KEY", reason: "apps/studio/server/config.ts:194-222; the stock local default is the deployed quote age with no tariff key (apps/studio/server/local-stack.ts:43-50)" },
  providerAffiliates: { deployed: null, reason: "in-process registry for local proof (apps/studio/server/deps.ts:74-75)" },
  inspectionSpawn: { deployed: "STUDIO_INSPECTION_URL", reason: "the deployed inspection is a service at this URL; the local stack runs the decoder with a spawn (apps/studio/server/main.ts:147)" },
  workDispatcher: { deployed: "STUDIO_WORK_JOB", reason: "the deployed dispatcher starts this job (apps/studio/server/main.ts:97-101)" },
  clock: { deployed: null, reason: "a test moves time; the deployed entry reads the wall clock (apps/studio/server/main.ts:87)" },
  proof: { deployed: "STUDIO_PROOF_ACCOUNT_EMAIL,STUDIO_PROOF_OPERATOR_PUBLIC_KEY", reason: "apps/studio/server/config.ts:155,159-162" },
  checks: { deployed: "STUDIO_CHECKS_BUCKET", reason: "apps/studio/server/main.ts:141-149" },
  release: { deployed: null, reason: "a test installs an in-memory release; the deployed entry always runs the shipped release (apps/studio/server/local-release.ts:21)" },
  catalog: { deployed: null, reason: "a test narrows the provider catalog; the deployed entry uses the compiled one (packages/pipeline/src/hosted/studio/loop.ts:199-200)" },
  media: { deployed: "STUDIO_MEDIA_BUCKET,STUDIO_INSPECTION_URL,STUDIO_MEDIA_JOB", reason: "a restarted stack reuses a media runtime; deployed builds it from these (apps/studio/server/main.ts:136-140)" },
  sweeper: { deployed: "STUDIO_SWEEPER_EMAIL", reason: "`false` leaves the sweep route unmounted, as a deployment with no sweeper identity does (apps/studio/server/runtime.ts:970-972)" },
  inProcessWork: { deployed: "STUDIO_WORK_JOB", reason: "the local stack starts the work job in process where the deployed dispatcher starts it on Cloud Run (apps/studio/server/local-jobs.ts:131-178)" },
  testOnlyEditorialLaunchRefusals: { deployed: null, reason: "test-only: the local editorial launcher refuses this many starts, as a deployed launch that Cloud Run refused; no deployed process has such a switch (apps/studio/server/local-stack.ts:255-261)" },
  testOnlyEditorialJobObserver: { deployed: null, reason: "test-only: observes an in-process editorial job through its continuation (apps/studio/server/local-stack.ts:186-187)" },
};

/** The server dependencies the configured studio-work job binds (apps/studio/server/work-main.ts:373-398). */
export const STUDIO_JOB_PORTS: { readonly "studio-work": readonly (keyof StudioServerDeps)[] } = {
  "studio-work": ["config", "db", "clock", "vendorFetch", "vaultMaster", "mail", "pricing", "workDispatcher", "renderUrl", "media", "delivery", "editorial"],
};

/**
 * Environment names Terraform gives a process that its entry never consumes, each with the reason. Where a reader reads the name anyway
 * (the work job's reader is the app's), the reason names the code that proves the entry forwards nothing of it.
 */
export const STUDIO_PROCESS_ENV_UNUSED: { readonly [P in StudioProcess]: Readonly<Record<string, string>> } = {
  studio: {},
  "studio-work": {
    STUDIO_CHECKS_BUCKET: "the checks runtime is the app's: runDeployedWork builds its deps without a checks runtime (apps/studio/server/work-main.ts:368-392)",
    STUDIO_MEDIA_FETCH_URL: "paid provider I/O is the app's: no providerIo in the job's deps (apps/studio/server/work-main.ts:368-392)",
    STUDIO_SWEEPER_EMAIL: "the sweep route is the app's: the job serves no requests (apps/studio/server/work-main.ts:340-401)",
    STUDIO_ACCOUNTS: "the sign-in allowlist is the app's; the job serves no requests (apps/studio/server/config.ts:240)",
    STUDIO_FIRESTORE_DATABASE_UID: "the job does not issue or validate browser or agent credentials (apps/studio/server/work-main.ts)",
    STUDIO_AUTH_GLOBAL_LIMIT: "the shared ingress budget is enforced by HTTP authentication routes; the job serves no requests (apps/studio/server/routes/auth.ts)",
    STUDIO_AUTH_GLOBAL_WINDOW_MS: "the shared ingress budget is enforced by HTTP authentication routes; the job serves no requests (apps/studio/server/routes/auth.ts)",
    STUDIO_TRUSTED_PROXIES: "response headers and client addresses are the app's; the job serves no requests (apps/studio/server/config.ts:241)",
    STUDIO_IMAGE_DIGEST: "the job's deps carry no databaseIdentity, so studioRuntimeOf builds no identity and never reads the image digest (apps/studio/server/app.ts:121-128)",
    STUDIO_HOLD_ATTESTATION_PUBLIC_KEY: "hold attestation belongs to the app's routes: the job's deps carry no holdAttestationPublicKey (apps/studio/server/work-main.ts:368-379)",
  },
  "studio-editorial": {},
  "studio-media": {
    STUDIO_WORK_JOB: "the entry never reads it (apps/studio/server/media-job.ts:24-43)",
    STUDIO_MEDIA_JOB: "the entry never reads it (apps/studio/server/media-job.ts:24-43)",
  },
  "studio-delivery": {},
};

/**
 * Differences between the local stack and the deployed processes that are meant, each with the line that makes it safe. A difference
 * not listed here and not a row above is a defect.
 */
export const STUDIO_INTENDED_DIFFERENCES: readonly { readonly id: string; readonly reason: string }[] = [
  { id: "launchers-in-process", reason: "local launchers run the job entries in process through the same entry functions where deployed processes use Cloud Run launchers (apps/studio/server/local-jobs.ts:131-178, apps/studio/server/main.ts:97-101)" },
  { id: "editorial-animatic-wake", reason: "the local editorial launcher wakes the animatic after its run (apps/studio/server/local-stack.ts:254) where deployed the sweep records it (apps/studio/server/runtime.ts:895)" },
  { id: "delivery-immediate", reason: "the local delivery launcher delivers the journal token at once (apps/studio/server/local-stack.ts:267) while deployed delivery uses the configured Cloud Run job (apps/studio/server/main.ts:143-147)" },
  { id: "accounts-page", reason: "the local accounts page reads allowlisted identities (apps/studio/server/local-stack.ts:72-79) where deployed lists studioAccounts (apps/studio/server/main.ts:172-189)" },
  { id: "editorial-review-notice", reason: "the editorial job's review notification refuses (apps/studio/server/editorial-job.ts:127) because normal editorial completion opens no review round (packages/pipeline/src/hosted/studio/editorial/advance.ts:223-290)" },
];

/**
 * The proof files that build or drive the sweep directly instead of through the mounted route (`local.sweep()`), frozen at the base this
 * guard was added on. A new entry needs a reason a reviewer accepts; the list is not to grow.
 */
export const STUDIO_LANE_SWEEP_BYPASS: Readonly<Record<string, string>> = {
  "apps/studio/proof/lanes/archive-resume.ts": "injects a bounded renderer and a no-renderer worker and restarts over one store, which the mounted route cannot take",
  "apps/studio/proof/lanes/l-deliv.ts": "drains the delivery fixture's continuation roots under the fixture's release",
  "apps/studio/proof/lanes/l-ij-audio.ts": "holds KIE music before send and supplies the lane's own result host",
  "apps/studio/proof/lanes/l-prov.ts": "steps provider work one production at a time and settles each step",
};

/** What one request listener built: the dependencies it serves with, the studio runtime over them, and the sweep runtime it mounts (null with no sweeper identity). */
export interface StudioAppComposition {
  readonly deps: StudioServerDeps;
  readonly runtime: StudioRuntime;
  readonly work: StudioWorkRuntime | null;
}

const WORK_REQUIRED = new Set<string>([
  "db", "clock", "maxClockSkewMs", "workerId", "leaseMs", "releaseKey", "stepMedia", "stepGeneration", "afterWork", "reconcileUnknown", "settle", "productions", "log",
]);

function judge(label: string, parity: StudioParity, local: boolean, deployed: boolean, problems: string[]): void {
  const where = `${local ? "present" : "absent"} locally and ${deployed ? "present" : "absent"} deployed`;
  switch (parity.kind) {
    case "both": if (!local || !deployed) problems.push(`${label} is classified both but is ${where}`); break;
    case "neither": if (local || deployed) problems.push(`${label} is classified neither but is ${where}`); break;
    case "local-only": if (deployed) problems.push(`${label} is classified local-only but is present deployed`); break;
    case "deployed-only": if (local || !deployed) problems.push(`${label} is classified deployed-only but is ${where}`); break;
    case "optional": break;
  }
}

function presence(value: object, key: string): boolean {
  return (value as Record<string, unknown>)[key] !== undefined;
}

/**
 * The differences between two compositions that the tables do not allow: a server dependency or sweep hook present on one side when its row
 * says both (or the reverse), and a key present on either side that no row classifies. Empty when the compositions agree as classified.
 */
export function studioParityProblems(local: StudioAppComposition, deployed: StudioAppComposition): readonly string[] {
  const problems: string[] = [];
  const depKeys = new Set([...Object.keys(local.deps), ...Object.keys(deployed.deps)]);
  for (const key of depKeys) {
    if (!Object.hasOwn(STUDIO_APP_DEPS_PARITY, key)) problems.push(`server dependency ${key} has no row in STUDIO_APP_DEPS_PARITY`);
  }
  for (const [key, parity] of Object.entries(STUDIO_APP_DEPS_PARITY)) judge(`server dependency ${key}`, parity, presence(local.deps, key), presence(deployed.deps, key), problems);
  if ((local.work === null) !== (deployed.work === null)) {
    problems.push(`the sweep runtime is built ${local.work === null ? "only deployed" : "only locally"}`);
  } else if (local.work !== null && deployed.work !== null) {
    for (const key of new Set([...Object.keys(local.work), ...Object.keys(deployed.work)])) {
      if (!WORK_REQUIRED.has(key) && !Object.hasOwn(STUDIO_WORK_RUNTIME_PARITY, key)) problems.push(`sweep hook ${key} has no row in STUDIO_WORK_RUNTIME_PARITY`);
    }
    for (const [key, parity] of Object.entries(STUDIO_WORK_RUNTIME_PARITY)) judge(`sweep hook ${key}`, parity, presence(local.work, key), presence(deployed.work, key), problems);
    for (const key of WORK_REQUIRED) {
      if (!presence(local.work, key) || !presence(deployed.work, key)) problems.push(`required sweep member ${key} is missing from ${presence(local.work, key) ? "the deployed" : "the local"} runtime`);
    }
  }
  return problems;
}
