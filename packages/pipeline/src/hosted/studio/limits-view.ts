/**
 * The limits screen's read and form shape (L81). The view reads the selected production and its stage budgets and the
 * change caps from one snapshot. The server parses the form and the web client renders the view; both import these types
 * from here, so the web never imports from the server.
 */
import { OPERATION_CLASSES, OPERATION_CLASS_IDS, type OperationClass } from "../../../../core/src/operation-classes.ts";
import { operationCapFor, validateOperationClassSettings, type OperationClassSettings } from "../../../../core/src/operation-class-settings.ts";
import type { CreativeStation } from "../../../../core/src/studio/common.ts";
import { validateBrief } from "../../../../core/src/studio/documents/brief.ts";
import { productionBudgetPath, stationBudgetPath, type Budget } from "../budget-state.ts";
import { operationClassSettingsPath } from "../operation-class-settings.ts";
import { hostedProductionPath, StateConflict, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { loadProviderCatalog } from "../provider-catalog.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import { readStudioCommission } from "./commission-store.ts";
import { studioArtifactPointerPath, studioArtifactRevisionPath, studioDigest, studioProductionScope } from "./contract.ts";
import { INTERPRETATION_CLASS } from "./interpretation-availability.ts";
import { withStudioSpendRead } from "./spend.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "./stage-registry.ts";
import { studioMoney } from "./stage-view.ts";
import { readStudioTitle, StudioViewRefused, studioProductionOf } from "./views.ts";
import { isImportedState } from "./imported-kind.ts";
import { readStudioListedProductions } from "./production-listing.ts";
import type { StudioIndexEntry } from "./production-index.ts";

/** The limits form, in micro-USD. Null and omitted amounts leave that target unchanged. */
export interface LimitsForm {
 readonly productionId: string | null;
 readonly productionBudgetMicros: number | null;
 readonly stageBudgets: Readonly<Partial<Record<CreativeStation, number>>>;
 readonly caps: Readonly<Partial<Record<OperationClass, number>>>;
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
  readonly production: number | null;
  readonly amounts: { readonly production: string };
  readonly stages: readonly { readonly phase: string; readonly stages: readonly { readonly id: CreativeStation; readonly label: string; readonly fieldLabel: string; readonly limitMicros: number | null; readonly value: string }[] }[];
  readonly caps: readonly { readonly operationClass: OperationClass; readonly label: string; readonly fieldLabel: string; readonly maxMicros: number | null; readonly value: string }[];
 };
}

const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;
/** What the screen says when the form has nothing to set. */
const EMPTY_FORM_LINE = "Set at least one limit.";

/** The prepared brief or automatic production selection changed before the snapshot was taken. */
class LimitsViewMoved extends StateConflict { }

function inputValue(micros: number | null): string {
 if (micros === null) return "";
 const whole = Math.floor(micros / 1_000_000);
 const fraction = String(micros % 1_000_000).padStart(6, "0").replace(/0+$/, "");
 return fraction === "" ? String(whole) : `${whole}.${fraction}`;
}

function budgetRow(label: string, budget: Budget | null, zeroIsUnset = false): StudioLimitsRow {
 if (budget !== null && (![budget.limitMicros, budget.spentMicros, budget.reservedMicros].every((v) => Number.isSafeInteger(v) && v >= 0)
  || typeof budget.breached !== "boolean")) throw new Error("invalid budget");
 return {
  label, kind: "budget", limitMicros: budget?.limitMicros ?? null, spentMicros: budget?.spentMicros ?? null,
  reservedMicros: budget?.reservedMicros ?? null, limit: budget === null || (zeroIsUnset && budget.limitMicros === 0) ? "Not set" : studioMoney(budget.limitMicros),
  spent: budget === null ? "Not set" : studioMoney(budget.spentMicros),
  reserved: budget === null ? "Not set" : studioMoney(budget.reservedMicros), breached: budget?.breached ?? false,
 };
}

/**
 * The account's listed productions that have limits. An imported production is listed in the account like any other and has none (it
 * never reaches admission, so nothing of it is spent or capped here): it is neither offered on this page nor chosen when none is asked
 * for, and asking for it by name is a production this page has not got. Asking each listed production for what only a studio production
 * has would answer for the whole account with the first import in it.
 */
async function listedProductionsWithLimits(reader: Pick<StateTransaction, "get">, accountId: string): Promise<readonly StudioIndexEntry[]> {
 const listed = await readStudioListedProductions(reader, accountId);
 const stored = await Promise.all(listed.map(({ productionId }) => reader.get<Production>(hostedProductionPath(accountId, productionId))));
 return listed.filter((_, index) => !(stored[index] !== null && isImportedState(stored[index]!.state)));
}

