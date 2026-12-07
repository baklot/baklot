import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ControlMedium, WorkflowStatus } from "../../../../core/src/studio/common.ts";
import { checkJudgeSchema, type StudioCheckJudge, type StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { StudioMediaControl } from "../../../../core/src/studio/media-controls.ts";
import { coverageGaps, parseCoverageFloor } from "../../../../core/src/studio/coverage-floor.ts";
import type { StateDatabase } from "../production-state.ts";
import { studioDigest, type StudioPerson } from "./contract.ts";
import { readStudioCheckView, studioCheckFilesMissing, studioCheckRunMet, StudioCheckRefused, type StudioCheckCandidate, type StudioCheckCall, type StudioCheckRun, type StudioCheckSources } from "./control-sets.ts";
import { studioCheckLatestReadPath } from "./control-runs.ts";
import { readStudioCheckArming, studioCheckArming, studioCheckStanding } from "./control-standing.ts";
import { STUDIO_DEPENDENCY_GRAPH, type StudioEvidenceNode } from "./dependency-graph.ts";
import { STUDIO_INSTRUMENTS, type StudioInstrumentRegistry } from "./instruments/index.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import type { StudioCheckExampleView, StudioCheckSetView, StudioChecksGroupName, StudioChecksRow, StudioChecksView, StudioChecksWord } from "./checks-view.ts";
import { CHECKS_BUDGET_SPENT, CHECKS_BUDGET_UNSET, checksBudgetLeft, checksBudgetRefusal, checksBudgetView, dollarsOf, readChecksBudget } from "./checks-budget.ts";
import { packRoot } from "./pack-link.ts";

export interface StudioCheckQuoteView {
 readonly model: string;
 readonly provider: string;
 readonly identity: string | null;
 readonly instructionsDigest: string;
 readonly costMicros: number;
 readonly modelRef: StudioCheckJudge["model"];
}
export interface StudioChecksViewOptions {
 readonly db: StateDatabase;
 readonly sources: StudioCheckSources;
 readonly actor: StudioPerson;
 readonly hasPasskey: boolean;
 readonly release?: StudioGateRelease;
 readonly registry?: StudioInstrumentRegistry;
 readonly quote?: StudioCheckQuoteView | null;
 readonly quoteUnavailable?: string;
 readonly clock?: () => number;
}

type Read = { readonly candidate: StudioCheckCandidate; readonly viewDigest: string; readonly latestCall: StudioCheckCall | null; readonly callHead: { readonly callId: string } | null; readonly run: StudioCheckRun | null; readonly runHead: { readonly runId: string; readonly runDigest: string } | null; readonly progressId: string | null };
type RowState = { readonly status: WorkflowStatus; readonly word: StudioChecksWord; readonly line: string };
const groupFor: Record<ControlMedium, StudioChecksGroupName> = { document: "Documents", image: "Stills", photoreal: "Picture", cel_animation: "Picture", audio: "Sound" };
const groups: readonly StudioChecksGroupName[] = ["Documents", "Stills", "Picture", "Sound"];
const date = (value: string | number): string => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(value));
let cachedCoverageFloor: ReturnType<typeof parseCoverageFloor> | undefined;
const coverageFloor = (): ReturnType<typeof parseCoverageFloor> =>
 (cachedCoverageFloor ??= parseCoverageFloor(JSON.parse(readFileSync(join(packRoot(), "content", "coverage-floor.json"), "utf8"))));

function nodes(): readonly StudioEvidenceNode[] {
 const unique = new Map<string, StudioEvidenceNode>();
 for (const node of STUDIO_DEPENDENCY_GRAPH().evidence) {
  if (node.authority === "human") continue;
  for (const medium of node.media) {
   const key = `${node.instrument}\u0000${medium}`;
   if (!unique.has(key)) unique.set(key, { ...node, media: [medium] });
  }
 }
 return [...unique.values()];
}
function labelOf(node: StudioEvidenceNode, registry: StudioInstrumentRegistry): { name: string; sentence: string } {
 const entry = registry[node.instrument];
 return entry ? { name: entry.name, sentence: Object.values(entry.labels).join(", ") + "." } : { name: node.instrument.replaceAll("-", " "), sentence: node.instrument.replaceAll("-", " ") + "." };
}

