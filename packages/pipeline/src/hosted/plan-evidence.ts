import { createHash } from "node:crypto";
import { z } from "zod";
import { parseProductionPlanV2 } from "../../../core/src/production-plan-v2.ts";
import { hostedContentDigest } from "./intent.ts";

const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const id = z.string().min(1).max(500);
/** Source IDs feed source/<base64url> action and role names with 500-byte limits. */
const sourceId = id.refine((value) => !!value.trim() && Buffer.byteLength(`source/${Buffer.from(value).toString("base64url")}`) <= 500 && Buffer.byteLength(`evidence:source-receipt:${value}`) <= 500, "source ID exceeds downstream action or evidence limits");
const position = z.number().int().safe().nonnegative();
const span = z.object({ unitId: id, start: position, end: position }).strict();
const citation = z.object({ sourceId, receiptDigest: digest, textDigest: digest, start: position, end: position, passageDigest: digest }).strict();
const coverage = span.extend({ classification: z.enum(["factual", "attributed", "inference", "hypothetical", "creative"]), claimId: id.optional(), reason: z.string().min(1).max(4000).optional() }).strict();
const claim = z.object({ id, text: z.string().min(1).max(10000), spans: z.array(span).min(1).max(256), citations: z.array(citation).max(64), useLimit: z.string().min(1).max(4000) }).strict();
/** Authored inputs are declarations, never acquisition or entailment authority. */
export const hostedPlanEvidenceV1Schema = z.object({
 schemaVersion: z.literal(1), planDigest: digest, readoutDigest: digest, inventoryDigest: digest,
 sources: z.array(z.object({ id: sourceId, url: z.string().url().max(4096).refine((value) => { try { const u = new URL(value); return u.protocol === "https:" && !u.username && !u.password && !u.hash; } catch { return false; } }) }).strict()),
 coverage: z.array(coverage).min(1).max(20000), claims: z.array(claim).max(10000),
 episode: z.discriminatedUnion("kind", [z.object({ kind: z.literal("standalone") }).strict(), z.object({ kind: z.literal("series"), seriesDigest: digest, episodeId: id, episodeScopeDigest: digest }).strict()]),
}).strict();
export type HostedPlanEvidenceV1 = z.infer<typeof hostedPlanEvidenceV1Schema>;
export type PlanSourceRequest = HostedPlanEvidenceV1["sources"][number];
/** Acquisition is bound to the approved plan and selected source, not to later citation receipts. */
export function planSourceRequestDigest(input: { accountId: string; productionId: string; planDigest: string; policyDigest: string; source: PlanSourceRequest }): string {
 return hostedContentDigest({ kind: "plan-source-acquisition-v1", ...input });
}
export interface PlanInventoryUnit { id: string; location: string; text: string; textDigest: string; byteLength: number }
export interface PlanSourceReceipt {
 schemaVersion: 1; accountId: string; productionId: string; actionId: string; requestDigest: string; policyDigest: string;
 requestedUrl: string; finalUrl: string; redirects: readonly { fromUrl: string; toUrl: string; status: number }[]; acquiredAt: string; responseStatus: 200; mediaType: string;
 rawDigest: string; rawBytes: number; textDigest: string; textBytes: number; extractorVersion: string;
}
/** A trusted server loader must authenticate the receipt and exact production/source grants before creating this value. */
export interface PlanCapturedSource { sourceId: string; receiptDigest: string; receipt: PlanSourceReceipt; text: Uint8Array }
export interface PlanEvidenceIssue { path: string; reason: string }
const sha = (bytes: string | Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
function unit(id: string, location: string, text: string): PlanInventoryUnit {
 return { id, location, text, textDigest: sha(text), byteLength: Buffer.byteLength(text) };
}
/** Inventory is generated from authoritative inputs, not the sidecar's proposed list. */
export function derivePlanReviewInventory(rawPlan: unknown, readout: string): PlanInventoryUnit[] {
 const plan = parseProductionPlanV2(rawPlan);
 if (!plan.readout || sha(readout) !== plan.readout.digest) throw new Error("approved readout digest mismatch");
 const units: PlanInventoryUnit[] = [unit("readout", "readout", readout)];
 for (const cue of plan.narration) units.push(unit(`narration:${cue.id}`, `narration/${cue.id}/text`, cue.text));
 for (const shot of plan.shots) {
  if (shot.performance.audio.mode !== "none") for (const line of shot.performance.audio.dialogue) units.push(unit(`dialogue:${shot.id}:${line.id}`, `shots/${shot.id}/dialogue/${line.id}/text`, line.text));
  for (const [i, text] of shot.requiredVisible.entries()) units.push(unit(`visible:${shot.id}:${i}`, `shots/${shot.id}/requiredVisible/${i}`, text));
  for (const [i, text] of shot.prohibited.entries()) units.push(unit(`prohibited:${shot.id}:${i}`, `shots/${shot.id}/prohibited/${i}`, text));
 }
 if (new Set(units.map((u) => u.id)).size !== units.length) throw new Error("duplicate review inventory identity");
 return units;
}
function validRange(bytes: Uint8Array, start: number, end: number): boolean {
 if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > bytes.byteLength) return false;
 try { new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(start, end)); return true; } catch { return false; }
}
export interface PlanEvidenceValidationInput {
 accountId: string; productionId: string; policyDigest: string; plan: unknown; readout: string; declaration: unknown;
 captures: readonly PlanCapturedSource[];
 /** Established independently from the authoritative production/series record, never the declaration. */
 episodeScope: { kind: "standalone" } | { kind: "series"; seriesDigest: string; episodeId: string; episodeScopeDigest: string } | null;
}
/** Structural preflight only. A passing result is not an assessment or plan-gate pass. */
export function validateHostedPlanEvidence(input: PlanEvidenceValidationInput): { ok: true; declaration: HostedPlanEvidenceV1; inventory: PlanInventoryUnit[]; inventoryDigest: string } | { ok: false; issues: PlanEvidenceIssue[] } {
 const issues: PlanEvidenceIssue[] = [];
 const parsed = hostedPlanEvidenceV1Schema.safeParse(input.declaration);
 if (!parsed.success) return { ok: false, issues: parsed.error.issues.map((e) => ({ path: e.path.join("."), reason: e.message })) };
 const declaration = parsed.data;
 let inventory: PlanInventoryUnit[];
 try { inventory = derivePlanReviewInventory(input.plan, input.readout); } catch { return { ok: false, issues: [{ path: "readout", reason: "plan or approved readout unavailable or mismatched" }] }; }
 const inventoryDigest = hostedContentDigest(inventory.map(({ id, location, textDigest, byteLength }) => ({ id, location, textDigest, byteLength })));
 if (declaration.planDigest !== hostedContentDigest(input.plan)) issues.push({ path: "planDigest", reason: "plan binding mismatch" });
 if (declaration.readoutDigest !== sha(input.readout)) issues.push({ path: "readoutDigest", reason: "readout binding mismatch" });
 if (declaration.inventoryDigest !== inventoryDigest) issues.push({ path: "inventoryDigest", reason: "inventory binding mismatch" });
 const recordedEpisode = declaration.episode, currentEpisode = input.episodeScope;
 if (!currentEpisode || recordedEpisode.kind !== currentEpisode.kind
  || (recordedEpisode.kind === "series" && currentEpisode.kind === "series"
   && (recordedEpisode.episodeId !== currentEpisode.episodeId || recordedEpisode.episodeScopeDigest !== currentEpisode.episodeScopeDigest))) {
  issues.push({ path: "episode", reason: "authoritative episode scope missing or mismatched" });
 }
 const sourceIds = new Set<string>();
 const captures = new Map<string, PlanCapturedSource>();
 for (const source of declaration.sources) {
  if (sourceIds.has(source.id)) issues.push({ path: `sources.${source.id}`, reason: "duplicate source identity" });
  sourceIds.add(source.id);
 }
 for (const capture of input.captures) {
  if (captures.has(capture.sourceId)) { issues.push({ path: `sources.${capture.sourceId}`, reason: "duplicate capture" }); continue; }
  captures.set(capture.sourceId, capture);
  const declared = declaration.sources.find((source) => source.id === capture.sourceId);
  const r = capture.receipt;
  if (!declared || !r || r.schemaVersion !== 1 || r.accountId !== input.accountId || r.productionId !== input.productionId || r.requestedUrl !== declared.url || r.responseStatus !== 200
   || r.policyDigest !== input.policyDigest || r.requestDigest !== planSourceRequestDigest({ accountId: input.accountId, productionId: input.productionId, planDigest: declaration.planDigest, policyDigest: input.policyDigest, source: declared })
   || !/^sha256:[a-f0-9]{64}$/.test(capture.receiptDigest) || !/^sha256:[a-f0-9]{64}$/.test(r.rawDigest) || !/^sha256:[a-f0-9]{64}$/.test(r.textDigest)
   || !(capture.text instanceof Uint8Array) || capture.text.byteLength !== r.textBytes || sha(capture.text) !== r.textDigest || !Number.isSafeInteger(r.rawBytes) || r.rawBytes < 1
   || !r.actionId || !r.finalUrl || !r.acquiredAt || !r.extractorVersion || !Array.isArray(r.redirects)
   || !r.redirects.every((redirect) => redirect && typeof redirect.fromUrl === "string" && typeof redirect.toUrl === "string" && Number.isInteger(redirect.status) && redirect.status >= 300 && redirect.status < 400)) {
   issues.push({ path: `sources.${capture.sourceId}`, reason: "capture is missing or mismatched" });
  }
 }
 for (const source of declaration.sources) if (!captures.has(source.id)) issues.push({ path: `sources.${source.id}`, reason: "source not captured" });
 const inventoryById = new Map(inventory.map((entry) => [entry.id, entry]));
 const claimById = new Map<string, typeof declaration.claims[number]>();
 const spanKeys = new Set<string>();
 const spanKey = (claimId: string, unitId: string, start: number, end: number) => JSON.stringify([claimId, unitId, start, end]);
 for (const c of declaration.claims) {
  if (claimById.has(c.id)) issues.push({ path: `claims.${c.id}`, reason: "duplicate claim identity" });
  claimById.set(c.id, c);
  for (const s of c.spans) {
   const key = spanKey(c.id, s.unitId, s.start, s.end);
   if (spanKeys.has(key)) issues.push({ path: `claims.${c.id}.spans`, reason: "duplicate claim span" });
   spanKeys.add(key);
  }
 }
 const byUnit = new Map<string, typeof declaration.coverage>();
 const coverageKeys = new Set<string>();
 for (const entry of declaration.coverage) {
  if (!inventoryById.has(entry.unitId)) issues.push({ path: `coverage.${entry.unitId}`, reason: "unknown inventory unit" });
  const list = byUnit.get(entry.unitId) ?? []; list.push(entry); byUnit.set(entry.unitId, list);
  if (entry.claimId) coverageKeys.add(spanKey(entry.claimId, entry.unitId, entry.start, entry.end));
 }
 const referenced = new Set<string>();
 for (const u of inventory) {
  const bytes = Buffer.from(u.text, "utf8");
  const entries = (byUnit.get(u.id) ?? []).sort((a, b) => a.start - b.start || a.end - b.end);
  let cursor = 0;
  for (const entry of entries) {
   if (entry.start !== cursor || !validRange(bytes, entry.start, entry.end)) issues.push({ path: `coverage.${u.id}`, reason: "coverage has gap, overlap or invalid UTF-8 boundary" });
   cursor = entry.end;
   if (entry.classification === "factual" || entry.classification === "attributed") {
    const c = entry.claimId && claimById.get(entry.claimId);
    if (!c || !spanKeys.has(spanKey(c.id, u.id, entry.start, entry.end))) issues.push({ path: `coverage.${u.id}`, reason: "factual span lacks matching claim" });
    else referenced.add(c.id);
   } else if (entry.claimId || !entry.reason?.trim()) issues.push({ path: `coverage.${u.id}`, reason: "nonfactual classification needs a reason and no claim" });
  }
  if (cursor !== bytes.byteLength || entries.length === 0) issues.push({ path: `coverage.${u.id}`, reason: "inventory unit is not fully covered" });
 }
 for (const c of declaration.claims) {
  if (!referenced.has(c.id)) issues.push({ path: `claims.${c.id}`, reason: "claim is not referenced by coverage" });
  if (!c.citations.length) issues.push({ path: `claims.${c.id}.citations`, reason: "factual or attributed claim lacks a captured passage" });
  for (const s of c.spans) if (!coverageKeys.has(spanKey(c.id, s.unitId, s.start, s.end))) issues.push({ path: `claims.${c.id}.spans`, reason: "claim span is not covered" });
  for (const ref of c.citations) {
   const captured = captures.get(ref.sourceId);
   if (!captured || ref.receiptDigest !== captured.receiptDigest || ref.textDigest !== captured.receipt.textDigest || !validRange(captured.text, ref.start, ref.end)
    || sha(captured.text.subarray(ref.start, ref.end)) !== ref.passageDigest) issues.push({ path: `claims.${c.id}.citations`, reason: "source passage is unavailable or mismatched" });
  }
 }
 return issues.length ? { ok: false, issues } : { ok: true, declaration, inventory, inventoryDigest };
}

