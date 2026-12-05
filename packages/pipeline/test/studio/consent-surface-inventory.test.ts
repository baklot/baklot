import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { importedProductionStateSchema, importedRecordSchema } from "../../../core/src/studio/imported-production.ts";
import { studioLiveChangesSchema, studioLiveEventSchema, studioLiveWireEventSchema } from "../../../core/src/studio/live.ts";
import { studioEditorialRenderSchema } from "../../../core/src/studio/editorial-render.ts";
import { studioAgentTaskForMedium } from "../../../core/src/studio/agent-task.ts";
import { artifactTypeSchema, type ArtifactType } from "../../../core/src/studio/common.ts";
import { z } from "zod";
import { STUDIO_AUDIO_STAGE_DOCUMENT_INPUTS, STUDIO_STAGE_DOCUMENT_INPUTS } from "../../src/hosted/studio/stages/modules.ts";
import { STUDIO_AUDIO_COMPILED_CONTRACT_TYPES } from "../../src/hosted/studio/contract.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { studioContentLineage, STUDIO_RECORDING_LINEAGE, type StudioLineageSource } from "../../src/hosted/studio/audio/lineage.ts";
import { loadStudioAgentTasks } from "../../src/hosted/studio/agent-instructions.ts";
import { STUDIO_STAGE_MODULES } from "../../src/hosted/studio/stages/index.ts";
import { STUDIO_STAGE_HOOK_CONSENT } from "../../src/hosted/studio/stages/generic.ts";
import { STUDIO_AUDIO_STAGE_MODULES } from "../../src/hosted/studio/audio/stages/index.ts";
import { STUDIO_AFTER_ACT_STEPS } from "../../src/hosted/studio/after-act.ts";
import { STUDIO_COMMISSION_FORMAT } from "../../src/hosted/studio/kind.ts";

/**
 * This is a review tripwire, not a proof that a consent decision dominates every response. It inventories the actual
 * production mounts, MCP composition and work-runtime interface. Adding a surface requires an explicit review here;
 * the scoped call checks keep a guard's import, comment or unrelated sibling from standing in for the guard itself.
 * Withdrawal and in-flight behavior belong to the affected-path tests.
 */
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const APP = "apps/studio/server/app.ts";
const MCP = "apps/studio/server/mcp.ts";
const WORK_INTERFACE = "packages/pipeline/src/hosted/studio/work-index.ts";
const WORK_RUNTIME = "apps/studio/server/runtime.ts";
const CONSENT = "packages/pipeline/src/hosted/studio/audio/consent.ts";
const LIBRARY = "packages/pipeline/src/hosted/studio/production-library.ts";
const SHARED = "apps/studio/server/routes/shared.ts";
const MEDIA_STORE = "packages/pipeline/src/hosted/studio/media-store.ts";
const DELIVERY = "apps/studio/server/routes/delivery.ts";
const AGENT_WORK = "packages/pipeline/src/hosted/studio/agent-work.ts";
const ADAPTER = "apps/studio/server/agent-work-adapter.ts";
const HOSTED = "packages/pipeline/src/hosted/studio/agent-hosted.ts";
const TRANSCRIPTS = "packages/pipeline/src/hosted/studio/audio/transcripts.ts";

type Source = (file: string) => string;
const source: Source = (file) => readFileSync(join(ROOT, file), "utf8");
const parse = (file: string, text: string): ts.SourceFile => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const nodeName = (name: ts.PropertyName | ts.BindingName | undefined): string | null =>
  name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : null;

function visit(node: ts.Node, fn: (node: ts.Node) => void): void {
  fn(node);
  ts.forEachChild(node, (child) => visit(child, fn));
}

function variable(sf: ts.SourceFile, name: string): ts.VariableDeclaration {
  const matches: ts.VariableDeclaration[] = [];
  visit(sf, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) matches.push(node);
  });
  if (matches.length !== 1 || !matches[0]!.initializer) throw new Error(`${sf.fileName}: expected one initialized ${name}`);
  return matches[0]!;
}

function unwrap(value: ts.Expression): ts.Expression {
  while (ts.isAsExpression(value) || ts.isParenthesizedExpression(value) || ts.isSatisfiesExpression(value)) value = value.expression;
  return value;
}

function property(object: ts.ObjectLiteralExpression, name: string): ts.ObjectLiteralElementLike | undefined {
  return object.properties.find((entry) => "name" in entry && nodeName(entry.name) === name);
}

function propertyValue(object: ts.ObjectLiteralExpression, name: string): ts.Expression | null {
  const entry = property(object, name);
  if (entry && ts.isPropertyAssignment(entry)) return entry.initializer;
  if (entry && ts.isShorthandPropertyAssignment(entry)) return entry.name;
  return null;
}

function stringValue(sf: ts.SourceFile, expression: ts.Expression): string {
  const value = unwrap(expression);
  if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) return value.text;
  if (ts.isIdentifier(value)) return stringValue(sf, variable(sf, value.text).initializer!);
  throw new Error(`${sf.fileName}: unsupported route or tool name ${value.getText(sf)}`);
}

function imports(sf: ts.SourceFile): Map<string, string> {
  const found = new Map<string, string>();
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !statement.moduleSpecifier.text.startsWith(".")) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const binding of bindings.elements) {
      if (!binding.isTypeOnly && !statement.importClause?.isTypeOnly) {
        found.set(binding.name.text, posix.normalize(posix.join(dirname(sf.fileName), statement.moduleSpecifier.text)));
      }
    }
  }
  return found;
}

/** app.ts owns the production table. An unrecognized mount shape fails instead of disappearing from the inventory. */
function mountedRoutes(read: Source): { name: string; file: string }[] {
  const app = parse(APP, read(APP));
  const bindings = imports(app);
  const table = unwrap(variable(app, "production").initializer!);
  if (!ts.isArrayLiteralExpression(table)) throw new Error("production route table is not an array");
  return table.elements.map((entry) => {
    let expression = unwrap(entry);
    if (ts.isArrayLiteralExpression(expression)) {
      if (expression.elements.length !== 1) throw new Error(`unsupported route mount ${expression.getText(app)}`);
      expression = unwrap(expression.elements[0]!);
    }
    if (ts.isCallExpression(expression)) expression = unwrap(expression.expression);
    if (!ts.isIdentifier(expression)) throw new Error(`unsupported route mount ${expression.getText(app)}`);
    const file = expression.text === "healthRoutes" ? APP : bindings.get(expression.text);
    if (!file) throw new Error(`route mount ${expression.text} has no local import`);
    return { name: expression.text, file };
  });
}

/** Expand the literal map that registers archive, restore and pause. Other dynamic paths must be reviewed explicitly. */
function routePaths(sf: ts.SourceFile, expression: ts.Expression, route: ts.ObjectLiteralExpression): string[] {
  const value = unwrap(expression);
  if (!ts.isTemplateExpression(value)) return [stringValue(sf, value)];
  for (let ancestor: ts.Node | undefined = route.parent; ancestor; ancestor = ancestor.parent) {
    if (!ts.isCallExpression(ancestor) || !ts.isPropertyAccessExpression(ancestor.expression) || ancestor.expression.name.text !== "map") continue;
    const list = unwrap(ancestor.expression.expression);
    const callback = ancestor.arguments[0];
    if (!ts.isArrayLiteralExpression(list) || !callback || !ts.isArrowFunction(callback) || callback.parameters.length !== 1 || !ts.isIdentifier(callback.parameters[0]!.name)) break;
    const parameter = callback.parameters[0]!.name.text;
    if (value.templateSpans.some((span) => !ts.isIdentifier(span.expression) || span.expression.text !== parameter)) break;
    return list.elements.map((element) => {
      const part = stringValue(sf, element);
      return value.head.text + value.templateSpans.map((span) => part + span.literal.text).join("");
    });
  }
  throw new Error(`${sf.fileName}: unsupported dynamic route ${value.getText(sf)}`);
}

interface Route { readonly key: string; readonly node: ts.Node }
function routesOf(file: string, text: string): Route[] {
  const sf = parse(file, text);
  const routes: Route[] = [];
  const routeObject = (expression: ts.Expression): boolean => {
    const value = unwrap(expression);
    if (ts.isObjectLiteralExpression(value)) return !!property(value, "method") && !!property(value, "path") && !!property(value, "handle");
    if (!ts.isIdentifier(value)) return false;
    let owner: ts.Node = value.parent;
    while (owner.parent && !ts.isFunctionLike(owner)) owner = owner.parent;
    const declarations: ts.VariableDeclaration[] = [];
    visit(owner, (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === value.text) declarations.push(node);
    });
    const initializer = declarations.length === 1 ? declarations[0]!.initializer : undefined;
    return initializer !== undefined && ts.isObjectLiteralExpression(unwrap(initializer)) &&
      !!property(unwrap(initializer) as ts.ObjectLiteralExpression, "method") &&
      !!property(unwrap(initializer) as ts.ObjectLiteralExpression, "path") &&
      !!property(unwrap(initializer) as ts.ObjectLiteralExpression, "handle");
  };
  const routeSpread = (expression: ts.Expression): boolean => {
    const value = unwrap(expression);
    if (!ts.isCallExpression(value) || !ts.isPropertyAccessExpression(value.expression) || value.expression.name.text !== "map") return false;
    let found = false;
    visit(value, (node) => {
      if (ts.isObjectLiteralExpression(node) && property(node, "method") && property(node, "path") && property(node, "handle")) found = true;
    });
    return found;
  };
  // A route factory call or spread added beside literal routes must not silently escape the object scan.
  visit(sf, (node) => {
    if (!ts.isArrayLiteralExpression(node)) return;
    const recognized = node.elements.some((entry) => ts.isSpreadElement(entry) ? routeSpread(entry.expression) : routeObject(entry));
    if (!recognized) return;
    for (const entry of node.elements) {
      if (ts.isSpreadElement(entry) ? routeSpread(entry.expression) : routeObject(entry)) continue;
      throw new Error(`${file}: unsupported route array entry ${entry.getText(sf)}`);
    }
  });
  visit(sf, (node) => {
    if (!ts.isObjectLiteralExpression(node) || !property(node, "handle")) return;
    const method = propertyValue(node, "method"), path = propertyValue(node, "path");
    if (!method || !path) throw new Error(`${file}: route handler without a static method and path`);
    for (const routePath of routePaths(sf, path, node)) routes.push({ key: `route ${stringValue(sf, method)} ${routePath}`, node });
  });
  return routes;
}

/** Resolve each spread in MCP_TOOLS to its exported registry and its literal tool list. */
function registeredTools(read: Source): string[] {
  const server = parse(MCP, read(MCP));
  const bindings = imports(server);
  const list = unwrap(variable(server, "MCP_TOOLS").initializer!);
  if (!ts.isArrayLiteralExpression(list)) throw new Error("MCP_TOOLS is not an array");
  const names: string[] = [];
  for (const entry of list.elements) {
    if (!ts.isSpreadElement(entry) || !ts.isPropertyAccessExpression(entry.expression) || entry.expression.name.text !== "tools" || !ts.isIdentifier(entry.expression.expression)) {
      throw new Error(`unsupported MCP registry ${entry.getText(server)}`);
    }
    const registry = entry.expression.expression.text;
    const file = bindings.get(registry);
    if (!file) throw new Error(`MCP registry ${registry} has no local import`);
    const module = parse(file, read(file));
    const exported = unwrap(variable(module, registry).initializer!);
    if (!ts.isObjectLiteralExpression(exported)) throw new Error(`${registry} is not an object`);
    const toolList = propertyValue(exported, "tools");
    if (!toolList || !ts.isIdentifier(toolList)) throw new Error(`${registry}.tools is not a local tool list`);
    const tools = unwrap(variable(module, toolList.text).initializer!);
    if (!ts.isArrayLiteralExpression(tools)) throw new Error(`${registry}.tools is not an array`);
    for (const tool of tools.elements) {
      if (!ts.isObjectLiteralExpression(tool)) throw new Error(`unsupported tool in ${registry}`);
      const name = propertyValue(tool, "name");
      if (!name) throw new Error(`unnamed tool in ${registry}`);
      names.push(`tool ${stringValue(module, name)}`);
    }
  }
  return names;
}

/** Enumerate actual stage registrations and the modules they import, including audio overrides. */
function registeredStages(read: Source, file: string, name: string, medium: string): string[] {
  const sf = parse(file, read(file));
  const bindings = imports(sf);
  const registry = unwrap(variable(sf, name).initializer!);
  if (!ts.isObjectLiteralExpression(registry)) throw new Error(`${name} is not a literal stage registry`);
  return registry.properties.map((entry) => {
    if (!ts.isPropertyAssignment(entry) && !ts.isShorthandPropertyAssignment(entry)) throw new Error(`${name} has an unsupported stage registration`);
    const id = nodeName(entry.name);
    const value = ts.isShorthandPropertyAssignment(entry) ? entry.name : entry.initializer;
    if (!id || !ts.isIdentifier(value)) throw new Error(`${name} has a dynamic stage registration`);
    const module = bindings.get(value.text);
    if (!module) throw new Error(`${name}.${id} has no imported module`);
    return `stage ${medium} ${id}@${module}`;
  });
}

/** The mapped registry is exhaustive over callable interface keys, including inherited and imported types. */
function workPorts(file: string, text: string): string[] {
  const sf = parse(file, text);
  const registry = unwrap(variable(sf, "STUDIO_WORK_PORTS").initializer!);
  if (!ts.isObjectLiteralExpression(registry)) throw new Error("STUDIO_WORK_PORTS is not an object");
  return registry.properties.map((entry) => {
    if (!ts.isPropertyAssignment(entry)) throw new Error("unsupported work port registration");
    const name = nodeName(entry.name);
    if (!name) throw new Error("computed work port name needs review");
    return `work ${name}`;
  });
}

function namedScope(sf: ts.SourceFile, name: string): ts.Node {
  const declarations: ts.Node[] = [], methods: ts.Node[] = [];
  visit(sf, (node) => {
    if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && nodeName(node.name) === name) declarations.push(node);
    if (ts.isMethodDeclaration(node) && nodeName(node.name) === name) methods.push(node);
  });
  const found = declarations.length > 0 ? declarations : methods;
  if (found.length !== 1) throw new Error(`${sf.fileName}: expected one function ${name}, found ${found.length}`);
  return found[0]!;
}

/** Inspect the deployed runtime object as well as its interface, including conditional registrations. */
function registeredWork(read: Source): string[] {
  const ports = workPorts(WORK_INTERFACE, read(WORK_INTERFACE));
  const implementation = parse(WORK_RUNTIME, read(WORK_RUNTIME));
  const factory = namedScope(implementation, "studioWorkRuntime");
  if (!ts.isFunctionDeclaration(factory) || !factory.body) throw new Error("studioWorkRuntime factory is missing");
  const returns = factory.body.statements.filter(ts.isReturnStatement);
  if (returns.length !== 1 || !returns[0]!.expression) throw new Error("studioWorkRuntime must have one explicit return");
  const fields = new Set<string>();
  const collect = (expression: ts.Expression): void => {
    const value = unwrap(expression);
    if (ts.isConditionalExpression(value)) {
      collect(value.whenTrue);
      collect(value.whenFalse);
      return;
    }
    if (!ts.isObjectLiteralExpression(value)) throw new Error(`unsupported work registration ${value.getText(implementation)}`);
    for (const entry of value.properties) {
      if (ts.isSpreadAssignment(entry)) collect(entry.expression);
      else if ("name" in entry) {
        const name = nodeName(entry.name);
        if (!name) throw new Error("computed work registration needs review");
        fields.add(name);
      } else throw new Error("unsupported work registration");
    }
  };
  collect(returns[0]!.expression);
  const missing = ports.filter((port) => !fields.has(port.slice("work ".length)));
  if (missing.length > 0) throw new Error(`work-runtime ports not registered: ${missing.join(", ")}`);
  const worker = parse("apps/studio/server/work-main.ts", read("apps/studio/server/work-main.ts"));
  const dispatch = namedScope(worker, "executeClaim");
  const binding = namedScope(worker, "bindDeployedAgentWork");
  return [
    ...ports,
    ...(calls(dispatch, "rt.agentExecutor.run").length > 0 && calls(binding, "createHostedAgentExecutor").length > 0 ? ["work hostedAgent"] : []),
  ];
}

