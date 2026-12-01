import type { CatalogEntry } from "../../../../core/src/provider-catalog-entry.ts";
import type { OperationClass } from "../../../../core/src/operation-classes.ts";

export type StudioReferenceQuoteBasis = "catalog_rate" | "token_rate" | "tariff" | "vendor_prices_each_request" | "none";

/** The source of a reference price, not a claim that a listed price is a bound. */
export interface StudioReferenceSource {
 readonly label: string;
 readonly url: string | null;
 readonly observedAt: string;
 /** Tariff effective dates are not observations of the vendor's fact. */
 readonly dateKind?: "observed" | "valid_from";
}

export interface StudioReferenceQuote {
 readonly provider: string;
 readonly model: string;
 readonly operationClass: OperationClass;
 readonly basis: StudioReferenceQuoteBasis;
 readonly maximumMicroUsd: number | null;
 /** The least a valid request can be billed, priced by the same function admission quotes with, or absent when the rate has no smaller unit than the reference job. */
 readonly minimumMicroUsd?: number | null;
 readonly source: StudioReferenceSource | null;
}

/** Server-owned pricing facts. A port is bound to the account whose tariffs it reads. */
export interface StudioReferenceQuotePort {
 quote(entry: CatalogEntry, operationClass: OperationClass): Promise<StudioReferenceQuote>;
}
