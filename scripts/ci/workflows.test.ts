import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function violations(name: string, source: string): string[] {
  const errors: string[] = [];
  const workflow = object(Bun.YAML.parse(source));
  const events = workflow.on;
  const triggers = typeof events === "string" ? [events] : Array.isArray(events) ? events : Object.keys(object(events));
  if (triggers.some((event: unknown) => event === "pull_request_target" || (event === "workflow_run" && name !== "release-publish.yml"))) errors.push("forbidden trigger");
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
  if (name === "release-publish.yml") {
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
    if (upload >= 0 && object(actions[upload].with)["retention-days"] !== 90) errors.push("staged digests must remain available for retries");
    const concurrency = object(object(jobs.promote).concurrency);
    if (concurrency.group !== "baklot-release-promotion" || concurrency["cancel-in-progress"] !== false || concurrency.queue !== "max") errors.push("promotion concurrency");
    const gateSteps = object(jobs.gate).steps;
    if (!Array.isArray(gateSteps) || !gateSteps.some((step) => object(step).run === "bash scripts/ci/check-release-immutability.sh" && !object(step).if && !object(step)["continue-on-error"])) errors.push("immutable release policy check missing");
    const promotion = object(jobs.promote).steps;
    const promotionSteps = Array.isArray(promotion) ? promotion.map((step) => object(step)) : [];
    const selectDigests = promotionSteps.findIndex((step) => step.id === "staged" && step.run === "bash scripts/ci/select-release-digests.sh" && !step.if && !step["continue-on-error"]);
    const downloadDigests = promotionSteps.findIndex((step) => typeof step.uses === "string" &&
      step.uses.startsWith("actions/download-artifact@") && object(step.with)["artifact-ids"] === "${{ steps.staged.outputs.ids }}" &&
      !step.if && !step["continue-on-error"]);
    if (selectDigests < 0 || downloadDigests <= selectDigests) errors.push("staged artifact identity check missing");
    const manifestAttest = promotionSteps.findIndex((step) => typeof step.uses === "string" &&
      step.uses.startsWith("actions/attest-build-provenance@") && !step.if && !step["continue-on-error"] &&
      object(step.with)["subject-path"] === "${{ runner.temp }}/release-manifest.json");
    const manifestPublish = promotionSteps.findIndex((step) => typeof step.run === "string" &&
      step.run.includes("bash scripts/ci/publish-release-manifest.sh") && !step.if && !step["continue-on-error"]);
    if (manifestAttest < 0 || manifestPublish <= manifestAttest) errors.push("manifest attestation or publication missing");
    for (const [job, expected] of Object.entries({
      gate: { contents: "read", actions: "read" },
      "studio-build": { contents: "read" },
      images: { contents: "read", actions: "read", packages: "write", "id-token": "write", attestations: "write" },
      promote: { contents: "write", actions: "read", packages: "write", attestations: "write", "id-token": "write" },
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
            !(name === "release-publish.yml" && job === "images" && ["packages", "id-token", "attestations"].includes(key)) &&
            !(name === "release-publish.yml" && job === "promote" && ["contents", "packages", "attestations", "id-token"].includes(key)))) errors.push("write permission");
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
  test("rejects release dispatch", () => expect(violations("release-publish.yml", release.replace("  workflow_run:", "  workflow_dispatch:\n  workflow_run:"))).toContain("unexpected release trigger"));
  test("rejects release write access outside image job", () => expect(violations("release-publish.yml", release.replace("actions: read", "actions: write"))).toContain("write permission"));
  const realRelease = readFileSync(join(dir, "release-publish.yml"), "utf8");
  const realRequest = readFileSync(join(dir, "release-request.yml"), "utf8");
  test("rejects the legacy publisher workflow path", () => expect(violations("release.yml", realRelease)).toContain("forbidden trigger"));
  test("binds the request and publisher to the same authorized creator", () => {
    const request = object(Bun.YAML.parse(realRequest));
    const steps = object(object(request.jobs).request).steps as unknown[];
    const requestEnv = object(object(steps[0]).env);
    const publisherEnv = object(object(Bun.YAML.parse(realRelease)).env);
    expect(requestEnv.RELEASE_AUTHORIZED_ACTOR_LOGIN).toBe("jwaldrip");
    expect(requestEnv.RELEASE_AUTHORIZED_ACTOR_ID).toBe("43164");
    expect(publisherEnv.RELEASE_AUTHORIZED_ACTOR_LOGIN).toBe(requestEnv.RELEASE_AUTHORIZED_ACTOR_LOGIN);
    expect(publisherEnv.RELEASE_AUTHORIZED_ACTOR_ID).toBe(requestEnv.RELEASE_AUTHORIZED_ACTOR_ID);
    expect(publisherEnv.RELEASE_TAG_CREATION_BYPASS_TYPE).toBe("User");
    expect(publisherEnv.RELEASE_TAG_CREATION_BYPASS_ID).toBe(requestEnv.RELEASE_AUTHORIZED_ACTOR_ID);
  });
  test("requires explicit request permissions", () => expect(violations("release-request.yml", realRequest.replace("permissions: {}\n", ""))).toContain("request permissions"));
  test("rejects branch-triggered requests", () => expect(violations("release-request.yml", realRequest.replace("    tags:", "    branches: [main]\n    tags:"))).toContain("unexpected release tags"));
  test("requires expected workflow source", () => expect(violations("release-publish.yml", realRelease.replace("workflows: [Release request]", "workflows: [CI]"))).toContain("release workflow source"));
  test("requires protected image environment", () => expect(violations("release-publish.yml", realRelease.replace("    environment: release\n", ""))).toContain("image admission"));
  test("requires unprivileged studio build", () => expect(violations("release-publish.yml", realRelease.replace("  studio-build:\n    needs: gate\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read", "  studio-build:\n    needs: gate\n    runs-on: ubuntu-latest\n    permissions:\n      contents: write"))).toContain("release studio-build permissions"));
  test("requires image gate dependency", () => expect(violations("release-publish.yml", realRelease.replace("needs: [gate, studio-build]", "needs: [studio-build]"))).toContain("image admission"));
  test("requires all images before promotion", () => expect(violations("release-publish.yml", realRelease.replace("needs: [gate, images]", "needs: [gate]"))).toContain("promotion admission"));
  test("rejects an enabled image publisher", () => expect(violations("release-publish.yml", realRelease.replace("    if: ${{ false }}\n", ""))).toContain("publisher must remain disabled"));
  test("rejects an enabled promotion", () => expect(violations("release-publish.yml", realRelease.replace("  promote:\n    if: ${{ false }}", "  promote:"))).toContain("publisher must remain disabled"));
  test("rejects missing image attestation", () => expect(violations("release-publish.yml", realRelease.replace("actions/attest-build-provenance@", "other/attest@"))).toContain("image attestation missing or skipped"));
  test("rejects skipped image attestation", () => expect(violations("release-publish.yml", realRelease.replace("      - uses: actions/attest-build-provenance@", "      - if: ${{ false }}\n        uses: actions/attest-build-provenance@"))).toContain("image attestation missing or skipped"));
  test("requires queued promotion serialization", () => expect(violations("release-publish.yml", realRelease.replace("      queue: max", "      queue: single"))).toContain("promotion concurrency"));
  test("requires the immutable release policy check", () => expect(violations("release-publish.yml", realRelease.replace("bash scripts/ci/check-release-immutability.sh", "echo skipped"))).toContain("immutable release policy check missing"));
  test("requires the manifest attestation", () => expect(violations("release-publish.yml", realRelease.replace("subject-path: ${{ runner.temp }}/release-manifest.json", "subject-path: other"))).toContain("manifest attestation or publication missing"));
  test("requires retryable digest retention", () => expect(violations("release-publish.yml", realRelease.replace("retention-days: 90", "retention-days: 1"))).toContain("staged digests must remain available for retries"));
  test("requires exact staged artifact identities", () => expect(violations("release-publish.yml", realRelease.replace("artifact-ids: ${{ steps.staged.outputs.ids }}", "pattern: release-digest-*"))).toContain("staged artifact identity check missing"));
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
    ["recheck", true], ["recheck-moved", false], ["recheck-rerun", false], ["annotated", false], ["annotated-moved", false],
    ["missing-bypass", true], ["missing-baseline", false], ["stale-policy", false], ["unsafe-creation-bypass", false],
    ["unsafe-immutable-bypass", false], ["missing-rule-fields", false], ["wrong-actor", false],
    ["request-rerun", false], ["publisher-rerun", false], ["attempt-mismatch", false], ["wrong-bypass-type", false], ["wrong-bypass-id", false], ["wrong-visible-bypass", false],
    ["missing-authorization", false], ["failed-authorization", false], ["failed-authorization-step", false],
    ["request-fetch", false], ["latest-ci-failed", false],
    ["pre-cutoff", false], ["recheck-pre-cutoff", false],
  ] as const) {
    test(scenario, () => {
      const dir = mkdtempSync(join(tmpdir(), "baklot-release-gate-"));
      try {
        const write = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value));
        const repo = { full_name: "baklot/baklot" };
        const actor = { login: "release-owner", id: 123 };
        const request = {
          id: 8, run_attempt: 1, workflow_id: scenario === "workflow" ? 8 : 7, path: ".github/workflows/release-request.yml",
          event: "push", status: "completed", conclusion: "success", head_branch: "v1.2.3", head_sha: sha,
          repository: repo, head_repository: scenario === "foreign" ? { full_name: "other/fork" } : repo,
          actor: scenario === "wrong-actor" ? { login: "other", id: 123 } : actor,
          triggering_actor: scenario === "request-rerun" ? { login: "other", id: 124 } : actor,
        };
        write("event.json", { workflow_run: request });
        write("attempt.json", { ...request, run_attempt: scenario === "attempt-mismatch" ? 2 : 1 });
        const conditions = { ref_name: { include: ["refs/tags/v*.*.*"], exclude: [] } };
        const common = { source_type: "Repository", source: "baklot/baklot", target: "tag", enforcement: "active",
          updated_at: "2026-01-01T00:00:00Z" };
        const bypass = { actor_type: "User", actor_id: 123, bypass_mode: "always" };
        write("creation.json", { ...common, id: 1, updated_at: scenario === "stale-policy" ? "2026-01-02T00:00:00Z" : common.updated_at,
          conditions: scenario === "missing-rule-fields" ? { ref_name: { include: ["refs/tags/v*.*.*"] } } : conditions,
          rules: scenario === "bad-creation" ? [] : [{ type: "creation" }],
          ...(scenario === "missing-bypass" ? {} : { bypass_actors: [scenario === "unsafe-creation-bypass" ? { ...bypass, bypass_mode: "pull_request" } : scenario === "wrong-visible-bypass" ? { ...bypass, actor_id: 124 } : bypass] }) });
        write("immutable.json", { ...common, id: 2, conditions,
          rules: scenario === "bad-immutability" ? [{ type: "update" }] : [{ type: "update" }, { type: "deletion" }],
          ...(scenario === "missing-bypass" ? {} : { bypass_actors: scenario === "unsafe-immutable-bypass" ? [bypass] : [] }) });
        write("workflow.json", { id: 7, path: ".github/workflows/release-request.yml", state: "active" });
        write("branches.json", scenario === "ambiguous" ? [{ ref: "refs/heads/v1.2.3" }] : []);
        const annotated = scenario.startsWith("annotated");
        write("tag.json", { ref: "refs/tags/v1.2.3", object: { type: annotated ? "tag" : "commit", sha: annotated ? other : sha } });
        write("moved.json", { ref: "refs/tags/v1.2.3", object: { type: annotated ? "tag" : "commit", sha: annotated ? "c".repeat(40) : other } });
        write("peeled.json", { object: { type: "commit", sha } });
        write("request-jobs.json", [{ jobs: scenario === "missing-authorization" ? [] : [{
          name: "Authorize release request", run_id: 8, run_attempt: 1, head_sha: sha, status: "completed",
          conclusion: scenario === "failed-authorization" ? "failure" : "success",
          steps: [{ name: "Verify tag creation", status: "completed", conclusion: scenario === "failed-authorization-step" ? "failure" : "success" }],
        }] }]);
        const ci = {
          id: 9, head_sha: scenario === "wrong-sha" ? other : sha, event: scenario === "pr-only" ? "pull_request" : "push",
          head_branch: "main", repository: repo, head_repository: repo, created_at: "2026-01-01T00:00:00Z",
          status: "completed", conclusion: "success",
        };
        write("runs.json", [{ workflow_runs: scenario === "latest-ci-failed"
          ? [ci, { ...ci, id: 10, created_at: "2026-01-02T00:00:00Z", conclusion: "failure" }] : [ci] }]);
        write("jobs.json", [{ jobs: scenario === "empty" ? [] : names.filter((name) => scenario !== "missing-job" || name !== "images").map((name) => ({
          name, status: "completed", conclusion: scenario === "failed" && name === "verify" ? "failure" : "success",
        })) }]);
        writeFileSync(join(dir, "git"), `#!/bin/bash
if [[ "$*" = *74a3ae97cd31ff8805c20e312ac6b3f4902958c5* ]]; then
  [[ "$SCENARIO" != pre-cutoff && "$SCENARIO" != recheck-pre-cutoff ]]
else
  [[ "$SCENARIO" != off-main ]]
fi
`);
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
  *actions/runs/*/attempts/*/jobs*) cat "$FIXTURES/request-jobs.json" ;;
  *actions/runs/*/attempts/*) if [ "$SCENARIO" = request-fetch ]; then exit 1; fi; cat "$FIXTURES/attempt.json" ;;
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
            GITHUB_TRIGGERING_ACTOR: scenario === "publisher-rerun" || scenario === "recheck-rerun" ? "other" : "release-owner",
            RELEASE_AUTHORIZED_ACTOR_LOGIN: "release-owner", RELEASE_AUTHORIZED_ACTOR_ID: "123",
            RELEASE_TAG: "v1.2.3", RELEASE_SHA: sha, RELEASE_TAG_OBJECT: sha,
            GITHUB_SHA: scenario === "publisher-sha" ? other : sha, RELEASE_TAG_CREATION_RULESET_ID: "1",
            RELEASE_TAG_IMMUTABLE_RULESET_ID: "2", RELEASE_TAG_CREATION_RULESET_UPDATED_AT: scenario === "missing-baseline" ? "" : common.updated_at,
            RELEASE_TAG_IMMUTABLE_RULESET_UPDATED_AT: common.updated_at, RELEASE_TAG_CREATION_BYPASS_TYPE: scenario === "wrong-bypass-type" ? "RepositoryRole" : "User",
            RELEASE_TAG_CREATION_BYPASS_ID: scenario === "wrong-bypass-id" ? "124" : "123" },
          encoding: "utf8",
        });
        expect(result.status).toBe(succeeds ? 0 : 1);
        if (succeeds && !recheck) {
          expect(readFileSync(output, "utf8")).toBe(`sha=${sha}\ntag=v1.2.3\ntag_object=${annotated ? other : sha}\n`);
        } else {
          expect(existsSync(output)).toBe(false);
        }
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
    created: true, deleted: false, forced: false, before: "0".repeat(40), after: "a".repeat(40),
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
    ["forced creation", { forced: true }, {}, false],
    ["missing forced flag", { forced: null }, {}, false],
    ["tag deletion", { deleted: true, after: "0".repeat(40) }, {}, false],
    ["wrong creation commit", { after: "b".repeat(40) }, {}, false],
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
            GITHUB_REF: event.ref, GITHUB_SHA: event.after, GITHUB_REPOSITORY: "baklot/baklot",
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

describe("release image verification", () => {
  const names = ["studio", "inspection-worker", "render-worker", "assembly-worker", "media-fetch-broker"];
  const sha = "a".repeat(40);
  const digests: Record<string, string> = Object.fromEntries(names.map((name, index) => [name, `sha256:${String(index + 1).repeat(64)}`]));
  for (const [scenario, mode, allowed] of [
    ["staged", "staged", true], ["promoted", "promoted", true], ["multi-attestation", "staged", true],
    ["wrong-revision", "staged", false], ["missing-digest", "staged", false],
    ["invalid-digest", "staged", false], ["missing-attestation", "staged", false],
    ["partial-promotion", "promoted", false], ["conflicting-alias", "promoted", false],
    ["bad-manifest", "promoted", false], ["wrong-repo", "staged", false],
    ["wrong-subject", "staged", false], ["wrong-subject-digest", "staged", false],
    ["split-subject", "staged", false], ["empty-verification", "staged", false], ["malformed-verification", "staged", false],
  ] as const) {
    test(scenario, () => {
      const dir = mkdtempSync(join(tmpdir(), "baklot-image-verification-"));
      try {
        for (const name of names) {
          const path = join(dir, `release-digest-${name}`);
          mkdirSync(path);
          if (scenario !== "missing-digest" || name !== "studio") {
            writeFileSync(join(path, "digest"), scenario === "invalid-digest" && name === "studio" ? "not-a-digest" : `${digests[name]}\n`);
          }
        }
        const trace = join(dir, "trace");
        writeFileSync(join(dir, "gh"), `#!/bin/bash
set -eu
test "$#" = 15
test "$1" = attestation
test "$2" = verify
test "$4" = --repo
test "$5" = baklot/baklot
test "$6" = --signer-workflow
test "$7" = baklot/baklot/.github/workflows/release-publish.yml
test "$8" = --signer-digest
test "$9" = "$EXPECTED_SHA"
test "\${10}" = --source-ref
test "\${11}" = refs/heads/main
test "\${12}" = --source-digest
test "\${13}" = "$EXPECTED_SHA"
test "\${14}" = --format
test "\${15}" = json
case "$3" in oci://ghcr.io/baklot/*@sha256:*) ;; *) exit 1 ;; esac
name="\${3#oci://ghcr.io/baklot/}"
name="\${name%@*}"
case "$name" in studio|inspection-worker|render-worker|assembly-worker|media-fetch-broker) ;; *) exit 1 ;; esac
digest="$(cat "$FIXTURES/release-digest-$name/digest")"
test "$3" = "oci://ghcr.io/baklot/$name@$digest"
printf 'attest %s\\n' "$3" >> "$TRACE"
if [[ "$SCENARIO" = missing-attestation && "$name" = render-worker ]]; then exit 1; fi
subject="ghcr.io/baklot/$name"
subject_digest="\${digest#sha256:}"
if [[ "$SCENARIO" = empty-verification ]]; then
  printf '[]\\n'
elif [[ "$SCENARIO" = malformed-verification ]]; then
  printf 'not-json\\n'
elif [[ "$SCENARIO" = wrong-subject ]]; then
  jq -nc --arg name ghcr.io/baklot/other --arg digest "$subject_digest" '[{verificationResult:{statement:{subject:[{name:$name,digest:{sha256:$digest}}]}}}]'
elif [[ "$SCENARIO" = wrong-subject-digest ]]; then
  jq -nc --arg name "$subject" --arg digest "$(printf %064d 0)" '[{verificationResult:{statement:{subject:[{name:$name,digest:{sha256:$digest}}]}}}]'
elif [[ "$SCENARIO" = split-subject ]]; then
  jq -nc --arg name "$subject" --arg digest "$subject_digest" --arg wrong "$(printf %064d 0)" '[{verificationResult:{statement:{subject:[{name:$name,digest:{sha256:$wrong}},{name:"ghcr.io/baklot/other",digest:{sha256:$digest}}]}}}]'
elif [[ "$SCENARIO" = multi-attestation ]]; then
  jq -nc --arg name "$subject" --arg digest "$subject_digest" '[{verificationResult:{statement:{subject:[{name:"other",digest:{sha256:$digest}}]}}},{verificationResult:{statement:{subject:[{name:$name,digest:{sha256:$digest}}]}}}]'
else
  jq -nc --arg name "$subject" --arg digest "$subject_digest" '[{verificationResult:{statement:{subject:[{name:$name,digest:{sha256:$digest}}]}}}]'
fi
`);
        writeFileSync(join(dir, "docker"), `#!/bin/bash
set -eu
test "$#" = 6
test "$1" = buildx
test "$2" = imagetools
test "$3" = inspect
test "$4" = --format
test "$5" = '{{json .Manifest}}'
case "$6" in ghcr.io/baklot/*:*) ;; *) exit 1 ;; esac
ref="\${6#ghcr.io/baklot/}"
name="\${ref%%:*}"
alias="\${ref#*:}"
case "$name" in studio|inspection-worker|render-worker|assembly-worker|media-fetch-broker) ;; *) exit 1 ;; esac
[[ "$alias" = v1.2.3 || "$alias" = "sha-$EXPECTED_SHA" ]]
digest="$(cat "$FIXTURES/release-digest-$name/digest")"
printf 'inspect %s\\n' "$6" >> "$TRACE"
if [[ "$SCENARIO" = partial-promotion && "$name" = media-fetch-broker && "$alias" = sha-* ]]; then exit 1; fi
if [[ "$SCENARIO" = conflicting-alias && "$name" = inspection-worker && "$alias" = v1.2.3 ]]; then
  printf '{"digest":"sha256:%064d"}\\n' 0
elif [[ "$SCENARIO" = bad-manifest && "$name" = studio && "$alias" = v1.2.3 ]]; then
  printf '{}\\n'
else
  printf '{"digest":"%s"}\\n' "$digest"
fi
`);
        chmodSync(join(dir, "gh"), 0o755);
        chmodSync(join(dir, "docker"), 0o755);
        const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, SCENARIO: scenario, TRACE: trace, FIXTURES: dir,
          EXPECTED_SHA: sha, GITHUB_REPOSITORY: scenario === "wrong-repo" ? "other/repo" : "baklot/baklot",
          GITHUB_SHA: scenario === "wrong-revision" ? "c".repeat(40) : sha, RELEASE_SHA: sha, RELEASE_TAG: "v1.2.3" };
        const result = spawnSync("bash", [join(import.meta.dir, "verify-release-images.sh"), dir, mode], { env, encoding: "utf8" });
        expect(result.status).toBe(allowed ? 0 : 1);
        const calls = existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n") : [];
        expect(calls.every((line) => line.startsWith("attest ") || line.startsWith("inspect "))).toBe(true);
        if (allowed) {
          const expected = names.map((name) => `attest oci://ghcr.io/baklot/${name}@${digests[name]}`);
          if (mode === "promoted") {
            for (const name of names) expected.push(`inspect ghcr.io/baklot/${name}:v1.2.3`, `inspect ghcr.io/baklot/${name}:sha-${sha}`);
          }
          expect(calls).toEqual(expected);
        }
        if (scenario === "missing-attestation") expect(calls.some((line) => line.startsWith("inspect "))).toBe(false);
        expect(existsSync(join(dir, "completion"))).toBe(false);
        if (scenario === "staged") {
          const cliEnv = { ...env, SCENARIO: "argument-check", TRACE: join(dir, "argument-trace") };
          const commands = [
            ["gh", ["attestation", "verify", `oci://ghcr.io/baklot/studio@${digests.studio}`, "--repo", "baklot/baklot",
              "--signer-workflow", "baklot/baklot/.github/workflows/release-publish.yml", "--signer-digest", sha,
              "--source-ref", "refs/heads/main", "--source-digest", sha, "--format", "json"]],
            ["docker", ["buildx", "imagetools", "inspect", "--format", "{{json .Manifest}}", "ghcr.io/baklot/studio:v1.2.3"]],
          ] as const;
          for (const [command, args] of commands) {
            expect(spawnSync(join(dir, command), [...args], { env: cliEnv }).status).toBe(0);
            for (const index of args.keys()) {
              const invalid: string[] = [...args];
              invalid[index] = "unexpected";
              expect(spawnSync(join(dir, command), invalid, { env: cliEnv }).status).toBe(1);
            }
          }
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("immutable release policy", () => {
  for (const [scenario, allowed] of [
    ["enforced", true], ["disabled", false], ["not-owner-enforced", false],
    ["missing", false], ["forbidden", false], ["empty", false], ["invalid", false],
  ] as const) {
    test(scenario, () => {
      const dir = mkdtempSync(join(tmpdir(), "baklot-immutable-policy-"));
      try {
        writeFileSync(join(dir, "gh"), `#!/bin/bash
set -eu
test "$#" = 2
test "$1" = api
test "$2" = repos/baklot/baklot/immutable-releases
case "$SCENARIO" in
  enforced) printf '{"enabled":true,"enforced_by_owner":true}\\n' ;;
  disabled) printf '{"enabled":false,"enforced_by_owner":true}\\n' ;;
  not-owner-enforced) printf '{"enabled":true,"enforced_by_owner":false}\\n' ;;
  missing|forbidden) exit 1 ;;
  empty) printf '{}\\n' ;;
  invalid) printf 'not-json\\n' ;;
  *) exit 1 ;;
esac
`);
        chmodSync(join(dir, "gh"), 0o755);
        const result = spawnSync("bash", [join(import.meta.dir, "check-release-immutability.sh")], {
          env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, SCENARIO: scenario, GITHUB_REPOSITORY: "baklot/baklot" },
          encoding: "utf8",
        });
        expect(result.status).toBe(allowed ? 0 : 1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("release image promotion", () => {
  const names = ["studio", "inspection-worker", "render-worker", "assembly-worker", "media-fetch-broker"];
  const sha = "a".repeat(40);
  const digests: Record<string, string> = Object.fromEntries(names.map((name, index) => [name, `sha256:${String(index + 1).repeat(64)}`]));
  for (const [scenario, allowed] of [
    ["new", true], ["all-existing", true], ["partial-retry", false],
    ["gate-refuse", false], ["policy-refuse", false], ["attestation-refuse", false],
    ["token-denied", false], ["registry-denied", false], ["untrusted-absence", false],
    ["malformed-header", false], ["staged-missing", false], ["conflict", false],
    ["raced-conflict", false], ["readback-conflict", false], ["stale-manifest", false],
  ] as const) {
    test(scenario, () => {
      const dir = mkdtempSync(join(tmpdir(), "baklot-promote-test-"));
      try {
        for (const name of names) {
          const path = join(dir, `release-digest-${name}`);
          mkdirSync(path);
          writeFileSync(join(path, "digest"), `${digests[name]}\n`);
        }
        const trace = join(dir, "trace");
        const manifest = join(dir, "release-manifest.json");
        if (scenario === "stale-manifest") writeFileSync(manifest, "previous");
        writeFileSync(join(dir, "bash"), `#!/bin/bash
set -eu
case "\${1##*/}" in
  release-gate.sh) test "$2" = recheck; printf 'gate\\n' >> "$TRACE"; test "$SCENARIO" != gate-refuse ;;
  check-release-immutability.sh) printf 'policy\\n' >> "$TRACE"; test "$SCENARIO" != policy-refuse ;;
  verify-release-images.sh) test "$3" = staged; printf 'attestations\\n' >> "$TRACE"; test "$SCENARIO" != attestation-refuse ;;
  *) exit 1 ;;
