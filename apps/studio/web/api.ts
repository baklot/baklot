import type { StudioHomeList, StudioNewView, StudioPagesView } from "../../../packages/pipeline/src/hosted/studio/views.ts";

/** The session the server reports to the page. `csrfToken` is the value of the x-csrf-token header on every write (L69). */
export interface SessionView {
  readonly accountId: string;
  readonly fresh: boolean;
  readonly csrfToken: string;
}

/** A refusal or failure from the server. `code` is the server's error code; `body` is the whole JSON answer. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: Readonly<Record<string, unknown>>;

  constructor(status: number, code: string, body: Readonly<Record<string, unknown>>) {
    super(code);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

/** The calls the page makes to the server. Every write passes the CSRF token the session reported (L69). */
export const api = {
  session: () => getJson<SessionView>("/auth/session"),
  requestCode: (email: string) => postJson<{ status: string }>("/auth/code", { email }),
  verifyCode: (email: string, code: string) => postJson<{ status: string; accountId: string }>("/auth/verify", { email, code }),
  signOut: (csrfToken: string) => postJson<{ status: string }>("/auth/sign-out", {}, csrfToken),
  passkeyOptions: (csrfToken: string) => postJson<{ challengeId: string; options: Readonly<Record<string, unknown>> }>("/account/passkeys/options", {}, csrfToken),
  passkeyVerify: (csrfToken: string, challengeId: string, response: unknown) => postJson<{ credentialId: string; createdAt: string }>("/account/passkeys/verify", { challengeId, response }, csrfToken),
  home: () => getJson<StudioHomeList>("/api/studio/home"),
  newView: () => getJson<StudioNewView>("/api/studio/new"),
  createProduction: (csrfToken: string, title: string, createToken: string) => postJson<{ productionId: string }>("/api/studio/productions", { title, createToken }, csrfToken),
  pages: (productionId: string) => getJson<StudioPagesView>(`/api/studio/productions/${encodeURIComponent(productionId)}/pages`),
};

async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(path, { headers: { accept: "application/json" }, credentials: "same-origin" });
  return answer<T>(response);
}

async function postJson<T>(path: string, body: unknown, csrfToken?: string): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json", "content-type": "application/json" };
  if (csrfToken !== undefined) headers["x-csrf-token"] = csrfToken;
  const response = await fetch(path, { method: "POST", headers, body: JSON.stringify(body), credentials: "same-origin" });
  return answer<T>(response);
}

async function answer<T>(response: Response): Promise<T> {
  const parsed = await response.json().catch(() => null);
  const body: Readonly<Record<string, unknown>> = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : {};
  if (!response.ok) {
    const code = typeof body.error === "string" ? body.error : "request_failed";
    throw new ApiError(response.status, code, body);
  }
  return body as T;
}