function memberScope(root: ts.Node, name: string): ts.Node {
  const found: ts.Node[] = [];
  visit(root, (node) => {
    if ((ts.isPropertyAssignment(node) || ts.isMethodDeclaration(node)) && nodeName(node.name) === name) found.push(node);
  });
  if (found.length !== 1) throw new Error(`expected one member ${name}, found ${found.length}`);
  return found[0]!;
}

function calls(root: ts.Node, name: string): ts.CallExpression[] {
  const found: ts.CallExpression[] = [];
  visit(root, (node) => {
    if (!ts.isCallExpression(node)) return;
    const callee = node.expression;
    if ((ts.isIdentifier(callee) && callee.text === name) || (ts.isPropertyAccessExpression(callee) && (callee.name.text === name || callee.getText() === name))) found.push(node);
  });
  return found;
}

type Scope = { readonly route: string } | { readonly fn: string; readonly member?: string; readonly nestedMember?: string };
interface Guard { readonly file: string; readonly scope: Scope; readonly call: string; readonly insideCall?: string }
interface Review { readonly why: string; readonly guards?: readonly Guard[] }

function guardProblems(read: Source, surface: string, guard: Guard): string[] {
  try {
    const text = read(guard.file), sf = parse(guard.file, text);
    let scope: ts.Node;
    if ("route" in guard.scope) {
      const route = guard.scope.route;
      const matches = routesOf(guard.file, text).filter((item) => item.key === `route ${route}`);
      if (matches.length !== 1) throw new Error(`expected one route ${guard.scope.route}`);
      scope = matches[0]!.node;
    } else {
      scope = namedScope(sf, guard.scope.fn);
      if (guard.scope.member) scope = memberScope(scope, guard.scope.member);
      if (guard.scope.nestedMember) scope = memberScope(scope, guard.scope.nestedMember);
    }
    const containers = guard.insideCall ? calls(scope, guard.insideCall) : [scope];
    if (!containers.some((container) => calls(container, guard.call).length > 0)) {
      return [`${surface}: ${guard.file} must call ${guard.call}${guard.insideCall ? ` inside ${guard.insideCall}` : ""}`];
    }
    return [];
  } catch (error) {
    return [`${surface}: ${error instanceof Error ? error.message : String(error)}`];
  }
}

/** Both directions matter: new surfaces are unreviewed, and deleted or renamed surfaces cannot retain a stale review. */
function inventoryProblems(actual: readonly string[], reviewed: Readonly<Record<string, Review>>, read: Source): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  const checked = new Map<Guard, readonly string[]>();
  for (const key of actual) {
    if (seen.has(key)) problems.push(`${key}: registered more than once`);
    seen.add(key);
    if (!Object.hasOwn(reviewed, key)) problems.push(`${key}: not reviewed for recording consent`);
  }
  for (const [key, entry] of Object.entries(reviewed)) {
    if (!seen.has(key)) problems.push(`${key}: review is stale`);
    if (entry.why.trim().length < 30) problems.push(`${key}: explain the guard or specific exemption`);
    if (seen.has(key)) for (const guard of entry.guards ?? []) {
      let result = checked.get(guard);
      if (result === undefined) {
        result = guardProblems(read, "", guard);
        checked.set(guard, result);
      }
      problems.push(...result.map((problem) => `${key}${problem}`));
    }
  }
  return problems.sort();
}

const guard = (file: string, fn: string, call: string, member?: string): Guard => ({ file, scope: { fn, ...(member ? { member } : {}) }, call });
const routeGuard = (file: string, route: string, call: string, insideCall?: string): Guard => ({ file, scope: { route }, call, ...(insideCall ? { insideCall } : {}) });
const digestGuards: readonly Guard[] = [
  guard(CONSENT, "studioAudioDigestConsent", "studioAudioReviewConsent"),
  guard(MEDIA_STORE, "createStudioMediaStore", "studioAudioDigestConsent", "readRange"),
  { file: MEDIA_STORE, scope: { fn: "createStudioMediaStore", member: "artifactStore", nestedMember: "get" }, call: "studioAudioDigestConsent" },
];
const agentGuards: readonly Guard[] = [
  guard(AGENT_WORK, "assertAgentWorkFenceInTransaction", "assertStudioConsentFence"),
  { ...guard(AGENT_WORK, "recordAgentWorkSend", "assertAgentWorkFenceInTransaction"), insideCall: "transaction" },
  ...digestGuards,
];
const providerGuards: readonly Guard[] = [
  { ...guard("packages/pipeline/src/hosted/studio/provider-asset.ts", "guardedBinding", "studioProviderInputHasRecording"), insideCall: "transaction" },
  guard("packages/pipeline/src/hosted/studio/media-jobs.ts", "prepareMedia", "studioProviderInputHasRecording"),
  guard("packages/pipeline/src/hosted/studio/media-jobs.ts", "authorityOf", "studioProviderInputHasRecording", "dispatch"),
  guard("packages/pipeline/src/hosted/studio/media-jobs.ts", "dispatch", "studioProviderInputHasRecording"),
];

const reviews: Record<string, Review> = {};
function reviewed(keys: readonly string[], why: string, guards?: readonly Guard[], target: Record<string, Review> = reviews): void {
  for (const key of keys) {
    if (Object.hasOwn(target, key)) throw new Error(`duplicate consent review: ${key}`);
    target[key] = { why, ...(guards ? { guards } : {}) };
  }
}

