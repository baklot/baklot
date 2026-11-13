import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { buildStudioBundle } from "../build.ts";
import { createStudioServer } from "../server/app.ts";
import { compileRoutes, matchRoute } from "../server/http.ts";
import { loadStudioBundle, StudioBundleError, studioStaticRoutes, type StudioBundle } from "../server/static.ts";
import { closeServer, listenLoopback, loopbackRequest, testDeps } from "./support.ts";

const BUILD_TIMEOUT_MS = 120_000;
const CSP = "default-src 'self'; frame-ancestors 'none'; base-uri 'none'";

let work = "";
let dist = "";
let bundle: StudioBundle;

beforeAll(async () => {
  work = await mkdtemp(path.join(os.tmpdir(), "studio-static-"));
  dist = path.join(work, "dist");
  await buildStudioBundle({ outDir: dist });
  bundle = await loadStudioBundle(dist);
}, BUILD_TIMEOUT_MS);

afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

/** A copy of the built bundle that the test may change. */
async function copyOfBundle(name: string): Promise<string> {
  const target = path.join(work, name);
  await cp(dist, target, { recursive: true });
  return target;
}

describe("studio static bundle", () => {
  test("the server refuses to start when a served file's digest differs from provenance", async () => {
    const changed = await copyOfBundle("changed");
    const app = path.join(changed, "app.js");
    await writeFile(app, `${await readFile(app, "utf8")}\n;void 0;`);
    const failure = await loadStudioBundle(changed).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(StudioBundleError);
    expect(failure instanceof Error ? failure.message : "").toContain("app.js");
  });

  test("the server refuses to start when a file the provenance names is missing", async () => {
    const missing = await copyOfBundle("missing");
    await rm(path.join(missing, "app.css"));
    await expect(loadStudioBundle(missing)).rejects.toThrow("the bundle is missing app.css");
  });

  test("the server refuses a provenance record it does not recognise", async () => {
    const other = await copyOfBundle("other-format");
    await writeFile(path.join(other, "provenance.json"), JSON.stringify({ format: "something-else" }));
    await expect(loadStudioBundle(other)).rejects.toThrow("unknown format");
  });

  test("the client's screen paths answer with the shell, and the bundled files answer at their paths", () => {
    const compiled = compileRoutes([studioStaticRoutes(bundle)]);
    for (const screen of ["/", "/signin", "/account/passkey", "/account/agents", "/connect-agent", "/studio", "/studio/new", "/studio/prod_1/pages", "/studio/prod_1/greenlight"]) {
      expect({ screen, kind: matchRoute(compiled, "GET", screen).kind }).toEqual({ screen, kind: "route" });
    }
    for (const asset of ["/app.js", "/app.css", "/fonts/literata-normal.woff2"]) {
      expect({ asset, kind: matchRoute(compiled, "GET", asset).kind }).toEqual({ asset, kind: "route" });
    }
  });

  test("paths outside the client, other methods, and files the bundle does not list are not served", () => {
    const compiled = compileRoutes([studioStaticRoutes(bundle)]);
    expect(matchRoute(compiled, "GET", "/api/studio/home").kind).toBe("not_found");
    expect(matchRoute(compiled, "GET", "/nope.js").kind).toBe("not_found");
    expect(matchRoute(compiled, "GET", "/index.html").kind).toBe("not_found");
    expect(matchRoute(compiled, "GET", "/fonts/../provenance.json").kind).toBe("not_found");
    expect(matchRoute(compiled, "POST", "/signin").kind).toBe("method_not_allowed");
  });
});

describe("studio static responses", () => {
  let server: Server;
  let port = 0;

  beforeAll(async () => {
    server = createStudioServer(testDeps(), [studioStaticRoutes(bundle)]);
    port = await listenLoopback(server);
  });

  afterAll(async () => {
    await closeServer(server);
  });

  test("a screen path answers the shell as HTML under the CSP of L73", async () => {
    const response = await loopbackRequest(port, { method: "GET", path: "/studio/prod_1/pages" });
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(response.headers["content-security-policy"]).toBe(CSP);
    expect(response.body).toContain('<script type="module" src="/app.js"></script>');
  });

  test("the script, the stylesheet and a font answer with their own content types", async () => {
    const script = await loopbackRequest(port, { method: "GET", path: "/app.js" });
    expect(script.status).toBe(200);
    expect(script.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    const css = await loopbackRequest(port, { method: "GET", path: "/app.css" });
    expect(css.headers["content-type"]).toBe("text/css; charset=utf-8");
    const font = await loopbackRequest(port, { method: "GET", path: "/fonts/literata-normal.woff2" });
    expect(font.status).toBe(200);
    expect(font.headers["content-type"]).toBe("font/woff2");
  });

  test("an unknown path answers 404 JSON and not the shell", async () => {
    const response = await loopbackRequest(port, { method: "GET", path: "/not-a-screen" });
    expect(response.status).toBe(404);
    expect(JSON.parse(response.body)).toEqual({ error: "not_found" });
  });
});