/** The limits table and form are read from one consistent snapshot. Caps appear only for classes the catalog serves. */
export async function readStudioLimitsView(db: StateDatabase, accountId: string, productionId: string | null = null): Promise<StudioLimitsView> {
 if (productionId !== null && !PRODUCTION_ID.test(productionId)) throw new StudioViewRefused("not_found", "production not found");
 for (let attempt = 0; attempt < 3; attempt++) {
  const preparedProduction = productionId ?? (await listedProductionsWithLimits(db, accountId))[0]?.productionId ?? null;
  const preparedBrief = preparedProduction === null ? null : await readStudioArtifact(db, { accountId, productionId: preparedProduction, artifactId: "brief" });
  try {
   return await withStudioSpendRead(db, async (snapshot, verify) => {
    const registry = loadStudioStageRegistry();
    const catalog = loadProviderCatalog();
    const index = await listedProductionsWithLimits(snapshot, accountId);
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
    if (selected !== preparedProduction) throw new LimitsViewMoved("production selection changed while reading limits");
    const settings = await snapshot.get<OperationClassSettings>(operationClassSettingsPath(accountId));
    const checked = settings === null ? null : validateOperationClassSettings(settings);
    if (checked !== null && !checked.valid) throw new Error("operation class settings are invalid");
    const caps = OPERATION_CLASS_IDS.filter((operationClass) => catalog.forClass(operationClass).length > 0).map((operationClass) => {
     const cap = operationCapFor(checked?.valid ? checked.settings : null, operationClass);
     const maxMicros = cap.kind === "set" ? cap.maxOperationMicroUsd : null;
     const label = operationClass === INTERPRETATION_CLASS ? "Change cap per request" : `${OPERATION_CLASSES[operationClass].job} cap per request`;
     return { operationClass, label, fieldLabel: `${label} (USD)`, maxMicros, value: inputValue(maxMicros) };
    });
    const rows: StudioLimitsRow[] = [];
    let production: Budget | null = null;
    let stages: StudioLimitsView["fields"]["stages"] = [];
    if (selected !== null) {
     const address = { accountId, productionId: selected };
     const title = productions.find((item) => item.id === selected)!.title;
     const currentPointer = await snapshot.get(studioArtifactPointerPath(accountId, selected, "brief"));
     if (studioDigest(currentPointer) !== studioDigest(preparedBrief?.pointer ?? null)) throw new LimitsViewMoved("brief changed while reading limits");
     if (preparedBrief !== null) {
      const currentRevision = await snapshot.get(studioArtifactRevisionPath(accountId, selected, "brief", preparedBrief.revision.revision));
      if (studioDigest(currentRevision) !== studioDigest(preparedBrief.revision)) throw new LimitsViewMoved("brief revision changed while reading limits");
      if (preparedBrief.content !== null) await verify(studioProductionScope(accountId, selected), "studio-document", preparedBrief.revision.digest);
     }
     const [productionBudget, commission, stageBudgets] = await Promise.all([
      snapshot.get<Budget>(productionBudgetPath(accountId, selected)), readStudioCommission(snapshot, address),
      Promise.all(registry.inPhaseOrder.map((stage) => snapshot.get<Budget>(stationBudgetPath(accountId, selected, stage.id)))),
     ]);
     production = productionBudget;
     rows.push(budgetRow(`${title} · production`, productionBudget, true));
     const brief = preparedBrief?.content == null ? null : validateBrief(preparedBrief.content);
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
       return [{ id, label: definition.label, fieldLabel: `${definition.label} budget (USD)`, limitMicros: budget?.limitMicros ?? null, value: inputValue(budget?.limitMicros ?? null) }];
      }),
     })).filter((phase) => phase.stages.length > 0);
    }
    for (const cap of caps) rows.push({
     label: cap.label, kind: "cap", limitMicros: cap.maxMicros, spentMicros: null, reservedMicros: null,
     limit: cap.maxMicros === null ? "Not set" : studioMoney(cap.maxMicros), spent: "", reserved: "", breached: false
    });
    return {
     emptyFormLine: EMPTY_FORM_LINE,
     productions, productionId: selected, rows, fields: {
      production: production?.limitMicros ?? null,
      amounts: { production: inputValue(production === null || production.limitMicros === 0 ? null : production.limitMicros) },
      stages, caps,
     }
    };
   });
  } catch (error) {
   if (!(error instanceof LimitsViewMoved) || attempt === 2) throw error;
  }
 }
 throw new StateConflict("could not read a consistent limits view");
}