// Exact route keys, not path-prefix exemptions. A new endpoint in an existing module still needs review.
reviewed(["route GET /health"], "Health reports process status and never reads production artifacts.");
reviewed(["route POST /auth/code", "route POST /auth/verify", "route POST /auth/passkey/options", "route POST /auth/passkey/verify", "route GET /auth/session", "route POST /auth/sign-out"], "Authentication returns session state or challenges, not recording material.");
reviewed(["route POST /account/passkeys/options", "route POST /account/passkeys/verify"], "Passkey enrollment returns its challenge or credential result, not production artifacts.");
reviewed(["route GET /account/keys", "route POST /account/keys/save/options", "route POST /account/keys/save", "route POST /account/keys/test", "route POST /account/keys/remove/options", "route POST /account/keys/remove"], "Provider credential management returns key metadata and authentication results, not recordings.");
reviewed(["route GET /api/studio/account/limits", "route POST /account/limits/options", "route POST /account/limits"], "Account budget views and limit changes contain spending and authorization data, not media.");
reviewed(["route GET /api/studio/account/agents", "route GET /api/studio/new", "route POST /api/studio/productions"], "Agent settings, new-production options and production creation do not return recording artifacts.");
reviewed(["route POST /api/studio/productions/:id/changes", "route GET /api/studio/productions/:id/requests/:requestId", "route POST /api/studio/productions/:id/requests/:requestId/send", "route POST /api/studio/productions/:id/requests/:requestId/stop-waiting/options", "route POST /api/studio/productions/:id/requests/:requestId/stop-waiting", "route POST /api/studio/productions/:id/proposals/:proposalId/accept", "route POST /api/studio/productions/:id/proposals/:proposalId/reject"], "Change requests and decisions return their own request or decision records rather than artifact diffs.");
reviewed(["route GET /api/studio/productions/:id/proposals/:proposalId"], "Proposal diffs may quote recording-derived document text; both the facade and page check the base revision's consent.", [
  guard("packages/pipeline/src/hosted/studio/front-door.ts", "studioProposalView", "assertStudioProposalConsent"),
  guard("packages/pipeline/src/hosted/studio/views.ts", "studioProposalPageView", "assertStudioProposalConsent"),
  guard("packages/pipeline/src/hosted/studio/views.ts", "assertStudioProposalConsent", "studioAudioReviewConsent"),
]);
reviewed(["route GET /api/studio/home", "route GET /api/studio/productions/:id"], "Home and production overview expose stage summaries and navigation, not recording bytes or transcript text.");
reviewed(["route GET /api/studio/productions/:id/stages/:stageId"], "Studio stage projections check document lineage and transcript text; imported stage records are external mirrors with no source production artifact reference or consent lineage.", [
  routeGuard("apps/studio/server/routes/stages.ts", "GET /api/studio/productions/:id/stages/:stageId", "readScopedStudioStageView"),
  guard("packages/pipeline/src/hosted/studio/stage-view.ts", "readStudioStageView", "holdStudioStageDocuments"),
  guard("packages/pipeline/src/hosted/studio/scope.ts", "memberStage", "prepareStudioStageDocumentHold"),
  guard("packages/pipeline/src/hosted/studio/stage-view.ts", "holdStudioStageDocuments", "prepareStudioStageDocumentHold"),
  guard("packages/pipeline/src/hosted/studio/stage-view.ts", "prepareStudioStageDocumentHold", "studioStageDocumentInputs"),
  guard("packages/pipeline/src/hosted/studio/stage-view.ts", "prepareStudioStageDocumentHold", "studioAudioReviewConsent"),
  guard("packages/pipeline/src/hosted/studio/stage-view.ts", "prepareStudioStageDocumentHold", "transaction"),
  routeGuard("apps/studio/server/routes/stages.ts", "GET /api/studio/productions/:id/stages/:stageId", "readStudioTranscripts"),
  guard("packages/pipeline/src/hosted/studio/audio/stages/pages.ts", "made", "readStudioTranscripts"),
  guard(TRANSCRIPTS, "readStudioTranscripts", "studioAudioReviewConsent"),
  ...digestGuards,
]);
reviewed(["route GET /api/studio/productions/:id/stages/:stageId/imported/:recordId"], "Imported records are external mirrors without a source production or recording/transcript artifact reference; imported audio has no consent lineage.", [
  routeGuard("apps/studio/server/routes/stages.ts", "GET /api/studio/productions/:id/stages/:stageId/imported/:recordId", "readImportedRecordText"),
]);
reviewed(["route GET /api/studio/productions/:id/events"], "The stream sends sealed cursors, timestamps, stage and kind enums, and presence names; strict stored events do not include artifact contents.", [
  routeGuard("apps/studio/server/routes/live.ts", "GET /api/studio/productions/:id/events", "studioLiveRead"),
  guard("apps/studio/server/routes/live.ts", "serve", "studioLiveRead"),
  guard("packages/pipeline/src/hosted/studio/live-feed.ts", "readStudioLiveHead", "validateStudioLiveHead"),
]);
reviewed(["route GET /api/studio/productions/:id/changes"], "The poll sends sealed cursors, timestamps, stage and kind enums, and presence names; strict stored events do not include artifact contents.", [
  routeGuard("apps/studio/server/routes/live.ts", "GET /api/studio/productions/:id/changes", "studioLiveRead"),
  guard("packages/pipeline/src/hosted/studio/live-feed.ts", "readStudioLiveHead", "validateStudioLiveHead"),
]);
reviewed(["route POST /api/studio/productions/:id/presence"], "Presence writes a stage identifier and answers only the operation result, not artifact contents.", [
  routeGuard("apps/studio/server/routes/live.ts", "POST /api/studio/productions/:id/presence", "writeStudioPresence"),
]);
reviewed(["route GET /api/studio/productions/:id/team"], "Team returns the independently stored production title, invitations, account addresses and registry roles, not artifact content.", [
  routeGuard("apps/studio/server/routes/workspace.ts", "GET /api/studio/productions/:id/team", "readStudioTeam"),
]);
reviewed(["route GET /api/studio/productions/:id/settings"], "Settings returns the independent production title, scope enums, placement and spending or imported source metadata, not imported records or transcript content.", [
  routeGuard("apps/studio/server/routes/workspace.ts", "GET /api/studio/productions/:id/settings", "readStudioProductionSettings"),
]);
reviewed(["route GET /api/studio/productions/:id/checkpoints/:checkpoint"], "Checkpoints return the independent production title and registry stage labels and status words, not stage documents or imported records.", [
  routeGuard("apps/studio/server/routes/workspace.ts", "GET /api/studio/productions/:id/checkpoints/:checkpoint", "readStudioCheckpoint"),
]);
reviewed(["route POST /api/studio/productions/:id/stages/:stageId/notes", "route POST /api/studio/productions/:id/stages/:stageId/notes/:noteId/withdraw", "route POST /api/studio/productions/:id/stages/:stageId/calls", "route POST /api/studio/productions/:id/stages/:stageId/retry", "route POST /api/studio/productions/:id/stages/:stageId/calls/prepare", "route POST /api/studio/productions/:id/stages/:stageId/calls/record", "route POST /api/studio/productions/:id/stages/:stageId/notes/:noteId/answer"], "Note, call and retry actions return their own decision or status, not recording bytes or transcript revisions.");
reviewed(["route POST /api/studio/productions/:id/stages/:stageId/price"], "The owner's price confirmation returns only the numeric ceiling, and refusal responses contain codes rather than recording or transcript material.", [
  routeGuard("apps/studio/server/routes/decision-prices.ts", "POST /api/studio/productions/:id/stages/:stageId/price", "confirmStudioDecisionPrice"),
]);
reviewed(["route GET /api/studio/archived", "route POST /api/studio/productions/:id/archive", "route POST /api/studio/productions/:id/restore", "route POST /api/studio/productions/:id/pause", "route GET /api/studio/productions/:id/resume", "route POST /api/studio/productions/:id/resume"], "Archive, pause and resume expose production state and work summaries, not recording material.");
reviewed(["route GET /api/studio/productions/:id/notes-calls"], "Notes can quote recording-derived documents; every projected stage is rechecked in the aggregate response transaction.", [
  routeGuard("apps/studio/server/routes/review.ts", "GET /api/studio/productions/:id/notes-calls", "readStudioNotesCalls"),
  guard("packages/pipeline/src/hosted/studio/review-pages.ts", "readStudioNotesCalls", "readScopedStudioStageView"),
  { ...guard("packages/pipeline/src/hosted/studio/review-pages.ts", "readStudioNotesCalls", "assertCurrent"), insideCall: "transaction" },
  guard("packages/pipeline/src/hosted/studio/scope.ts", "readScopedStudioStageView", "captureFence"),
  guard("packages/pipeline/src/hosted/studio/stage-view.ts", "holdStudioStageDocuments", "captureConsent"),
]);
reviewed(["route GET /api/studio/productions/:id/history"], "Revision summaries can contain recording-derived words; every projected stage is rechecked in the aggregate response transaction.", [
  routeGuard("apps/studio/server/routes/review.ts", "GET /api/studio/productions/:id/history", "readStudioHistory"),
  guard("packages/pipeline/src/hosted/studio/review-pages.ts", "readStudioHistory", "readScopedStudioStageView"),
  { ...guard("packages/pipeline/src/hosted/studio/review-pages.ts", "readStudioHistory", "assertCurrent"), insideCall: "transaction" },
  guard("packages/pipeline/src/hosted/studio/scope.ts", "readScopedStudioStageView", "captureFence"),
  guard("packages/pipeline/src/hosted/studio/stage-view.ts", "holdStudioStageDocuments", "captureConsent"),
]);
reviewed(["route POST /api/studio/productions/:id/stages/:stageId/review-media", "route GET /api/studio/productions/:id/stages/:stageId/review-media/:recordId"], "Review-copy creation and status check the recording lineage with the canonical consent decision.", [
  routeGuard("apps/studio/server/routes/review.ts", "POST /api/studio/productions/:id/stages/:stageId/review-media", "studioAudioReviewConsent"),
  routeGuard("apps/studio/server/routes/review.ts", "GET /api/studio/productions/:id/stages/:stageId/review-media/:recordId", "studioAudioReviewConsent", "transaction"),
]);
reviewed(["route GET /api/studio/productions/:id/stages/:stageId/media/:hex"], "Stage playback checks lineage again in its response transaction and the media store guards digest-backed bytes.", [
  routeGuard("apps/studio/server/routes/media.ts", "GET /api/studio/productions/:id/stages/:stageId/media/:hex", "studioAudioReviewConsent", "transaction"), ...digestGuards,
]);
reviewed(["route PUT /api/studio/productions/:id/recordings/:recordingId/files/sha256/:hex"], "Recording intake accepts bytes and returns an upload result; it does not return the submitted audio.");
reviewed(["route GET /api/studio/checks", "route GET /api/studio/checks/files/sha256/:hex", "route PUT /api/studio/checks/files/sha256/:hex", "route GET /api/studio/checks/:instrument/:medium", "route POST /api/studio/checks/:instrument/:medium/runs", "route POST /api/studio/checks/:instrument/:medium/calls/prepare", "route POST /api/studio/checks/:instrument/:medium/calls/record", "route POST /api/studio/checks/budget/options", "route POST /api/studio/checks/budget"], "Checks operate on instrument control-set examples and calls, not production recording revisions.");
reviewed(["route POST /api/studio/productions/:id/stages/:stageId/render", "route GET /api/studio/productions/:id/renders/:renderId"], "Editorial render submission and status return render identifiers and state, not recording bytes.");
reviewed(["route POST /api/studio/productions/:id/invitations", "route GET /api/studio/productions/:id/invitations", "route POST /api/studio/productions/:id/invitations/:invitationId/withdraw"], "Invitation routes manage people and invitation state, not recording material.");
reviewed(["route GET /api/studio/projects/:projectId", "route GET /api/studio/projects/:projectId/shared", "route GET /api/studio/projects/:projectId/shared/:type/:key"], "Project views may contain shared copies of production documents and recheck each copy's recorded source consent at the response.", [
  guard(SHARED, "sharedResponseSnapshot", "assertStudioSharedConsent"),
  guard("packages/pipeline/src/hosted/studio/shared-views.ts", "assertStudioSharedConsent", "studioCopiedConsent"),
  guard(CONSENT, "studioCopiedConsent", "studioAudioReviewConsent"),
]);
reviewed(["route GET /api/studio/productions/:id/shared"], "Production shared views fence their own source revisions and shared copies before returning their content.", [
  routeGuard(SHARED, "GET /api/studio/productions/:id/shared", "studioAudioReviewConsent", "transaction"),
  routeGuard(SHARED, "GET /api/studio/productions/:id/shared", "assertStudioSharedConsent", "transaction"),
]);
reviewed(["route GET /api/studio/projects/:projectId/shared/:type/:key/media/:hex"], "Shared pictures are read only after their source asset checks copied recording lineage, and the asset is read again before the response.", [
  guard("apps/studio/server/shared-image.ts", "serveSharedAssetImage", "readStudioAssetPictures"),
  guard("packages/pipeline/src/hosted/studio/shared-views.ts", "assetDocuments", "studioCopiedConsent"),
  guard(CONSENT, "studioCopiedConsent", "studioAudioReviewConsent"),
  ...digestGuards,
]);
reviewed(["route POST /api/studio/projects", "route POST /api/studio/projects/:projectId/shared/:type/:key/calls", "route POST /api/studio/projects/:projectId/shared/:type/:key/notes", "route POST /api/studio/projects/:projectId/shared/:type/:key/notes/:noteId/withdraw", "route POST /api/studio/productions/:id/shared/share"], "Project and shared mutations return identifiers or action status rather than artifact content.");
reviewed(["route GET /api/studio/productions/:id/library"], "The production library can expose media descriptors and cited text; the library checks recording lineage before returning its rows.", [
  routeGuard(SHARED, "GET /api/studio/productions/:id/library", "readStudioProductionLibrary"),
  guard(LIBRARY, "readStudioProductionLibrary", "studioAudioReviewConsent"),
]);
reviewed(["route GET /api/studio/productions/:id/library/media/:hex"], "Library playback checks the requested revision and rechecks consent inside the final response snapshot.", [
  routeGuard(SHARED, "GET /api/studio/productions/:id/library/media/:hex", "readStudioProductionLibraryMedia"),
  routeGuard(SHARED, "GET /api/studio/productions/:id/library/media/:hex", "studioAudioReviewConsent", "librarySnapshot"),
  guard(LIBRARY, "readStudioProductionLibraryMedia", "studioAudioReviewConsent"), ...digestGuards,
]);
reviewed(["route GET /api/studio/productions/:id/delivery/timeline/:revision"], "The handoff timeline is read by digest from the media store, whose stat and readRange return nothing unless that digest's recording consent is covered; a refusal is a 404.", [
  routeGuard(DELIVERY, "GET /api/studio/productions/:id/delivery/timeline/:revision", "readRange"),
  ...digestGuards,
]);
reviewed(["route POST /api/studio/productions/:id/delivery/again"], "Make again on delivery work queues work; it answers only the work id and reads no material.");
reviewed(["route POST /api/studio/productions/:id/delivery/links", "route POST /api/studio/productions/:id/delivery/links/:linkId/stop", "route POST /api/studio/productions/:id/delivery/exports"], "Making a link, stopping one and asking for an audit export answer an identifier, a time or a work id; none returns a file's bytes or an address to them.");
reviewed(["route GET /api/studio/productions/:id/delivery/links/:linkId"], "Opening a link answers a redirect to a short, generation-pinned address for a file whose recording consent the media store checked when the link was made; the route reads and returns no bytes.", [
  routeGuard(DELIVERY, "GET /api/studio/productions/:id/delivery/links/:linkId", "openStudioDeliveryLink"),
  guard("packages/pipeline/src/hosted/studio/delivery/links.ts", "mintStudioDeliveryLink", "stat"),
]);
reviewed(["route GET /api/studio/productions/:id/consent", "route POST /api/studio/productions/:id/consent/options", "route POST /api/studio/productions/:id/consent", "route POST /api/studio/projects/:projectId/shared/rights/:key/withdraw/options", "route POST /api/studio/projects/:projectId/shared/rights/:key/withdraw"], "Consent and rights routes return grant or withdrawal decisions rather than recording contents.");
reviewed(["route POST /api/studio/library/files", "route POST /api/studio/shared/make", "route POST /api/studio/shared/fee/:actionId/prepare", "route POST /api/studio/shared/fee/:actionId/record"], "Shared asset upload and generation routes return intake, authorization or operation status rather than production recording bytes.");
reviewed(["route GET /.well-known/oauth-protected-resource", "route GET /.well-known/oauth-authorization-server", "route POST /oauth/register", "route GET /oauth/authorize", "route GET /oauth/consent/:requestId", "route POST /oauth/consent/:requestId", "route POST /oauth/token", "route POST /oauth/revoke", "route POST /account/agents/:grantId/revoke"], "OAuth routes return discovery, grant or token results, not production artifacts.");
reviewed(["route POST /mcp"], "The MCP transport delegates content to individually inventoried tools; work reads also use the consent-aware send fence.", agentGuards);
reviewed(["route GET /mcp", "route DELETE /mcp"], "The stateless MCP endpoint refuses stream and session operations instead of returning artifacts.");
reviewed(["route POST /__operator/proof-session", "route POST /__operator/tariffs/state", "route POST /__operator/tariffs"], "Operator routes issue a proof session or manage signed tariffs; none returns recording material.");
reviewed(["route POST /__work/sweep"], "The authenticated sweep responds with counts; the work callbacks it invokes are reviewed independently below.");
reviewed(["route GET /api/studio/account/providers", "route GET /api/studio/account/providers/:provider", "route GET /api/studio/account/providers/:provider/models/:model", "route GET /api/studio/productions/:id/spend", "route GET /api/studio/productions/:id/activity", "route POST /api/studio/productions/:id/spend/settle/options", "route POST /api/studio/productions/:id/spend/settle"], "Provider, spend and activity views expose configuration or accounting records, not recording files or transcript revisions.");
reviewed(["route GET /api/studio/account/coverage", "route GET /api/studio/account/setup", "route POST /api/studio/account/setup/skip", "route GET /api/studio/account/prices"], "Coverage, setup and prices use account credentials, catalog facts and setup preferences, not production recordings or transcripts.");
reviewed(["route POST /account/agents/executor", "route POST /api/studio/productions/:id/stages/:stageId/work/again"], "Executor selection and make-again enqueue work; they do not return its material.");
reviewed(["route POST /api/studio/productions/:id/stages/:stageId/work/confirm"], "Editorial confirmation returns a work id; subsequent agent material is sent under the consent-aware work fence.", [
  routeGuard("apps/studio/server/routes/agent-work.ts", "POST /api/studio/productions/:id/stages/:stageId/work/confirm", "confirmStudioEditorialHeldMake"),
  ...agentGuards,
]);
reviewed(["route GET /api/studio/tools", "route GET /api/studio/tools/:tool", "route GET /api/studio/techniques/:technique"], "The catalog routes return tool and technique definitions, not a production's recording material.");

reviewed(["tool studio_work_list"], "The work list returns work identities, roles and shared-work summaries, not material or audio bytes.");
reviewed(["tool studio_work_read"], "Connected work returns assembled material and audio: the adapter records the send under the consent-aware fence and the media store guards bytes.", [
  guard("apps/studio/server/mcp-work-tools.ts", "dispatch", "readResponse"),
  guard("apps/studio/server/mcp-work-tools.ts", "dispatch", "port.read"),
  guard(ADAPTER, "read", "assembleAgentContext"), guard(ADAPTER, "read", "recordAgentWorkSend"), ...agentGuards,
]);
reviewed(["tool studio_work_submit", "tool studio_read_submit"], "Work submissions return acceptance or refusal metadata, not recording contents.");
reviewed(["tool studio_read_shared_asset", "tool studio_propose_shared_change"], "The shared agent checks copied production-source consent inside its final bearer-bound material transaction.", [
  guard("apps/studio/server/mcp-shared.ts", "call", "assertStudioSharedConsent"),
  guard("packages/pipeline/src/hosted/studio/shared-views.ts", "assertStudioSharedConsent", "studioCopiedConsent"),
  guard(CONSENT, "studioCopiedConsent", "studioAudioReviewConsent"),
]);
reviewed(["tool studio_checks_confirmations"], "Checks confirmations return instrument runs and person calls, not production recordings.");

reviewed(["work clock", "work accountsPage", "work productions", "work log"], "This work-runtime support port provides time, account or production identifiers, or logging; it does not return artifact content.");
reviewed(["work stepMedia", "work stepGeneration"], "Provider inputs with recording or transcript lineage cannot be signed or sent; ordinary media bytes use the store consent choke.", [...digestGuards, ...providerGuards]);
reviewed(["work afterWork", "work deliverJournalAct", "work resumeGates", "work dispatchAgentWork", "work retireAgentReads"], "These sweep callbacks continue acts, gates or agent dispatch and return status or counts, not artifact bytes to the caller.");
reviewed(["work deliverReviewNotices"], "This port sends the review-open mail, which carries the production title, the stage label, the owner's address and a link to the stage, with fixed text. It reads account records and the title, and returns notice counts; nothing from a take, a transcript or a document body, and no recording-derived material.");
reviewed(["work reconcileUnknown", "work settle"], "Provider reconciliation and settlement operate on provider evidence and accounting state, not recording playback responses.");
reviewed(["work resumeRendererWait", "work resumeStudyRequest", "work resumeAnimatic"], "These callbacks resume renderer or study continuations; digest-backed media inputs use the guarded media store.", digestGuards);
reviewed(["work resumeTranscriptions"], "Transcription checks recording consent before decoder authorization and guards the transcript write with the same recording decision.", [
  guard("packages/pipeline/src/hosted/studio/audio/transcription-work.ts", "resumeStudioTranscriptions", "transcribeStudioRecording"),
  guard(TRANSCRIPTS, "transcribeStudioRecording", "studioAudioReviewConsent"), ...digestGuards,
]);
reviewed(["work reclaimStaging", "work refreshChecks", "work refreshFence", "work refreshIncarnation"], "Staging reclamation and control refresh return maintenance counts or completion, the refresh fence answers only whether a later deploy superseded this process, and the incarnation reader returns the id of this release's drained incarnation, not production recording contents.");
reviewed(["work resumeDelivery"], "Resuming delivery work queues the reviewed masters or handoff under the hold epoch and returns only done or deferred; it reads no recording contents.");
reviewed(["work resumeEditorialRenders"], "Relaunching editorial renders starts the job for a render record that already exists, under the production's work epoch, and returns only the counts started and refused; it reads no recording contents and sends no media itself.");
reviewed(["work hostedAgent"], "The hosted executor assembles context and sends it under the same consent-aware work fence used for connected reads.", [
  guard("apps/studio/server/work-main.ts", "executeClaim", "rt.agentExecutor.run"),
  guard(HOSTED, "createHostedAgentExecutor", "assembleAgentContext"),
  guard(HOSTED, "createHostedAgentExecutor", "assertAgentWorkFenceInTransaction"), ...agentGuards,
]);

const expectedMounts = [
  "healthRoutes@apps/studio/server/app.ts", "authRoutes@apps/studio/server/routes/auth.ts",
  "passkeyRoutes@apps/studio/server/routes/passkeys.ts", "keysRoutes@apps/studio/server/routes/keys.ts",
  "limitsRoutes@apps/studio/server/routes/limits.ts", "studioLimitsViewRoute@apps/studio/server/routes/limits.ts",
  "studioRoutes@apps/studio/server/routes/studio.ts", "stageRoutes@apps/studio/server/routes/stages.ts",
  "archiveRoutes@apps/studio/server/routes/archive.ts", "studioReviewRoutes@apps/studio/server/routes/review.ts",
  "studioMediaRoutes@apps/studio/server/routes/media.ts", "recordingsRoutes@apps/studio/server/routes/recordings.ts",
  "checksRoutes@apps/studio/server/routes/checks.ts", "editorialRoutes@apps/studio/server/routes/editorial.ts",
  "decisionPriceRoutes@apps/studio/server/routes/decision-prices.ts",
  "studioInvitationRoutes@apps/studio/server/routes/invitations.ts", "studioSharedRoutes@apps/studio/server/routes/shared.ts",
  "oauthRoutes@apps/studio/server/routes/oauth.ts", "mcpRoutes@apps/studio/server/mcp.ts",
  "operatorProofRoutes@apps/studio/server/operator-proof.ts", "studioWorkRoutes@apps/studio/server/routes/work.ts",
  "providerRoutes@apps/studio/server/routes/providers.ts", "operatorTariffRoutes@apps/studio/server/operator-tariffs.ts",
  "setupRoutes@apps/studio/server/routes/setup.ts", "priceRoutes@apps/studio/server/routes/prices.ts",
  "agentWorkRoutes@apps/studio/server/routes/agent-work.ts", "toolsRoutes@apps/studio/server/routes/tools.ts",
  "studioLiveRoutes@apps/studio/server/routes/live.ts", "studioWorkspaceRoutes@apps/studio/server/routes/workspace.ts",
  "studioDeliveryRoutes@apps/studio/server/routes/delivery.ts",
];

