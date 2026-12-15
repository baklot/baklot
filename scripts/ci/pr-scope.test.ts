import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Workflow = {
  jobs: {
    verify: { steps: [{ run: string }]; needs: string[] };
    boundary: { steps: { id?: string; run?: string }[] };
    test: { strategy: { matrix: { include: { runner: string; shard: string }[] } } };
  }
};
const { jobs } = Bun.YAML.parse(readFileSync(join(import.meta.dir, "../../.github/workflows/ci.yml"), "utf8")) as Workflow;
const verdict = jobs.verify.steps[0].run;
const scope = jobs.boundary.steps.find(step => step.id === "scope")!.run!;
const jobNames = Object.keys(jobs).flatMap(name => name === "test"
  ? jobs.test.strategy.matrix.include.map(({ runner, shard }) => `test (${runner}, ${shard})`)
  : [name]);
const repo = "example/engine";
const ref = "refs/pull/17/merge";
const scratch = mkdtempSync(join(tmpdir(), "baklot-pr-scope-"));
const env = {
  HOME: scratch, PATH: `${scratch}:${process.env.PATH}`, GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_EMAIL: "test@example.com",
};
const git = (args: string[], input?: string) => execFileSync("git", args, { cwd: scratch, env, input, encoding: "utf8" }).trim();
const tree = (...entries: string[]) => git(["mktree", "-z"], entries.join("\0") + "\0");
const commitTree = (root: string, ...parents: string[]) => git(["commit-tree", root, "-m", "Fixture", ...parents.flatMap(p => ["-p", p])]);
const write = (file: string, text: string) => writeFileSync(join(scratch, file), text);
let base: string, head: string, merge: string, prior: string, next: string;

beforeAll(() => {
  git(["init", "--quiet", "--object-format=sha1"]);
  prior = git(["hash-object", "-w", "--stdin"], "before");
  next = git(["hash-object", "-w", "--stdin"], "after");
  base = commitTree(tree(`100644 blob ${prior}\tLICENSE`, `100644 blob ${prior}\tNOTICE`));
  const changed = tree(`100644 blob ${next}\tLICENSE`, `100644 blob ${prior}\tNOTICE`);
  head = commitTree(changed, base);
  merge = commitTree(changed, base, head);
  mkdirSync(join(scratch, "scripts/ci"), { recursive: true });
  write("scripts/ci/pr-scope.sh", readFileSync(join(import.meta.dir, "pr-scope.sh"), "utf8"));
  writeFileSync(join(scratch, "gh"), `#!/bin/sh
printf '%s\\n' "$*" >> calls
case "$*" in
  "api repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${base}&event=push&branch=main&per_page=100") cat runs; exit "$RUN_STATUS" ;;
  "api repos/${repo}/actions/runs/42/jobs?filter=latest&per_page=100") cat jobs; exit "$JOB_STATUS" ;;
  *) exit 9 ;;
esac
`, { mode: 0o755 });
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function evidence() {
  const run = {
    id: 42, run_attempt: 2, created_at: "2026-09-01T12:00:00Z", path: ".github/workflows/ci.yml", event: "push", head_sha: base,
    head_branch: "main", repository: { full_name: repo }, head_repository: { full_name: repo }, status: "completed", conclusion: "success"
  };
  return {
    runs: { total_count: 1, workflow_runs: [run] },
    jobs: { total_count: jobNames.length, jobs: jobNames.map((name: string) => ({ name, run_id: run.id, head_sha: base, run_attempt: 2, status: "completed", conclusion: "success" })) },
  };
}

function classify(revision: string, options: { vars?: Record<string, string>; proof?: ReturnType<typeof evidence>; parents?: string[] } = {}) {
  git(["update-ref", "--no-deref", "HEAD", revision]);
  const [a, b] = options.parents ?? [base, head];
  const proof = options.proof ?? evidence();
  write("event", JSON.stringify({ pull_request: { base: { sha: a, ref: "main", repo: { full_name: repo } }, head: { sha: b } } }));
  write("runs", JSON.stringify(proof.runs));
  write("jobs", JSON.stringify(proof.jobs));
  write("out", "");
  write("calls", "");
  execFileSync("bash", ["-euo", "pipefail", "-c", scope], {
    cwd: scratch, env: {
      ...env, GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: ref, GITHUB_REPOSITORY: repo, GITHUB_SHA: revision,
      GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/ci.yml@${ref}`, GITHUB_EVENT_PATH: join(scratch, "event"),
      GITHUB_OUTPUT: join(scratch, "out"), RUN_STATUS: "0", JOB_STATUS: "0", ...options.vars,
    }
  });
  return [readFileSync(join(scratch, "out"), "utf8"), readFileSync(join(scratch, "calls"), "utf8").split("\n").length - 1];
}

describe("CI scope from the checked out merge", () => {
  test("only edits to existing root legal files can reuse a complete main run", () => {
    const license = `100644 blob ${next}\tLICENSE`, notice = `100644 blob ${next}\tNOTICE`;
    const oldLicense = `100644 blob ${prior}\tLICENSE`, oldNotice = `100644 blob ${prior}\tNOTICE`;
    for (const rev of [merge, commitTree(tree(oldLicense, notice), base, head), commitTree(tree(license, notice), base, head)]) {
      expect(classify(rev)).toEqual(["scope=license-only\n", 2]);
    }
    const nested = tree(license);
    for (const root of [tree(oldLicense, oldNotice), tree(license), tree(license, notice, `100644 blob ${next}\tapp.ts`),
    tree(oldLicense, oldNotice, `040000 tree ${nested}\tdocs`), tree(license, oldNotice, `100644 blob ${next}\todd\nNOTICE`),
    tree(`100755 blob ${prior}\tLICENSE`, oldNotice), tree(`120000 blob ${next}\tLICENSE`, oldNotice)]) {
      expect(classify(commitTree(root, base, head))).toEqual(["scope=full\n", 0]);
    }
  });

  test("other triggers, reused workflows and mismatched merge parents do not consult the API", () => {
    for (const vars of [{ GITHUB_EVENT_NAME: "push" }, { GITHUB_EVENT_NAME: "schedule" }, { GITHUB_EVENT_NAME: "workflow_call" },
    { GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/other.yml@${ref}` }, { GITHUB_SHA: head }, { GITHUB_EVENT_PATH: "/dev/null" }]) {
      expect(classify(merge, { vars })).toEqual(["scope=full\n", 0]);
    }
    expect(classify(head)).toEqual(["scope=full\n", 0]);
    expect(classify(merge, { parents: [head, base] })).toEqual(["scope=full\n", 0]);
  });

  test("the latest matching main run must have succeeded, with complete API responses", () => {
    for (const changes of [{ conclusion: "failure" }, { status: "in_progress" }, { head_repository: { full_name: "other/repo" } },
    { event: "pull_request" }, { head_branch: "other" }, { head_sha: head }, { path: "other.yml" }]) {
      const proof = evidence();
      const previous = proof.runs.workflow_runs[0]!;
      proof.runs.workflow_runs.unshift({ ...previous, ...changes, created_at: "2026-09-02T12:00:00Z" });
      previous.id = 41;
      proof.runs.total_count++;
      expect(classify(merge, { proof })).toEqual(["scope=full\n", 1]);
    }
    const truncated = evidence();
    truncated.runs.total_count++;
    expect(classify(merge, { proof: truncated })).toEqual(["scope=full\n", 1]);
    expect(classify(merge, { vars: { RUN_STATUS: "1" } })).toEqual(["scope=full\n", 1]);
    expect(classify(merge, { vars: { JOB_STATUS: "1" } })).toEqual(["scope=full\n", 2]);
  });

  test("a partial, duplicate, stale or red base matrix cannot support a skip", () => {
    for (const changes of [{ status: "queued" }, { conclusion: "skipped" }, { conclusion: "failure" }, { name: "verify" },
    { run_attempt: 1 }, { head_sha: head }, { run_id: 41 }]) {
      const proof = evidence();
      Object.assign(proof.jobs.jobs[0]!, changes);
      expect(classify(merge, { proof })).toEqual(["scope=full\n", 2]);
    }
    for (const extra of [false, true]) {
      const proof = evidence();
      if (extra) proof.jobs.jobs.push({ ...proof.jobs.jobs[0]!, name: "new-job" });
      else proof.jobs.jobs.pop();
      proof.jobs.total_count = proof.jobs.jobs.length;
      expect(classify(merge, { proof })).toEqual(["scope=full\n", 2]);
    }
  });
});

