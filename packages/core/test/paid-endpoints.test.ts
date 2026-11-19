import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import {
  currentSpendGrant,
  enterSpendGrant,
  FREE_HOSTS,
  grantAnalysisSpend,
  IntentRequired,
  PAID_ENDPOINTS,
  paidFetch,
  SpendRefused,
  withSpendGrant,
} from "../src/spend-authority.ts";
import { KieVideoGenerator } from "../../providers/src/kie.ts";
import type { GenerationRequest } from "../src/ports.ts";

const repoRoot = path.resolve(__dirname, "../../..");

export function walkFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === ".git" ||
      entry.name === ".omp" ||
      entry.name === "dist" ||
      entry.name === "build" ||
      entry.name === ".backlot" ||
      entry.name === "proofs" ||
      entry.name === "docs" ||
      entry.name === "manifests"
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else {
      const ext = path.extname(entry.name);
      if (ext && [".ts", ".tsx", ".js", ".mjs", ".sh", ".py"].includes(ext)) {
        out.push(full);
      }
    }
  }
  return out;
}

/** Generated data modules exempted when they hold no call, construction or tagged template: vendor facts and captures only. */
export const CATALOG_DATA_MODULE = "packages/pipeline/src/hosted/provider-catalog-data.ts";
export const TEXT_MODEL_SOURCE_MODULE = "packages/providers/src/text-model-source.ts";
const WIRE_FAKE_DIR = "packages/providers/test/wire-fakes/";
const WIRE_FAKE_CALLEES: Record<string, true> = { fetch: true, fetchFn: true, fetchImpl: true, paidFetch: true, openAIResponsesInputCount: true, geminiFilesRequest: true };
const WIRE_FAKE_GLOBALS: Record<string, true> = { XMLHttpRequest: true, WebSocket: true, paidFetch: true };
const NETWORK_MODULES: Record<string, true> = { http: true, https: true, net: true, "node:http": true, "node:https": true, "node:net": true };

function calleeName(callee: ts.Expression): string {
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return "";
}

/**
 * A wire fake answers requests and never makes one, so it is exempt from Rule (a) only while no node in it could reach
 * the network: no fetch-shaped call, no Bun.connect, no network-module import or require, no XMLHttpRequest or WebSocket.
 * Checked on the AST, so a `fetch` getter or an assignment to globalThis.fetch is not a call.
 */
export function isWireFakeWithoutNetwork(rel: string, source: ts.SourceFile): boolean {
  if (!rel.startsWith(WIRE_FAKE_DIR)) return false;
  let reachable = false;
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && NETWORK_MODULES[node.moduleSpecifier.text] === true) reachable = true;
    if (ts.isIdentifier(node) && WIRE_FAKE_GLOBALS[node.text] === true) reachable = true;
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const specifier = node.arguments[0];
      const loadsModule = (ts.isIdentifier(callee) && callee.text === "require") || callee.kind === ts.SyntaxKind.ImportKeyword;
      if (WIRE_FAKE_CALLEES[calleeName(callee)] === true) reachable = true;
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "Bun" && callee.name.text === "connect") reachable = true;
      if (loadsModule && specifier !== undefined && ts.isStringLiteralLike(specifier) && NETWORK_MODULES[specifier.text] === true) reachable = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return !reachable;
}

/**
 * The generated data module is exempt by exact path, and only while it holds no call, construction or tagged template.
 * The generator emits JSON.stringify output and nothing else, so no call form is allowed; Object.freeze would be refused.
 */
function hasNoCalls(source: ts.SourceFile): boolean {
  let callLike = false;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node)) callLike = true;
    ts.forEachChild(node, visit);
  };
  visit(source);
  return !callLike;
}

export function isCatalogDataWithoutCalls(rel: string, source: ts.SourceFile): boolean {
  return rel === CATALOG_DATA_MODULE && hasNoCalls(source);
}

export function isTextModelSourceWithoutCalls(rel: string, source: ts.SourceFile): boolean {
  return rel === TEXT_MODEL_SOURCE_MODULE && hasNoCalls(source);
}

/** Rule (a) for one file's text, named by its repository-relative path. */
export function ruleAViolationsIn(rel: string, content: string, paidHosts: readonly string[]): Array<{ file: string; host: string }> {
  if (content.includes("paidFetch") || content.includes("openAIResponsesInputCount")) return [];
  const source = ts.createSourceFile(rel, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const filesHelper = rel === "packages/providers/src/gemini-files.ts" && source.statements.some((statement) =>
    ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text.endsWith("/core/src/spend-authority.ts") &&
    statement.importClause?.namedBindings !== undefined && ts.isNamedImports(statement.importClause.namedBindings) &&
    statement.importClause.namedBindings.elements.some((element) => element.name.text === "geminiFilesRequest" && element.propertyName === undefined));
  if (filesHelper) {
    let directNetwork = false;
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && ["fetch", "fetchFn", "fetchImpl", "XMLHttpRequest", "WebSocket"].includes(node.text)) directNetwork = true;
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && NETWORK_MODULES[node.moduleSpecifier.text] === true) directNetwork = true;
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (!directNetwork) return [];
  }
  if (isWireFakeWithoutNetwork(rel, source) || isCatalogDataWithoutCalls(rel, source) || isTextModelSourceWithoutCalls(rel, source)) return [];
  const violations: Array<{ file: string; host: string }> = [];
  for (const host of paidHosts) {
    let unsafe = false;
    const visit = (node: ts.Node): void => {
      if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) && node.text.includes(host)) {
        const parent = node.parent;
        const comparison = ts.isBinaryExpression(parent) &&
          [ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(parent.operatorToken.kind);
        const other = comparison && ts.isBinaryExpression(parent) ? (parent.left === node ? parent.right : parent.left) : undefined;
        const isComparisonCheck = other && ts.isPropertyAccessExpression(other) &&
          ["host", "hostname", "url", "pathname", "origin"].includes(other.name.text);
        if (!isComparisonCheck) unsafe = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (unsafe) violations.push({ file: rel, host });
  }
  return violations;
}