const pictureStages = "animatic archive audience beat-map bridges brief claims constitution constraints continuity cut cut-review deliverable-intent destinations dialogue-voice direction-book directions episode-arc master-spec mix package pages people picture premise proof-of-concept qc references release score screening script-review series-memory shot-plan shot-review sound sound-edit sources storyboard synopsis takes titles-captions treatment voice".split(" ");
const audioStages = "shot-plan bridges screening voice sources pages".split(" ");
const stageRoot = "packages/pipeline/src/hosted/studio";
const stageGuards: readonly Guard[] = [
  guard(`${stageRoot}/stage-view.ts`, "readStudioStageView", "holdStudioStageDocuments"),
  guard(`${stageRoot}/scope.ts`, "memberStage", "prepareStudioStageDocumentHold"),
  guard(`${stageRoot}/stage-view.ts`, "holdStudioStageDocuments", "prepareStudioStageDocumentHold"),
  guard(`${stageRoot}/stage-view.ts`, "prepareStudioStageDocumentHold", "studioStageDocumentInputs"),
  guard(`${stageRoot}/stage-view.ts`, "prepareStudioStageDocumentHold", "studioAudioReviewConsent"),
  guard(`${stageRoot}/stage-view.ts`, "prepareStudioStageDocumentHold", "transaction"),
];
const stageReviews: Record<string, Review> = {};
for (const [medium, stages] of [["picture", pictureStages], ["audio", audioStages]] as const) {
  for (const id of stages) {
    const file = `${stageRoot}/${medium === "audio" ? "audio/" : ""}stages/${id}.ts`;
    stageReviews[`stage ${medium} ${id}@${file}`] = {
      why: "Bound artifacts and declared extra document inputs are held by the final stage projection.",
      guards: stageGuards,
    };
  }
}

const extraDocuments: Readonly<Record<string, readonly string[]>> = {
  "beat-map": ["script"], bridges: ["animatic", "production-plan", "reel/takes", "timeline"], claims: ["references"], "dialogue-voice": ["script", "cast"],
  "direction-book": ["directions", "premise", "constraints", "poc-study/*"], pages: ["constraints"],
  screening: ["animatic"],
  "series-memory": ["series-state", "brand", "product", "ident", "direction-book", "cast", "canon", "references", "@series"],
  "shot-plan": ["script", "constraints"], "shot-review": ["reel/takes"],
  destinations: ["deliverables", "delivery-manifest"],
  "master-spec": ["brief"],
  storyboard: ["script", "constraints", "shot-contract/*", "board", "board-study/*"],
};
const audioPlanDocuments = ["@audio-plan"];
const audioExtraDocuments = {
  "shot-plan": audioPlanDocuments, bridges: [...audioPlanDocuments, "animatic"], screening: ["animatic"],
  voice: [...audioPlanDocuments, "recording-set", "@transcripts", "@current-recordings"], sources: [...audioPlanDocuments, "source/*", "recording/*/*"], pages: ["constraints", "@transcripts"],
};

function allRegisteredStages(read: Source): string[] {
  return [
    ...registeredStages(read, `${stageRoot}/stages/index.ts`, "STUDIO_STAGE_MODULES", "picture"),
    ...registeredStages(read, `${stageRoot}/audio/stages/index.ts`, "STUDIO_AUDIO_STAGE_MODULES", "audio"),
  ];
}

/** Static document reads must be covered by the stage binding, an extra pattern, or the compiled audio plan. */
function unreviewedStageInputs(file: string, text: string, patterns: readonly string[]): string[] {
  const sf = parse(file, text);
  const found = new Set<string>();
  visit(sf, (node) => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === "series" && node.expression.getText(sf).endsWith(".binding")
      && !patterns.includes("@series")) found.add("@series");
    if (!ts.isCallExpression(node)) return;
    const callee = node.expression;
    if (ts.isIdentifier(callee) && callee.text === "readStudioArtifact") {
      const address = node.arguments[1];
      if (address && ts.isObjectLiteralExpression(address)) {
        const id = propertyValue(address, "artifactId");
        if (id && ts.isStringLiteral(id)) found.add(id.text);
      }
    }
    if (ts.isPropertyAccessExpression(callee) && (callee.name.text === "get" || callee.name.text === "has")
      && callee.expression.getText(sf).endsWith(".binding.artifacts")) {
      const id = node.arguments[0];
      if (id && ts.isStringLiteral(id)) found.add(id.text);
    }
    if (ts.isIdentifier(callee) && callee.text === "studioAudioPlanOf" && !patterns.includes("@audio-plan")) found.add("@audio-plan");
    if (ts.isIdentifier(callee) && callee.text === "readStudioTranscripts" && !patterns.includes("@transcripts")) found.add("@transcripts");
  });
  const matches = (id: string, pattern: string): boolean => {
    const actual = id.split("/"), expected = pattern.split("/");
    return actual.length === expected.length && expected.every((part, index) => part === "*" || part === actual[index]);
  };
  return [...found].filter((id) => !patterns.some((pattern) => matches(id, pattern)
    || (pattern === "@audio-plan" && (STUDIO_AUDIO_COMPILED_CONTRACT_TYPES as readonly string[]).includes(id)))).sort();
}

describe("recording consent surface inventory", () => {
  test("every mounted route, MCP tool and work port has a current, scoped review", () => {
    const mounts = mountedRoutes(source);
    expect(mounts.map(({ name, file }) => `${name}@${file}`).sort()).toEqual([...expectedMounts].sort());
    const routeFiles = [...new Set(mounts.map((mount) => mount.file))];
    const routes = routeFiles.flatMap((file) => routesOf(file, source(file)).map((route) => route.key));
    const actual = [...routes, ...registeredTools(source), ...registeredWork(source)];
    expect(inventoryProblems(actual, reviews, source)).toEqual([]);
  });

  test("live event schemas and imported mirror schemas retain their reviewed fields", () => {
    expect(Object.keys(studioLiveEventSchema.shape).sort()).toEqual(["at", "kinds", "seq", "stages"]);
    expect(Object.keys(studioLiveWireEventSchema.shape).sort()).toEqual(["at", "kinds", "seq", "stages"]);
    expect(Object.keys(studioLiveChangesSchema.shape).sort()).toEqual(["events", "presence", "reset", "seq"]);
    for (const schema of [studioLiveEventSchema, studioLiveWireEventSchema, studioLiveChangesSchema]) expect(schema._def.unknownKeys).toBe("strict");

    // The mirror can contain arbitrary external content, but it has no source studio production or artifact reference.
    // Pin every nested object shape, so adding such lineage requires a new review rather than inheriting this exemption.
    const shape = (schema: z.ZodTypeAny) => {
      const paths: string[] = [];
      function visit(current: z.ZodTypeAny, path: string): void {
        if (current instanceof z.ZodEffects) return visit(current.innerType(), path);
        if (current instanceof z.ZodOptional || current instanceof z.ZodNullable) return visit(current.unwrap(), path);
        if (current instanceof z.ZodArray) return visit(current.element, `${path}[]`);
        if (current instanceof z.ZodTuple) return current.items.forEach((item: z.ZodTypeAny, index: number) => visit(item, `${path}[${index}]`));
        if (current instanceof z.ZodDiscriminatedUnion) return current.options.forEach((option: z.ZodTypeAny, index: number) => visit(option, `${path}<${index}>`));
        if (current instanceof z.ZodUnion) return current.options.forEach((option: z.ZodTypeAny, index: number) => visit(option, `${path}<${index}>`));
        if (current instanceof z.ZodRecord) return visit(current.valueSchema, `${path}{}`);
        if (current instanceof z.ZodString || current instanceof z.ZodNumber || current instanceof z.ZodBoolean
          || current instanceof z.ZodLiteral || current instanceof z.ZodEnum) return;
        if (!(current instanceof z.ZodObject)) throw new Error(`unreviewed imported schema at ${path}: ${current._def.typeName}`);
        expect(current._def.unknownKeys).toBe("strict");
        const keys = Object.keys(current.shape).sort();
        paths.push(`${path}:${keys.join(",")}`);
        for (const key of keys) visit(current.shape[key], `${path}.${key}`);
      }
      visit(schema, "$");
      return paths;
    };
    expect(shape(importedRecordSchema)).toEqual([
      "$:acceptance,bytes,checks,content,costMicros,durationSeconds,format,held,kind,mediaType,name,recordId,recordedAt,schemaVersion,sha256,source,stages,summary,views",
      "$.acceptance:at,by,what",
      "$.checks[]:detail,label,status",
      "$.content:bytes,digest,format,kind,pageCount",
      "$.views[]:blocks,stageId",
      "$.views[].blocks[]<0>:rows,type",
      "$.views[].blocks[]<1>:text,type",
      "$.views[].blocks[]<2>:text,type",
      "$.views[].blocks[]<3>:items,type",
      "$.views[].blocks[]<4>:text,type",
      "$.views[].blocks[]<5>:items,type",
      "$.views[].blocks[]<6>:head,rows,type",
      "$.views[].blocks[]<7>:note,scenes,type",
      "$.views[].blocks[]<7>.scenes[]:heading,id,lines,purpose",
      "$.views[].blocks[]<7>.scenes[].lines[]:beatId,hold,id,text",
      "$.views[].blocks[]<7>.scenes[].lines[].hold:frames,intent",
      "$.views[].blocks[]<8>:rows,type",
      "$.views[].blocks[]<8>.rows[]:line,scene,seconds,shot,shows",
      "$.views[].blocks[]<9>:beats,type",
      "$.views[].blocks[]<9>.beats[]:id,line,order,purpose",
      "$.views[].blocks[]<10>:caption,media,shotId,type",
      "$.views[].blocks[]<10>.media:digest,mediaType",
      "$.views[].blocks[]<11>:entries,type",
      "$.views[].blocks[]<11>.entries[]:claim,id,published,supportingPassage,useLimit",
      "$.views[].blocks[]<12>:rows,type",
      "$.views[].blocks[]<12>.rows[]:date,digest,record,version,what",
      "$.views[].blocks[]<13>:gates,type",
      "$.views[].blocks[]<13>.gates[]:id,label,stamp,word",
    ]);
    expect(shape(importedProductionStateSchema)).toEqual([
      "$:form,hostedAdmission,import,medium,policyVersion,recordedAs,stateFormat,story",
      "$.import:costMicros,costs,importId,importedAt,importedBy,source,sourceDigest",
      "$.import.costs[]:micros,where",
      "$.import.importedBy:component,kind",
      "$.import.source<0>:kind,path,revision",
      "$.import.source<1>:accountEmail,exportId,kind,sourceId,sourceKind",
    ]);
  });

  test("every registered stage declares its document inputs and uses the final recording hold", () => {
    expect(inventoryProblems(allRegisteredStages(source), stageReviews, source)).toEqual([]);
    expect(Object.keys(STUDIO_STAGE_DOCUMENT_INPUTS).sort()).toEqual([...pictureStages].sort());
    for (const id of pictureStages) {
      expect(STUDIO_STAGE_DOCUMENT_INPUTS[id as keyof typeof STUDIO_STAGE_DOCUMENT_INPUTS]).toEqual(extraDocuments[id] ?? []);
    }
    expect(STUDIO_AUDIO_STAGE_DOCUMENT_INPUTS).toEqual(audioExtraDocuments);
    const registry = loadStudioStageRegistry();
    for (const [medium, stages] of [["picture", pictureStages], ["audio", audioStages]] as const) {
      for (const name of stages) {
        const id = name as keyof typeof STUDIO_STAGE_DOCUMENT_INPUTS;
        const definition = effectiveStageDefinition(registry, id, { medium, form: null, story: null }).definition;
        const extras = medium === "audio" ? STUDIO_AUDIO_STAGE_DOCUMENT_INPUTS[id] ?? STUDIO_STAGE_DOCUMENT_INPUTS[id] : STUDIO_STAGE_DOCUMENT_INPUTS[id];
        const patterns = [...definition.artifacts.patterns, ...(definition.artifacts.primary === null ? [] : [definition.artifacts.primary]), ...extras];
        const file = `${stageRoot}/${medium === "audio" ? "audio/" : ""}stages/${id}.ts`;
        expect({ id, unreviewed: unreviewedStageInputs(file, source(file), patterns) }).toEqual({ id, unreviewed: [] });
      }
    }
  });

  test("a new stage module cannot inherit another module's consent review", () => {
    const file = "registry.ts";
    const text = `import { stage as old } from "./old.ts"; import { stage as added } from "./added.ts"; const STAGES = { old, added };`;
    const entries = registeredStages(() => text, file, "STAGES", "audio");
    const reviewedStages: Record<string, Review> = {
      "stage audio old@old.ts": { why: "The existing stage has a reviewed document lineage check." },
    };
    expect(inventoryProblems(entries, reviewedStages, () => text)).toEqual(["stage audio added@added.ts: not reviewed for recording consent"]);
    expect(unreviewedStageInputs("new.ts", `async function made(ctx) { return readStudioArtifact(ctx.rt.db, { ...ctx.address, artifactId: "new-document" }); }`, []))
      .toEqual(["new-document"]);
    expect(unreviewedStageInputs("new.ts", `async function made(ctx) { return readStudioTranscripts(ctx.rt.db, ctx.address); }`, []))
      .toEqual(["@transcripts"]);
    expect(unreviewedStageInputs("new.ts", `function made(ctx) { return ctx.binding.series?.artifacts; }`, []))
      .toEqual(["@series"]);
  });

  test("an added route, MCP tool or work executor cannot inherit an old review", () => {
    const baseline = `export const routes = [{ method: "GET", path: "/old", handle: () => consent() }];`;
    const rogue = `export const routes = [{ method: "GET", path: "/old", handle: () => consent() }, { method: "GET", path: "/new", handle: () => send(readArtifact()) }];`;
    const routeReview: Record<string, Review> = { "route GET /old": { why: "The existing endpoint checks consent before returning its material.", guards: [{ file: "route.ts", scope: { route: "GET /old" }, call: "consent" }] } };
    const read: Source = () => rogue;
    expect(routesOf("route.ts", baseline).map((route) => route.key)).toEqual(["route GET /old"]);
    expect(inventoryProblems(routesOf("route.ts", rogue).map((route) => route.key), routeReview, read)).toEqual(["route GET /new: not reviewed for recording consent"]);
    expect(() => routesOf("route.ts", `const routes = [{ method: "GET", path: "/old", handle: () => consent() }, makeRoute()];`)).toThrow("unsupported route array entry makeRoute()");

    const files: Record<string, string> = {
      [MCP]: `import { KIT } from "./kit.ts"; const MCP_TOOLS = [...KIT.tools];`,
      "apps/studio/server/kit.ts": `const tools = [{ name: "old" }, { name: "new" }]; function call(name) { return name === "new" ? readArtifact() : { ok: true }; } export const KIT = { tools, call };`,
    };
    const toolReview: Record<string, Review> = { "tool old": { why: "The old tool returns only its reviewed status record." } };
    expect(inventoryProblems(registeredTools((file) => files[file]!), toolReview, (file) => files[file]!)).toEqual(["tool new: not reviewed for recording consent"]);

    const work = `interface StudioWorkRuntime { step(): Promise<void>; extract(): Promise<Uint8Array>; } const STUDIO_WORK_PORTS = { step: true, extract: true };`;
    const workSources: Record<string, string> = {
      [WORK_INTERFACE]: work,
      [WORK_RUNTIME]: `function studioWorkRuntime() { return { step() {}, extract() { return readArtifact(); } }; }`,
      "apps/studio/server/work-main.ts": `function executeClaim() {} function bindDeployedAgentWork() {}`,
    };
    const workReview: Record<string, Review> = { "work step": { why: "The existing step returns only its reviewed status record." } };
    expect(inventoryProblems(registeredWork((file) => workSources[file]!), workReview, () => work)).toEqual(["work extract: not reviewed for recording consent"]);
  });

  test("an import, comment or sibling call cannot satisfy a missing route guard", () => {
    const broken = `import { consent } from "./consent.ts";\n// consent()\nfunction other() { consent(); }\nexport const routes = [{ method: "GET", path: "/audio", handle: () => send(readArtifact()) }];`;
    const review: Record<string, Review> = { "route GET /audio": { why: "The audio response must check its current recording consent.", guards: [{ file: "route.ts", scope: { route: "GET /audio" }, call: "consent" }] } };
    expect(inventoryProblems(routesOf("route.ts", broken).map((route) => route.key), review, () => broken)).toEqual(["route GET /audio: route.ts must call consent"]);
    const fixed = `export const routes = [{ method: "GET", path: "/audio", handle: () => { consent(); return send(readArtifact()); } }];`;
    expect(inventoryProblems(routesOf("route.ts", fixed).map((route) => route.key), review, () => fixed)).toEqual([]);
  });
});