function promotionOf(candidate: StudioCheckCandidate, registry: StudioInstrumentRegistry): StudioCheckSetView["promotion"] {
 const missing = coverageGaps(coverageFloor(), candidate.manifest).map(id => ({ id, label: registry[candidate.manifest.instrument]?.labels[id] ?? id }));
 if (missing.length === 0) return { promotable: true, missing, line: null };
 const labels = missing.map(item => item.label);
 const names = labels.length === 1 ? labels[0] : labels.length === 2 ? labels.join(" and ") : `${labels.slice(0, -1).join(", ")}, and ${labels[labels.length - 1]}`;
 return { promotable: false, missing, line: `This set cannot be armed as it stands: it has no known good and known bad example of ${names}, which the committed set covers. Accepting it records your approval; it will not arm until those examples are added.` };
}

async function coverageOf(options: StudioChecksViewOptions, node: StudioEvidenceNode, medium: ControlMedium, read: Read | null, release: StudioGateRelease, registry: StudioInstrumentRegistry): Promise<StudioCheckSetView["coverage"]> {
 const entry = release.instruments[node.instrument];
 const configured = entry?.armed?.[medium];
 if (read === null || configured === undefined || entry?.controls[medium] !== read.candidate.manifestDigest) return null;
 const confirmed = new Map<string, unknown>([[`${node.instrument}\u0000${medium}`, { call: read.latestCall, callHead: read.callHead, head: read.runHead, run: read.run }]]);
 const arming = read.latestCall?.callId === configured.confirmation.callId
  ? studioCheckArming({ node, medium, release, confirmed })
  : await options.db.transaction(tx => readStudioCheckArming(tx, { node, medium, release }));
 if (arming === null) return null;
 const labels: Readonly<Record<string, string>> = registry[node.instrument]?.labels ?? {};
 const armed = arming.checks.map(id => ({ id, label: labels[id] ?? id }));
 const needsPerson = Object.entries(labels).filter(([id]) => !arming.checks.includes(id)).map(([id, label]) => ({ id, label }));
 return { armed, needsPerson, needsPersonLine: needsPerson.length === 0 ? null : `A person is the check here for: ${needsPerson.map(item => item.label).join(", ")}.` };
}

