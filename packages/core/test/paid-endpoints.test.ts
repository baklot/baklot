import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  currentSpendGrant,
  enterSpendGrant,
  FREE_HOSTS,
  IntentRequired,
  PAID_ENDPOINTS,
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

export function scanRuleA(files: readonly string[], paidHosts: readonly string[]): Array<{ file: string; host: string }> {
  const violations: Array<{ file: string; host: string }> = [];
  for (const f of files) {
    const isTest = f.endsWith(".test.ts") || f.endsWith(".test.tsx");
    const isLiveTest = f.endsWith(".live.test.ts");
    if (isTest && !isLiveTest) continue;

    const content = fs.readFileSync(f, "utf8");
    for (const host of paidHosts) {
      if (content.includes(host)) {
        if (!content.includes("paidFetch")) {
          violations.push({ file: path.relative(repoRoot, f), host });
        }
      }
    }
  }
  return violations;
}

export function scanRuleB(files: readonly string[], paidHosts: readonly string[]): Array<{ file: string; host: string }> {
  const violations: Array<{ file: string; host: string }> = [];
  for (const f of files) {
    const isTest = f.endsWith(".test.ts") || f.endsWith(".test.tsx");
    const isLiveTest = f.endsWith(".live.test.ts");
    if (isTest && !isLiveTest) continue;

    const content = fs.readFileSync(f, "utf8");
    for (const host of paidHosts) {
      const escaped = host.replace(/\./g, "\\.");
      const bareFetchRegex = new RegExp(`\\bfetch\\s*\\([^)]*${escaped}`, "g");
      if (bareFetchRegex.test(content)) {
        violations.push({ file: path.relative(repoRoot, f), host });
      }
    }
  }
  return violations;
}

export function scanRuleC(files: readonly string[], allowedHosts: ReadonlySet<string>): Array<{ file: string; host: string }> {
  const violations: Array<{ file: string; host: string }> = [];
  for (const f of files) {
    const content = fs.readFileSync(f, "utf8");
    const matches = content.matchAll(/https:\/\/([a-zA-Z0-9.-]+)/g);
    for (const m of matches) {
      const host = m[1];
      if (host && !allowedHosts.has(host)) {
        violations.push({ file: path.relative(repoRoot, f), host });
      }
    }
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

    const content = fs.readFileSync(f, "utf8");

    const grantKindRegex = /kind:\s*["'](production|animatic-narration)["']/g;
    if (grantKindRegex.test(content)) {
      violations.push(rel);
      continue;
    }

    const scoreGrantRegex = /kind:\s*["']animatic-score["']/g;
    let match: RegExpExecArray | null;
    while ((match = scoreGrantRegex.exec(content)) !== null) {
      const startIdx = Math.max(0, match.index - 200);
      const endIdx = Math.min(content.length, match.index + 200);
      const snippet = content.slice(startIdx, endIdx);
      if (!snippet.includes("schemaVersion")) {
        violations.push(rel);
        break;
      }
    }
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
          await kie.submit("kling/v2-text-to-video", { prompt: "test", settings: {} } as unknown as GenerationRequest, "idem-1");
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
          await kie.submit("kling/v2-text-to-video", { prompt: "test", settings: {} } as unknown as GenerationRequest, "idem-2");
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
