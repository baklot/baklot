// The vendored CLD defaults are deliberately unavailable in the worker. It
// injects its own account-scoped repository, master provider and authorizer.
export const config = {
 get googleCloudProject(): string { throw new Error("Explicit worker vault configuration is required"); },
 get firestoreDatabase(): string { throw new Error("Explicit worker vault configuration is required"); },
 get sessionMasterSecretName(): string { throw new Error("Explicit worker vault configuration is required"); },
};