esac
`);
        writeFileSync(join(dir, "curl"), `#!/bin/bash
set -eu
config="$(cat)"
headers=
body=
url=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --config) test "$2" = -; shift 2 ;;
    --silent|--show-error|--fail) shift ;;
    --max-time|--header) shift 2 ;;
    --dump-header) headers="$2"; shift 2 ;;
    --output) body="$2"; shift 2 ;;
    --write-out) test "$2" = '%{http_code}'; shift 2 ;;
    https://*) url="$1"; shift ;;
    *) exit 1 ;;
  esac
done
resource=manifests
case "$url" in
  https://ghcr.io/token?*)
    [[ "$config" = 'header = \"Authorization: Basic '* ]]
    test "$SCENARIO" != token-denied
    printf '{"token":"test-token"}\\n' ;;
  https://ghcr.io/v2/baklot/*/"$resource"/*)
    test "$config" = 'header = \"Authorization: Bearer test-token\"'
    test -n "$headers"
    test -n "$body"
    tail="\${url#https://ghcr.io/v2/baklot/}"
    name="\${tail%%/*}"
    reference="\${tail#*/"$resource"/}"
    digest="$(cat "$FIXTURES/release-digest-$name/digest")"
    state="$FIXTURES/registry/$name/$reference"
    countfile="$FIXTURES/count-$name-$reference"
    count=0
    if [ -f "$countfile" ]; then count="$(cat "$countfile")"; fi
    count=$((count + 1))
    printf '%s' "$count" > "$countfile"
    printf 'read %s %s\\n' "$name" "$reference" >> "$TRACE"
    if [[ "$SCENARIO" = registry-denied && "$reference" = v1.2.3 ]]; then
      printf '{}' > "$body"; printf '403'
    elif [[ "$SCENARIO" = untrusted-absence && "$reference" = v1.2.3 ]]; then
      printf '{"errors":[{"code":"NAME_UNKNOWN"}]}' > "$body"; printf '404'
    elif [[ "$SCENARIO" = staged-missing && "$reference" = sha256:* ]]; then
      printf '{"errors":[{"code":"MANIFEST_UNKNOWN"}]}' > "$body"; printf '404'
    elif [[ "$SCENARIO" = malformed-header && "$reference" = sha256:* ]]; then
      printf 'HTTP/1.1 200 OK\\r\\n\\r\\n' > "$headers"; printf '{}' > "$body"; printf '200'
    elif [[ "$SCENARIO" = conflict && "$name" = media-fetch-broker && "$reference" = v1.2.3 ]] ||
         [[ "$SCENARIO" = raced-conflict && "$name" = studio && "$reference" = v1.2.3 && "$count" -eq 2 ]] ||
         [[ "$SCENARIO" = readback-conflict && "$name" = studio && "$reference" = v1.2.3 && -f "$state" ]]; then
      printf 'Docker-Content-Digest: sha256:%064d\\r\\n' 0 > "$headers"; printf '{}' > "$body"; printf '200'
    elif [[ "$reference" = "$digest" || "$SCENARIO" = all-existing || -f "$state" ]]; then
      printf 'Docker-Content-Digest: %s\\r\\n' "$digest" > "$headers"; printf '{}' > "$body"; printf '200'
    else
      printf '{"errors":[{"code":"MANIFEST_UNKNOWN"}]}' > "$body"; printf '404'
    fi ;;
  *) exit 1 ;;
