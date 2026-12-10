import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createIsProvenFromRegistry, loadControlsRegistry, type IsProvenPredicate } from "../../../packages/core/src/measurability.ts";
import { RenderWorkerClient } from "../../../packages/bridge/src/render-client.ts";
import { studioRenderJobSchema } from "../../../packages/core/src/studio/render-job.ts";
import { asJson, type StudioAddress } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import type { StudioToolGrantGuard, StudioToolOutputOwner, StudioToolPort } from "../../../packages/pipeline/src/hosted/studio/agent-ports.ts";
import { assertStudioWorkActive } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import type { StudioMediaStore } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import type { ArtifactStore } from "../../../packages/core/src/ports.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/front-door.ts";
import { studioLiveInner, withStudioLiveFeed } from "../../../packages/pipeline/src/hosted/studio/live-feed.ts";
import { strictAdmissionDatabase } from "../../../packages/pipeline/src/hosted/studio/admission-reader.ts";
import { studioRecordingsThrough } from "../../../packages/pipeline/src/hosted/studio/audio/recording-gate.ts";
import { attachLocalAtlasProof, localAtlasProofPolicy, type StudioServerDeps } from "./deps.ts";
import { studioRouteHoldOf } from "./route-holds.ts";
import { STUDIO_MAX_CLOCK_SKEW_MS } from "./clock.ts";
import { attachLocalReleaseScope, localReleaseScopeOf } from "./local-release.ts";
import { listEffectiveAgentGrants } from "./oauth.ts";
import type { StudioAppComposition } from "./composition.ts";
import { CONTENT_SECURITY_POLICY, compileRoutes, createContext, dispatchRequest, logRequestFailure, matchRoute, sendJson, type CompiledRoute, type StudioRouteModule } from "./http.ts";
import { authRoutes } from "./routes/auth.ts";
import { passkeyRoutes } from "./routes/passkeys.ts";
import { keysRoutes } from "./routes/keys.ts";
import { limitsRoutes, studioLimitsViewRoute } from "./routes/limits.ts";
import { providerRoutes } from "./routes/providers.ts";
import { priceRoutes } from "./routes/prices.ts";
import { setupRoutes } from "./routes/setup.ts";
import { operatorTariffRoutes } from "./operator-tariffs.ts";
import { studioRoutes } from "./routes/studio.ts";
import { stageRoutes } from "./routes/stages.ts";
import { studioShotsRoutes } from "./routes/shots.ts";
import { archiveRoutes } from "./routes/archive.ts";
import { studioReviewRoutes } from "./routes/review.ts";
import { studioMediaRoutes } from "./routes/media.ts";
import { recordingsRoutes } from "./routes/recordings.ts";
import { checksRoutes } from "./routes/checks.ts";
import { editorialRoutes } from "./routes/editorial.ts";
import { studioDeliveryRoutes } from "./routes/delivery.ts";
import { studioInvitationRoutes } from "./routes/invitations.ts";
import { studioWorkspaceRoutes } from "./routes/workspace.ts";
import { studioSharedRoutes } from "./routes/shared.ts";
import { oauthRoutes } from "./routes/oauth.ts";
import { mcpRoutes } from "./mcp.ts";
import { operatorProofRoutes } from "./operator-proof.ts";
import { studioWorkRoutes } from "./routes/work.ts";
import { studioDeployedWorkOptions, studioWorkMountOver, studioWorkRuntimeOrNull } from "./runtime.ts";
import { browserSessionOf } from "./session.ts";
import { studioChangeInterpreterOf } from "./interpreter.ts";
import { createStudioAgentWorkAdapter } from "./agent-work-adapter.ts";
import { studioAgentReviewSource } from "./agent-review-source.ts";
import { loadStudioAgentTasks } from "../../../packages/pipeline/src/hosted/studio/agent-instructions.ts";
import { providersAgentReadiness } from "../../../packages/pipeline/src/hosted/studio/agent-readiness.ts";
import { agentWorkRoutes } from "./routes/agent-work.ts";
import { decisionPriceRoutes } from "./routes/decision-prices.ts";
import { toolsRoutes } from "./routes/tools.ts";
import { studioLiveRoutes } from "./routes/live.ts";
import { createStudioProductionPort } from "../../../packages/pipeline/src/hosted/studio/production-work.ts";
import { STUDIO_GATE_RELEASE } from "../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { loadStudioPack, studioGateControlsDir } from "../../../packages/pipeline/src/hosted/studio/pack/load.ts";
import type { StudioShellRoute } from "./static.ts";