// These inventories are deliberately separate from the existing route and stage reviews. A review in one family
// cannot accidentally authorize a newly added surface in another.
const PIPELINE = "packages/pipeline/src/hosted/studio";
const SERVER = "apps/studio/server";
const FENCE = `${PIPELINE}/audio/consent-fence.ts`;
type Catalog = readonly { readonly file: string; readonly sf: ts.SourceFile }[];

function studioSources(read: Source, directories: readonly string[] = [PIPELINE, SERVER]): Catalog {
  const files: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(join(ROOT, directory), { withFileTypes: true })) {
      const path = posix.join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".d.ts")) files.push(path);
    }
  };
  for (const directory of directories) walk(directory);
  return files.sort().map((file) => ({ file, sf: parse(file, read(file)) }));
}

function enclosingFunction(node: ts.Node): string {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if ((ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent)) && parent.name) return nodeName(parent.name) ?? parent.name.getText();
  }
  return "<module>";
}

function codeCalls(catalog: Catalog, names: readonly string[]): { readonly file: string; readonly sf: ts.SourceFile; readonly node: ts.CallExpression; readonly fn: string; readonly name: string }[] {
  const found: { file: string; sf: ts.SourceFile; node: ts.CallExpression; fn: string; name: string }[] = [];
  for (const { file, sf } of catalog) {
    const aliases = new Map<string, string>();
    for (const statement of sf.statements) {
      if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue;
      const bindings = statement.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      for (const item of bindings.elements) if (!item.isTypeOnly) aliases.set(item.name.text, item.propertyName?.text ?? item.name.text);
    }
    visit(sf, (node) => {
      if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return;
      const name = aliases.get(node.expression.text) ?? node.expression.text;
      if (names.includes(name)) found.push({ file, sf, node, fn: enclosingFunction(node), name });
    });
  }
  return found;
}

/** A clearance callback reaches the raw transaction through no name: the raw one, or any name assigned from it in the same function. */
function rawAliases(call: ts.CallExpression, name: string): Set<string> {
  let scope: ts.Node = call.getSourceFile();
  for (let parent = call.parent; parent; parent = parent.parent) {
    if (ts.isFunctionLike(parent)) {
      scope = parent;
      break;
    }
  }
  const aliases = new Set([name]);
  let changed = true;
  while (changed) {
    changed = false;
    visit(scope, (node) => {
      const declared = ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer ? { target: node.name.text, value: node.initializer } : null;
      const assigned = ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left) ? { target: node.left.text, value: node.right } : null;
      const link = declared ?? assigned;
      if (link === null) return;
      const value = unwrap(link.value);
      if (ts.isIdentifier(value) && aliases.has(value.text) && !aliases.has(link.target)) {
        aliases.add(link.target);
        changed = true;
      }
    });
  }
  return aliases;
}

/** A clearance callback receives only its cleared handle: the raw transaction, or any name assigned from it, never enters the callback. */
function rawConsentCallbackProblems(catalog: Catalog): string[] {
  const problems: string[] = [];
  for (const site of codeCalls(catalog.filter(({ file }) => file !== FENCE), ["withStudioConsentClearance", "withInertStudioConsentClearance"])) {
    const line = site.sf.getLineAndCharacterOfPosition(site.node.getStart(site.sf)).line + 1;
    const raw = site.node.arguments[0];
    const callback = site.node.arguments[site.name === "withInertStudioConsentClearance" ? 3 : 4];
    if (!raw || !ts.isIdentifier(raw) || !callback || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
      problems.push(`${site.file}:${line}: a clearance call needs a named raw transaction and an inline callback`);
      continue;
    }
    const aliases = rawAliases(site.node, raw.text);
    const hits: ts.Identifier[] = [];
    visit(callback.body, (node) => {
      if (!ts.isIdentifier(node) || !aliases.has(node.text)) return;
      if (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) return;
      if (ts.isPropertyAssignment(node.parent) && node.parent.name === node) return;
      hits.push(node);
    });
    if (hits.length > 0) problems.push(`${site.file}:${line}: a clearance callback uses the raw transaction`);
  }
  return [...new Set(problems)].sort();
}

function uniqueKeys(keys: readonly string[]): string[] {
  return [...new Set(keys)].sort();
}

/** Each type classified by its content has a fixture that names a take, and the store's content walk reads that take back from it. */
async function contentProblems(record: Readonly<Record<string, StudioLineageSource>>): Promise<string[]> {
  const take = { artifactId: "recording/R01/1", revision: 1, digest: `sha256:${"a".repeat(64)}` };
  const fixtures: Readonly<Record<string, unknown>> = {
    "recording-set": { schemaVersion: 1, items: [{ recordingId: "R01", file: take }] },
    transcript: { schemaVersion: 1, recordingId: "R01", recording: take, words: [], text: "" },
    timeline: { schemaVersion: 1, fps: 24, items: [{ kind: "passage", passageId: "R01", digest: take.digest, durationInFrames: 24 }], transitions: [] },
    "sound-edit": { schemaVersion: 2, placements: { first: { kind: "voice", artifact: take, anchor: { shotId: "R01", offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: 24, volume: 1, duckTo: 0.5, fadeInFrames: 0, fadeOutFrames: 0 } }, intentionalSilences: [], duckRampFrames: 1 },
  };
  const commission = { format: STUDIO_COMMISSION_FORMAT, commission: { schemaVersion: 1, productionId: "production", title: "A recorded conversation", form: "podcast", medium: "audio", story: "factual essay", container: "episode", ask: "Record a conversation.", createdAt: "2026-01-01T00:00:00.000Z", createdBy: { kind: "person", accountId: "account" } } };
  const reader = { async get<T>(path: string): Promise<T | null> { return (path.endsWith("/commission/current") ? commission : { entries: { [take.artifactId]: take } }) as T; } };
  const problems: string[] = [];
  for (const [type, entry] of Object.entries(record)) {
    if (entry.from !== "content") continue;
    if (!Object.hasOwn(fixtures, type)) {
      problems.push(`type ${type}: no content fixture naming a take`);
      continue;
    }
    const refs = await studioContentLineage(reader, { accountId: "account", productionId: "production" }, type as ArtifactType, fixtures[type]);
    if (!refs.some((ref) => ref.artifactId === take.artifactId && ref.revision === take.revision && ref.digest === take.digest)) {
      problems.push(`type ${type}: content lineage omitted its take`);
    }
  }
  return problems.sort();
}

interface PathReview extends Review { readonly kind: "decision" | "record" }
const pathReviews: Record<string, PathReview> = {};
function paths(kind: PathReview["kind"], names: string, why: string): void {
  for (const name of names.split(" ")) {
    if (pathReviews[`path ${name}`]) throw new Error(`duplicate path review ${name}`);
    pathReviews[`path ${name}`] = { kind, why };
  }
}
paths("decision", "studioStageCallPath studioStageCallsHeadPath agentCandidatePath studioReviewDecisionPath studioReviewChallengePath studioReviewConsumedPath studioProposalDecisionPath",
  "This path holds a candidate or a human decision, so its writers need individual consent review.");
paths("record", "accountPath agentCandidateHeadPath agentExecutorPath agentReadHeadPath agentReadPath agentWorkIndexPath agentWorkOpenPath agentWorkPath assertEarlierEngineObjectPath codePath editorialRenderIndexPath editorialRenderPath finishingStatusPath identityPath importReportPath importedIndexPath importedRecordPath importedStageHeadPath isEditablePath legacyStudioScopesPath ownerActChallengePath ownerActConsumedPath ownerActPath passkeyCredentialPath passkeySummaryPath providerCredentialPath providerKeySavedPath providerKeyTestPath providerProbePath sessionPath studioActJournalPath studioAnimaticEvidencePath studioAnimaticWorkPath studioArchivedPath studioArtifactIndexPath studioArtifactPointerPath studioArtifactRevisionPath studioAssetFeePath studioAssetGenerationRequestPath studioAssetGenerationSlotPath studioAssetMakePath studioAssetPath studioAudioPlanProvenancePath studioBoardIndexPath studioBoardPermitsPath studioCallBudgetPath studioChangeAnswerPath studioChangeSendIndexPath studioChangeSendPath studioChangeSendReadinessPath studioCheckLatestReadPath studioCommissionPath studioEditorialMakeConfirmationPath studioEscalationAppliedPath studioEscalationClaimPath studioEscalationConsentPath studioHeadPath studioIndexPath studioInvitationIndexPath studioInvitationPath studioInvitationWithdrawalPath studioInviteeIndexPath studioLayerArtifactIndexPath studioLayerArtifactPointerPath studioLayerArtifactRevisionPath studioLibraryFilePath studioLibraryRightsPath studioListeningAcceptancePath studioLiveHeadPath studioLoopAnswerPath studioMediaFactsPath studioMemberIndexPath studioModelUsageEvidencePath studioOpenWorkMemberPath studioPolicyPath studioPresencePath studioPriceFencePath studioProjectsPath studioProofKeyPath studioProposalPath studioProviderFailurePath studioQuoteEvidencePath studioRendererWaitPath studioResumeActPath studioResumeBalancePath studioResumeHoldPath studioReviewHeadPath studioReviewRefusalHeadPath studioReviewRefusalPath studioReviewSourceFencePath studioReviewSourcePath studioReviewVersionPath studioReviewVersionStatePath studioReviewWorkIndexPath studioReviewWorkStatePath studioRightsHistoryPath studioRightsIndexPath studioRightsPath studioSendPermitsPath studioSharedAssetIndexPath studioSharedFreezePath studioStageNoteAnswerPath studioStageNotePath studioStageNoteWithdrawalPath studioStageNotesHeadPath studioStudyRequestPath studioTechniqueRunPath studioTitlePath studioTranscriptionJobsPath tokenPath",
  "This path names a record or index rather than the decision accepting a recorded production.");
paths("record", "studioMailPermitsPath", "This path is the send-permit index for the review-open mail. It holds permit expiries and counts, never a recorded production.");
paths("record", "studioReviewNoticePath studioReviewNoticePendingPath", "These paths hold the review-open mail records for a version and the pending list. The mail carries fixed text and names no take, so no recorded production is accepted.");
paths("record", "importVerificationPath", "This path holds an import run's verification state (pending, then verified after the read-back). It records a check of imported documents, not the decision accepting a recorded production.");
paths("record", "studioAnimaticPriceWakePath", "This path holds the wake record for animatic work waiting on a confirmed price: a challenge id, an epoch and priced job references. It names no take and accepts no recorded production.");
paths("record", "studioDecisionPricePath", "This path holds the owner's price confirmation for one stage call: the priced items, the ceiling and the fence the page printed. The call itself is recorded by its own decision writer, not by this record.");
paths("record", "studioDeliveryResumePath", "This path holds the delivery entries a resume hold captured so they can be queued again. It names work ids and digests and accepts no recorded production; the queued work is fenced where it publishes.");
paths("record", "studioReleaseRefreshPath", "This path holds one release key's refresh cursor for the studio-wide sweep: counts and the next account. It names no production content and accepts no recorded production.");
paths("record", "studioSetupPath", "This path stores the owner's explicit provider skip list for studio setup. It records a choice about providers, not the decision accepting a recorded production.");

function exportedPathBuilders(catalog: Catalog): string[] {
  const found: string[] = [];
  for (const { sf } of catalog) visit(sf, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text.endsWith("Path")
      && node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) found.push(`path ${node.name.text}`);
  });
  return found.sort();
}

const pathImportAliases = new WeakMap<ts.SourceFile, Map<string, string>>();
function pathUses(expression: ts.Expression, names: ReadonlySet<string>, sf: ts.SourceFile): boolean {
  let aliases = pathImportAliases.get(sf);
  if (!aliases) {
    aliases = new Map();
    for (const statement of sf.statements) {
      if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue;
      const bindings = statement.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      for (const item of bindings.elements) if (!item.isTypeOnly) aliases.set(item.name.text, item.propertyName?.text ?? item.name.text);
    }
    pathImportAliases.set(sf, aliases);
  }
  let found = false;
  const scan = (root: ts.Node): void => visit(root, (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && names.has(aliases!.get(node.expression.text) ?? node.expression.text)) found = true;
  });
  scan(expression);
  if (!found && ts.isIdentifier(expression)) {
    // Challenge and consumed paths are commonly assigned before the transaction.
    const name = expression.text;
    let scope: ts.Node = expression;
    while (scope.parent && !ts.isFunctionDeclaration(scope) && !ts.isMethodDeclaration(scope)) scope = scope.parent;
    const declarations: ts.VariableDeclaration[] = [];
    visit(scope, (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) declarations.push(node);
    });
    if (declarations.length === 1) scan(declarations[0]!.initializer!);
  }
  return found;
}

function decisionWriters(catalog: Catalog, classifications: Readonly<Record<string, PathReview>>): string[] {
  const names = new Set(Object.entries(classifications).filter(([, review]) => review.kind === "decision").map(([key]) => key.slice(5)));
  const found: string[] = [];
  for (const { file, sf } of catalog) visit(sf, (node) => {
    let writer = false;
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression) && node.expression.text === "commitStudioTransition") writer = true;
      else if (ts.isPropertyAccessExpression(node.expression) && ["create", "set"].includes(node.expression.name.text) && node.arguments[0]) {
        writer = pathUses(node.arguments[0], names, sf);
      }
    } else if (ts.isObjectLiteralExpression(node)) {
      const path = propertyValue(node, "path");
      writer = path !== null && property(node, "value") !== undefined && pathUses(path, names, sf);
    }
    if (writer) found.push(`decision ${file}#${enclosingFunction(node)}`);
  });
  return uniqueKeys(found);
}