esac
`);
        writeFileSync(join(dir, "docker"), `#!/bin/bash
set -eu
test "$#" = 7
test "$1" = buildx
test "$2" = imagetools
test "$3" = create
test "$4" = --prefer-index=false
test "$5" = --tag
ref="\${6#ghcr.io/baklot/}"
name="\${ref%%:*}"
alias="\${ref#*:}"
digest="$(cat "$FIXTURES/release-digest-$name/digest")"
test "$7" = "ghcr.io/baklot/$name@$digest"
printf 'write %s %s\\n' "$name" "$alias" >> "$TRACE"
if [[ "$SCENARIO" = partial-retry && "$name" = media-fetch-broker && "$alias" = v1.2.3 ]]; then exit 1; fi
mkdir -p "$FIXTURES/registry/$name"
printf '%s' "$digest" > "$FIXTURES/registry/$name/$alias"
`);
        for (const file of ["bash", "curl", "docker"]) chmodSync(join(dir, file), 0o755);
        const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, SCENARIO: scenario, TRACE: trace, FIXTURES: dir,
          GITHUB_REPOSITORY: "baklot/baklot", GITHUB_ACTOR: "release-owner", GITHUB_SHA: sha, RELEASE_SHA: sha,
          RELEASE_TAG: "v1.2.3", GH_TOKEN: "synthetic-token", RUNNER_TEMP: dir };
        const invoke = (selectedEnv: typeof env) => spawnSync("/bin/bash", [join(import.meta.dir, "promote-release-images.sh"), dir, manifest], { env: selectedEnv, encoding: "utf8" });
        const result = invoke(env);
        expect(result.status).toBe(allowed ? 0 : 1);
        const calls = existsSync(trace) ? readFileSync(trace, "utf8").split("\n") : [];
        if (allowed) {
          const data = JSON.parse(readFileSync(manifest, "utf8"));
          expect(data).toEqual({ schema: "baklot.release-manifest.v1", repository: "baklot/baklot", tag: "v1.2.3",
            source_sha: sha, images: names.map((name) => ({ name, image: `ghcr.io/baklot/${name}`, digest: digests[name] })) });
          expect(calls.filter((line) => line.startsWith("write "))).toHaveLength(scenario === "all-existing" ? 0 : 10);
        } else {
          expect(existsSync(manifest)).toBe(scenario === "stale-manifest");
          if (scenario === "stale-manifest") expect(readFileSync(manifest, "utf8")).toBe("previous");
          if (["gate-refuse", "policy-refuse", "attestation-refuse", "token-denied", "registry-denied", "untrusted-absence",
            "malformed-header", "staged-missing", "conflict", "raced-conflict", "stale-manifest"].includes(scenario)) {
            expect(calls.some((line) => line.startsWith("write "))).toBe(false);
          }
        }
        if (scenario === "partial-retry") {
          const retry = invoke({ ...env, SCENARIO: "resume" });
          expect(retry.status).toBe(0);
          const data = JSON.parse(readFileSync(manifest, "utf8"));
          expect(data.images.map((image: { digest: string }) => image.digest)).toEqual(names.map((name) => digests[name]));
          const writes = readFileSync(trace, "utf8").split("\n");
          expect(writes.filter((line) => line === "write studio v1.2.3")).toHaveLength(1);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("signed release manifest publication", () => {
  const names = ["studio", "inspection-worker", "render-worker", "assembly-worker", "media-fetch-broker"];
  const sha = "a".repeat(40);
  const digests: Record<string, string> = Object.fromEntries(names.map((name, index) => [name, `sha256:${String(index + 1).repeat(64)}`]));
  for (const [scenario, allowed] of [
    ["new", true], ["resume-empty", true], ["resume-uploaded", true], ["published", true],
    ["manifest-invalid", false], ["attestation-refuse", false], ["gate-refuse", false], ["policy-refuse", false],
    ["policy-drifts", false], ["list-failure", false], ["duplicate-release", false], ["mutable", false],
    ["asset-conflict", false], ["asset-read-failure", false], ["upload-failure", false],
    ["upload-readback-conflict", false], ["publish-failure", false], ["unimmutable-result", false], ["native-refuse", false],
  ] as const) {
    test(scenario, () => {
      const dir = mkdtempSync(join(tmpdir(), "baklot-release-manifest-"));
      try {
        for (const name of names) {
          const path = join(dir, `release-digest-${name}`);
          mkdirSync(path);
          writeFileSync(join(path, "digest"), `${digests[name]}\n`);
        }
        const data = { schema: "baklot.release-manifest.v1", repository: "baklot/baklot", tag: "v1.2.3", source_sha: sha,
          images: names.map((name) => ({ name, image: `ghcr.io/baklot/${name}`, digest: digests[name] })) };
        if (scenario === "manifest-invalid") data.images[0].digest = digests["render-worker"];
        const manifest = join(dir, "release-manifest.json");
        const content = JSON.stringify(data);
        writeFileSync(manifest, content);
        const assetDigest = `sha256:${createHash("sha256").update(content).digest("hex")}`;
        const trace = join(dir, "trace");
        if (["resume-empty", "resume-uploaded", "asset-conflict"].includes(scenario)) writeFileSync(join(dir, "release-state"), "draft");
        if (["published", "mutable"].includes(scenario)) writeFileSync(join(dir, "release-state"), "published");
        if (["resume-uploaded", "published", "mutable"].includes(scenario)) writeFileSync(join(dir, "asset"), assetDigest);
        if (scenario === "asset-conflict") writeFileSync(join(dir, "asset"), `sha256:${"0".repeat(64)}`);
        writeFileSync(join(dir, "bash"), `#!/bin/bash
