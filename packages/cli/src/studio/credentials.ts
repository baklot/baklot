import { createHostedCredentialReader, type HostedCredentialReaderOptions } from "../hosted-credentials.ts";
import { CREDENTIAL_PROVIDERS, CredentialVault, type CredentialMasterProvider, type CredentialProvider, type CredentialRepository } from "../hosted-vault/credential-vault.ts";

/**
 * The process readers of a studio key (studio-application phase E, L53). A key leaves the vault only for one of three
 * reasons: an operation the server reserved (forOperation), a quote read that holds a claim for that provider and
 * revision (forRead, purpose quote), or a probe at the revision the probe names while that revision is active
 * (forRead, purpose probe). Every other read returns null.
 */

/** A claim a quote read holds. Only a held claim for the same provider and revision releases a key to that read. */
export interface StudioHeldQuoteClaim {
 readonly state: "held";
 readonly provider: string;
 readonly credentialRevision: number;
}

export type StudioCredentialPurpose = { readonly kind: "probe" } | { readonly kind: "quote"; readonly claim: StudioHeldQuoteClaim };

export interface StudioOperationReadRequest {
 readonly provider: string;
 readonly credentialRevision: number;
 /** The reserved operation id. */
 readonly id: string;
}

export interface StudioProcessCredentialOptions {
 /** The account the server authenticated. It is never request data. */
 readonly accountId: string;
 readonly repository: CredentialRepository;
 readonly master: CredentialMasterProvider;
 /** The operation reader's own settings: production, lease, state and clock. */
 readonly operation: HostedCredentialReaderOptions;
 /** Replaces the operation reader. Tests use it to observe the delegation. */
 readonly createOperationReader?: typeof createHostedCredentialReader;
}

export interface StudioProcessCredentials {
 forOperation(request: StudioOperationReadRequest): Promise<string | null>;
 forRead(provider: string, credentialRevision: number, purpose: StudioCredentialPurpose): Promise<string | null>;
}

function isCredentialProvider(provider: string): provider is CredentialProvider {
 return (CREDENTIAL_PROVIDERS as readonly string[]).includes(provider);
}

/** The process credential readers of one account. A provider outside the vault, or a revision that moved, releases nothing. */
export function createStudioProcessCredentials(options: StudioProcessCredentialOptions): StudioProcessCredentials {
 if (options.operation.accountId !== options.accountId) throw new Error("Studio credential account does not match the operation reader");
 const vault = new CredentialVault(options.repository, options.master, async (account: string) => account);
 const readOperation = (options.createOperationReader ?? createHostedCredentialReader)(options.operation);
 return {
  async forOperation(request) {
   return readOperation(request.provider, request.credentialRevision, request.id);
  },
  async forRead(provider, credentialRevision, purpose) {
   if (!isCredentialProvider(provider)) return null;
   if (purpose.kind === "quote" && (purpose.claim.state !== "held" || purpose.claim.provider !== provider || purpose.claim.credentialRevision !== credentialRevision)) return null;
   return vault.retrieveForWorker(options.accountId, provider, credentialRevision);
  },
 };
}