function accepted(scope: string, replacements: Record<string, string | null>, event = "pull_request"): boolean {
  const needs: Record<string, { result: string; outputs: Record<string, string> }> = {};
  for (const name of jobs.verify.needs) {
    needs[name] = { result: "success", outputs: name === "boundary" ? { scope } : {} };
  }
  for (const [name, result] of Object.entries(replacements)) {
    if (result === null) delete needs[name];
    else needs[name] = { result, outputs: needs[name]?.outputs ?? {} };
  }
  return spawnSync("bash", ["-euo", "pipefail", "-c", verdict], { env: { ...env, GITHUB_EVENT_NAME: event, NEEDS: JSON.stringify(needs) } }).status === 0;
}

test("verify permits only the complete result set or an exact planned PR skip", () => {
  const planned = { typecheck: "skipped", test: "skipped", "pack-verify": "skipped", path: "skipped", images: "skipped" };
  expect(accepted("license-only", planned)).toBe(true);
  for (const event of ["push", "schedule", "workflow_call"]) expect(accepted("license-only", planned, event)).toBe(false);
  for (const scope of ["", "full", "other"]) {
    expect(accepted(scope, {})).toBe(true);
    expect(accepted(scope, planned)).toBe(false);
    expect(accepted(scope, { images: "skipped" })).toBe(false);
    expect(accepted(scope, { test: null })).toBe(false);
  }
  for (const result of ["success", "failure", "cancelled", null]) expect(accepted("license-only", { ...planned, test: result })).toBe(false);
  for (const bad of [{ boundary: "failure" }, { "workflow-lint": "skipped" }, { extra: "success" }]) {
    expect(accepted("license-only", { ...planned, ...bad })).toBe(false);
  }
});
