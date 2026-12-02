import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { importedProductionStateSchema, importedRecordSchema } from "../../../core/src/studio/imported-production.ts";
import { studioLiveChangesSchema, studioLiveEventSchema, studioLiveWireEventSchema } from "../../../core/src/studio/live.ts";
import { z } from "zod";
import { STUDIO_AUDIO_STAGE_DOCUMENT_INPUTS, STUDIO_STAGE_DOCUMENT_INPUTS } from "../../src/hosted/studio/stages/modules.ts";
import { STUDIO_AUDIO_COMPILED_CONTRACT_TYPES } from "../../src/hosted/studio/contract.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";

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

function functionType(sf: ts.SourceFile, type: ts.TypeNode | undefined): boolean {
  if (!type) return false;
  if (ts.isFunctionTypeNode(type)) return true;
  if (ts.isParenthesizedTypeNode(type)) return functionType(sf, type.type);
  if (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)) {
    const name = type.typeName.text;
    const alias = sf.statements.find((item): item is ts.TypeAliasDeclaration => ts.isTypeAliasDeclaration(item) && item.name.text === name);
    return alias !== undefined && functionType(sf, alias.type);
  }
  return false;
}

/** Enumerate the callable work ports from the real interface, not a parallel list of executor names. */
function workPorts(file: string, text: string): string[] {
  const sf = parse(file, text);
  const declaration = sf.statements.find((item): item is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(item) && item.name.text === "StudioWorkRuntime");
  if (!declaration) throw new Error("StudioWorkRuntime interface is missing");
  const names: string[] = [];
  for (const member of declaration.members) {
    if (ts.isMethodSignature(member) || (ts.isPropertySignature(member) && functionType(sf, member.type))) {
      const name = nodeName(member.name);
      if (!name) throw new Error("computed work port name needs review");
      names.push(`work ${name}`);
    }
  }
  return names;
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
  const contract = parse(WORK_INTERFACE, read(WORK_INTERFACE));
  const declaration = contract.statements.find((item): item is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(item) && item.name.text === "StudioWorkRuntime");
  if (!declaration) throw new Error("StudioWorkRuntime interface is missing");
  const declared = declaration.members.map((member) => {
    if (!ts.isMethodSignature(member) && !ts.isPropertySignature(member)) throw new Error("unnamed work-runtime member needs review");
    const name = nodeName(member.name);
    if (!name) throw new Error("computed work-runtime member needs review");
    return name;
  })
    // `refreshIncarnationId` is set by the release refresh on its own copy of the runtime and never supplied by a process, so no registration names it (work-index.ts).
    .filter((name) => name !== "refreshIncarnationId").sort();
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
  const actual = [...fields].sort();
  if (JSON.stringify(actual) !== JSON.stringify(declared)) {
    throw new Error(`work-runtime registration differs from its interface: registered ${actual.join(", ")}; declared ${declared.join(", ")}`);
  }
  const worker = parse("apps/studio/server/work-main.ts", read("apps/studio/server/work-main.ts"));
  const dispatch = namedScope(worker, "executeClaim");
  const binding = namedScope(worker, "bindDeployedAgentWork");
  return [
    ...workPorts(WORK_INTERFACE, read(WORK_INTERFACE)),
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
  guard(AGENT_WORK, "assertAgentWorkFenceInTransaction", "studioAudioReviewConsent"),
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
function reviewed(keys: readonly string[], why: string, guards?: readonly Guard[]): void {
  for (const key of keys) {
    if (Object.hasOwn(reviews, key)) throw new Error(`duplicate consent review: ${key}`);
    reviews[key] = { why, ...(guards ? { guards } : {}) };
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
  guard("apps/studio/server/mcp-work-tools.ts", "call", "readResponse"),
  guard("apps/studio/server/mcp-work-tools.ts", "call", "port.read"),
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

    const work = `interface StudioWorkRuntime { step(): Promise<void>; extract(): Promise<Uint8Array>; }`;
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