// Not /healthz: Cloud Run answers some paths ending in z itself, and that one never reached the container.
const healthRoutes: StudioRouteModule = [
  { method: "GET", path: "/health", handle: (ctx) => ctx.json(200, { status: "ok" }) },
];

/** The lease and skew the studio controller reads (front-door.ts). M1 carries them and does not use them. */
const LEASE_MS = 30_000;

/**
 * The store a render's outputs are written through. Each output grant is written only while the production is still
 * active under expectedEpoch, the epoch the caller fenced with, so a pause or archive refuses the grant. A caller's own `guard`
 * runs in the same transaction, so an output whose subject has moved (a replaced take) is never granted.
 */
export function studioRenderOutputStore(store: StudioMediaStore, address: StudioAddress, owner: StudioToolOutputOwner, expectedEpoch: string | null, guard?: StudioToolGrantGuard): ArtifactStore {
  return store.artifactStore({ ...address, ...owner }, async (tx) => {
    await assertStudioWorkActive(tx, address, expectedEpoch);
    if (guard !== undefined) await guard(tx);
  });
}

/** Shared controller and agent ports for the server and the editorial job. No server credentials are needed here. */
export function studioWorkerRuntimeOf(deps: Pick<StudioServerDeps, "db" | "clock" | "catalog" | "measure" | "media" | "editorial" | "delivery" | "workDispatcher">): StudioRuntime {
  let predicate: IsProvenPredicate | undefined;
  const measure = deps.measure ?? deps.media?.measure;
  return {
    db: deps.db, clock: () => deps.clock.now(), leaseMs: LEASE_MS, maxClockSkewMs: STUDIO_MAX_CLOCK_SKEW_MS,
    ...(deps.catalog === undefined ? {} : { catalog: deps.catalog }),
    ...(measure === undefined ? {} : { measure }),
    editJudge: loadStudioPack().code.hooks.editValidityJudge,
    isProven: (gate, kind, medium) => {
      predicate ??= createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir()));
      return predicate(gate, kind, medium);
    },
    interpreter: null,
    ...(deps.media === undefined ? {} : { media: deps.media }),
    agentReviewSource: studioAgentReviewSource,
    agentReadiness: providersAgentReadiness,
    shotRouteHold: (provider, operationClass) => studioRouteHoldOf(provider, operationClass, localAtlasProofPolicy(deps)) !== null,
    ...(localAtlasProofPolicy(deps) === undefined ? {} : { testOnlyShotJudgedQuote: true as const }),
    ...(deps.workDispatcher === undefined ? {} : { workDispatcher: deps.workDispatcher }),
    production: createStudioProductionPort(),
    ...(deps.editorial === undefined ? {} : { editorial: deps.editorial }),
    ...(deps.delivery === undefined ? {} : { delivery: deps.delivery }),
  };
}

/**
 * The studio runtime one server is built over (front-door.ts). The measurability registry loads on first use, so a start
 * that never asks a gate reads no file (L101).
 */