set -eu
case "\${1##*/}" in
  release-gate.sh) test "$2" = recheck; printf 'gate\\n' >> "$TRACE"; test "$SCENARIO" != gate-refuse ;;
  check-release-immutability.sh)
    printf 'policy\\n' >> "$TRACE"
    count=0
    if [ -f "$FIXTURES/policy-count" ]; then count="$(cat "$FIXTURES/policy-count")"; fi
    count=$((count + 1))
    printf '%s' "$count" > "$FIXTURES/policy-count"
    test "$SCENARIO" != policy-refuse
    if [[ "$SCENARIO" = policy-drifts && "$count" -gt 1 ]]; then exit 1; fi ;;
  *) exit 1 ;;
esac
`);
        writeFileSync(join(dir, "gh"), `#!/bin/bash
set -eu
if [[ "$1" = attestation && "$2" = verify ]]; then
  test "$#" = 13
  test "$3" = "$FIXTURES/release-manifest.json"
  test "$4" = --repo
  test "$5" = baklot/baklot
  test "$6" = --signer-workflow
  test "$7" = baklot/baklot/.github/workflows/release-publish.yml
  test "$8" = --signer-digest
  test "$9" = "$EXPECTED_SHA"
  test "\${10}" = --source-ref
  test "\${11}" = refs/heads/main
  test "\${12}" = --source-digest
  test "\${13}" = "$EXPECTED_SHA"
  printf 'attest\\n' >> "$TRACE"
  test "$SCENARIO" != attestation-refuse
