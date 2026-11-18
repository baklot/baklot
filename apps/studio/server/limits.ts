import { OPERATION_CLASSES, OPERATION_CLASS_IDS, type OperationClass } from "../../../packages/core/src/operation-classes.ts";
import { operationCapFor, validateOperationClassSettings, type OperationClassSettings } from "../../../packages/core/src/operation-class-settings.ts";
import { creativeStationSchema, type CreativeStation } from "../../../packages/core/src/studio/common.ts";
import { validateBrief } from "../../../packages/core/src/studio/documents/brief.ts";
import type { StudioReviewChallenge } from "../../../packages/core/src/studio/review.ts";
import { accountBudgetPath, BudgetRepository, productionBudgetPath, stationBudgetPath, type Budget } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { operationClassSettingsPath } from "../../../packages/pipeline/src/hosted/operation-class-settings.ts";
import type { Json, StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { readStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { readStudioCommission } from "../../../packages/pipeline/src/hosted/studio/commission-store.ts";
import type { StudioPerson } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioWebAuthnChallenge } from "../../../packages/pipeline/src/hosted/studio/greenlight.ts";
import { INTERPRETATION_CLASS, PAGES_STATION } from "../../../packages/pipeline/src/hosted/studio/interpretation-availability.ts";
import { STUDIO_LIBRARY_PRODUCTION_ID } from "../../../packages/pipeline/src/hosted/studio/library.ts";
import { ownerActChallengePath, personAccountAuthority, prepareOwnerAct, recordOwnerAct, StudioOwnerActRefused, type OwnerAct, type OwnerActChallengeRecord, type OwnerActOptions, type OwnerActRecord, type OwnerLimitEntry, type PreparedOwnerAct } from "../../../packages/pipeline/src/hosted/studio/owner-acts.ts";
import { withStudioSpendRead } from "../../../packages/pipeline/src/hosted/studio/spend.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "../../../packages/pipeline/src/hosted/studio/stage-registry.ts";
import { studioMoney } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { readStudioTitle, StudioViewRefused, studioProductionOf } from "../../../packages/pipeline/src/hosted/studio/views.ts";
import { readStudioListedProductions } from "../../../packages/pipeline/src/hosted/studio/production-listing.ts";
import type { StudioServerDeps } from "./deps.ts";
import { accountPath, type StudioAccountRecord } from "./identity.ts";
import { FormRefused, microsOf, objectOf, stringOf } from "./forms.ts";
import { createStudioAssertionVerifier, type PasskeyRelyingParty } from "./passkeys.ts";
import { sessionPath, type StudioSessionRecord } from "./session.ts";
import { studioStandingOf } from "./standing.ts";

const EMPTY_LIMITS_FORM = "set at least one limit";

/** Null and omitted amounts leave that target unchanged. Values are whole micro-USD. */
export interface LimitsForm {
 readonly productionId: string | null;
 readonly accountBudgetMicros: number | null;
 readonly sharedLibraryBudgetMicros: number | null;
 readonly productionBudgetMicros: number | null;
 readonly stageBudgets: Readonly<Partial<Record<CreativeStation, number>>>;
 readonly caps: Readonly<Partial<Record<OperationClass, number>>>;
}

const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;

function optionalMicros(value: unknown, field: string, minimum: number): number | null {
 return value === undefined || value === null ? null : microsOf(value, field, minimum);
}

export function parseLimitsForm(input: unknown): LimitsForm {
 const body = objectOf(input, "the limits form");
 const productionId = body.productionId === undefined || body.productionId === null ? null : stringOf(body.productionId, "productionId");
 if (productionId !== null && !PRODUCTION_ID.test(productionId)) throw new FormRefused("invalid_payload", "invalid productionId");
 const stages: Partial<Record<CreativeStation, number>> = {};
 const caps: Partial<Record<OperationClass, number>> = {};
 for (const [id, value] of Object.entries(body.stageBudgets == null ? {} : objectOf(body.stageBudgets, "stageBudgets"))) {
  const stage = creativeStationSchema.safeParse(id);
  if (!stage.success) throw new FormRefused("invalid_payload", "unknown stage");
  const amount = optionalMicros(value, "stage budget", 0);
  if (amount !== null) stages[stage.data] = amount;
 }
 for (const [id, value] of Object.entries(body.caps == null ? {} : objectOf(body.caps, "caps"))) {
  if (!Object.hasOwn(OPERATION_CLASSES, id)) throw new FormRefused("invalid_payload", "unknown job");
  const amount = optionalMicros(value, "cap", 1);
  if (amount !== null) caps[id as OperationClass] = amount;
 }
 // The existing screen still sends these two fields until P14 replaces it.
 const pages = optionalMicros(body.pagesBudgetMicros, "pagesBudgetMicros", 0);
 const change = optionalMicros(body.changeInterpretationCapMicroUsd, "changeInterpretationCapMicroUsd", 1);
 if (pages !== null) {
  if (stages[PAGES_STATION] !== undefined) throw new FormRefused("invalid_payload", "duplicate stage budget");
  stages[PAGES_STATION] = pages;
 }
 if (change !== null) {
  if (caps[INTERPRETATION_CLASS] !== undefined) throw new FormRefused("invalid_payload", "duplicate cap");
  caps[INTERPRETATION_CLASS] = change;
 }
 const form: LimitsForm = {
  productionId,
  accountBudgetMicros: optionalMicros(body.accountBudgetMicros, "accountBudgetMicros", 0),
  sharedLibraryBudgetMicros: optionalMicros(body.sharedLibraryBudgetMicros, "sharedLibraryBudgetMicros", 0),
  productionBudgetMicros: optionalMicros(body.productionBudgetMicros, "productionBudgetMicros", 0),
  stageBudgets: stages,
  caps,
 };
 if (productionId === null && (form.productionBudgetMicros !== null || Object.keys(stages).length > 0)) {
  throw new FormRefused("invalid_payload", "a production is required for production and stage budgets");
 }
 if (form.accountBudgetMicros === null && form.sharedLibraryBudgetMicros === null && form.productionBudgetMicros === null
  && Object.keys(stages).length === 0 && Object.keys(caps).length === 0) {
  throw new FormRefused("invalid_payload", EMPTY_LIMITS_FORM);
 }
 return form;
}

/** One passkey act binds every submitted target. */
export function limitsAct(form: LimitsForm): Extract<OwnerAct, { kind: "set_limit"; targets: readonly OwnerLimitEntry[] }> {
 const targets: OwnerLimitEntry[] = [];
 if (form.accountBudgetMicros !== null) targets.push({ target: { kind: "account" }, limitMicros: form.accountBudgetMicros });
 if (form.sharedLibraryBudgetMicros !== null) targets.push({ target: { kind: "production", productionId: STUDIO_LIBRARY_PRODUCTION_ID }, limitMicros: form.sharedLibraryBudgetMicros });
 if (form.productionId !== null) {
  if (form.productionBudgetMicros !== null) targets.push({ target: { kind: "production", productionId: form.productionId }, limitMicros: form.productionBudgetMicros });
  for (const [stationId, limitMicros] of Object.entries(form.stageBudgets)) {
   if (limitMicros !== undefined) targets.push({ target: { kind: "station", productionId: form.productionId, stationId }, limitMicros });
  }
 }
 for (const operationClass of OPERATION_CLASS_IDS) {
  const maxOperationMicroUsd = form.caps[operationClass];
  if (maxOperationMicroUsd !== undefined) targets.push({ operationClass, maxOperationMicroUsd });
 }
 return { kind: "set_limit", targets, studioOnly: true };
}

/** Rechecks the owner's live account and standing inside preparation and commit transactions. */
export function studioOwnerActOptions(deps: StudioServerDeps, sessionToken?: string): OwnerActOptions {
 return {
  authority: personAccountAuthority,
  clock: () => deps.clock.now(),
  ownerFence: async (tx, accountId, actor) => {
   if (actor.kind !== "person" || actor.accountId !== accountId) return false;
   if (sessionToken !== undefined) {
    const session = await tx.get<StudioSessionRecord>(sessionPath(sessionToken));
    if (session?.accountId !== accountId || typeof session.expiresAt !== "number" || session.expiresAt <= deps.clock.now()) return false;
   }
   const account = await tx.get<StudioAccountRecord>(accountPath(accountId));
   return account?.format === "studio-account-v1" && typeof account.email === "string"
    && await studioStandingOf(deps.config, tx, account.email) === "owner";
  },
 };
}

export async function prepareLimits(deps: StudioServerDeps, person: StudioPerson, input: unknown, sessionToken?: string): Promise<PreparedOwnerAct> {
 const form = parseLimitsForm(input);
 if (form.productionId !== null) await studioProductionOf(deps.db, { accountId: person.accountId, productionId: form.productionId });
 return prepareOwnerAct(deps.db, person.accountId, { actor: person, act: limitsAct(form) }, studioOwnerActOptions(deps, sessionToken));
}

export async function recordLimits(deps: StudioServerDeps, rp: PasskeyRelyingParty, person: StudioPerson, input: unknown, sessionToken?: string): Promise<OwnerActRecord> {
 const body = objectOf(input, "the limits request");
 const challengeId = stringOf(body.challengeId, "challengeId");
 if (body.response === undefined) throw new FormRefused("invalid_payload", "response is required");
 const challenge = await deps.db.get<OwnerActChallengeRecord>(ownerActChallengePath(person.accountId, challengeId));
 if (challenge === null || challenge.act.kind !== "set_limit") throw new StudioOwnerActRefused("not_found", "no limits challenge");
 const response: Json = body.response as Json;
 return recordOwnerAct(deps.db, person.accountId, { challengeId, actor: person, response }, { ...studioOwnerActOptions(deps, sessionToken), verifier: createStudioAssertionVerifier({ db: deps.db, rp, person }) });
}

export function limitsWebAuthnChallenge(prepared: PreparedOwnerAct): string {
 return studioWebAuthnChallenge(prepared.challenge as unknown as StudioReviewChallenge);
}

export interface LimitsStatus {
 readonly productionId: string;
 readonly account: Budget | null;
 readonly production: Budget | null;
 readonly pages: Budget | null;
 readonly changeInterpretationCapMicroUsd: number | null;
}

/** The old status endpoint remains in use until the screen cutover. */
export async function limitsStatus(deps: StudioServerDeps, accountId: string, productionId: string): Promise<LimitsStatus> {
 await studioProductionOf(deps.db, { accountId, productionId });
 const budgets = new BudgetRepository(deps.db, accountId);
 const stored = await deps.db.get<OperationClassSettings>(operationClassSettingsPath(accountId));
 const checked = stored === null ? null : validateOperationClassSettings(stored);
 if (checked !== null && !checked.valid) throw new Error("operation class settings are invalid");
 const cap = operationCapFor(checked?.valid ? checked.settings : null, INTERPRETATION_CLASS);
 return {
  productionId, account: await budgets.getAccountBudget(), production: await budgets.getProductionBudget(productionId),
  pages: await budgets.getStationBudget(productionId, PAGES_STATION),
  changeInterpretationCapMicroUsd: cap.kind === "set" ? cap.maxOperationMicroUsd : null,
 };
}

export interface StudioLimitsRow {
 readonly label: string;
 readonly kind: "budget" | "cap";
 readonly limitMicros: number | null;
 readonly spentMicros: number | null;
 readonly reservedMicros: number | null;
 readonly limit: string;
 readonly spent: string;
 readonly reserved: string;
 readonly breached: boolean;
}

export interface StudioLimitsView {
 readonly emptyFormLine: string;
 readonly productions: readonly { readonly id: string; readonly title: string }[];
 readonly productionId: string | null;
 readonly rows: readonly StudioLimitsRow[];
 readonly fields: {
  readonly account: number | null;
  readonly library: number | null;
  readonly production: number | null;
  readonly amounts: { readonly account: string; readonly library: string; readonly production: string };
  readonly stages: readonly { readonly phase: string; readonly stages: readonly { readonly id: CreativeStation; readonly label: string; readonly limitMicros: number | null; readonly value: string }[] }[];
  readonly caps: readonly { readonly operationClass: OperationClass; readonly label: string; readonly maxMicros: number | null; readonly value: string }[];
 };
}

function inputValue(micros: number | null): string {
 if (micros === null) return "";
 const whole = Math.floor(micros / 1_000_000);
 const fraction = String(micros % 1_000_000).padStart(6, "0").replace(/0+$/, "");
 return fraction === "" ? String(whole) : `${whole}.${fraction}`;
}

function budgetRow(label: string, budget: Budget | null): StudioLimitsRow {
 if (budget !== null && (![budget.limitMicros, budget.spentMicros, budget.reservedMicros].every((v) => Number.isSafeInteger(v) && v >= 0)
  || typeof budget.breached !== "boolean")) throw new Error("invalid budget");
 return {
  label, kind: "budget", limitMicros: budget?.limitMicros ?? null, spentMicros: budget?.spentMicros ?? null,
  reservedMicros: budget?.reservedMicros ?? null, limit: budget === null ? "Not set" : studioMoney(budget.limitMicros),
  spent: budget === null ? "Not set" : studioMoney(budget.spentMicros),
  reserved: budget === null ? "Not set" : studioMoney(budget.reservedMicros), breached: budget?.breached ?? false,
 };
}

/** The limits table and form are read from one consistent snapshot. */
export async function readStudioLimitsView(db: StateDatabase, accountId: string, productionId: string | null = null): Promise<StudioLimitsView> {
 if (productionId !== null && !PRODUCTION_ID.test(productionId)) throw new StudioViewRefused("not_found", "production not found");
 return withStudioSpendRead(db, async (snapshot) => {
  const registry = loadStudioStageRegistry();
  const index = await readStudioListedProductions(snapshot, accountId);
  const productions = await Promise.all(index.map(async ({ productionId: id }) => {
   const address = { accountId, productionId: id };
   await studioProductionOf(snapshot, address);
   return { id, title: (await readStudioTitle(snapshot, address)) ?? "Title not recorded" };
  }));
  if (productionId !== null) {
   await studioProductionOf(snapshot, { accountId, productionId });
   if (!productions.some((item) => item.id === productionId)) throw new StudioViewRefused("not_found", "production not found");
  }
  const selected = productionId ?? productions[0]?.id ?? null;
  const [account, library, settings] = await Promise.all([
   snapshot.get<Budget>(accountBudgetPath(accountId)),
   snapshot.get<Budget>(productionBudgetPath(accountId, STUDIO_LIBRARY_PRODUCTION_ID)),
   snapshot.get<OperationClassSettings>(operationClassSettingsPath(accountId)),
  ]);
  const checked = settings === null ? null : validateOperationClassSettings(settings);
  if (checked !== null && !checked.valid) throw new Error("operation class settings are invalid");
  const caps = OPERATION_CLASS_IDS.map((operationClass) => {
   const cap = operationCapFor(checked?.valid ? checked.settings : null, operationClass);
   const maxMicros = cap.kind === "set" ? cap.maxOperationMicroUsd : null;
   const label = operationClass === INTERPRETATION_CLASS ? "Change cap per request" : `${OPERATION_CLASSES[operationClass].job} cap per request`;
   return { operationClass, label, maxMicros, value: inputValue(maxMicros) };
  });
  const rows: StudioLimitsRow[] = [budgetRow("Account budget", account), budgetRow("Shared library", library)];
  let production: Budget | null = null;
  let stages: StudioLimitsView["fields"]["stages"] = [];
  if (selected !== null) {
   const address = { accountId, productionId: selected };
   const title = productions.find((item) => item.id === selected)!.title;
   const [productionBudget, commission, artifact, stageBudgets] = await Promise.all([
    snapshot.get<Budget>(productionBudgetPath(accountId, selected)), readStudioCommission(snapshot, address),
    readStudioArtifact(snapshot, { ...address, artifactId: "brief" }),
    Promise.all(registry.inPhaseOrder.map((stage) => snapshot.get<Budget>(stationBudgetPath(accountId, selected, stage.id)))),
   ]);
   production = productionBudget;
   rows.push(budgetRow(`${title} · production`, productionBudget));
   const brief = artifact?.content == null ? null : validateBrief(artifact.content);
   const scope = { medium: commission?.medium ?? "picture", form: commission?.form ?? (brief?.valid ? brief.value.form : null), story: commission?.story ?? (brief?.valid ? brief.value.story : null) } as const;
   const byStage = new Map(registry.inPhaseOrder.map((stage, index) => [stage.id, stageBudgets[index] ?? null]));
   stages = registry.frame.phases.map((phase) => ({
    phase: phase.name,
    stages: phase.stages.flatMap((id) => {
     const { definition, notApplicable } = effectiveStageDefinition(registry, id, scope);
     const budget = byStage.get(id) ?? null;
     if (budget !== null) rows.push(budgetRow(`${title} · ${definition.label}`, budget));
     const owned = OPERATION_CLASS_IDS.some((key) => {
      const owner = OPERATION_CLASSES[key].owningStation;
      return owner.kind === "fixed" && owner.station === id;
     });
     if (notApplicable !== null || (definition.maker.kind !== "agent" && definition.maker.kind !== "generation" && definition.readers.length === 0 && !owned)) return [];
     return [{ id, label: definition.label, limitMicros: budget?.limitMicros ?? null, value: inputValue(budget?.limitMicros ?? null) }];
    }),
   })).filter((phase) => phase.stages.length > 0);
  }
  for (const cap of caps) rows.push({
   label: cap.label, kind: "cap", limitMicros: cap.maxMicros, spentMicros: null, reservedMicros: null,
   limit: cap.maxMicros === null ? "Not set" : studioMoney(cap.maxMicros), spent: "", reserved: "", breached: false
  });
  return {
   emptyFormLine: EMPTY_LIMITS_FORM,
   productions, productionId: selected, rows, fields: {
    account: account?.limitMicros ?? null, library: library?.limitMicros ?? null, production: production?.limitMicros ?? null,
    amounts: { account: inputValue(account?.limitMicros ?? null), library: inputValue(library?.limitMicros ?? null), production: inputValue(production?.limitMicros ?? null) },
    stages, caps,
   }
  };
 });
}
