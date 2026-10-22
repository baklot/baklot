#!/usr/bin/env node
// PR185 Unit A: pairs the process trace's begin and end events and reports what
// was still awaited, and which children were still alive, at each time given.
//
//   node scripts/diagnostics/analyze-trace.mjs <trace.jsonl> [atWall ...]
//
// Pairing uses a stack per stage family, not a map keyed by chunk index, so two
// renders that reuse a chunk index cannot overwrite each other. Prints only
// stages, pids, sites, and times. Never prints arguments or environment.

import { readFileSync } from "node:fs";

const [tracePath, ...atWalls] = process.argv.slice(2);
if (!tracePath) {
  console.error("usage: analyze-trace.mjs <trace.jsonl> [atWall ...]");
  process.exit(2);
}

const records = readFileSync(tracePath, "utf8")
  .split("\n")
  .filter((line) => line.trim() !== "")
  .map((line) => JSON.parse(line));

const families = [
  { name: "wait", begin: "wait:begin", end: ["wait:end"] },
  { name: "bundle-stdin", begin: "bundle:stdin-begin", end: ["bundle:stdin-done"] },
  { name: "bundle-exit", begin: "bundle:await-exit-begin", end: ["bundle:await-exit-done"] },
  { name: "render-select", begin: "render:select-begin", end: ["render:select-end"] },
  { name: "render-renderMedia", begin: "render:renderMedia-begin", end: ["render:renderMedia-end"] },
  { name: "render-probe", begin: "render:probe-begin", end: ["render:probe-end"] },
  { name: "chunks", begin: "chunks:begin", end: ["chunks:end"] },
];
const familyOf = new Map();
for (const family of families) {
  familyOf.set(family.begin, { family, kind: "begin" });
  for (const end of family.end) familyOf.set(end, { family, kind: "end" });
}

const stacks = new Map();
const durations = [];
const unmatchedEnds = [];
const pairedAt = [];
for (const record of records) {
  const hit = familyOf.get(record.stage);
  if (!hit) continue;
  const key = hit.family.name;
  if (!stacks.has(key)) stacks.set(key, []);
  const stack = stacks.get(key);
  if (hit.kind === "begin") {
    stack.push(record);
  } else {
    const begin = stack.pop();
    if (!begin) {
      unmatchedEnds.push({ family: key, wall: record.wall, stage: record.stage });
      continue;
    }
    durations.push({
      family: key,
      site: begin.site ?? null,
      child: begin.child ?? null,
      chunk: begin.chunk ?? null,
      ms: Math.round(record.ms - begin.ms),
      beganAt: begin.wall,
      endedAt: record.wall,
    });
  }
}

const openNow = [];
for (const [family, stack] of stacks) {
  for (const begin of stack) {
    openNow.push({ family, stage: begin.stage, site: begin.site ?? null, child: begin.child ?? null, chunk: begin.chunk ?? null, pid: begin.pid, beganAt: begin.wall });
  }
}

const spawned = new Map();
for (const record of records) {
  if (record.stage === "spawn") spawned.set(record.child, record);
  if (record.stage === "exit" || record.stage === "exit-error") spawned.delete(record.child);
}
const aliveChildren = [...spawned.values()].map((r) => ({ child: r.child, exe: r.exe, site: r.site, spawnedAt: r.wall }));

const counts = {};
for (const record of records) counts[record.stage] = (counts[record.stage] ?? 0) + 1;

const longest = [...durations].sort((a, b) => b.ms - a.ms).slice(0, 8);

const report = {
  records: records.length,
  firstWall: records[0]?.wall ?? null,
  lastWall: records.at(-1)?.wall ?? null,
  stageCounts: counts,
  unmatchedEnds,
  openAtTraceEnd: openNow,
  childrenAliveAtTraceEnd: aliveChildren,
  longestPairedWaits: longest,
  pairedByFamily: Object.fromEntries(
    families.map((f) => [f.name, durations.filter((d) => d.family === f.name).length]),
  ),
};

// State at each requested wall time: the same stack pairing, cut at that time.
function openAt(recs) {
  const local = new Map();
  for (const record of recs) {
    const hit = familyOf.get(record.stage);
    if (!hit) continue;
    const key = hit.family.name;
    if (!local.has(key)) local.set(key, []);
    if (hit.kind === "begin") local.get(key).push(record);
    else local.get(key).pop();
  }
  return [...local.values()].flat();
}
for (const at of atWalls) {
  const cut = at.includes("T") ? at : `${records[0].wall.slice(0, 10)}T${at}Z`;
  const before = records.filter((r) => r.wall <= cut);
  const alive = new Map();
  for (const record of before) {
    if (record.stage === "spawn") alive.set(record.child, record);
    if (record.stage === "exit" || record.stage === "exit-error") alive.delete(record.child);
  }
  report[`stateAt ${at}`] = {
    awaitingAt: openAt(before).map((r) => ({ stage: r.stage, site: r.site ?? null, child: r.child ?? null, chunk: r.chunk ?? null, beganAt: r.wall })),
    childrenAlive: [...alive.values()].map((r) => ({ child: r.child, exe: r.exe, site: r.site, spawnedAt: r.wall })),
  };
}

console.log(JSON.stringify(report, null, 2));