elif [[ "$1" = api && "$2" = --paginate && "$3" = --slurp ]]; then
  test "$#" = 4
  if [ "$4" = 'repos/baklot/baklot/releases?per_page=100' ]; then
    printf 'list releases\\n' >> "$TRACE"
    test "$SCENARIO" != list-failure
    if [[ "$SCENARIO" = duplicate-release ]]; then
      printf '[[{"id":101,"tag_name":"v1.2.3"},{"id":102,"tag_name":"v1.2.3"}]]\\n'
    elif [ -f "$FIXTURES/release-state" ]; then
      state="$(cat "$FIXTURES/release-state")"
      draft=false
      immutable=true
      if [ "$state" = draft ]; then draft=true; immutable=false; fi
      if [[ "$SCENARIO" = mutable || "$SCENARIO" = unimmutable-result ]]; then immutable=false; fi
      jq -nc --argjson draft "$draft" --argjson immutable "$immutable" '[[{id:101,tag_name:"v1.2.3",draft:$draft,immutable:$immutable}]]'
    else
      printf '[[]]\\n'
    fi
  elif [ "$4" = 'repos/baklot/baklot/releases/101/assets?per_page=100' ]; then
    printf 'list assets\\n' >> "$TRACE"
    test "$SCENARIO" != asset-read-failure
    if [ -f "$FIXTURES/asset" ]; then
      digest="$(cat "$FIXTURES/asset")"
      jq -nc --arg digest "$digest" '[[{name:"release-manifest.json",state:"uploaded",digest:$digest}]]'
    else
      printf '[[]]\\n'
    fi
  else
    exit 1
  fi
