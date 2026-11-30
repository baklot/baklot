/** A route handler gets the path parameters and the query. A handler that returns nothing has rendered its own page. */
export interface RouteContext {
  readonly params: Readonly<Record<string, string>>;
  readonly query: URLSearchParams;
  readonly path: string;
  readonly signal: AbortSignal;
}

export type RouteHandler = (context: RouteContext) => void | Promise<void>;

export interface Route {
  readonly pattern: string;
  readonly handle: RouteHandler;
}

/** Path routes of the client. A `:name` segment captures one segment, as on the server. */
export class Router {
  private readonly routes: readonly Route[];
  private readonly fallback: RouteHandler;
  private generation = 0;
  private activeRoute: AbortController | null = null;

  constructor(routes: readonly Route[], fallback: RouteHandler) {
    this.routes = routes;
    this.fallback = fallback;
  }

  /** Starts routing: the current path renders now, and back and forward re-render. Same-origin links route in the page. */
  start(): void {
    window.addEventListener("popstate", () => void this.dispatch());
    document.addEventListener("click", (event) => this.interceptLink(event));
    void this.dispatch();
  }

  /** Moves to a path of this application without a reload. */
  navigate(path: string, options: { replace?: boolean } = {}): void {
    if (options.replace === true) history.replaceState(null, "", path);
    else history.pushState(null, "", path);
    void this.dispatch();
  }

  /** The path and query the page shows now. */
  current(): { readonly path: string; readonly query: URLSearchParams } {
    return { path: location.pathname, query: new URLSearchParams(location.search) };
  }

  /** Whether a render is still the latest one. An older, slower render must not overwrite a newer page. */
  isCurrent(generation: number): boolean {
    return generation === this.generation;
  }

  /** The generation a new render takes. Renders started before it are stale. */
  beginRender(): number {
    this.generation += 1;
    return this.generation;
  }

  /**
   * Starts a render of the current route that replaces the one on screen, as a page read again in place for a new query.
   * The route's earlier renders, a pending one included, are stale: their signal aborts. The new render's signal aborts in
   * turn when the next render starts or the route changes, so the newest render always wins.
   */
  supersede(): AbortSignal {
    this.activeRoute?.abort();
    this.activeRoute = new AbortController();
    this.beginRender();
    return this.activeRoute.signal;
  }

  private async dispatch(): Promise<void> {
    this.activeRoute?.abort();
    this.activeRoute = new AbortController();
    const signal = this.activeRoute.signal;
    this.beginRender();
    const path = location.pathname.replace(/\/+$/, "") || "/";
    for (const route of this.routes) {
      const match = matchPattern(route.pattern, path);
      if (match === null) continue;
      await route.handle({ params: match, query: new URLSearchParams(location.search), path, signal });
      return;
    }
    await this.fallback({ params: {}, query: new URLSearchParams(location.search), path, signal });
  }

  private interceptLink(event: MouseEvent): void {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!(target instanceof HTMLAnchorElement) || target.target !== "" || target.hasAttribute("download")) return;
    const url = new URL(target.href);
    if (url.origin !== location.origin) return;
    event.preventDefault();
    this.navigate(url.pathname + url.search + url.hash);
  }
}

function matchPattern(pattern: string, path: string): Record<string, string> | null {
  const patternParts = pattern.split("/").filter((part) => part !== "");
  const pathParts = path.split("/").filter((part) => part !== "");
  if (patternParts.length !== pathParts.length) return null;
  const params: Record<string, string> = {};
  for (const [index, part] of patternParts.entries()) {
    const actual = pathParts[index] ?? "";
    if (part.startsWith(":")) {
      params[part.slice(1)] = decodeURIComponent(actual);
    } else if (part !== actual) {
      return null;
    }
  }
  return params;
}