export function studioRuntimeOf(deps: StudioServerDeps): StudioRuntime {
  const media = deps.media;
  const renderUrl = deps.renderUrl;
  const tools: StudioToolPort | undefined = media === undefined || renderUrl === undefined ? undefined : deps.renderTool ?? {
    async run(address, job, owner, expectedEpoch, guard) {
      const store = studioRenderOutputStore(media.store, address, owner, expectedEpoch, guard);
      const outcome = await new RenderWorkerClient(store, { serviceUrl: renderUrl }).render(studioRenderJobSchema.parse(job));
      return { ...outcome, values: Object.fromEntries(Object.entries(outcome.values).map(([key, value]) => [key, asJson(value)])) };
    },
  };
  const runtime: StudioRuntime = {
    ...studioWorkerRuntimeOf(deps),
    ...(deps.databaseUid === undefined ? {} : {
      connectedWorkAgent: async (accountId: string) =>
        (await listEffectiveAgentGrants(deps, accountId)).find((grant) => grant.effectiveStatus === "connected" && grant.scope === "studio:work")?.clientName ?? null,
    }),
    ...(studioLiveInner(deps.db) instanceof MemoryStateDatabase && deps.testOnlySimulatedHoldWriterCutover !== undefined
      ? { testOnlySimulatedHoldWriterCutover: deps.testOnlySimulatedHoldWriterCutover } : {}),
    ...(deps.databaseIdentity === undefined ? {} : {
      identity: {
        database: deps.databaseIdentity, sourceRevision: deps.config.sourceRevision,
        ...(deps.config.imageDigest === undefined ? {} : { imageDigest: deps.config.imageDigest }),
        ...(deps.config.rolloutId === undefined ? {} : { rolloutId: deps.config.rolloutId }),
        ...(deps.holdAttestationPublicKey === undefined ? {} : { attestationPublicKey: deps.holdAttestationPublicKey }),
        ...(deps.holdWriterInventory === undefined ? {} : { holdWriterInventory: deps.holdWriterInventory }),
        ...(deps.holdAttestationSecretName === undefined ? {} : { holdAttestationSecretName: deps.holdAttestationSecretName }),
      },
    }),
    interpreter: studioChangeInterpreterOf(deps, { maxClockSkewMs: STUDIO_MAX_CLOCK_SKEW_MS }),
    get workDispatcher() { return deps.workDispatcher; },
    ...(tools === undefined ? {} : { tools }),
  };
  const releaseScope = localReleaseScopeOf(deps);
  if (releaseScope !== undefined) Object.defineProperty(runtime, "release", { enumerable: true, get: () => releaseScope.read() });
  return runtime;
}

/**
 * A route an extra module names replaces the production route with the same method and path. Production passes no extra
 * module, so only a test or a probe can replace one (the passkey tests supply their own session).
 */
function withoutReplaced(modules: readonly StudioRouteModule[], replacements: readonly StudioRouteModule[]): readonly StudioRouteModule[] {
  const replaced = new Set(replacements.flatMap((module) => module.map((route) => `${route.method} ${route.path}`)));
  return modules.map((module) => module.filter((route) => !replaced.has(`${route.method} ${route.path}`)));
}

export type StudioRequestListener = ((req: IncomingMessage, res: ServerResponse) => void) & {
  /** Resolves when every change the live feed scheduled has been written. A test reads the feed after this. */
  flushLive(): Promise<void>;
  /** What this listener was built over: its dependencies, its studio runtime and the sweep runtime it mounts. */
  composition(): StudioAppComposition;
};

/**
 * Builds the request listener. The production table is health, sign-in, passkeys and the studio routes; each reads the
 * session through browserSessionOf, so an account comes from the session and never from the request.
 */