elif [[ "$1" = release && "$2" = create ]]; then
  test "$3" = v1.2.3
  test "$4" = --repo
  test "$5" = baklot/baklot
  test "$6" = --draft
  test "$7" = --verify-tag
  test "$8" = --latest=false
  printf 'create draft\\n' >> "$TRACE"
  printf draft > "$FIXTURES/release-state"
elif [[ "$1" = api && "$2" = --method && "$3" = POST ]]; then
  test "$4" = -H
  test "$5" = 'Content-Type: application/octet-stream'
  test "$6" = --input
  test "$7" = "$FIXTURES/release-manifest.json"
  test "$8" = 'https://uploads.github.com/repos/baklot/baklot/releases/101/assets?name=release-manifest.json'
  printf 'upload\\n' >> "$TRACE"
  test "$SCENARIO" != upload-failure
  if [ "$SCENARIO" = upload-readback-conflict ]; then printf 'sha256:%064d' 0 > "$FIXTURES/asset"
  else printf '%s' "$ASSET_DIGEST" > "$FIXTURES/asset"; fi
  jq -nc --arg digest "$ASSET_DIGEST" '{name:"release-manifest.json",state:"uploaded",digest:$digest}'
elif [[ "$1" = api && "$2" = --method && "$3" = PATCH ]]; then
  test "$4" = repos/baklot/baklot/releases/101
  test "$5" = -F
  test "$6" = draft=false
  printf 'publish\\n' >> "$TRACE"
  test "$SCENARIO" != publish-failure
  printf published > "$FIXTURES/release-state"
  printf '{}\\n'
