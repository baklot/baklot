import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function violations(name: string, source: string): string[] {
  const errors: string[] = [];
  const workflow = object(Bun.YAML.parse(source));
  const events = workflow.on;
  const triggers = typeof events === "string" ? [events] : Array.isArray(events) ? events : Object.keys(object(events));
  if (triggers.some((event: unknown) => event === "pull_request_target" || event === "workflow_run")) errors.push("forbidden trigger");
  if (name === "ci.yml") {
    if (triggers.some((event: unknown) => typeof event !== "string" || !["pull_request", "workflow_call", "schedule"].includes(event))) errors.push("unexpected CI trigger");
    const permissions = object(workflow.permissions);
    if (permissions.contents !== "read" || Object.keys(permissions).length !== 1) errors.push("CI top-level permissions");
  }
  if (name === "release.yml") {
    if (triggers.length !== 1 || triggers[0] !== "push") errors.push("unexpected release trigger");
    const tags = object(object(events).push).tags;
    if (!Array.isArray(tags) || tags.length !== 1 || tags[0] !== "v*.*.*") errors.push("unexpected release tags");
    if (Object.keys(object(workflow.permissions)).length !== 0) errors.push("release top-level permissions");
    const jobs = object(workflow.jobs);
    for (const [job, expected] of Object.entries({
      gate: { contents: "read", actions: "read", checks: "read" },
      images: { contents: "read", packages: "write", "id-token": "write", attestations: "write" },
    })) {
      const actual = object(object(jobs[job]).permissions);
      if (JSON.stringify(Object.entries(actual).sort()) !== JSON.stringify(Object.entries(expected).sort())) errors.push(`release ${job} permissions`);
    }
  }
  const check = (value: unknown, job?: string): void => {
    if (typeof value === "string") {
      if (/\$\{\{\s*secrets\./i.test(value)) errors.push("secret reference");
      return;
    }
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) { for (const item of value) check(item, job); return; }
    const record = object(value);
    if (typeof record.uses === "string" && !record.uses.startsWith("./") && !/^[^@\s]+@[0-9a-f]{40}$/.test(record.uses)) errors.push("unpinned uses");
    if (record.permissions) {
      const permissions = record.permissions;
      if ((typeof permissions === "string" && (permissions === "write-all" || permissions === "write")) ||
          Object.entries(object(permissions)).some(([key, level]) => level === "write" &&
            !(name === "ci.yml" && job && key === "id-token") &&
            !(name === "pages.yml" && job === "deploy" && (key === "pages" || key === "id-token")) &&
            !(name === "release.yml" && job === "images" && ["packages", "id-token", "attestations"].includes(key)))) errors.push("write permission");
    }
    for (const child of Object.values(record)) check(child, job);
  };
  const { jobs, ...top } = workflow;
  check(top);
  for (const [jobName, job] of Object.entries(object(jobs))) check(job, jobName);
  return errors;
}

describe("workflow policy", () => {
  const dir = join(import.meta.dir, "../../.github/workflows");
  for (const name of readdirSync(dir).filter((file) => /\.ya?ml$/.test(file))) {
    test(name, () => expect(violations(name, readFileSync(join(dir, name), "utf8"))).toEqual([]));
  }
  const valid = `on: [pull_request, workflow_call, schedule]\npermissions:\n  contents: read\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@0123456789012345678901234567890123456789\n`;
  test("rejects an unpinned action", () => expect(violations("ci.yml", valid.replace(/0123456789012345678901234567890123456789/, "v4"))).toContain("unpinned uses"));
  test("rejects pull_request_target", () => expect(violations("ci.yml", valid.replace("pull_request,", "pull_request_target,"))).toContain("forbidden trigger"));
  test("rejects a write permission", () => expect(violations("ci.yml", valid.replace("contents: read", "contents: write"))).toContain("write permission"));
  const release = `on:\n  push:\n    tags: [v*.*.*]\npermissions: {}\njobs:\n  gate:\n    permissions: {contents: read, actions: read, checks: read}\n  images:\n    permissions: {contents: read, packages: write, id-token: write, attestations: write}\n`;
  test("rejects release dispatch", () => expect(violations("release.yml", release.replace("  push:", "  workflow_dispatch:\n  push:"))).toContain("unexpected release trigger"));
  test("rejects release write access outside image job", () => expect(violations("release.yml", release.replace("checks: read", "checks: write"))).toContain("write permission"));
  const pages = `on:\n  push:\n    branches: [main]\npermissions:\n  contents: read\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    permissions:\n      pages: write\n      id-token: write\n    steps:\n      - uses: actions/deploy-pages@0123456789012345678901234567890123456789\n`;
  test("allows the Pages deploy job to write Pages", () => expect(violations("pages.yml", pages)).toEqual([]));
  test("rejects Pages write outside the deploy job", () => expect(violations("pages.yml", pages.replace("  deploy:", "  build:"))).toContain("write permission"));
  test("rejects contents write in the Pages deploy job", () => expect(violations("pages.yml", pages.replace("pages: write", "contents: write"))).toContain("write permission"));
});

describe("pack-dependent images", () => {
  const root = join(import.meta.dir, "../..");
  for (const file of ["apps/studio/Dockerfile", "packages/bridge/inspection-worker.Dockerfile", "packages/bridge/render-worker.Dockerfile", "packages/bridge/assembly-worker.Dockerfile"]) {
    test(`${file} links and checks the selected pack`, () => {
      const source = readFileSync(join(root, file), "utf8");
      expect(source).toMatch(/^ARG PACK_DIR=packs\/starter$/m);
      expect(source).toMatch(/^COPY \$\{PACK_DIR\} \.\/\$\{PACK_DIR\}$/m);
      expect(source).toContain('bun scripts/pack/link.ts "$PACK_DIR"');
      expect(source).toContain('bun "$PACK_DIR/release.ts" --check');
      expect(source).not.toMatch(/^COPY packs\/starter /m);
    });
  }
});

describe("release gate", () => {
  for (const [scenario, succeeds] of [["success", true], ["empty", false], ["fetch", false], ["failed", false], ["off-main", false]] as const) {
    test(scenario, () => {
      const dir = mkdtempSync(join(tmpdir(), "baklot-release-gate-"));
      try {
        const git = join(dir, "git");
        const gh = join(dir, "gh");
        writeFileSync(git, '#!/bin/bash\nif [ "$1" = rev-parse ]; then echo abc; elif [ "$SCENARIO" = off-main ]; then exit 1; fi\n');
        writeFileSync(gh, `#!/bin/bash
if [ "$SCENARIO" = fetch ]; then exit 1; fi
if [[ "$*" = *workflow* ]]; then
  printf '%s\\n' '{"workflow_runs":[{"head_sha":"abc","created_at":"2026-01-01","id":1,"check_suite_id":12,"status":"completed","conclusion":"success"}]}'
elif [ "$SCENARIO" = empty ]; then
  printf '%s\\n' '[{"check_runs":[]}]'
elif [ "$SCENARIO" = failed ]; then
  printf '%s\\n' '[{"check_runs":[{"check_suite":{"id":12},"name":"verify","status":"completed","conclusion":"failure"}]}]'
else
  printf '%s\\n' '[{"check_runs":[{"check_suite":{"id":12},"name":"verify","status":"completed","conclusion":"success"}]}]'
fi
`);
        chmodSync(git, 0o755);
        chmodSync(gh, 0o755);
        const result = spawnSync("bash", [join(import.meta.dir, "release-gate.sh")], {
          env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, SCENARIO: scenario, GITHUB_REPOSITORY: "baklot/baklot" },
          encoding: "utf8",
        });
        expect(result.status === 0).toBe(succeeds);
        if (succeeds) expect(result.stdout).toContain("CI gate passed");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