function sentenceOf(labels: { sentence: string }, coverage: StudioCheckSetView["coverage"], committed: boolean): string {
 if (coverage === null) return committed ? labels.sentence : `${labels.sentence} A person is the check here.`;
 const armed = coverage.armed.length === 0 ? null : `${coverage.armed.map(item => item.label).join(", ")}.`;
 return [armed, coverage.needsPersonLine].filter((part): part is string => part !== null).join(" ");
}
function resultMatches(control: StudioMediaControl, run: StudioCheckRun | null): boolean {
 const result = run?.results.find(item => item.controlId === control.id);
 return result !== undefined && result.reason !== "could_not_run" && result.outcome === control.expect && (control.expect !== "not_pass" || result.reason === control.reason);
}
function statusOf(node: StudioEvidenceNode, medium: ControlMedium, read: Read | null, release: StudioGateRelease, coverage: StudioCheckSetView["coverage"], promotion: StudioCheckSetView["promotion"] | null): RowState {
 if (read?.progressId) return { status: "running", word: "In progress", line: "Running on the examples." };
 const call = read?.latestCall;
 if (call?.call === "accept") {
  const decision = coverage !== null ? "Confirmed checks decide in the running release."
   : promotion === null || promotion.promotable ? "It decides once the next release ships." : promotion.line ?? "";
  return { status: "passed", word: "Accepted", line: `Accepted on ${date(call.at)}. ${decision}`.trimEnd() };
 }
 if (call?.call === "send_back") return { status: "waiting_agent", word: "Sent back", line: `Sent back on ${date(call.at)}.` };
 if (read?.run) {
  const active = read.candidate.manifest.controls.filter(control => read.run?.checks.includes(control.check));
  const wrong = active.filter(control => !resultMatches(control, read.run)).length;
  if (!studioCheckRunMet(read.candidate, read.run)) return { status: "failed", word: "Failed", line: `The check got ${wrong} of ${active.length} examples wrong.` };
  const good = active.filter(control => control.expect === "pass").length;
  const bad = active.length - good;
  return { status: "waiting_human", word: "Waiting for you", line: `Waiting for you: ${good} good and ${bad} bad examples, every one as expected.` };
 }
 const standing = studioCheckStanding({ node, medium, release, confirmed: new Map(), judgeModel: null });
 if ("decides" in standing && standing.decides) return { status: "passed", word: "Decides now", line: "Decides on its committed examples, which CI runs on every change." };
 if (read === null) return { status: "pending", word: "Not needed", line: "The record has no example of this check failing. A person is the check here." };
 return { status: "pending", word: "Not started", line: "Waiting for the example files." };
}
function judgeOf(quote: StudioCheckQuoteView | null | undefined): StudioCheckJudge | null {
 return quote ? { model: quote.modelRef, identity: quote.identity, instructionsDigest: quote.instructionsDigest } : null;
}
async function readOf(options: StudioChecksViewOptions, instrument: string, medium: ControlMedium): Promise<Read | null> {
 try {
  const pointer = await options.db.get<{ manifestDigest?: unknown; judge?: unknown }>(studioCheckLatestReadPath(instrument, medium));
  const checked = checkJudgeSchema.safeParse(pointer?.judge);
  const judge = checked.success ? checked.data : judgeOf(options.quote);
  let read = await readStudioCheckView(options.db, options.sources, instrument, medium, options.actor, judge);
  if (checked.success && pointer?.manifestDigest !== read.candidate.manifestDigest) read = await readStudioCheckView(options.db, options.sources, instrument, medium, options.actor, judgeOf(options.quote));
  const progress = await options.db.get<{ format?: unknown; id?: unknown; manifestDigest?: unknown; expiresAt?: unknown }>(`studioChecks/${instrument}~${medium}/progress/current`);
  const progressId = progress?.format === "studio-check-progress-v1" && typeof progress.id === "string" && progress.manifestDigest === read.candidate.manifestDigest && typeof progress.expiresAt === "number" && progress.expiresAt > (options.clock ?? Date.now)() ? progress.id : null;
  return { ...read, progressId };
 } catch (error) { if (error instanceof StudioCheckRefused && error.code === "not_found") return null; throw error; }
}

export async function studioChecksViewOf(options: StudioChecksViewOptions): Promise<StudioChecksView> {
 if (!await options.db.transaction(tx => options.sources.allowed(options.actor, tx))) throw new StudioCheckRefused("not_found");
 const registry = options.registry ?? STUDIO_INSTRUMENTS();
 const release = options.release ?? STUDIO_GATE_RELEASE();
 const rows: Record<StudioChecksGroupName, StudioChecksRow[]> = { Documents: [], Stills: [], Picture: [], Sound: [] };
 const files = new Map<string, StudioChecksView["files"][number]>();
 for (const node of nodes()) {
  const medium = node.media[0];
  if (medium === undefined) continue;
  const read = await readOf(options, node.instrument, medium);
  for (const file of read?.candidate.files ?? []) files.set(file.sha256, file);
  const coverage = await coverageOf(options, node, medium, read, release, registry);
  const promotion = read === null ? null : promotionOf(read.candidate, registry);
  const state = statusOf(node, medium, read, release, coverage, promotion);
  const labels = labelOf(node, registry);
  const committed = studioCheckStanding({ node, medium, release, confirmed: new Map(), judgeModel: null });
  const sentence = sentenceOf(labels, coverage, "decides" in committed && committed.decides);
  rows[groupFor[medium]].push({ instrument: node.instrument, medium, name: labels.name, sentence, ...state, href: read ? `/account/checks/${node.instrument}/${medium}` : null });
 }
 const allFiles = [...files.values()].sort((a, b) => a.sha256.localeCompare(b.sha256));
 const count = allFiles.filter(file => file.present).length;
 const value = {
  title: "Checks" as const,
  lead: "Every check the studio runs, and the examples that show it can tell good work from bad. A check decides only after you accept its examples.",
  add: { label: "Add example files" as const, hint: "Pick the folder of example files. Only files these checks name are sent." },
  groups: groups.map(name => ({ name, rows: rows[name] })), files: allFiles,
  filesLine: `${count} of ${allFiles.length} example files stored.`,
  budget: checksBudgetView(await readChecksBudget(options.db, options.actor.accountId)),
 };
 return { ...value, viewDigest: studioDigest(value) };
}

