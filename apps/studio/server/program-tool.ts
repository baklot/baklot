import { GoogleAuth } from "google-auth-library";
import { ProgramWorkerClient, type StudioProgramWorker } from "../../../packages/bridge/src/program-client.ts";

/**
 * The render worker at the assembly service whose URL is STUDIO_ASSEMBLY_URL. A deployed caller presents a Google ID
 * token for that service; a test passes its own token source.
 */
export function programWorkerFromAssemblyUrl(url: string, options: { readonly token?: () => Promise<string> } = {}): StudioProgramWorker {
  return new ProgramWorkerClient({ url, token: options.token ?? idTokenSource(url) });
}

/** An ID token for the service's origin, from the platform credentials. The same source the media and providers use. */
function idTokenSource(audience: string): () => Promise<string> {
  let auth: GoogleAuth | undefined;
  return async () => {
    auth ??= new GoogleAuth();
    const client = await auth.getIdTokenClient(audience);
    return client.idTokenProvider.fetchIdToken(audience);
  };
}