export function createStudioRequestListener(deps: StudioServerDeps, extraModules: readonly StudioRouteModule[] = [], shellModules: readonly StudioRouteModule[] = []): StudioRequestListener {
  // Every write the server makes to a production leaves an entry in its live feed (L-K 4.2).
  const authorityDb = deps.databaseUid === undefined ? deps.db : studioRecordingsThrough(strictAdmissionDatabase(deps.db), deps.db);
  const live = withStudioLiveFeed(authorityDb, { clock: () => deps.clock.now() });
  const served: StudioServerDeps = { ...deps, db: live };
  const releaseScope = localReleaseScopeOf(deps);
  if (releaseScope !== undefined) attachLocalReleaseScope(served, releaseScope);
  if (localAtlasProofPolicy(deps) !== undefined) attachLocalAtlasProof(served);
  const runtime = studioRuntimeOf(served);
  // The sweep runtime is built once here, mounted below and exposed by composition(); an unconfigured scheduler identity has none.
  const work = studioWorkRuntimeOrNull(served, runtime, studioDeployedWorkOptions(served, runtime));
  const agentWork = createStudioAgentWorkAdapter({
    rt: runtime,
    taskFor: (stageId) => loadStudioAgentTasks()[stageId],
    reviewSource: studioAgentReviewSource,
  });
  const production: readonly StudioRouteModule[] = [
    healthRoutes,
    authRoutes,
    passkeyRoutes((ctx) => browserSessionOf(ctx, { members: true })),
    keysRoutes(browserSessionOf),
    limitsRoutes(browserSessionOf),
    studioRoutes(runtime),
    studioShotsRoutes(runtime),
    stageRoutes(runtime),
    archiveRoutes(runtime),
    studioReviewRoutes(runtime),
    studioMediaRoutes(runtime),
    recordingsRoutes(runtime),
    checksRoutes(),
    editorialRoutes(runtime),
    studioDeliveryRoutes(runtime),
    studioInvitationRoutes(runtime),
    studioWorkspaceRoutes(runtime),
    studioSharedRoutes(runtime),
    oauthRoutes,
    mcpRoutes(agentWork, runtime),
    operatorProofRoutes(deps.proof),
    studioWorkRoutes(work === null ? null : studioWorkMountOver(served, work)),
    providerRoutes(served),
    setupRoutes(served),
    priceRoutes(served),
    [studioLimitsViewRoute],
    operatorTariffRoutes(served),
    agentWorkRoutes(runtime),
    decisionPriceRoutes(runtime),
    toolsRoutes(runtime.release ?? STUDIO_GATE_RELEASE()),
    studioLiveRoutes(runtime),
  ];
  const compiled = compileRoutes([...withoutReplaced(production, extraModules), ...extraModules]);
  const shells = compileRoutes(shellModules);
  const shell = shellModules.flat().find((route): route is StudioShellRoute =>
    route.method === "GET" && route.path === "/" && "notFound" in route && typeof route.notFound === "function");
  const listener = (req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader("content-security-policy", CONTENT_SECURITY_POLICY);
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-studio-revision", deps.config.sourceRevision);
    if (deps.config.imageDigest !== undefined) res.setHeader("x-studio-image", deps.config.imageDigest);
    if (deps.config.rolloutId !== undefined) res.setHeader("x-studio-rollout", deps.config.rolloutId);
    Promise.resolve().then(() => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (shell !== undefined && isMissingShellNavigation(req, url.pathname, compiled, shells)) {
        return shell.notFound(createContext({ req, res, url, params: {}, body: Buffer.alloc(0), deps: served }));
      }
      return dispatchRequest(req, res, served, isShellNavigation(req, shells) ? shells : compiled);
    }).catch((error: unknown) => {
      logRequestFailure(req.method ?? "GET", "(outside a route)", error);
      if (res.headersSent) {
        res.end();
        return;
      }
      sendJson(res, 500, { error: "internal_error" });
    });
  };
  return Object.assign(listener, { flushLive: () => live.flushLive(), composition: (): StudioAppComposition => ({ deps: served, runtime, work }) });
}

/** A page load (text/html) of a screen path a shell answers. Every other request, API reads included, keeps the production table. */
function isShellNavigation(req: IncomingMessage, shells: readonly CompiledRoute[]): boolean {
  if (req.method !== "GET" || !String(req.headers.accept ?? "").includes("text/html")) return false;
  return matchRoute(shells, "GET", new URL(req.url ?? "/", "http://localhost").pathname).kind === "route";
}

/** A missing browser page gets the shell, but an API, asset, or existing route keeps its own response. */
function isMissingShellNavigation(req: IncomingMessage, pathname: string, routes: readonly CompiledRoute[], shells: readonly CompiledRoute[]): boolean {
  if (req.method !== "GET" || !String(req.headers.accept ?? "").includes("text/html")) return false;
  if (matchRoute(routes, "GET", pathname).kind !== "not_found" || matchRoute(shells, "GET", pathname).kind !== "not_found") return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  const reserved = ["/api", "/auth", "/oauth", "/mcp", "/__operator", "/assets", "/fonts", "/images", "/.well-known"];
  if (reserved.some((prefix) => decoded === prefix || decoded.startsWith(`${prefix}/`))) return false;
  return !(decoded.split("/").pop() ?? "").includes(".");
}

/** The studio HTTP server with the listener it serves through, so the caller can read what the listener was built over. The caller listens; this never binds an address. */
export function createStudioApp(deps: StudioServerDeps, extraModules: readonly StudioRouteModule[] = [], shellModules: readonly StudioRouteModule[] = []): { readonly server: Server; readonly listener: StudioRequestListener } {
  const server = createServer();
  const listener = createStudioRequestListener(deps, extraModules, shellModules);
  server.on("request", listener);
  return { server, listener };
}

/** The studio HTTP server. The caller listens; this never binds an address. */
export function createStudioServer(deps: StudioServerDeps, extraModules: readonly StudioRouteModule[] = [], shellModules: readonly StudioRouteModule[] = []): Server {
  return createStudioApp(deps, extraModules, shellModules).server;
}