const reasonWords: Readonly<Record<string, string>> = { does_not_decode: "It does not open.", wrong_size: "Its size does not match the plan.", wrong_shape: "Its shape does not match the plan.", blank: "It is blank.", text_present: "There is text where the shot allows none.", wrong_rate: "Its frame rate does not match the plan.", too_few_frames: "It has too few frames.", words_missing: "Speech recognition did not hear every word.", abrupt_end: "The sound stops abruptly.", overlap: "Two lines overlap.", too_loud: "It plays louder than the target.", too_quiet: "It plays quieter than the target.", digest_mismatch: "A file does not match its recorded digest.", handle_deficit: "A clip needs more footage than its take has.", off_cue: "A caption is off its line." };
function exampleOf(control: StudioMediaControl, candidate: StudioCheckCandidate, run: StudioCheckRun | null): StudioCheckExampleView {
 const found = run?.results.find(item => item.controlId === control.id);
 const matched = resultMatches(control, run);
 const reason = found?.reason ?? "unknown";
 const outcome = found === undefined ? null : found.reason === "could_not_run" || found.reason === "not_built_here" ? "could_not_run" : found.outcome === "pass" ? "passed" : "failed";
 const measured = found && "measured" in found && typeof found.measured === "object" && found.measured !== null && "values" in found.measured ? found.measured.values : null;
 const size = measured && typeof measured === "object" && !Array.isArray(measured) && "w" in measured && "h" in measured && "W" in measured && "H" in measured
  && [measured.w, measured.h, measured.W, measured.H].every(value => typeof value === "number") ? `It is ${measured.w} by ${measured.h}; the plan asks for ${measured.W} by ${measured.H}.` : null;
 const words = reason === "wrong_size" && size !== null ? size : reasonWords[reason] ?? `The check reported ${reason.replaceAll("_", " ")}.`;
 const line = reason === "not_built_here" ? "The model read is not built here." : outcome === "passed" ? "The check passed it." : outcome === "could_not_run" ? "The check could not run on it: the worker did not return a result." : `The check failed it: ${words}`;
 const provenance = control.provenance;
 const what = provenance.class === "made" ? provenance.what : provenance.class === "excerpt" ? provenance.what ?? provenance.why : undefined;
 const ending = what === undefined || /[.!?]$/.test(what) ? "" : ".";
 const madeLine = provenance.class === "made" ? `Made by a tool from ${provenance.from}: ${what}${ending}` : provenance.class === "excerpt" ? `Cut from ${provenance.from}: ${what}${ending}` : null;
 return {
  id: control.id, label: control.label, expect: control.expect, subject: control.subject.kind,
  media: control.subject.media.map(media => { const present = candidate.files.some(file => file.sha256 === media.sha256 && file.present); return { ...media, present, url: present ? `/api/studio/checks/files/sha256/${media.sha256.slice(7)}` : null }; }),
  whyLine: control.expect === "not_pass" ? `Why: "${provenance.why}"` : null,
  decidedLine: `Decided by ${provenance.decidedBy} on ${date(provenance.decidedAt)}.`, madeLine,
  result: outcome === null ? null : { outcome, line, asExpected: matched, expectedLine: reason === "not_built_here" ? "Not run here." : matched ? "As expected." : "Not as expected." },
 };
}