const decisionReviews: Record<string, Review> = {};
const decisionReview = (file: string, fn: string, why: string, guards?: readonly Guard[]): void =>
  reviewed([`decision ${file}#${fn}`], why, guards, decisionReviews);
const candidatesFile = `${PIPELINE}/agent-candidates.ts`;
const roundsFile = `${PIPELINE}/rounds.ts`;
const reviewFile = `${PIPELINE}/review.ts`;
const lockFile = `${PIPELINE}/lock.ts`;
const roundGuards = [
  guard(roundsFile, "prepareStudioRoundCall", "assertRoundSnapshot"),
  guard(roundsFile, "recordStudioRoundCall", "assertRoundSnapshot"),
  guard(roundsFile, "assertRoundSnapshot", "assertStudioConsentFence"),
];
decisionReview(`${PIPELINE}/stage-calls.ts`, "recordCall", "Accepted stage calls check the decision subject inside their committing transaction.", [
  { ...guard(`${PIPELINE}/stage-calls.ts`, "recordCall", "withStudioConsentClearance"), insideCall: "transaction" },
]);
decisionReview(`${PIPELINE}/editorial/candidate-acceptance.ts`, "recordAcceptedEditorialCalls", "The editorial driver fences accepted revisions before writing the resulting stage call.", [
  { ...guard(`${PIPELINE}/editorial/candidate-acceptance.ts`, "recordAcceptedEditorialCalls", "withStudioConsentClearance"), insideCall: "transaction" },
  { ...guard(`${PIPELINE}/editorial/candidate-acceptance.ts`, "recordAcceptedEditorialCalls", "writeStudioDecision"), insideCall: "withStudioConsentClearance" },
]);
decisionReview(candidatesFile, "completeAgentCandidate", "Candidate completion checks the sent material's consent and the work fence inside the transaction that writes the candidate. Its document pages are staged before that transaction, but no record names them until the fenced commit, so an uncommitted page is an orphan that nothing serves.", [
  { ...guard(candidatesFile, "completeAgentCandidate", "assertAgentCompletion"), insideCall: "transaction" },
  guard(candidatesFile, "assertAgentCompletion", "assertAgentWorkFenceInTransaction"), ...agentGuards,
]);
decisionReview(candidatesFile, "acceptStudioAgentCandidate", "Candidate promotion checks the promoted subject before it writes any acceptance.", [
  { ...guard(candidatesFile, "acceptStudioAgentCandidate", "withStudioConsentClearance"), insideCall: "transaction" },
  { ...guard(candidatesFile, "acceptStudioAgentCandidate", "writeStudioDecision"), insideCall: "withStudioConsentClearance" },
]);
decisionReview(candidatesFile, "prepareStudioAgentCandidateAccept", "Passkey promotion checks the candidate subject in the decision's write preparation.", [
  guard(candidatesFile, "prepareStudioAgentCandidateAccept", "assertStudioConsentFence"),
]);
decisionReview(candidatesFile, "prepareStudioAgentCandidateSendBack", "A passkey rejection sends a candidate back without accepting any recorded material.");
decisionReview(candidatesFile, "sendBackStudioAgentCandidate", "A send-back records notes and starts revision without accepting recorded material.");
decisionReview(`${PIPELINE}/agent-work.ts`, "advanceAgentWorkOnce", "The work advance checks a challenge's existence and does not accept recorded material.");
decisionReview(`${PIPELINE}/agent-work.ts`, "acceptedEditorialReadOrigin", "The candidate path is a key in a local provenance map, not a database write.");
decisionReview(reviewFile, "prepareStudioDecision", "Round challenges are prepared through a transaction guarded by the round consent snapshot.", roundGuards);
decisionReview(reviewFile, "recordStudioDecision", "Accepting decisions write only under the clearance their consent fence mints in the decision transaction; a send-back accepts nothing and writes unfenced.", [
  { ...guard(reviewFile, "recordStudioDecision", "withStudioConsentClearance"), insideCall: "transaction" },
  { ...guard(reviewFile, "recordStudioDecision", "writeStudioDecision"), insideCall: "withStudioConsentClearance" },
  guard(reviewFile, "recordStudioDecision", "options.prepareWrites"), ...roundGuards,
  guard(candidatesFile, "prepareStudioAgentCandidateAccept", "assertStudioConsentFence"),
]);
decisionReview(`${PIPELINE}/change.ts`, "acceptStudioProposal", "In audio a proposal changes the script, not a recording-derived artifact.");
decisionReview(`${PIPELINE}/change.ts`, "rejectStudioProposal", "Rejecting a change proposal accepts no recording-derived material.");
decisionReview(`${PIPELINE}/generation.ts`, "finish", "Generation finishes picture or synthetic provider work, and provider inputs prohibit recording lineage.", providerGuards);
decisionReview(lockFile, "commitLock", "Intent lock and unit resolve accept no recordings and write unfenced; produce commits its writes under the clearance its recording fence mints in the commit transaction.", [
  guard(lockFile, "commitLock", "commitStudioTransition"),
  guard(lockFile, "lockStudioProduce", "recordingConsentFence"),
  guard(lockFile, "lockStudioProduce", "withStudioConsentClearance"),
  guard(lockFile, "lockStudioProduce", "writeStudioDecision"),
  guard(lockFile, "lockStudioProduce", "commitLock"),
  guard(lockFile, "recordingConsentFence", "assertStudioConsentFence"),
]);

function lockGuardProblems(read: Source): string[] {
  const sf = parse(lockFile, read(lockFile));
  const scope = namedScope(sf, "lockStudioProduce");
  const commits = calls(scope, "commitLock");
  const arg = commits[0]?.arguments[8];
  if (commits.length !== 1 || !arg || !ts.isIdentifier(arg) || arg.text !== "guard") {
    return [`decision ${lockFile}#commitLock: produce must pass guard to commitLock`];
  }
  return [];
}

interface CallSite { readonly key: string; readonly file: string; readonly sf: ts.SourceFile; readonly node: ts.CallExpression; readonly fn: string; readonly name: string }
function sendSites(catalog: Catalog): CallSite[] {
  const counts = new Map<string, number>();
  return codeCalls(catalog, ["callStudioModel", "runHostedTextCall", "armStudioSendPermit"]).map((site) => {
    const base = `send ${site.file}#${site.fn} ${site.name}`;
    const ordinal = (counts.get(base) ?? 0) + 1;
    counts.set(base, ordinal);
    return { ...site, key: ordinal === 1 ? base : `${base}#${ordinal}` };
  });
}

function sendGuardProblems(sites: readonly CallSite[]): string[] {
  const problems: string[] = [];
  for (const site of sites) {
    if (site.name === "runHostedTextCall") {
      const argument = site.node.arguments[0];
      const options = argument && unwrap(argument);
      const model = options && ts.isObjectLiteralExpression(options) ? propertyValue(options, "callModel") : null;
      if (!model || calls(model, "callStudioModel").length !== 1) {
        problems.push(`${site.key}: callModel must call the reviewed callStudioModel`);
      }
      continue;
    }
    const argument = site.node.arguments[site.name === "callStudioModel" ? 5 : 2];
    const options = argument && unwrap(argument);
    const required = site.name === "callStudioModel" ? "callerGuard" : "guard";
    const value = options && ts.isObjectLiteralExpression(options) ? propertyValue(options, required) : null;
    if (!value || value.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(value) && value.text === "undefined")) {
      problems.push(`${site.key}: missing ${required}`);
    } else if (site.name === "callStudioModel" && site.file === HOSTED) {
      if (calls(value, "assertAgentWorkFenceInTransaction").length === 0) problems.push(`${site.key}: callerGuard must call assertAgentWorkFenceInTransaction`);
    } else if (site.name === "callStudioModel" && site.file === `${SERVER}/measure-port.ts`) {
      if (!ts.isIdentifier(value) || value.text !== "verify" || calls(variable(site.sf, "verify"), "assertConsent").length === 0) {
        problems.push(`${site.key}: callerGuard must check the subject file consent`);
      }
    }
  }
  return problems.sort();
}

const sendReviews: Record<string, Review> = {};
function sendReview(file: string, fn: string, name: string, why: string, guards?: readonly Guard[]): void {
  reviewed([`send ${file}#${fn} ${name}`], why, guards, sendReviews);
}
sendReview(HOSTED, "run", "callStudioModel", "Hosted work passes its transaction-local recording fence to every model call.", agentGuards);
sendReview(HOSTED, "run", "runHostedTextCall", "Authoring and model-review attempts both use the same guarded model callback, including retries.", [
  guard(HOSTED, "createHostedAgentExecutor", "runHostedTextCall", "run"),
  guard(HOSTED, "createHostedAgentExecutor", "assertAgentWorkFenceInTransaction", "run"), ...agentGuards,
]);
sendReview(`${SERVER}/measure-port.ts`, "judged", "callStudioModel", "Judged reads pass a guard that checks consent for the subject's files.", [
  guard(`${SERVER}/measure-port.ts`, "judged", "assertConsent"),
  guard(`${SERVER}/measure-port.ts`, "studioMeasurePortOf", "studioAudioReviewConsent"),
]);
sendReview(`${PIPELINE}/control-runs.ts`, "runStudioCheckRead", "callStudioModel", "Control runs send only the instrument's control examples, not production recordings.");
sendReview(`${PIPELINE}/model-call.ts`, "runStudioModelCall", "armStudioSendPermit", "Free provider sends carry the caller guard through the model permit.", [
  guard(`${PIPELINE}/model-call.ts`, "runStudioModelCall", "options.callerGuard"),
]);
sendReview(`${PIPELINE}/review-media.ts`, "reviewDecoderSend", "armStudioSendPermit", "Review decoder permits recheck source consent and the current claim.", [
  guard(`${PIPELINE}/review-media.ts`, "reviewDecoderSend", "assertAudioReviewConsent"),
]);
sendReview(`${PIPELINE}/interpretation.ts`, "countOf", "armStudioSendPermit", "The count permit uses the interpreter's current production and work guard.");
sendReview(`${PIPELINE}/audio/transcripts.ts`, "transcribeStudioRecording", "armStudioSendPermit", "Transcription passes the source take consent check to its decoder permit.", [
  guard(TRANSCRIPTS, "transcribeStudioRecording", "studioAudioReviewConsent"),
]);
sendReview(`${PIPELINE}/audio/listening-rough.ts`, "makeStudioListeningRough", "armStudioSendPermit", "The listening rough uses its consent and authoring guard before decoder dispatch.", [
  guard(`${PIPELINE}/audio/listening-rough.ts`, "makeStudioListeningRough", "studioAudioReviewConsent"),
]);
sendReview(MEDIA_STORE, "createStudioMediaStore", "armStudioSendPermit", "The GCS permit receives the guard supplied by its owning publication.");
sendReview(MEDIA_STORE, "put", "armStudioSendPermit", "The staging decoder permit receives the guard supplied by its owning publication.");
sendReview(`${PIPELINE}/review-notices.ts`, "deliverReviewNotices", "armStudioSendPermit", "The review-open mail carries fixed text: the production title, the stage label, the owner's address and a link to the stage. It has no take, transcript, document body or recording-derived material. Its permit guard re-reads the claim, the version offer, the standing and the account access in the authorizing transaction.", [
  guard(`${PIPELINE}/review-notices.ts`, "deliverReviewNotices", "admit"),
  guard(`${PIPELINE}/review-notices.ts`, "admit", "assertStudioVersionOffer"),
]);

const renderFile = `${PIPELINE}/editorial/renders.ts`;
const renderGuards = [
  guard(renderFile, "consentGuard", "assertStudioConsentFence"),
  guard(renderFile, "writeRevision", "studioConsentGatedDatabase"),
  { ...guard(renderFile, "conclude", "renderFence"), insideCall: "writeRevision" },
  { ...guard(renderFile, "runStudioEditorialRender", "renderFence"), insideCall: "writeRevision" },
  { ...guard(renderFile, "conclude", "renderFence"), insideCall: "settleClaim" },
];

const primitiveNames = ["studioAudioReviewConsent", "studioAudioConsentHold", "studioAudioDigestConsent", "studioCopiedConsent"] as const;
function primitiveCallers(catalog: Catalog): string[] {
  return uniqueKeys(codeCalls(catalog, primitiveNames).map(({ file, fn, name }) => `primitive ${file}#${fn} ${name}`));
}

const primitiveReviews: Record<string, Review> = {};
function primitiveReview(file: string, fn: string, name: string, why: string, scoped: Guard = guard(file, fn, name)): void {
  reviewed([`primitive ${file}#${fn} ${name}`], why, [scoped], primitiveReviews);
}
primitiveReview(FENCE, "assertStudioConsentFence", "studioAudioReviewConsent", "The transaction fence delegates the ledger decision to the canonical consent walk.");
primitiveReview(CONSENT, "studioAudioReviewConsent", "studioAudioConsentHold", "The canonical consent decision walks the recorded artifact lineage.");
primitiveReview(CONSENT, "studioAudioDigestConsent", "studioAudioReviewConsent", "Digest-backed media resolves its revisions and checks their consent.");
primitiveReview(CONSENT, "studioCopiedConsent", "studioAudioReviewConsent", "A shared copy checks the consent of its original production source.");
primitiveReview(`${PIPELINE}/views.ts`, "assertStudioProposalConsent", "studioAudioReviewConsent", "Proposal material checks its source revision before it is shown.");
primitiveReview(`${PIPELINE}/editorial/captions.ts`, "writeStudioCaptions", "studioAudioReviewConsent", "Caption publication checks its source transcript consent in the write guard.");
primitiveReview(`${PIPELINE}/review-media.ts`, "studioPlayerMade", "studioAudioReviewConsent", "The player checks the review source before showing each version.");
primitiveReview(`${PIPELINE}/audio/stages/voice.ts`, "reviewSource", "studioAudioReviewConsent", "The recording stage checks the source takes before returning a review source.");
primitiveReview(TRANSCRIPTS, "readStudioTranscripts", "studioAudioReviewConsent", "Transcript reads check the consent of each source recording.");
primitiveReview(TRANSCRIPTS, "transcribeStudioRecording", "studioAudioReviewConsent", "Transcription checks its take before sending and publishing.");
primitiveReview(`${PIPELINE}/audio/listening-rough.ts`, "makeStudioListeningRough", "studioAudioReviewConsent", "Listening rough authoring and decoder inputs retain their consent checks.");
primitiveReview(`${PIPELINE}/production-library.ts`, "readStudioProductionLibraryMedia", "studioAudioReviewConsent", "Library playback checks the requested media revision's consent.");
primitiveReview(`${PIPELINE}/production-library.ts`, "readStudioProductionLibrary", "studioAudioReviewConsent", "Library rows check the consent of their referenced media.");
primitiveReview(`${PIPELINE}/stage-view.ts`, "prepareStudioStageDocumentHold", "studioAudioReviewConsent", "Stage projection checks bound and candidate material independently.");
primitiveReview(`${PIPELINE}/stage-view.ts`, "prepareStudioStageDocumentHold", "studioCopiedConsent", "Stage projection also checks consent of shared copied material.");
primitiveReview(`${PIPELINE}/media-jobs.ts`, "prepareMedia", "studioAudioReviewConsent", "Provider admission checks input consent before provider dispatch.");
primitiveReview(`${PIPELINE}/media-jobs.ts`, "authorityOf", "studioAudioReviewConsent", "Provider dispatch checks input consent again in its guard.");
primitiveReview(`${SERVER}/measure-port.ts`, "studioMeasurePortOf", "studioAudioReviewConsent", "The measure port checks consent of the subject files before worker dispatch.");
primitiveReview(`${SERVER}/routes/shared.ts`, "studioSharedRoutes", "studioAudioReviewConsent", "Shared and library routes recheck the requested source in response snapshots.");
primitiveReview(`${SERVER}/routes/stages.ts`, "stageRoutes", "studioAudioReviewConsent", "The stage response checks the source of any recording material.");
primitiveReview(`${SERVER}/routes/review.ts`, "studioReviewRoutes", "studioAudioReviewConsent", "Review copy creation and status recheck their source consent.");
primitiveReview(`${SERVER}/routes/media.ts`, "studioMediaRoutes", "studioAudioReviewConsent", "Media responses recheck their source consent before sending bytes.");
primitiveReview(MEDIA_STORE, "artifactStore", "studioAudioDigestConsent", "Artifact-store reads check each digest against recording consent.", digestGuards[2]!);
primitiveReview(MEDIA_STORE, "createStudioMediaStore", "studioAudioDigestConsent", "Media-range reads check each digest against recording consent.");
primitiveReview(`${PIPELINE}/shared-views.ts`, "assertStudioSharedConsent", "studioCopiedConsent", "The final shared view checks each copied source's consent.");
primitiveReview(`${PIPELINE}/shared-views.ts`, "assetsAt", "studioCopiedConsent", "Shared asset listing checks consent of copied source revisions.");
primitiveReview(`${PIPELINE}/shared-views.ts`, "assetDocuments", "studioCopiedConsent", "Shared asset documents check consent of copied source revisions.");

