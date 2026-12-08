import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  if (triggers.some((event: unknown) => event === "pull_request_target" || (event === "workflow_run" && name !== "release.yml"))) errors.push("forbidden trigger");
  if (name === "ci.yml") {
    if (triggers.some((event: unknown) => typeof event !== "string" || !["pull_request", "push", "workflow_call", "schedule"].includes(event))) errors.push("unexpected CI trigger");
    const permissions = object(workflow.permissions);
    if (permissions.contents !== "read" || Object.keys(permissions).length !== 1) errors.push("CI top-level permissions");
  }
  if (name === "release-request.yml") {
    if (triggers.length !== 1 || triggers[0] !== "push") errors.push("unexpected request trigger");
    const tags = object(object(events).push).tags;
    if (!Array.isArray(tags) || tags.length !== 1 || tags[0] !== "v*.*.*" || Object.keys(object(object(events).push)).some((key) => key !== "tags")) errors.push("unexpected release tags");
    if (!workflow.permissions || Object.keys(object(workflow.permissions)).length !== 0) errors.push("request permissions");
  }
  if (name === "release.yml") {
    if (triggers.length !== 1 || triggers[0] !== "workflow_run") errors.push("unexpected release trigger");
    const trigger = object(object(events).workflow_run);
    if (JSON.stringify(trigger.workflows) !== JSON.stringify(["Release request"]) || JSON.stringify(trigger.types) !== JSON.stringify(["completed"])) errors.push("release workflow source");
    if (!workflow.permissions || Object.keys(object(workflow.permissions)).length !== 0) errors.push("release top-level permissions");
    const jobs = object(workflow.jobs);
    if (object(jobs.images).environment !== "release" || JSON.stringify(object(jobs.images).needs) !== JSON.stringify(["gate", "studio-build"])) errors.push("image admission");
    if (object(jobs.promote).environment !== "release" || JSON.stringify(object(jobs.promote).needs) !== JSON.stringify(["gate", "images"])) errors.push("promotion admission");
    if (object(jobs.images).if !== "${{ false }}" || object(jobs.promote).if !== "${{ false }}") errors.push("publisher must remain disabled");
    const steps = object(jobs.images).steps;
    const actions = Array.isArray(steps) ? steps.map((step) => object(step)) : [];
    const attest = actions.findIndex((step) => typeof step.uses === "string" && step.uses.startsWith("actions/attest-build-provenance@") && !step.if && !step["continue-on-error"]);
    const upload = actions.findIndex((step) => typeof step.uses === "string" && step.uses.startsWith("actions/upload-artifact@"));
    if (attest < 0 || upload <= attest) errors.push("image attestation missing or skipped");
    for (const [job, expected] of Object.entries({
      gate: { contents: "read", actions: "read" },
      "studio-build": { contents: "read" },
      images: { contents: "read", actions: "read", packages: "write", "id-token": "write", attestations: "write" },
      promote: { contents: "read", actions: "read", packages: "write" },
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
            !(name === "release.yml" && job === "images" && ["packages", "id-token", "attestations"].includes(key)) &&
            !(name === "release.yml" && job === "promote" && key === "packages"))) errors.push("write permission");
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
  const release = `on:\n  workflow_run:\n    workflows: [Release request]\n    types: [completed]\npermissions: {}\njobs:\n  gate:\n    permissions: {contents: read, actions: read}\n  images:\n    permissions: {contents: read, actions: read, packages: write, id-token: write, attestations: write}\n`;
  test("rejects release dispatch", () => expect(violations("release.yml", release.replace("  workflow_run:", "  workflow_dispatch:\n  workflow_run:"))).toContain("unexpected release trigger"));
  test("rejects release write access outside image job", () => expect(violations("release.yml", release.replace("actions: read", "actions: write"))).toContain("write permission"));
  const realRelease = readFileSync(join(dir, "release.yml"), "utf8");
  const realRequest = readFileSync(join(dir, "release-request.yml"), "utf8");
  test("requires explicit request permissions", () => expect(violations("release-request.yml", realRequest.replace("permissions: {}\n", ""))).toContain("request permissions"));
  test("rejects branch-triggered requests", () => expect(violations("release-request.yml", realRequest.replace("    tags:", "    branches: [main]\n    tags:"))).toContain("unexpected release tags"));
  test("requires expected workflow source", () => expect(violations("release.yml", realRelease.replace("workflows: [Release request]", "workflows: [CI]"))).toContain("release workflow source"));
  test("requires protected image environment", () => expect(violations("release.yml", realRelease.replace("    environment: release\n", ""))).toContain("image admission"));
  test("requires unprivileged studio build", () => expect(violations("release.yml", realRelease.replace("  studio-build:\n    needs: gate\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read", "  studio-build:\n    needs: gate\n    runs-on: ubuntu-latest\n    permissions:\n      contents: write"))).toContain("release studio-build permissions"));
  test("requires image gate dependency", () => expect(violations("release.yml", realRelease.replace("needs: [gate, studio-build]", "needs: [studio-build]"))).toContain("image admission"));
  test("requires all images before promotion", () => expect(violations("release.yml", realRelease.replace("needs: [gate, images]", "needs: [gate]"))).toContain("promotion admission"));
  test("rejects an enabled image publisher", () => expect(violations("release.yml", realRelease.replace("    if: ${{ false }}\n", ""))).toContain("publisher must remain disabled"));
  test("rejects an enabled promotion", () => expect(violations("release.yml", realRelease.replace("  promote:\n    if: ${{ false }}", "  promote:"))).toContain("publisher must remain disabled"));
  test("rejects missing image attestation", () => expect(violations("release.yml", realRelease.replace("actions/attest-build-provenance@", "other/attest@"))).toContain("image attestation missing or skipped"));
  test("rejects skipped image attestation", () => expect(violations("release.yml", realRelease.replace("      - uses: actions/attest-build-provenance@", "      - if: ${{ false }}\n        uses: actions/attest-build-provenance@"))).toContain("image attestation missing or skipped"));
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

describe("release admission", () => {
  const sha = "a".repeat(40);
  const other = "b".repeat(40);
  const names = ["boundary", "workflow-lint", "typecheck", "test (ubuntu-latest, 1)", "test (ubuntu-latest, 2)", "test (ubuntu-latest, 3)", "test (ubuntu-latest, 4)", "test (macos-latest, mac)", "pack-verify", "path", "images", "verify"];
  for (const [scenario, succeeds] of [
    ["success", true], ["foreign", false], ["workflow", false], ["off-main", false],
    ["pr-only", false], ["wrong-sha", false], ["moved", false], ["failed", false],
    ["empty", false], ["fetch", false], ["ambiguous", false], ["missing-job", false],
    ["bad-creation", false], ["bad-immutability", false], ["rules-fetch", false], ["publisher-sha", false],
    ["recheck", true], ["recheck-moved", false], ["annotated", true], ["annotated-moved", false], ["missing-bypass", true], ["missing-rule-fields", false],
  ] as const) {
    test(scenario, () => {
      const dir = mkdtempSync(join(tmpdir(), "baklot-release-gate-"));
      try {
        const write = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value));
        const repo = { full_name: "baklot/baklot" };
        write("event.json", { workflow_run: {
          workflow_id: scenario === "workflow" ? 8 : 7, path: ".github/workflows/release-request.yml",
          event: "push", status: "completed", conclusion: "success", head_branch: "v1.2.3", head_sha: sha,
          repository: repo, head_repository: scenario === "foreign" ? { full_name: "other/fork" } : repo,
        } });
        const conditions = { ref_name: { include: ["refs/tags/v*.*.*"], exclude: [] } };
        write("creation.json", { target: "tag", enforcement: "active", conditions: scenario === "missing-rule-fields" ? { ref_name: { include: ["refs/tags/v*.*.*"] } } : conditions,
          rules: scenario === "bad-creation" ? [] : [{ type: "creation" }] });
        write("immutable.json", { target: "tag", enforcement: "active", conditions,
          rules: scenario === "bad-immutability" ? [{ type: "update" }] : [{ type: "update" }, { type: "deletion" }] });
        write("workflow.json", { id: 7, path: ".github/workflows/release-request.yml", state: "active" });
        write("branches.json", scenario === "ambiguous" ? [{ ref: "refs/heads/v1.2.3" }] : []);
        const annotated = scenario.startsWith("annotated");
        write("tag.json", { ref: "refs/tags/v1.2.3", object: { type: annotated ? "tag" : "commit", sha: annotated ? other : sha } });
        write("moved.json", { ref: "refs/tags/v1.2.3", object: { type: annotated ? "tag" : "commit", sha: annotated ? "c".repeat(40) : other } });
        write("peeled.json", { object: { type: "commit", sha } });
        write("runs.json", [{ workflow_runs: [{
          id: 9, head_sha: scenario === "wrong-sha" ? other : sha, event: scenario === "pr-only" ? "pull_request" : "push",
          head_branch: "main", repository: repo, head_repository: repo, created_at: "2026-01-01T00:00:00Z",
          status: "completed", conclusion: "success",
        }] }]);
        write("jobs.json", [{ jobs: scenario === "empty" ? [] : names.filter((name) => scenario !== "missing-job" || name !== "images").map((name) => ({
          name, status: "completed", conclusion: scenario === "failed" && name === "verify" ? "failure" : "success",
        })) }]);
        writeFileSync(join(dir, "git"), '#!/bin/bash\n[ "$SCENARIO" != off-main ]\n');
        writeFileSync(join(dir, "gh"), `#!/bin/bash
case "$*" in
  *matching-refs*) cat "$FIXTURES/branches.json" ;;
  *rulesets/1) if [ "$SCENARIO" = rules-fetch ]; then exit 1; fi; cat "$FIXTURES/creation.json" ;;
  *rulesets/2) cat "$FIXTURES/immutable.json" ;;
  *git/ref/tags/*)
    if [ "$SCENARIO" = recheck-moved ]; then cat "$FIXTURES/moved.json"
    elif { [ "$SCENARIO" = moved ] || [ "$SCENARIO" = annotated-moved ]; } && [ -e "$FIXTURES/seen" ]; then cat "$FIXTURES/moved.json"
    else touch "$FIXTURES/seen"; cat "$FIXTURES/tag.json"; fi ;;
  *git/tags/*) cat "$FIXTURES/peeled.json" ;;
  *actions/workflows/release-request.yml) cat "$FIXTURES/workflow.json" ;;
  *actions/workflows/ci.yml/runs*)
    if [ "$SCENARIO" = fetch ]; then exit 1; fi
    cat "$FIXTURES/runs.json" ;;
  *actions/runs/*/jobs*) cat "$FIXTURES/jobs.json" ;;
  *) exit 1 ;;
esac
`);
        chmodSync(join(dir, "git"), 0o755);
        chmodSync(join(dir, "gh"), 0o755);
        const output = join(dir, "output");
        const recheck = scenario.startsWith("recheck");
        const result = spawnSync("bash", [join(import.meta.dir, "release-gate.sh"), ...(recheck ? ["recheck"] : [])], {
          env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FIXTURES: dir, SCENARIO: scenario,
            GITHUB_REPOSITORY: "baklot/baklot", GITHUB_EVENT_PATH: join(dir, "event.json"), GITHUB_OUTPUT: output,
            RELEASE_TAG: "v1.2.3", RELEASE_SHA: sha, RELEASE_TAG_OBJECT: sha,
            GITHUB_SHA: scenario === "publisher-sha" ? other : sha, RELEASE_TAG_CREATION_RULESET_ID: "1",
            RELEASE_TAG_IMMUTABLE_RULESET_ID: "2" },
          encoding: "utf8",
        });
        expect(result.status).toBe(1);
        expect(existsSync(output)).toBe(false);
        if (succeeds) expect(result.stderr).toContain("Publication disabled:");
        else expect(result.stderr).not.toContain("Publication disabled:");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("release request authorization", () => {
  const request = object(Bun.YAML.parse(readFileSync(join(import.meta.dir, "../../.github/workflows/release-request.yml"), "utf8")));
  const steps = object(object(request.jobs).request).steps as Record<string, unknown>[];
  const script = steps.find((step) => step.name === "Verify tag creation")?.run as string;
  const event = {
    ref: "refs/tags/v1.2.3", repository: { full_name: "baklot/baklot" },
    created: true, deleted: false, before: "0".repeat(40), after: "a".repeat(40),
    sender: { login: "release-owner", id: 123 },
  };
  for (const [name, changes, envChanges, allowed] of [
    ["authorized creation", {}, {}, true],
    ["wrong creator", { sender: { login: "other", id: 123 } }, {}, false],
    ["wrong creator id", { sender: { login: "release-owner", id: 124 } }, {}, false],
    ["unauthorized rerun", {}, { GITHUB_TRIGGERING_ACTOR: "other" }, false],
    ["wrong actor id", {}, { GITHUB_ACTOR_ID: "124" }, false],
    ["missing configured identity", {}, { RELEASE_AUTHORIZED_ACTOR_ID: "" }, false],
    ["tag update", { created: false, before: "b".repeat(40) }, {}, false],
    ["tag deletion", { deleted: true, after: "0".repeat(40) }, {}, false],
    ["missing created flag", { created: null }, {}, false],
    ["branch ref", { ref: "refs/heads/v1.2.3" }, { GITHUB_REF: "refs/heads/v1.2.3" }, false],
    ["mismatched ref", { ref: "refs/tags/v2.0.0" }, {}, false],
    ["malformed tag", { ref: "refs/tags/v1.2.3-extra" }, { GITHUB_REF: "refs/tags/v1.2.3-extra" }, false],
    ["foreign repository", { repository: { full_name: "other/fork" } }, {}, false],
    ["non-push event", {}, { GITHUB_EVENT_NAME: "workflow_dispatch" }, false],
  ] as const) {
    test(name, () => {
      const dir = mkdtempSync(join(tmpdir(), "baklot-release-request-"));
      try {
        const path = join(dir, "event.json");
        writeFileSync(path, JSON.stringify({ ...event, ...changes }));
        const result = spawnSync("bash", ["-c", script], {
          env: { ...process.env, GITHUB_EVENT_PATH: path, GITHUB_EVENT_NAME: "push",
            GITHUB_REF: event.ref, GITHUB_REPOSITORY: "baklot/baklot",
            GITHUB_ACTOR: "release-owner", GITHUB_ACTOR_ID: "123", GITHUB_TRIGGERING_ACTOR: "release-owner",
            RELEASE_AUTHORIZED_ACTOR_LOGIN: "release-owner", RELEASE_AUTHORIZED_ACTOR_ID: "123", ...envChanges },
          encoding: "utf8",
        });
        expect(result.status).toBe(allowed ? 0 : 1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});