export async function studioCheckSetViewOf(options: StudioChecksViewOptions & { readonly instrument: string; readonly medium: ControlMedium }): Promise<StudioCheckSetView> {
 const { instrument, medium } = options;
 const node = nodes().find(item => item.instrument === instrument && item.media.includes(medium));
 if (!node) throw new StudioCheckRefused("not_found");
 const read = await readOf(options, instrument, medium);
 if (!read) throw new StudioCheckRefused("not_found");
 const { candidate, run, latestCall } = read;
 const name = labelOf(node, options.registry ?? STUDIO_INSTRUMENTS());
 const missing = studioCheckFilesMissing(candidate);
 const met = studioCheckRunMet(candidate, run);
 const acceptDisabled = missing ? "Add the example files first." : read.progressId ? "The check is running." : !met ? "Every example must come out as expected before you accept." : !options.hasPasskey ? "Add a passkey first." : null;
 const quote = options.quote;
 const budget = await readChecksBudget(options.db, options.actor.accountId);
 const budgetRefusal = checksBudgetRefusal(budget, quote?.costMicros);
 const budgetLine = budget !== null && budgetRefusal === null ? `Checks budget: ${dollarsOf(budget.limitMicros)}, ${dollarsOf(checksBudgetLeft(budget))} left.` : null;
 const entry = (options.registry ?? STUDIO_INSTRUMENTS())[instrument];
 const supportedRead = candidate.manifest.kind === "read" && entry?.kind === "media" && entry.reads?.[medium] !== undefined;
 const disabledLine = missing ? "Add the example files first." : read.progressId ? "The check is running." : budgetRefusal === "checks_budget_unset" ? CHECKS_BUDGET_UNSET : budgetRefusal === "checks_budget_spent" ? CHECKS_BUDGET_SPENT : options.quoteUnavailable ?? null;
 const judge = !supportedRead ? null : quote ? { model: quote.model, provider: quote.provider, label: `Check ${quote.model} on these examples`, costLine: `About $${(Math.ceil(quote.costMicros / 10_000) / 100).toFixed(2)} at listed prices, on your ${quote.provider} key.`, budgetLine, enabled: disabledLine === null, disabledLine } : { model: "No model available", provider: "Unavailable", label: "Check a model on these examples", costLine: "A price is not available yet.", budgetLine, enabled: false, disabledLine: disabledLine ?? "No eligible model is available." };
 const examples = candidate.manifest.controls.map(control => exampleOf(control, candidate, run));
 const runDate = run !== null && "at" in run && typeof run.at === "number" && Number.isFinite(new Date(run.at).getTime()) ? `, ${date(run.at)}` : "";
 const registry = options.registry ?? STUDIO_INSTRUMENTS();
 const release = options.release ?? STUDIO_GATE_RELEASE();
 const coverage = await coverageOf(options, node, medium, read, release, registry);
 const promotion = promotionOf(candidate, registry);
 const state = statusOf(node, medium, read, release, coverage, promotion);
 const committed = studioCheckStanding({ node, medium, release, confirmed: new Map(), judgeModel: null });
 const checksLine = `What it checks: ${sentenceOf(name, coverage, "decides" in committed && committed.decides)}`;
 return {
  instrument, medium, group: groupFor[medium], name: name.name, checksLine, kind: candidate.manifest.kind,
  ...state, question: "Are these the right examples for this check?",
  good: examples.filter(example => example.expect === "pass"), bad: examples.filter(example => example.expect === "not_pass"),
  absent: candidate.manifest.absent.map(item => ({ label: item.label, line: item.why })),
  actions: {
   run: { label: "Run the check on these examples", enabled: !missing && !read.progressId && candidate.manifest.kind === "measurement", disabledLine: missing ? "Add the example files first." : read.progressId ? "The check is running." : null }, judge,
   accept: { label: "Accept these examples", enabled: acceptDisabled === null, disabledLine: acceptDisabled, needsPasskey: !options.hasPasskey },
   sendBack: { label: "Send back", noteLabel: "What should change?", noteHint: "Say which example is wrong and why." }
  },
  callLine: latestCall === null ? null : latestCall.call === "accept" ? `Accepted on ${date(latestCall.at)}.` : `Sent back on ${date(latestCall.at)}.`,
  coverage, promotion,
  details: { manifestDigest: candidate.manifestDigest, runLine: run === null ? "Not run yet." : `${run.judge?.model.model ?? "Inspection worker"}${runDate}: ${run.results.length} examples`, commands: candidate.manifest.controls.flatMap(control => control.provenance.command ? [control.provenance.command] : []), records: candidate.manifest.controls.map(control => `${control.label}: ${control.provenance.source.path}, ${control.provenance.source.locator}`) },
  viewDigest: candidate.manifest.kind === "read" || read.progressId !== null ? studioDigest({ schema: "studio-check-read-view-v1", view: read.viewDigest, quote: quote ?? null, checksBudget: budget ?? null, quoteUnavailable: options.quoteUnavailable ?? null, progressId: read.progressId }) : read.viewDigest,
 };
}