interface HookSurface { readonly key: string; readonly file: string; readonly medium: string; readonly stage: string; readonly hook: string; readonly value: unknown }
function registeredHooks(read: Source): HookSurface[] {
  const registries: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
    picture: STUDIO_STAGE_MODULES,
    audio: STUDIO_AUDIO_STAGE_MODULES,
  };
  const result: HookSurface[] = [];
  for (const entry of allRegisteredStages(read)) {
    const match = /^stage (\S+) (\S+)@(.+)$/.exec(entry);
    if (!match) throw new Error(`invalid stage registration ${entry}`);
    const medium = match[1]!, stage = match[2]!, file = match[3]!;
    const module = registries[medium]?.[stage];
    if (!module || typeof module !== "object") throw new Error(`${entry}: registered module is missing`);
    for (const hook of Object.keys(STUDIO_STAGE_HOOK_CONSENT)) {
      if (Object.hasOwn(module, hook)) result.push({ key: `hook ${medium} ${stage} ${hook}`, file, medium, stage, hook, value: (module as Record<string, unknown>)[hook] });
    }
  }
  return result;
}

const hookReviews: Record<string, Review> = {};
function hookReview(medium: string, hook: string, stages: string, why: string, guards?: readonly Guard[]): void {
  reviewed(stages.split(" ").map((stage) => `hook ${medium} ${stage} ${hook}`), why, guards, hookReviews);
}
hookReview("picture", "made", "animatic archive audience beat-map bridges brief claims constitution constraints continuity cut cut-review deliverable-intent destinations dialogue-voice direction-book directions episode-arc master-spec mix package pages people picture premise proof-of-concept qc references release score screening script-review series-memory shot-plan shot-review sound sound-edit sources storyboard synopsis takes titles-captions treatment voice", "Stage projections apply the bound-document recording hold before returning made content.", stageGuards);
hookReview("audio", "made", "shot-plan bridges screening voice sources pages", "Audio stage projections apply the bound-document recording hold before returning made content.", stageGuards);
hookReview("picture", "reviewSource", "animatic archive bridges continuity cut cut-review mix package picture qc score script-review shot-review sound sound-edit sources takes titles-captions voice", "Review source playback is checked again before media bytes are returned.", digestGuards);
hookReview("audio", "reviewSource", "bridges screening voice", "Audio review sources are subject to the response and digest consent checks.", digestGuards);
hookReview("picture", "decision", "cut-review release screening shot-review sources", "Round decisions recheck consent in their passkey transaction. Release records through its own round call, and its shared freeze runs alongside in that same transaction.", roundGuards);
hookReview("audio", "decision", "screening", "The listening review round rechecks consent in its passkey transaction.", roundGuards);
hookReview("picture", "decision", "storyboard", "Greenlight approves the plan and board before a guest recording exists.");
hookReview("audio", "decision", "shot-plan", "The recording-plan greenlight occurs before a guest recording exists.");
hookReview("picture", "agentContext", "bridges cut mix picture sound-edit titles-captions", "Each stage's computed agent material carries its own recording lineage.", agentGuards);
hookReview("picture", "checkCandidate", "bridges cut mix picture sound-edit titles-captions", "Candidate validation is followed by a consent-fenced candidate completion.", agentGuards);
hookReview("picture", "candidateRecorded", "cut mix picture sound-edit titles-captions", "Candidate continuation reaches a separately consent-fenced render.", renderGuards);
hookReview("picture", "canMake", "bridges cut mix picture qc titles-captions", "Make readiness offers work but does not send or accept recording material.");
hookReview("picture", "measurements", "continuity cut cut-review mix picture qc sound-edit titles-captions", "Measurements reach separately guarded media and model work ports.", digestGuards);
hookReview("picture", "starts", "score shot-review sound sources takes voice", "Starts hooks enqueue work whose sends and publications are separately inventoried.");
hookReview("picture", "callReadiness", "bridges titles-captions", "Call readiness does not itself accept or publish recorded material.");
hookReview("picture", "details", "destinations master-spec package release", "Details return the names, sizes, digests and check results of delivery files and work state, never recording bytes. The bytes a file names are served through the media routes, which check each digest's consent.", digestGuards);
hookReview("picture", "status", "package release", "Status reports whether the handoff or the release is held, in progress or out of date from delivery work and release records. It returns a line of words, never recording material.");
hookReview("picture", "makerAvailability", "shot-plan", "Maker availability reports a status rather than recording material.");
hookReview("picture", "waitingLine", "bridges", "The waiting line reports readiness without sending or accepting recordings.");
hookReview("audio", "waitingLine", "screening", "The waiting line reports readiness without sending or accepting recordings.");

function returnedLineageProblems(scope: ts.Node, sf: ts.SourceFile, label: string, seen = new Set<string>()): string[] {
  const problems: string[] = [];
  let returns = 0;
  const check = (expression: ts.Expression): void => {
    returns++;
    const value = unwrap(expression);
    if (value.kind === ts.SyntaxKind.NullKeyword) return;
    if (ts.isObjectLiteralExpression(value)) {
      if (!property(value, "lineage")) problems.push(`${label}: agentContext return has no lineage`);
      return;
    }
    if (ts.isCallExpression(value) && ts.isIdentifier(value.expression) && !seen.has(value.expression.text)) {
      const name = value.expression.text;
      try {
        const nested = namedScope(sf, name);
        seen.add(name);
        problems.push(...returnedLineageProblems(nested, sf, label, seen));
      } catch {
        problems.push(`${label}: cannot inspect returned agentContext helper ${name}`);
      }
      return;
    }
    problems.push(`${label}: agentContext has an unreviewed return`);
  };
  const inspect = (node: ts.Node): void => {
    if (node !== scope && ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node) && node.expression) { check(node.expression); return; }
    ts.forEachChild(node, inspect);
  };
  if (ts.isArrowFunction(scope) && !ts.isBlock(scope.body)) check(scope.body);
  else inspect(scope);
  if (returns === 0) problems.push(`${label}: agentContext has no inspectable return`);
  return problems;
}