elif [[ "$1" = api && "$2" = repos/baklot/baklot/releases/101 ]]; then
  test "$(cat "$FIXTURES/release-state")" = published
  immutable=true
  if [ "$SCENARIO" = unimmutable-result ]; then immutable=false; fi
  jq -nc --argjson immutable "$immutable" '{tag_name:"v1.2.3",draft:false,immutable:$immutable}'
elif [[ "$1" = release && "$2" = verify-asset ]]; then
  test "$3" = v1.2.3
  test "$4" = "$FIXTURES/release-manifest.json"
  test "$5" = --repo
  test "$6" = baklot/baklot
  printf 'native verify\\n' >> "$TRACE"
  test "$SCENARIO" != native-refuse
else
  exit 1
fi
`);
        for (const file of ["bash", "gh"]) chmodSync(join(dir, file), 0o755);
        const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, SCENARIO: scenario, TRACE: trace, FIXTURES: dir,
          EXPECTED_SHA: sha, ASSET_DIGEST: assetDigest, GITHUB_REPOSITORY: "baklot/baklot", GITHUB_SHA: sha,
          RELEASE_SHA: sha, RELEASE_TAG: "v1.2.3" };
        const invoke = (selectedEnv: typeof env) => spawnSync("/bin/bash", [join(import.meta.dir, "publish-release-manifest.sh"), dir, manifest], { env: selectedEnv, encoding: "utf8" });
        const result = invoke(env);
        expect(result.status).toBe(allowed ? 0 : 1);
        const calls = existsSync(trace) ? readFileSync(trace, "utf8").split("\n") : [];
        if (allowed) expect(calls).toContain("native verify");
        if (["manifest-invalid", "attestation-refuse", "gate-refuse", "policy-refuse", "policy-drifts", "list-failure",
          "duplicate-release", "mutable", "asset-conflict"].includes(scenario)) {
          expect(calls.some((line) => ["create draft", "upload", "publish"].includes(line))).toBe(false);
        }
        if (!allowed && scenario !== "native-refuse") expect(calls).not.toContain("native verify");
        if (scenario === "publish-failure" || scenario === "native-refuse") {
          const retry = invoke({ ...env, SCENARIO: "resume" });
          expect(retry.status).toBe(0);
          const retried = readFileSync(trace, "utf8").split("\n");
          expect(retried.filter((line) => line === "upload")).toHaveLength(1);
          if (scenario === "native-refuse") expect(retried.filter((line) => line === "publish")).toHaveLength(1);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("staged digest selection", () => {
  const names = ["studio", "inspection-worker", "render-worker", "assembly-worker", "media-fetch-broker"];
  const sha = "a".repeat(40);
  for (const [scenario, allowed] of [
    ["success", true], ["duplicate", false], ["duplicate-id", false], ["expired", false], ["missing", false],
    ["wrong-run", false], ["wrong-repository", false], ["wrong-source", false], ["incomplete", false],
    ["malformed", false], ["fetch-failure", false], ["wrong-publisher-sha", false],
  ] as const) {
    test(scenario, () => {
      const dir = mkdtempSync(join(tmpdir(), "baklot-digest-selection-"));
      try {
        const artifacts = names.map((name, index) => ({
          id: scenario === "duplicate-id" && index === 4 ? 1 : index + 1,
          name: `release-digest-${name}`, expired: scenario === "expired" && index === 0,
          workflow_run: { id: scenario === "wrong-run" && index === 0 ? 998 : 999,
            repository_id: scenario === "wrong-repository" && index === 0 ? 149 : 148,
            head_repository_id: 148, head_sha: scenario === "wrong-source" && index === 0 ? "b".repeat(40) : sha },
        }));
        if (scenario === "duplicate") artifacts.push({ ...artifacts[0], id: 6 });
        if (scenario === "missing") artifacts.pop();
        const pages = scenario === "malformed" ? [{ artifacts: null, total_count: 5 }] :
          [{ artifacts, total_count: scenario === "incomplete" ? artifacts.length + 1 : artifacts.length }];
        writeFileSync(join(dir, "pages.json"), JSON.stringify(pages));
        writeFileSync(join(dir, "gh"), `#!/bin/bash
set -eu
test "$#" = 4
test "$1" = api
test "$2" = --paginate
test "$3" = --slurp
test "$4" = 'repos/baklot/baklot/actions/runs/999/artifacts?per_page=100'
test "$SCENARIO" != fetch-failure
cat "$FIXTURES/pages.json"
`);
        chmodSync(join(dir, "gh"), 0o755);
        const output = join(dir, "output");
        const result = spawnSync("bash", [join(import.meta.dir, "select-release-digests.sh")], {
          env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, SCENARIO: scenario, FIXTURES: dir, GITHUB_OUTPUT: output,
            GITHUB_REPOSITORY: "baklot/baklot", GITHUB_REPOSITORY_ID: "148", GITHUB_RUN_ID: "999",
            GITHUB_SHA: scenario === "wrong-publisher-sha" ? "b".repeat(40) : sha, RELEASE_SHA: sha },
          encoding: "utf8",
        });
        expect(result.status).toBe(allowed ? 0 : 1);
        if (allowed) expect(readFileSync(output, "utf8")).toBe("ids=1,2,3,4,5\n");
        else expect(existsSync(output)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});