/** Validate a completed immutable declaration before the controller CAS publishes it.
 * The verifier must independently read the acquisition action/receipt and exact account,
 * production and source grants. A proposed citation has no authority by itself. */
export async function finalizeHostedPlanEvidence(input: PlanEvidenceValidationInput & {
 initialDeclaration: unknown;
 verifyCapture: (capture: PlanCapturedSource) => Promise<boolean>;
}): Promise<{ ok: true; initialDigest: string; completedDigest: string; declaration: HostedPlanEvidenceV1; inventory: PlanInventoryUnit[]; inventoryDigest: string } | { ok: false; issues: PlanEvidenceIssue[] }> {
 const initial = hostedPlanEvidenceV1Schema.safeParse(input.initialDeclaration);
 const completed = hostedPlanEvidenceV1Schema.safeParse(input.declaration);
 if (!initial.success || !completed.success) return { ok: false, issues: [{ path: "declaration", reason: "initial or completed declaration is invalid" }] };
 if (initial.data.claims.some((claim) => claim.citations.length !== 0)) return { ok: false, issues: [{ path: "initialDeclaration.claims", reason: "initial citations must be empty" }] };
 const withoutCitations = (value: HostedPlanEvidenceV1) => ({ ...value, claims: value.claims.map(({ citations: _citations, ...rest }) => rest) });
 if (hostedContentDigest(withoutCitations(initial.data)) !== hostedContentDigest(withoutCitations(completed.data))) return { ok: false, issues: [{ path: "declaration", reason: "completion changed authored content outside citations" }] };
 if (typeof input.verifyCapture !== "function") return { ok: false, issues: [{ path: "captures", reason: "capture authority unavailable" }] };
 for (const capture of input.captures) {
  try {
   if (!await input.verifyCapture(capture)) return { ok: false, issues: [{ path: `sources.${capture.sourceId}`, reason: "capture authority refused" }] };
  } catch {
   return { ok: false, issues: [{ path: `sources.${capture.sourceId}`, reason: "capture authority unavailable" }] };
  }
 }
 const verified = validateHostedPlanEvidence(input);
 if (!verified.ok) return verified;
 return { ...verified, initialDigest: hostedContentDigest(initial.data), completedDigest: hostedContentDigest(completed.data) };
}