function hookProblems(hooks: readonly HookSurface[], read: Source): string[] {
  const problems: string[] = [];
  for (const hook of hooks) {
    if (hook.hook === "decision") {
      const handler = hook.value as { prepare?: unknown; record?: unknown } | null;
      const greenlight = hook.key === "hook picture storyboard decision" || hook.key === "hook audio shot-plan decision";
      for (const [method, call] of [["prepare", greenlight ? "prepareStudioGreenlight" : "prepareStudioRoundCall"], ["record", greenlight ? "recordStudioGreenlight" : "recordStudioRoundCall"]] as const) {
        const fn = handler?.[method];
        const sf = parse("hook.ts", `const handler = { ${typeof fn === "function" ? fn.toString() : ""} };`);
        if (typeof fn !== "function" || calls(sf, call).length === 0) problems.push(`${hook.key}: ${method} must call ${call}`);
      }
    }
    if (hook.hook === "agentContext") {
      try {
        const stageFile = parse(hook.file, read(hook.file));
        const stage = unwrap(variable(stageFile, "stage").initializer!);
        if (!ts.isObjectLiteralExpression(stage)) throw new Error("stage registration is not a literal");
        const member = property(stage, "agentContext");
        if (!member) throw new Error("agentContext registration is missing");
        let sf = stageFile, implementation: ts.Node = member;
        if (ts.isPropertyAssignment(member)) {
          const initializer = unwrap(member.initializer);
          if (ts.isIdentifier(initializer)) {
            const name = initializer.text;
            const file = imports(stageFile).get(name);
            if (file) sf = parse(file, read(file));
            implementation = namedScope(sf, name);
          } else if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) implementation = initializer;
          else throw new Error("agentContext registration is not an inspectable function");
        }
        problems.push(...returnedLineageProblems(implementation, sf, hook.key));
      } catch (error) {
        problems.push(`${hook.key}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return problems.sort();
}

function agentTaskArms(definitions = loadStudioAgentTasks()): string[] {
  const result: string[] = [];
  for (const [stage, definition] of Object.entries(definitions)) {
    for (const production of ["picture", "audio"] as const) {
      const task = studioAgentTaskForMedium(definition, production);
      if (task.make?.enabled) result.push(`task ${production}/${stage}/make/${task.make.role}/none/${task.make.returns}-${task.make.gate ? "gate" : "stage"}`);
      if (task.revise?.enabled) result.push(`task ${production}/${stage}/revise/${task.revise.role}/none/${task.revise.returns}-${task.revise.at ?? "stage"}`);
      for (const read of task.reads) if (read.enabled) {
        result.push(`task ${production}/${stage}/read/${read.role}/${read.medium}/${read.gate ? "gate" : read.subjects ?? "person"}`);
      }
    }
  }
  return result.sort();
}

const taskReviews: Record<string, Review> = {};
function taskReview(media: readonly string[], registrations: string): void {
  const keys = media.flatMap((medium) => registrations.trim().split(/\s+/).map((entry) => `task ${medium}/${entry}`));
  reviewed(keys, "This task is assembled from items whose recording lineage is included in the send fence.",
    [guard(`${PIPELINE}/agent-context.ts`, "assembleAgentContext", "prepareStudioConsentFence"),
    guard(`${PIPELINE}/agent-context.ts`, "assembleAgentContext", "studioRecordingRefsIn"), ...agentGuards], taskReviews);
}
taskReview(["picture", "audio"], `
  audience/make/producer/none/document-stage audience/read/story-editor/text/person audience/revise/producer/none/document-stage
  beat-map/make/story-editor/none/document-stage beat-map/read/story-editor/text/person beat-map/revise/story-editor/none/document-stage
  brief/make/producer/none/document-stage brief/read/producer/text/person brief/revise/producer/none/document-stage
  claims/make/fact-checker/none/document-stage claims/read/fact-checker/text/person claims/revise/fact-checker/none/document-stage
  constitution/make/continuity/none/document-stage constitution/read/continuity/text/person constitution/revise/continuity/none/document-stage
  constraints/make/producer/none/document-stage constraints/read/fact-checker/text/person constraints/revise/producer/none/document-stage
  continuity/read/continuity/video/gate continuity/revise/editor/none/document-cut
  cut-review/read/continuity/video/primary cut-review/revise/editor/none/document-cut
  cut/make/editor/none/document-stage cut/revise/editor/none/document-stage
  deliverable-intent/make/producer/none/document-stage deliverable-intent/revise/producer/none/document-stage
  dialogue-voice/make/voice-director/none/document-stage dialogue-voice/read/voice-director/text/person dialogue-voice/revise/voice-director/none/document-stage
  direction-book/make/art-director/none/document-stage direction-book/read/art-director/text/person direction-book/revise/art-director/none/document-stage
  directions/make/art-director/none/document-stage directions/read/art-director/text/person directions/revise/art-director/none/document-stage
  episode-arc/make/story-editor/none/document-stage episode-arc/read/story-editor/text/person episode-arc/revise/story-editor/none/document-stage
  mix/make/mix/none/document-stage mix/read/sound-reviewer/audio/person mix/revise/mix/none/document-stage
  pages/make/story-editor/none/document-stage pages/read/story-editor/text/person pages/revise/story-editor/none/document-stage
  people/make/casting/none/document-stage people/read/casting/text/person people/revise/casting/none/document-stage
  picture/make/colorist/none/document-stage picture/read/art-director/image/person picture/revise/colorist/none/document-stage
  premise/make/story-editor/none/document-stage premise/read/story-editor/text/person premise/revise/story-editor/none/document-stage
  proof-of-concept/read/art-director/image/person
  references/make/fact-checker/none/document-stage references/read/fact-checker/text/person references/revise/fact-checker/none/document-stage
  score/read/music/audio/person score/revise/music/none/generation_request-stage script-review/make/story-editor/none/read-gate
  series-memory/make/continuity/none/document-stage series-memory/read/continuity/text/person series-memory/revise/continuity/none/document-stage
  sound-edit/read/mix/audio/items sound-edit/revise/sound-reviewer/none/document-stage
  sound/read/sound-reviewer/audio/person sound/revise/sound-reviewer/none/generation_request-stage storyboard/read/art-director/image/items
  synopsis/make/story-editor/none/document-stage synopsis/read/story-editor/text/person synopsis/revise/story-editor/none/document-stage
  titles-captions/make/caption/none/document-stage titles-captions/revise/caption/none/document-stage
  treatment/make/story-editor/none/document-stage treatment/read/story-editor/text/person treatment/revise/story-editor/none/document-stage
  voice/read/voice-director/audio/gate voice/revise/voice-director/none/generation_request-stage
  destinations/make/producer/none/document-stage destinations/revise/producer/none/document-stage master-spec/make/producer/none/document-stage
`);
taskReview(["audio"], `
  bridges/make/editor/none/document-stage bridges/revise/editor/none/document-stage cut/read/continuity/audio/primary
  screening/read/audience/audio/person shot-plan/make/producer/none/document-stage shot-plan/read/producer/text/person
  shot-plan/revise/producer/none/document-stage titles-captions/read/voice-director/audio/person
`);
taskReview(["picture"], `
  bridges/make/editor/none/document-stage bridges/read/editor/video/gate bridges/revise/editor/none/document-stage
  cut/read/continuity/video/primary shot-plan/make/art-director/none/document-stage shot-plan/read/continuity/text/person
  shot-plan/revise/art-director/none/document-stage titles-captions/read/voice-director/video/person
`);

function addProblems(scope: ts.Node): string[] {
  return calls(scope, "add").filter((call) => ts.isIdentifier(call.expression) && call.arguments.length !== 4)
    .map(() => "agent add: each material item must supply four arguments");
}

function agentScopeProblems(text: string): string[] {
  const file = `${PIPELINE}/agent-context.ts`, sf = parse(file, text);
  const scope = namedScope(sf, "assembleAgentContext");
  const problems = addProblems(scope);
  const add = unwrap(variable(sf, "add").initializer!);
  const pushes = calls(scope, "itemLineages.push");
  if (!ts.isArrowFunction(add) || add.parameters.length !== 4 || add.parameters[3]?.questionToken || add.parameters[3]?.initializer
    || pushes.length !== 1 || calls(add, "itemLineages.push")[0] !== pushes[0]
    || pushes[0]?.arguments.length !== 1 || pushes[0]?.arguments[0]?.getText(sf) !== add.parameters[3]?.name.getText(sf)) {
    problems.push("agent add: required lineage must be collected");
  }
  const candidates = unwrap(variable(sf, "candidates").initializer!);
  const compact = (node: ts.Node) => node.getText(sf).replace(/\s+/g, "");
  const expected = [
    "itemLineages.flatMap((lineage)=>lineage.refs)",
    "[...usedDocuments.values()].map((artifact)=>({artifactId:artifact.artifactId,revision:artifact.revision,digest:artifact.digest}))",
    "inputMedia.map((entry)=>entry.ref)", "gateMedia.map((entry)=>entry.ref)",
    "reviewConsent.refs", "studioRecordingRefsIn(JSON.parse(text))",
  ];
  const actual = ts.isArrayLiteralExpression(candidates)
    ? candidates.elements.map((entry) => ts.isSpreadElement(entry) ? compact(entry.expression) : compact(entry)) : [];
  if (JSON.stringify(actual) !== JSON.stringify(expected)) problems.push("agent scope: refs must come only from the reviewed item, document, media, review and text lineage");
  const stores = calls(scope, "refs.set");
  if (calls(scope, "candidates.map").length !== 1 || stores.length !== 1
    || !stores[0]?.arguments[1] || compact(stores[0]!.arguments[1]!) !== "{artifactId:ref.artifactId,revision:ref.revision,digest:ref.digest}") {
    problems.push("agent scope: resolved candidate refs must be retained unchanged");
  }
  const consent = unwrap(variable(sf, "consentScope").initializer!);
  const refs = ts.isObjectLiteralExpression(consent) ? propertyValue(consent, "refs") : null;
  const digests = ts.isObjectLiteralExpression(consent) ? propertyValue(consent, "digests") : null;
  if (!refs || compact(refs) !== "[...refs.values()]" || !digests
    || compact(digests) !== "[...newSet([...itemLineages.flatMap((lineage)=>lineage.digests),...reviewConsent.digests])]") {
    problems.push("agent scope: final refs and digests must use the reviewed lineage union");
  }
  if (calls(scope, "studioAudioReviewSourceScope").length === 0) problems.push("agent scope: review media must contribute its source scope");
  return problems.sort();
}

function mediaJobKinds(read: Source): string[] {
  const file = `${PIPELINE}/media-jobs.ts`, sf = parse(file, read(file));
  const initializer = unwrap(variable(sf, "draftSchema").initializer!);
  if (!ts.isCallExpression(initializer) || !initializer.arguments[1] || !ts.isArrayLiteralExpression(initializer.arguments[1])) {
    throw new Error("media job draftSchema is not a literal discriminated union");
  }
  return initializer.arguments[1].elements.map((element) => {
    const kinds: string[] = [];
    visit(element, (node) => {
      if (!ts.isPropertyAssignment(node) || nodeName(node.name) !== "kind") return;
      const value = unwrap(node.initializer);
      if (!ts.isCallExpression(value) || !ts.isPropertyAccessExpression(value.expression) || value.expression.name.text !== "literal"
        || value.arguments.length !== 1 || !ts.isStringLiteral(value.arguments[0]!)) throw new Error("media job kind is not a literal");
      kinds.push(value.arguments[0]!.text);
    });
    if (kinds.length !== 1) throw new Error("media job draft must have one literal kind");
    return `media-job ${kinds[0]}`;
  });
}

function jobSurfaces(read: Source, renderKinds: readonly string[] = studioEditorialRenderSchema.innerType().shape.kind.options): string[] {
  const render = renderKinds.map((kind) => `render ${kind}`);
  const after = STUDIO_AFTER_ACT_STEPS.map((step) => `after-act ${step.name}`);
  return [...render, ...mediaJobKinds(read), ...after, ...registeredWork(read)].sort();
}

const jobReviews: Record<string, Review> = Object.fromEntries(Object.entries(reviews).filter(([key]) => key.startsWith("work ")));
reviewed("probe pauses cut reel graded mix titled finished".split(" ").map((kind) => `render ${kind}`),
  "Render publication and settlement recheck the source lineage before storing their result.", renderGuards, jobReviews);
reviewed("image image_edit video_edit mesh speech sound_effect lip_sync music".split(" ").map((kind) => `media-job ${kind}`),
  "Provider media inputs with recording lineage are refused before dispatch.", providerGuards, jobReviews);
reviewed(["after-act intent"], "Intent advances planning and its greenlight before recordings are accepted.", undefined, jobReviews);
reviewed(["after-act study"], "Study continuation works on planning and picture studies rather than guest takes.", undefined, jobReviews);
reviewed(["after-act agent"], "Agent continuation uses the assembled material and transaction-local work fence.", agentGuards, jobReviews);
reviewed(["after-act production"], "Production continuation invokes work whose sends and publications are inventoried separately.", undefined, jobReviews);
reviewed(["after-act delivery"], "Delivery continuation only queues masters and package work records and starts their jobs; what those jobs publish is inventoried under the delivery work ports.", undefined, jobReviews);
reviewed(["after-act editorial"], "Editorial continuation reaches the consent-fenced render publication.", renderGuards, jobReviews);

const byteGuards: readonly Guard[] = [
  { ...guard(`${PIPELINE}/review-media.ts`, "commitReviewOutputs", "withStudioConsentClearance"), insideCall: "transaction" },
  { ...guard(`${PIPELINE}/review-media.ts`, "commitReviewOutputs", "writeStudioDecision"), insideCall: "withStudioConsentClearance" },
  guard(`${PIPELINE}/review-media.ts`, "finishCommittedReview", "assertStudioConsentFence"),
  { ...guard(`${PIPELINE}/review-media.ts`, "finishCommittedReview", "withStudioConsentClearance"), insideCall: "transaction" },
  { ...guard(renderFile, "storeOutput", "consent"), insideCall: "artifactStore" },
  { ...guard(renderFile, "conclude", "consentGuard"), insideCall: "storeOutput" },
  guard(renderFile, "consentGuard", "assertStudioConsentFence"),
];

describe("recording consent boundary inventories", () => {
  const catalog = studioSources(source);
  const builders = exportedPathBuilders(catalog);
  const decisions = decisionWriters(catalog, pathReviews);
  const hooks = registeredHooks(source);
  const tasks = agentTaskArms();
  const sends = sendSites(catalog);
  const jobs = jobSurfaces(source);
  const primitives = primitiveCallers(catalog);

  test("T: the exhaustive lineage record classifies every artifact type, and content types name their takes", async () => {
    expect(artifactTypeSchema.options.filter((type) => !Object.hasOwn(STUDIO_RECORDING_LINEAGE, type))).toEqual([]);
    expect(Object.keys(STUDIO_RECORDING_LINEAGE).sort()).toEqual([...artifactTypeSchema.options].sort());
    expect(STUDIO_RECORDING_LINEAGE.recording).toEqual({ from: "recording" });
    expect(await contentProblems(STUDIO_RECORDING_LINEAGE)).toEqual([]);
  });

  test("D: path builders and decision writers have current consent reviews", () => {
    expect(inventoryProblems(builders, pathReviews, source)).toEqual([]);
    expect(inventoryProblems(decisions, decisionReviews, source)).toEqual([]);
    expect(lockGuardProblems(source)).toEqual([]);
  });

  test("W: no raw transaction, and no name assigned from it, enters a clearance callback", () => {
    expect(rawConsentCallbackProblems(catalog)).toEqual([]);
    const decide = (body: string) => `async function decide(db, address, fence) { await db.transaction((raw) => withStudioConsentClearance(raw, address, "now", fence, async (clearance, tx) => { ${body} })); }`;
    const check = (file: string, body: string) => rawConsentCallbackProblems([{ file, sf: parse(file, decide(body)) }]);
    expect(check("new-direct.ts", `raw.set("x", {});`)).toEqual(["new-direct.ts:1: a clearance callback uses the raw transaction"]);
    expect(check("new-alias.ts", `const h = raw; h.set("x", {});`)).toEqual(["new-alias.ts:1: a clearance callback uses the raw transaction"]);
    expect(check("new-cleared.ts", `await tx.get("x");`)).toEqual([]);
  });

  test("R: registered hooks are reviewed and their decision and agent hooks keep lineage", () => {
    expect(inventoryProblems(hooks.map((hook) => hook.key), hookReviews, source)).toEqual([]);
    expect(hookProblems(hooks, source)).toEqual([]);
  });

  test("A: every enabled task arm uses the lineage-only assembler", () => {
    expect(inventoryProblems(tasks, taskReviews, source)).toEqual([]);
    expect(agentScopeProblems(source(`${PIPELINE}/agent-context.ts`))).toEqual([]);
  });

  test("a second reader arm in a reviewed stage requires its own review", () => {
    const definitions = loadStudioAgentTasks();
    const audio = definitions.cut.media?.audio;
    if (!audio || !audio.reads[0]) throw new Error("cut audio reader is missing");
    const changed = {
      ...definitions,
      cut: {
        ...definitions.cut, media: {
          audio: {
            ...audio, reads: [...audio.reads, { ...audio.reads[0], role: "mix" as const, medium: "text" as const, subjects: "items" as const }],
          }
        }
      },
    };
    expect(inventoryProblems(agentTaskArms(changed), taskReviews, source))
      .toContain("task audio/cut/read/mix/text/items: not reviewed for recording consent");
  });

  test("S: every model and permit send has a current guard review", () => {
    expect(inventoryProblems(sends.map((site) => site.key), sendReviews, source)).toEqual([]);
    expect(sendGuardProblems(sends)).toEqual([]);
    expect(providerGuards.flatMap((item) => guardProblems(source, "provider", item))).toEqual([]);
  });

  test("X: every byte publication keeps its consent guard; derived writes are sealed by the store's lineage check", () => {
    expect(byteGuards.flatMap((item) => guardProblems(source, "derived bytes", item))).toEqual([]);
  });

  test("J: render kinds, media drafts, after-act steps and work ports are reviewed", () => {
    expect(inventoryProblems(jobs, jobReviews, source)).toEqual([]);
  });

  test("P: direct callers of the consent primitives have a current review", () => {
    expect(inventoryProblems(primitives, primitiveReviews, source)).toEqual([]);
  });

  test("hosted text callers and individual audio reader registrations cannot evade review", () => {
    expect(tasks).toContain("task audio/cut/read/continuity/audio/primary");
    const text = `import { runHostedTextCall as invoke } from "./hosted-text-call.ts"; function rogue() { invoke({ callModel: () => send() }); }`;
    const added = sendSites([{ file: "new-hosted.ts", sf: parse("new-hosted.ts", text) }]);
    expect(inventoryProblems(added.map((site) => site.key), {}, () => text))
      .toEqual(["send new-hosted.ts#rogue runHostedTextCall: not reviewed for recording consent"]);
  });

  test("each family rejects an added, unguarded or unclassified surface", async () => {
    expect([...artifactTypeSchema.options, "new-audio"].filter((type) => !Object.hasOwn(STUDIO_RECORDING_LINEAGE, type)))
      .toEqual(["new-audio"]);

    const builderFile = `${PIPELINE}/stage-calls.ts`;
    const builderText = `${source(builderFile)}\nexport function addedPath() { return "new"; }`;
    const builderCatalog = catalog.map((entry) => entry.file === builderFile ? { file: builderFile, sf: parse(builderFile, builderText) } : entry);
    expect(inventoryProblems(exportedPathBuilders(builderCatalog), pathReviews, source))
      .toContain("path addedPath: not reviewed for recording consent");
    const decisionText = `function rogue(tx) { tx.create(studioStageCallPath(), {}); }`;
    const decisionCatalog = [{ file: "new-decision.ts", sf: parse("new-decision.ts", decisionText) }];
    expect(inventoryProblems(decisionWriters(decisionCatalog, pathReviews), {}, () => decisionText))
      .toEqual(["decision new-decision.ts#rogue: not reviewed for recording consent"]);

    const badHook = `export const stage = { async agentContext() { return { kind: "words", value: {} }; } };`;
    expect(hookProblems([{ key: "hook audio new agentContext", file: "new-hook.ts", medium: "audio", stage: "new", hook: "agentContext", value: null }], () => badHook))
      .toEqual(["hook audio new agentContext: agentContext return has no lineage"]);
    const badArrowHook = `export const stage = { agentContext: async () => ({ kind: "words", value: {} }) };`;
    expect(hookProblems([{ key: "hook audio new agentContext", file: "new-hook.ts", medium: "audio", stage: "new", hook: "agentContext", value: null }], () => badArrowHook))
      .toEqual(["hook audio new agentContext: agentContext return has no lineage"]);
    const addFile = parse("new-add.ts", `function assemble() { add("kind", "id", {}); }`);
    expect(addProblems(namedScope(addFile, "assemble"))).toEqual(["agent add: each material item must supply four arguments"]);

    const sendText = `function rogue() { callStudioModel(db, address, claim, request, port, {}); }`;
    const badSend = sendSites([{ file: "new-send.ts", sf: parse("new-send.ts", sendText) }]);
    expect(sendGuardProblems(badSend)).toEqual(["send new-send.ts#rogue callStudioModel: missing callerGuard"]);

    const renderKinds = [...studioEditorialRenderSchema.innerType().shape.kind.options, "unreviewed"];
    expect(inventoryProblems(jobSurfaces(source, renderKinds), jobReviews, source))
      .toContain("render unreviewed: not reviewed for recording consent");

    const primitiveText = `import { studioAudioReviewConsent as check } from "./consent.ts"; function rogue() { check(); }`;
    const badPrimitive = primitiveCallers([{ file: "new-caller.ts", sf: parse("new-caller.ts", primitiveText) }]);
    expect(inventoryProblems(badPrimitive, {}, () => primitiveText))
      .toEqual(["primitive new-caller.ts#rogue studioAudioReviewConsent: not reviewed for recording consent"]);
  });

  test("deleting one review in every family fails its real inventory", async () => {
    const families: readonly [readonly string[], Readonly<Record<string, Review>>][] = [
      [builders, pathReviews], [decisions, decisionReviews], [hooks.map((hook) => hook.key), hookReviews], [tasks, taskReviews],
      [sends.map((site) => site.key), sendReviews],
      [jobs, jobReviews], [primitives, primitiveReviews],
    ];
    for (const [actual, reviewedEntries] of families) {
      const removed = actual[0]!;
      const mutated = { ...reviewedEntries };
      delete mutated[removed];
      expect(inventoryProblems(actual, mutated, source)).toContain(`${removed}: not reviewed for recording consent`);
    }
  });
});