export function scanRuleA(files: readonly string[], paidHosts: readonly string[]): Array<{ file: string; host: string }> {
  const violations: Array<{ file: string; host: string }> = [];
  for (const f of files) {
    const isTest = f.endsWith(".test.ts") || f.endsWith(".test.tsx");
    const isLiveTest = f.endsWith(".live.test.ts");
    if (isTest && !isLiveTest) continue;
    violations.push(...ruleAViolationsIn(path.relative(repoRoot, f), fs.readFileSync(f, "utf8"), paidHosts));
  }
  return violations;
}

const FREE_EXACT_ENDPOINTS = new Set([
  "https://api.openai.com/v1/responses/input_tokens",
]);

export function scanRuleB(files: readonly string[], paidHosts: readonly string[]): Array<{ file: string; host: string }> {
  const violations: Array<{ file: string; host: string }> = [];
  for (const f of files) {
    const isTest = f.endsWith(".test.ts") || f.endsWith(".test.tsx");
    const isLiveTest = f.endsWith(".live.test.ts");
    if (isTest && !isLiveTest) continue;

    const rel = path.relative(repoRoot, f);
    const isSpendAuthority = rel === "packages/core/src/spend-authority.ts" || f.endsWith("/spend-authority.ts");
    const content = fs.readFileSync(f, "utf8");
    const source = ts.createSourceFile(f, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    for (const host of paidHosts) {
      let unsafe = false;
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const callee = node.expression;
          const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
          if (["fetch", "fetchFn", "fetchImpl"].includes(name)) {
            const arg = node.arguments[0];
            const argText = arg?.getText(source);
            if (argText && argText.includes(host)) {
              const rawUrl = (ts.isStringLiteralLike(arg!) ? arg!.text : argText.replace(/^["'`]|["'`]$/g, "")).trim();
              const isAuthorizedFreeEndpoint = isSpendAuthority && FREE_EXACT_ENDPOINTS.has(rawUrl);
              if (!isAuthorizedFreeEndpoint) unsafe = true;
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      if (unsafe) violations.push({ file: rel, host });
    }
  }
  return violations;
}

export function ruleCViolationsIn(rel: string, content: string, allowedHosts: ReadonlySet<string>): Array<{ file: string; host: string }> {
  const source = ts.createSourceFile(rel, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  if (isTextModelSourceWithoutCalls(rel, source)) return [];
  const violations: Array<{ file: string; host: string }> = [];
  const matches = content.matchAll(/https:\/\/([a-zA-Z0-9.-]+)/g);
  for (const m of matches) {
    const host = m[1];
    if (host && !allowedHosts.has(host)) {
      violations.push({ file: rel, host });
    }
  }
  return violations;
}

export function scanRuleC(files: readonly string[], allowedHosts: ReadonlySet<string>): Array<{ file: string; host: string }> {
  const violations: Array<{ file: string; host: string }> = [];
  for (const f of files) {
    violations.push(...ruleCViolationsIn(path.relative(repoRoot, f), fs.readFileSync(f, "utf8"), allowedHosts));
  }
  return violations;
}

export function scanRuleD(files: readonly string[]): string[] {
  const violations: string[] = [];
  for (const f of files) {
    if (!f.endsWith(".ts") && !f.endsWith(".tsx")) continue;
    const rel = path.relative(repoRoot, f);
    if (rel === "packages/core/src/spend-authority.ts") continue;

    const content = fs.readFileSync(f, "utf8");
    if (content.includes("grantProductionSpend(")) {
      const isAllowed = rel.includes("essay-film/run.ts") || (rel.includes(".test.") && !rel.includes(".live.test."));
      if (!isAllowed) {
        violations.push(rel);
      }
    }
  }
  return violations;
}

export function scanRuleE(files: readonly string[]): string[] {
  const violations: string[] = [];
  for (const f of files) {
    if (!f.endsWith(".ts") && !f.endsWith(".tsx")) continue;
    const rel = path.relative(repoRoot, f);
    if (
      rel === "packages/core/src/spend-authority.ts" ||
      rel === "packages/core/test/spend-authority.test.ts" ||
      rel === "packages/core/test/paid-endpoints.test.ts"
    ) {
      continue;
    }

    const content = fs.readFileSync(f, "utf8");
    if (content.includes("grantSketchSpend(")) {
      if (!rel.endsWith("sketch.ts") || rel.includes("unauthorized")) {
        violations.push(rel);
      }
    }
  }
  return violations;
}

export function scanRuleF(files: readonly string[]): string[] {
  const violations: string[] = [];
  for (const f of files) {
    if (!f.endsWith(".ts") && !f.endsWith(".tsx")) continue;
    const rel = path.relative(repoRoot, f);
    if (
      rel === "packages/core/src/spend-authority.ts" ||
      rel === "packages/core/test/spend-authority.test.ts" ||
      rel === "packages/core/test/paid-endpoints.test.ts"
    ) {
      continue;
    }

    const content = fs.readFileSync(f, "utf8");
    if (content.includes("grantTestSpend(")) {
      const isTestOrSetup = rel.includes(".test.") || rel.endsWith("setup.ts");
      if (!isTestOrSetup) {
        violations.push(rel);
      }
    }
  }
  return violations;
}

export function scanRuleG(files: readonly string[], paidHosts: readonly string[]): Array<{ file: string; host: string }> {
  const violations: Array<{ file: string; host: string }> = [];
  for (const f of files) {
    if (!f.endsWith(".sh") && !f.endsWith(".py")) continue;
    const rel = path.relative(repoRoot, f);
    const content = fs.readFileSync(f, "utf8");
    for (const host of paidHosts) {
      if (content.includes(host)) {
        violations.push({ file: rel, host });
      }
    }
  }
  return violations;
}

export function scanRuleH(files: readonly string[]): string[] {
  const violations: string[] = [];
  for (const f of files) {
    if (!f.endsWith(".ts") && !f.endsWith(".tsx")) continue;
    const rel = path.relative(repoRoot, f);
    if (rel === "packages/core/src/spend-authority.ts") continue;

    const content = fs.readFileSync(f, "utf8");
    if (content.includes("grantAnimaticScoreSpend(")) {
      const isAllowed = rel.includes("essay-film/run.ts") || (rel.includes(".test.") && !rel.includes(".live.test."));
      if (!isAllowed) {
        violations.push(rel);
      }
    }
  }
  return violations;
}

export function scanRuleI(files: readonly string[]): string[] {
  const violations: string[] = [];
  for (const f of files) {
    if (!f.endsWith(".ts") && !f.endsWith(".tsx")) continue;
    const rel = path.relative(repoRoot, f);
    if (rel === "packages/core/src/spend-authority.ts") continue;

    const content = fs.readFileSync(f, "utf8");
    if (content.includes("grantAnimaticNarrationSpend(")) {
      const isAllowed = rel.includes("essay-film/run.ts") || (rel.includes(".test.") && !rel.includes(".live.test."));
      if (!isAllowed) {
        violations.push(rel);
      }
    }
  }
  return violations;
}
export function scanRuleJ(files: readonly string[]): string[] {
  const violations: string[] = [];
  for (const f of files) {
    if (!f.endsWith(".ts") && !f.endsWith(".tsx")) continue;
    const rel = path.relative(repoRoot, f);
    if (
      rel === "packages/core/src/spend-authority.ts" ||
      rel === "packages/core/test/spend-authority.test.ts" ||
      rel === "packages/core/test/paid-endpoints.test.ts"
    ) {
      continue;
    }

    const source = ts.createSourceFile(f, fs.readFileSync(f, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let forged = false;
    const visit = (node: ts.Node): void => {
      if (ts.isObjectLiteralExpression(node)) {
        const properties = node.properties.filter(ts.isPropertyAssignment);
        const name = (p: ts.PropertyAssignment): string | undefined =>
          ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : undefined;
        const kind = properties.find((property) => name(property) === "kind");
        if (kind && ts.isStringLiteralLike(kind.initializer) &&
          ["production", "animatic-narration", "animatic-score"].includes(kind.initializer.text)) {
          const hasLock = properties.some((property) => name(property) === "lock");
          const hasSpread = node.properties.some(ts.isSpreadAssignment);
          const parent = node.parent;
          const assertion = ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent) || ts.isSatisfiesExpression(parent);
          const asserted = assertion && /\b(?:SpendGrant|any|unknown)\b/.test(parent.type.getText(source));
          const grantCall = ts.isCallExpression(parent) && ts.isIdentifier(parent.expression) &&
            ["withSpendGrant", "enterSpendGrant"].includes(parent.expression.text);
          if (hasLock || hasSpread || asserted || grantCall) forged = true;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (forged) violations.push(rel);
  }
  return violations;
}

export function scanRuleLiveTestSpend(files: readonly string[]): string[] {
  const violations: string[] = [];
  for (const f of files) {
    if (!f.endsWith(".ts") && !f.endsWith(".tsx")) continue;
    const rel = path.relative(repoRoot, f);
    if (
      rel === "packages/core/src/spend-authority.ts" ||
      rel === "packages/core/test/spend-authority.test.ts" ||
      rel === "packages/core/test/paid-endpoints.test.ts"
    ) {
      continue;
    }

    const content = fs.readFileSync(f, "utf8");
    if (content.includes("grantLiveTestSpend(")) {
      const isLiveTest = rel.endsWith(".live.test.ts");
      if (!isLiveTest) {
        violations.push(rel);
      }
    }
  }
  return violations;
}


describe("Paid Endpoints and Static Spend Authority Scan", () => {
  const allRepoFiles = [
    ...walkFiles(path.join(repoRoot, "packages")),
    ...walkFiles(path.join(repoRoot, "scripts")),
    ...(fs.existsSync(path.join(repoRoot, "autoresearch.sh")) ? [path.join(repoRoot, "autoresearch.sh")] : []),
  ];
  const providerSrcFiles = walkFiles(path.join(repoRoot, "packages/providers/src"));
  const paidHosts = [...new Set(PAID_ENDPOINTS.map((e) => e.host))];
  const allowedHosts = new Set([...PAID_ENDPOINTS.map((e) => e.host), ...FREE_HOSTS]);

  const request: GenerationRequest = {
    shot: {} as GenerationRequest["shot"], prompt: "test", negativePrompt: null,
    referenceImages: [], frames: 120, fps: 24, width: 1280, height: 720, seed: null, settings: {},
  };
  describe("Outside a grant", () => {
    it("a KIE call made from the repo root refuses and names kie.video and ADR 0008", async () => {
      const origCwd = process.cwd();
      process.chdir(repoRoot);
      try {
        enterSpendGrant(undefined);
        expect(currentSpendGrant()).toBeUndefined();
        const kie = new KieVideoGenerator({ apiKey: "test_key" });
        let caught: unknown = null;
        try {
          await kie.submit("kling/v2-text-to-video", request, "idem-1");
        } catch (err) {
          caught = err;
        }

        expect(caught).toBeInstanceOf(IntentRequired);
        const err = caught as IntentRequired;
        expect(err.endpointId).toBe("kie.video");
        expect(err.message).toContain("kie.video");
        expect(err.message).toContain("0008");
      } finally {
        process.chdir(origCwd);
      }
    });

    it("a KIE call made from packages/cli refuses and names kie.video and ADR 0008", async () => {
      const origCwd = process.cwd();
      process.chdir(path.join(repoRoot, "packages/cli"));
      try {
        enterSpendGrant(undefined);
        expect(currentSpendGrant()).toBeUndefined();
        const kie = new KieVideoGenerator({ apiKey: "test_key" });
        let caught: unknown = null;
        try {
          await kie.submit("kling/v2-text-to-video", request, "idem-2");
        } catch (err) {
          caught = err;
        }

        expect(caught).toBeInstanceOf(IntentRequired);
        const err = caught as IntentRequired;
        expect(err.endpointId).toBe("kie.video");
        expect(err.message).toContain("kie.video");
        expect(err.message).toContain("0008");
      } finally {
        process.chdir(origCwd);
      }
    });
  });

  describe("Public model-list rows", () => {
    function recorder(): { seen: string[]; answer: (input: RequestInfo | URL | string) => Promise<Response> } {
      const seen: string[] = [];
      const answer = async (input: RequestInfo | URL | string): Promise<Response> => {
        seen.push(String(input));
        return new Response("{}");
      };
      return { seen, answer };
    }

    it("the Atlas and Oxen model-list rows are analysis rows on their own host and path", () => {
      expect(PAID_ENDPOINTS.find((e) => e.id === "atlas.models")).toEqual({ id: "atlas.models", host: "api.atlascloud.ai", pathPrefix: "/api/v1/models", class: "analysis" });
      expect(PAID_ENDPOINTS.find((e) => e.id === "oxen.models")).toEqual({ id: "oxen.models", host: "hub.oxen.ai", pathPrefix: "/api/ai/models", class: "analysis" });
    });

    it("atlas.models passes the public list and refuses a generation path and a static host under the same id", async () => {
      const { seen, answer } = recorder();
      await withSpendGrant(grantAnalysisSpend(), async () => {
        await paidFetch("atlas.models", "https://api.atlascloud.ai/api/v1/models", { method: "GET", redirect: "error" }, answer);
        await expect(paidFetch("atlas.models", "https://api.atlascloud.ai/api/v1/model/generateVideo", { method: "POST", body: "{}" }, answer)).rejects.toBeInstanceOf(SpendRefused);
        await expect(paidFetch("atlas.models", "https://static.atlascloud.ai/api/v1/models", { method: "GET" }, answer)).rejects.toBeInstanceOf(SpendRefused);
      });
      expect(seen).toEqual(["https://api.atlascloud.ai/api/v1/models"]);
    });

    it("the generation rows keep their paths and classes, and an analysis grant refuses them", async () => {
      expect(PAID_ENDPOINTS.filter((e) => e.id.startsWith("atlas.") && e.id !== "atlas.models").map((e) => [e.id, e.pathPrefix, e.class])).toEqual([
        ["atlas.image", "/api/v1/model", "generation"],
        ["atlas.audio", "/api/v1/model", "generation"],
        ["atlas.video", "/api/v1/model", "generation"],
        ["atlas.3d", "/api/v1/model", "generation"],
        ["atlas.upload", "/api/v1/model/uploadMedia", "generation"],
        ["atlas.balance", "/public/v1/balance", "generation"],
      ]);
      const { seen, answer } = recorder();
      await withSpendGrant(grantAnalysisSpend(), async () => {
        await expect(paidFetch("atlas.video", "https://api.atlascloud.ai/api/v1/model/generateVideo", { method: "POST", body: "{}" }, answer)).rejects.toBeInstanceOf(SpendRefused);
      });
      expect(seen).toEqual([]);
    });

    it("oxen.models passes the public list, refuses the Oxen queue under its id, and the queue rows refuse analysis", async () => {
      const { seen, answer } = recorder();
      await withSpendGrant(grantAnalysisSpend(), async () => {
        await paidFetch("oxen.models", "https://hub.oxen.ai/api/ai/models", { method: "GET", redirect: "error" }, answer);
        await expect(paidFetch("oxen.models", "https://hub.oxen.ai/api/ai/queue/enqueue", { method: "POST", body: "{}" }, answer)).rejects.toBeInstanceOf(SpendRefused);
        await expect(paidFetch("oxen.video", "https://hub.oxen.ai/api/ai/queue/enqueue", { method: "POST", body: "{}" }, answer)).rejects.toBeInstanceOf(SpendRefused);
      });
      expect(seen).toEqual(["https://hub.oxen.ai/api/ai/models"]);
    });
  });

  describe("Scan Rules (a)-(i)", () => {
    it("Rule (a): A paid host can appear in non-test source or a *.live.test.ts only in files that use paidFetch", () => {
      const violations = scanRuleA(allRepoFiles, paidHosts);
      expect(violations).toEqual([]);
    });

    it("Rule (b): No bare fetch to a paid host", () => {
      const violations = scanRuleB(allRepoFiles, paidHosts);
      expect(violations).toEqual([]);
    });

    it("Rule (c): Every https:// host in providers/src is either in PAID_ENDPOINTS or on the free list", () => {
      const violations = scanRuleC(providerSrcFiles, allowedHosts);
      expect(violations).toEqual([]);
    });

    it("Rule (d): grantProductionSpend( appears only in essay-film/run.ts and in non-live tests", () => {
      const violations = scanRuleD(allRepoFiles);
      expect(violations).toEqual([]);
    });

    it("Rule (e): grantSketchSpend( appears only in sketch.ts", () => {
      const violations = scanRuleE(allRepoFiles);
      expect(violations).toEqual([]);
    });

    it("Rule (f): grantTestSpend( appears only in tests and setup", () => {
      const violations = scanRuleF(allRepoFiles);
      expect(violations).toEqual([]);
    });

    it("Rule (g): .sh and .py files contain no paid host", () => {
      const violations = scanRuleG(allRepoFiles, paidHosts);
      expect(violations).toEqual([]);
    });

    it("Rule (h): grantAnimaticScoreSpend( appears only in essay-film/run.ts and in non-live tests", () => {
      const violations = scanRuleH(allRepoFiles);
      expect(violations).toEqual([]);
    });

    it("Rule (i): grantAnimaticNarrationSpend( appears only in essay-film/run.ts and in non-live tests", () => {
      const violations = scanRuleI(allRepoFiles);
      expect(violations).toEqual([]);
    });

    it("Rule (j): spend grant object literals appear only in spend-authority.ts and its tests", () => {
      const violations = scanRuleJ(allRepoFiles);
      expect(violations).toEqual([]);
    });

    it("grantLiveTestSpend appears only in *.live.test.ts files", () => {
      const violations = scanRuleLiveTestSpend(allRepoFiles);
      expect(violations).toEqual([]);
    });
  });

  describe("Planted Violations: proving each scan rule discriminates", () => {
    it("Rule (a) discriminates when a non-test file mentions a paid host without paidFetch", () => {
      const mockDir = path.join(repoRoot, "packages/core/test/fixtures/planted-a");
      fs.mkdirSync(mockDir, { recursive: true });
      const mockFile = path.join(mockDir, "mock-source.ts");
      try {
        fs.writeFileSync(mockFile, "const url = 'https://api.kie.ai/jobs';\n", "utf8");
        const violations = scanRuleA([mockFile], ["api.kie.ai"]);
        expect(violations.length).toBeGreaterThan(0);
        expect(violations[0]?.host).toBe("api.kie.ai");
      } finally {
        fs.rmSync(mockDir, { recursive: true, force: true });
      }
    });

    it("Rule (a) permits host equality checks but still rejects a direct call in the same file", () => {
      const dir = path.join(repoRoot, "packages/core/test/fixtures/planted-a-host-policy");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, "policy.ts");
      try {
        fs.writeFileSync(file, `const ok = url.host === "api.kie.ai";\n`);
        expect(scanRuleA([file], ["api.kie.ai"])).toEqual([]);
        fs.writeFileSync(file, `const ok = url.host === "api.kie.ai";\nfetch("https://api.kie.ai/jobs");\n`);
        expect(scanRuleA([file], ["api.kie.ai"])).toHaveLength(1);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
    it("Rule (a) permits transport URL validation comparisons but rejects raw URL assignments in the same file", () => {
      const dir = path.join(repoRoot, "packages/core/test/fixtures/planted-a-transport-check");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, "validation.ts");
      try {
        fs.writeFileSync(file, `const valid = transport.url !== "https://api.openai.com/v1/responses";\n`);
        expect(scanRuleA([file], ["api.openai.com"])).toEqual([]);
        fs.writeFileSync(file, `const valid = transport.url !== "https://api.openai.com/v1/responses";\nconst endpoint = "https://api.openai.com/v1/chat/completions";\n`);
        expect(scanRuleA([file], ["api.openai.com"])).toHaveLength(1);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("Rule (a) permits files using openAIResponsesInputCount to reference the Responses API without paidFetch", () => {
      const dir = path.join(repoRoot, "packages/core/test/fixtures/planted-a-count-guard");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, "count.ts");
      try {
        fs.writeFileSync(file, `import { openAIResponsesInputCount } from "@backlot/core";\nconst target = "https://api.openai.com/v1/responses";\n`);
        expect(scanRuleA([file], ["api.openai.com"])).toEqual([]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("Rule (a) permits the Gemini Files helper but still catches a direct fetch in the same provider", () => {
      const rel = "packages/providers/src/gemini-files.ts";
      const safe = `import { geminiFilesRequest } from \"../../core/src/spend-authority.ts\";\nconst host = \"https://generativelanguage.googleapis.com\";\ngeminiFilesRequest(operation, key, authorize);\n`;
      expect(ruleAViolationsIn(rel, safe, ["generativelanguage.googleapis.com"])).toEqual([]);
      expect(ruleAViolationsIn(rel, `${safe}fetch(\"https://generativelanguage.googleapis.com/v1beta/models/x:generateContent\");\n`, ["generativelanguage.googleapis.com"])).toHaveLength(1);
      expect(ruleAViolationsIn("packages/providers/src/planted-gemini.ts", safe, ["generativelanguage.googleapis.com"])).toHaveLength(1);
    });

    it("Rule (a) exempts a wire fake under wire-fakes only while it makes no network call", () => {
      const rel = "packages/providers/test/wire-fakes/planted-fake.ts";
      const answers = `export const HOST = "https://api.kie.ai";\nconst fake = { get fetch() { return serve; } };\nexport function serve(): Response { return new Response("{}"); }\nexport function install(): void { globalThis.fetch = serve as typeof fetch; }\n`;
      expect(ruleAViolationsIn(rel, answers, ["api.kie.ai"])).toEqual([]);
      expect(ruleAViolationsIn(rel, `${answers}export async function call() { return fetch("https://api.kie.ai/jobs"); }\n`, ["api.kie.ai"])).toHaveLength(1);
      for (const networked of [
        `import net from "node:net";\n`,
        `const tls = require("node:https");\n`,
        `const link = new WebSocket("wss://api.kie.ai/socket");\n`,
        `const xhr = new XMLHttpRequest();\n`,
        `Bun.connect({ hostname: "api.kie.ai", port: 443 });\n`,
      ]) {
        expect(ruleAViolationsIn(rel, `${answers}${networked}`, ["api.kie.ai"])).toHaveLength(1);
      }
    });

    it("Rule (a) flags the same wire-fake content under any other test/ path", () => {
      const answers = `export const HOST = "https://api.kie.ai";\nexport function serve(): Response { return new Response("{}"); }\n`;
      expect(ruleAViolationsIn("packages/providers/test/wire-fakes/planted-fake.ts", answers, ["api.kie.ai"])).toEqual([]);
      const dir = path.join(repoRoot, "packages/providers/test/planted-other-fake");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, "fake.ts");
      try {
        fs.writeFileSync(file, answers, "utf8");
        expect(scanRuleA([file], ["api.kie.ai"])).toHaveLength(1);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("Rule (a) exempts the generated catalog data module by exact path, and only while it makes no call", () => {
      const hosts = ["api.atlascloud.ai", "hub.oxen.ai"];
      const data = `// Generated by scripts/provider-catalog/generate.ts. Do not edit.\nexport const PROVIDER_CATALOG_REVISION = "sha256:abc";\nexport const PROVIDER_CATALOG_FILES: Readonly<Record<string, unknown>> = {\n  "contracts/provider-catalog/catalog/atlasCloud.json": { "source": "https://api.atlascloud.ai/api/v1/models" },\n};\n`;
      expect(ruleAViolationsIn(CATALOG_DATA_MODULE, data, hosts)).toEqual([]);
      expect(ruleAViolationsIn(CATALOG_DATA_MODULE, `${data}await fetch("https://api.atlascloud.ai/api/v1/models");\n`, hosts)).toHaveLength(1);
      expect(ruleAViolationsIn(CATALOG_DATA_MODULE, `${data}export const frozen = Object.freeze({});\n`, hosts)).toHaveLength(1);
      expect(ruleAViolationsIn(CATALOG_DATA_MODULE, `${data}export const when = new Date();\n`, hosts)).toHaveLength(1);
      expect(ruleAViolationsIn("packages/pipeline/src/hosted/provider-catalog-data-copy.ts", data, hosts)).toHaveLength(1);
      expect(ruleAViolationsIn("packages/pipeline/src/hosted/nested/provider-catalog-data.ts", data, hosts)).toHaveLength(1);
    });

    it("Rule (a) and Rule (c) exempt the generated text-model-source data module by exact path, and only while it makes no call", () => {
      const hosts = ["api.openai.com", "generativelanguage.googleapis.com"];
      const allowed = new Set<string>([...hosts, "ai.google.dev"]);
      const data = `// Generated by scripts/provider-catalog/capture-text.ts. Do not edit.\nexport const TEXT_MODEL_SOURCES = {\n  "https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash": { text: "https://api.openai.com/v1/responses https://aistudio.google.com" },\n};\n`;
      expect(ruleAViolationsIn(TEXT_MODEL_SOURCE_MODULE, data, hosts)).toEqual([]);
      expect(ruleCViolationsIn(TEXT_MODEL_SOURCE_MODULE, data, allowed)).toEqual([]);
      expect(ruleAViolationsIn(TEXT_MODEL_SOURCE_MODULE, `${data}await fetch("https://api.openai.com/v1/responses");\n`, hosts)).toHaveLength(1);
      expect(ruleCViolationsIn(TEXT_MODEL_SOURCE_MODULE, `${data}await fetch("https://aistudio.google.com");\n`, allowed)).toHaveLength(2);
      expect(ruleAViolationsIn(TEXT_MODEL_SOURCE_MODULE, `${data}export const frozen = Object.freeze({});\n`, hosts)).toHaveLength(1);
      expect(ruleCViolationsIn(TEXT_MODEL_SOURCE_MODULE, `${data}export const when = new Date();\n`, allowed)).toHaveLength(1);
      expect(ruleAViolationsIn("packages/providers/src/text-model-source-copy.ts", data, hosts)).toHaveLength(1);
      expect(ruleCViolationsIn("packages/providers/src/text-model-source-copy.ts", data, allowed)).toHaveLength(1);
    });

    it("Rule (b) discriminates when bare fetch to a paid host is present", () => {
      const mockDir = path.join(repoRoot, "packages/core/test/fixtures/planted-b");
      fs.mkdirSync(mockDir, { recursive: true });
      const mockFile = path.join(mockDir, "mock-bare.ts");
      try {
        fs.writeFileSync(mockFile, "fetch('https://api.kie.ai/jobs');\n", "utf8");
        const violations = scanRuleB([mockFile], ["api.kie.ai"]);
        expect(violations.length).toBeGreaterThan(0);
      } finally {
        fs.rmSync(mockDir, { recursive: true, force: true });
      }
    });

    it("Rule (b) rejects a direct paid call even when a guarded call is also present", () => {
      const dir = path.join(repoRoot, "packages/core/test/fixtures/planted-b-mixed");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, "mixed.ts");
      try {
        fs.writeFileSync(file, `paidFetch("kie.video", url);\nthis.fetchFn("https://api.kie.ai/jobs");\n`);
        expect(scanRuleB([file], ["api.kie.ai"])).toHaveLength(1);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
    it("Rule (b) rejects bare fetch to the free count endpoint when called outside spend-authority.ts", () => {
      const dir = path.join(repoRoot, "packages/core/test/fixtures/planted-b-free-outside");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, "outside-fetch.ts");
      try {
        fs.writeFileSync(file, `fetch("https://api.openai.com/v1/responses/input_tokens");\n`);
        expect(scanRuleB([file], ["api.openai.com"])).toHaveLength(1);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("Rule (b) rejects an unauthorized call to a paid endpoint even if placed inside spend-authority.ts", () => {
      const mockDir = path.join(repoRoot, "packages/core/src");
      const realFile = path.join(mockDir, "spend-authority.ts");
      const content = fs.readFileSync(realFile, "utf8");
      const testDir = path.join(repoRoot, "packages/core/test/fixtures/planted-b-spend-authority-tamper");
      fs.mkdirSync(testDir, { recursive: true });
      const plantedFile = path.join(testDir, "spend-authority.ts");
      try {
        // The authorized free count endpoint passes in spend-authority.ts
        fs.writeFileSync(plantedFile, content, "utf8");
        expect(scanRuleB([plantedFile], ["api.openai.com"])).toEqual([]);
        // But an unauthorized paid endpoint call in spend-authority.ts is caught
        fs.writeFileSync(plantedFile, `${content}\nfetchImpl("https://api.openai.com/v1/chat/completions");\n`);
        const violations = scanRuleB([plantedFile], ["api.openai.com"]);
        expect(violations).toHaveLength(1);
      } finally {
        fs.rmSync(testDir, { recursive: true, force: true });
      }
    });

    it("Rule (c) discriminates when an unregistered https host is present in providers/src", () => {
      const mockDir = path.join(repoRoot, "packages/core/test/fixtures/planted-c");
      fs.mkdirSync(mockDir, { recursive: true });
      const mockFile = path.join(mockDir, "mock-provider.ts");
      try {
        fs.writeFileSync(mockFile, "const url = 'https://unregistered-vendor.ai/v1';\n", "utf8");
        const violations = scanRuleC([mockFile], allowedHosts);
        expect(violations.length).toBeGreaterThan(0);
        expect(violations[0]?.host).toBe("unregistered-vendor.ai");
      } finally {
        fs.rmSync(mockDir, { recursive: true, force: true });
      }
    });
    it("Rule (c) permits verified documentation hosts on FREE_HOSTS", () => {
      const dir = path.join(repoRoot, "packages/core/test/fixtures/planted-c-doc-host");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, "doc-ref.ts");
      try {
        fs.writeFileSync(file, `// Sourced from https://developers.openai.com/api/docs/models/gpt-5.6-terra.md\n`);
        expect(scanRuleC([file], allowedHosts)).toEqual([]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("Rule (d) discriminates when grantProductionSpend appears in an unauthorized non-test file", () => {
      const mockDir = path.join(repoRoot, "packages/core/test/fixtures/planted-d");
      fs.mkdirSync(mockDir, { recursive: true });
      const mockFile = path.join(mockDir, "unauthorized-worker.ts");
      try {
        fs.writeFileSync(mockFile, "grantProductionSpend(lock);\n", "utf8");
        const violations = scanRuleD([mockFile]);
        expect(violations.length).toBeGreaterThan(0);
      } finally {
        fs.rmSync(mockDir, { recursive: true, force: true });
      }
    });

    it("Rule (e) discriminates when grantSketchSpend appears in an unauthorized file", () => {
      const mockDir = path.join(repoRoot, "packages/core/test/fixtures/planted-e");
      fs.mkdirSync(mockDir, { recursive: true });
      const mockFile = path.join(mockDir, "unauthorized-code.ts");
      try {
        fs.writeFileSync(mockFile, "grantSketchSpend();\n", "utf8");
        const violations = scanRuleE([mockFile]);
        expect(violations.length).toBeGreaterThan(0);
      } finally {
        fs.rmSync(mockDir, { recursive: true, force: true });
      }
    });

    it("Rule (f) discriminates when grantTestSpend appears in production code", () => {
      const mockDir = path.join(repoRoot, "packages/core/test/fixtures/planted-f");
      fs.mkdirSync(mockDir, { recursive: true });
      const mockFile = path.join(mockDir, "production-code.ts");
      try {
        fs.writeFileSync(mockFile, "grantTestSpend();\n", "utf8");
        const violations = scanRuleF([mockFile]);
        expect(violations.length).toBeGreaterThan(0);
      } finally {
        fs.rmSync(mockDir, { recursive: true, force: true });
      }
    });

    it("Rule (g) discriminates when a paid host appears in a .sh or .py file", () => {
      const mockDir = path.join(repoRoot, "packages/core/test/fixtures/planted-g");
      fs.mkdirSync(mockDir, { recursive: true });
      const mockFile = path.join(mockDir, "script.sh");
      try {
        fs.writeFileSync(mockFile, "curl https://api.kie.ai/v1/jobs\n", "utf8");
        const violations = scanRuleG([mockFile], ["api.kie.ai"]);
        expect(violations.length).toBeGreaterThan(0);
      } finally {
        fs.rmSync(mockDir, { recursive: true, force: true });
      }
    });

    it("Rule (h) discriminates when grantAnimaticScoreSpend appears in an unauthorized non-test file", () => {
      const mockDir = path.join(repoRoot, "packages/core/test/fixtures/planted-h");
      fs.mkdirSync(mockDir, { recursive: true });
      const mockFile = path.join(mockDir, "unauthorized-worker.ts");
      try {
        fs.writeFileSync(mockFile, "grantAnimaticScoreSpend(lock, 100);\n", "utf8");
        const violations = scanRuleH([mockFile]);
        expect(violations.length).toBeGreaterThan(0);
      } finally {
        fs.rmSync(mockDir, { recursive: true, force: true });
      }
    });

    it("Rule (i) discriminates when grantAnimaticNarrationSpend appears in an unauthorized non-test file", () => {
      const mockDir = path.join(repoRoot, "packages/core/test/fixtures/planted-i");
      fs.mkdirSync(mockDir, { recursive: true });
      const mockFile = path.join(mockDir, "unauthorized-worker.ts");
      try {
        fs.writeFileSync(mockFile, "grantAnimaticNarrationSpend(lock, 100);\n", "utf8");
        const violations = scanRuleI([mockFile]);
        expect(violations.length).toBeGreaterThan(0);
      } finally {
        fs.rmSync(mockDir, { recursive: true, force: true });
      }
    });
    it("Rule (j) discriminates when an unauthorized spend grant object literal appears", () => {
      const mockDir = path.join(repoRoot, "packages/core/test/fixtures/planted-j");
      fs.mkdirSync(mockDir, { recursive: true });
      const mockFile = path.join(mockDir, "bypassed-grant.ts");
      try {
        fs.writeFileSync(mockFile, "const grant = { kind: 'animatic-narration', lock: fakeLock, capCents: 10 };\n", "utf8");
        const violations = scanRuleJ([mockFile]);
        expect(violations.length).toBeGreaterThan(0);
      } finally {
        fs.rmSync(mockDir, { recursive: true, force: true });
      }
    });

    it("Rule (j) rejects forged production grants while allowing production domain records", () => {
      const dir = path.join(repoRoot, "packages/core/test/fixtures/planted-j-production");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, "production.ts");
      try {
        fs.writeFileSync(file, `const scope = { kind: "production", accountId, productionId };\n`);
        expect(scanRuleJ([file])).toEqual([]);
        fs.writeFileSync(file, `const forged = { kind: "production", lock: fakeLock };\n`);
        expect(scanRuleJ([file])).toHaveLength(1);
        fs.writeFileSync(file, `const forged = { ...base, kind: "production" };\n`);
        expect(scanRuleJ([file])).toHaveLength(1);
        fs.writeFileSync(file, `enterSpendGrant({ kind: "production" });\n`);
        expect(scanRuleJ([file])).toHaveLength(1);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("scanRuleLiveTestSpend discriminates when grantLiveTestSpend appears in a non-live-test file", () => {
      const mockDir = path.join(repoRoot, "packages/core/test/fixtures/planted-live-spend");
      fs.mkdirSync(mockDir, { recursive: true });
      const mockFile = path.join(mockDir, "regular.test.ts");
      try {
        fs.writeFileSync(mockFile, "grantLiveTestSpend('animatic-score', 20);\n", "utf8");
        const violations = scanRuleLiveTestSpend([mockFile]);
        expect(violations.length).toBeGreaterThan(0);
      } finally {
        fs.rmSync(mockDir, { recursive: true, force: true });
      }
    });

    it("Scan: reverting any single paidFetch swap turns the scan red", () => {
      const simulatedRevertedContent = `
        export class KieClient {
          async run() {
            return fetch("https://api.kie.ai/api/v1/jobs/createTask");
          }
        }
      `;
      const mockDir = path.join(repoRoot, "packages/core/test/fixtures/planted-revert");
      fs.mkdirSync(mockDir, { recursive: true });
      const mockFile = path.join(mockDir, "reverted-kie.ts");
      try {
        fs.writeFileSync(mockFile, simulatedRevertedContent, "utf8");
        const violationsA = scanRuleA([mockFile], paidHosts);
        const violationsB = scanRuleB([mockFile], paidHosts);
        expect(violationsA.length + violationsB.length).toBeGreaterThan(0);
      } finally {
        fs.rmSync(mockDir, { recursive: true, force: true });
      }
    });
  });
});
