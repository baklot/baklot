#!/usr/bin/env bun
/**
 * Mutation harness.
 *
 * A passing test proves nothing until it has been seen failing on the defect it
 * exists to catch. This weakens one reducer guard at a time, runs the suite,
 * and asserts the suite goes RED. Then it restores the file and asserts GREEN.
 *
 * If a mutation leaves the suite green, that guard is untested and the harness
 * exits non-zero naming it. That is the only outcome this script exists to
 * detect: a test that cannot fail.
 *
 *   bun run packages/core/test/mutation.ts
 */

import { $ } from "bun";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const REDUCER = join(import.meta.dir, "..", "src", "reducer.ts");
const SUITE = join(import.meta.dir, "reducer.test.ts");
const RUNNER = join(import.meta.dir, "../../../scripts/run-deterministic-tests.ts");

interface Mutation {
 readonly rule: string;
 readonly what: string;
 /** Applied to the reducer source. Must actually change it. */
 readonly apply: (src: string) => string;
}

const MUTATIONS: Mutation[] = [
 {
  rule: "rule 1",
  what: "accept any verdict regardless of its binding",
  apply: (s) => s.replace("    if (!bindingMatches) {", "    if (false && !bindingMatches) {"),
 },
 {
  rule: "rule 2",
  what: "treat an inconclusive verdict as a pass",
  apply: (s) =>
   s.replace(
    '    if (event.verdict.status === "inconclusive") {',
    '    if (false && event.verdict.status === "inconclusive") {',
   ),
 },
 {
  rule: "rule 2b",
  what: "treat a missing or unknown required department as a pass",
  apply: (s) =>
   s.replace(
    '      if (!check || check.result === "unknown") {',
    '      if (false && (!check || check.result === "unknown")) {',
   ),
 },
 {
  rule: "rule 4",
  what: "reset the retry budget whenever the prompt is amended",
  apply: (s) =>
   s.replace(
    "    const nextAttempts = ctx.lineage.generationAttempts + 1;",
    "    const nextAttempts = event.amendedPrompt ? 1 : ctx.lineage.generationAttempts + 1;",
   ),
 },
 {
  rule: "rule 4b",
  what: "let a rejecting verdict dispatch its own repair, bypassing the budget",
  apply: (s) =>
   s.replace(
    '            kind: "request_repair",\n            shotId: ctx.shot.id,\n            failedDepartments: failedDepts,',
    '            kind: "dispatch_repair",\n            shotId: ctx.shot.id,\n            attempt: 1,\n            failedDepartments: failedDepts,',
   ),
 },
 {
  rule: "rule 7",
  what: "allow submission_unknown to fall through to normal handling, which can resubmit",
  apply: (s) => s.replace('  if (state === "submission_unknown") {', '  if (false) {'),
 },
];

const original = readFileSync(REDUCER, "utf8");
let survived: string[] = [];

console.log("baseline");
const baseline = await $`${process.execPath} run ${RUNNER} ${SUITE}`.nothrow().quiet();
if (baseline.exitCode !== 0) {
 console.error("baseline suite is already red; fix that before mutating");
 process.exit(2);
}
console.log("  green\n");

for (const m of MUTATIONS) {
 const mutated = m.apply(original);
 if (mutated === original) {
  console.error(`${m.rule}: MUTATION DID NOT APPLY (source drifted, pattern not found)`);
  survived.push(`${m.rule} (pattern not found)`);
  continue;
 }

 writeFileSync(REDUCER, mutated);
 const result = await $`${process.execPath} run ${RUNNER} ${SUITE}`.nothrow().quiet();
 writeFileSync(REDUCER, original);

 const out = result.stderr.toString() + result.stdout.toString();
 const failLine = out.split("\n").find((l) => l.includes("fail")) ?? "";

 if (result.exitCode === 0) {
  console.log(`${m.rule}: SURVIVED  <- ${m.what}`);
  console.log("  the suite stayed green with the guard removed. it is not tested.\n");
  survived.push(`${m.rule}: ${m.what}`);
 } else {
  console.log(`${m.rule}: killed    <- ${m.what}`);
  console.log(`  ${failLine.trim()}\n`);
 }
}

const restored = await $`${process.execPath} run ${RUNNER} ${SUITE}`.nothrow().quiet();
console.log(restored.exitCode === 0 ? "restored: green" : "restored: RED (harness left damage)");

if (survived.length > 0 || restored.exitCode !== 0) {
 console.error(`\nMUTATION FAILED: ${survived.length} guard(s) not exercised`);
 for (const s of survived) console.error(`  - ${s}`);
 process.exit(1);
}
console.log("\nMUTATION OK: every guard was seen failing");
