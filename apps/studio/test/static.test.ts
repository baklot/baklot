import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { buildStudioBundle } from "../build.ts";
import { createStudioServer } from "../server/app.ts";
import { compileRoutes, matchRoute } from "../server/http.ts";
import { loadStudioBundle, StudioBundleError, studioAssetRoutes, studioShellRoutes, studioStaticRoutes, type StudioBundle } from "../server/static.ts";
import { STUDIO_CLIENT_PATHS } from "../web/paths.ts";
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

  test("the server also checks copied identity assets against their provenance", async () => {
    const changed = await copyOfBundle("changed-identity");
    const mark = path.join(changed, "assets/marks/passed.svg");
    await writeFile(mark, `${await readFile(mark, "utf8")}\n`);
    await expect(loadStudioBundle(changed)).rejects.toThrow("served file assets/marks/passed.svg differs from its provenance digest");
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

  test("the shared client paths and every bundled asset have routes", () => {
    const shellRoutes = studioShellRoutes(bundle);
    expect(shellRoutes.map((route) => route.path)).toEqual([...STUDIO_CLIENT_PATHS]);
    const compiled = compileRoutes([studioStaticRoutes(bundle)]);
    for (const pattern of STUDIO_CLIENT_PATHS) {
      const screen = pattern.replace(":productionId", "prod_1").replace(":stageId", "brief").replace(":proposalId", "proposal_1");
      const match = matchRoute(compiled, "GET", screen);
      expect({ screen, kind: match.kind, pattern: match.kind === "route" ? match.route.path : "" }).toEqual({ screen, kind: "route", pattern });
    }
    for (const file of bundle.files.keys()) {
      if (file === "index.html") continue;
      expect({ file, kind: matchRoute(compiled, "GET", `/${file}`).kind }).toEqual({ file, kind: "route" });
    }
    for (const asset of ["/identity.css", "/identity.js", "/assets/gate.svg", "/assets/wordmark.svg", "/assets/marks/passed.svg", "/assets/images/room-beam-1536.webp", "/assets/fonts/atkinson-hyperlegible-next-latin-wght-normal.woff2", "/assets/fonts/OFL-source-serif-4.txt"]) {
      expect({ asset, kind: matchRoute(compiled, "GET", asset).kind }).toEqual({ asset, kind: "route" });
    }
    const pages = matchRoute(compiled, "GET", "/studio/prod_1/pages");
    expect(pages.kind === "route" ? pages.route.path : "").toBe("/studio/:productionId/:stageId");
    const greenlight = matchRoute(compiled, "GET", "/studio/prod_1/greenlight");
    expect(greenlight.kind === "route" ? greenlight.route.path : "").toBe("/studio/:productionId/:stageId");
  });

  test("paths outside the client, other methods, and files the bundle does not list are not served", () => {
    const compiled = compileRoutes([studioStaticRoutes(bundle)]);
    expect(matchRoute(compiled, "GET", "/api/studio/home").kind).toBe("not_found");
    expect(matchRoute(compiled, "GET", "/nope.js").kind).toBe("not_found");
    expect(matchRoute(compiled, "GET", "/index.html").kind).toBe("not_found");
    expect(matchRoute(compiled, "GET", "/fonts/../provenance.json").kind).toBe("not_found");
    expect(matchRoute(compiled, "GET", "/provenance.json").kind).toBe("not_found");
    expect(matchRoute(compiled, "GET", "/assets/wordmark-ink.svg").kind).toBe("not_found");
    expect(matchRoute(compiled, "GET", "/assets/images/PROVENANCE.md").kind).toBe("not_found");
    expect(matchRoute(compiled, "GET", "/fonts/literata-normal.woff2").kind).toBe("not_found");
    expect(matchRoute(compiled, "POST", "/signin").kind).toBe("method_not_allowed");
  });
});

describe("studio static responses", () => {
  let server: Server;
  let port = 0;

  beforeAll(async () => {
    server = createStudioServer(testDeps(), [studioAssetRoutes(bundle)], [studioShellRoutes(bundle)]);
    port = await listenLoopback(server);
  });

  afterAll(async () => {
    await closeServer(server);
  });

  test("screen navigations answer the shell as HTML under the CSP", async () => {
    for (const screen of ["/studio/new", "/studio/prod_1", "/studio/prod_1/brief", "/studio/prod_1/pages", "/studio/prod_1/pages/proposals/proposal_1", "/account/keys"]) {
      const response = await loopbackRequest(port, { method: "GET", path: screen, headers: { accept: "text/html" } });
      expect({ screen, status: response.status }).toEqual({ screen, status: 200 });
      expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(response.headers["content-security-policy"]).toBe(CSP);
      expect(response.body).toContain('<script type="module" src="/app.js"></script>');
      expect(response.body).toContain('<script src="/boot.js" defer></script>');
    }
  });

  test("a JSON read of a shell path reaches the API instead of the shell", async () => {
    const response = await loopbackRequest(port, { method: "GET", path: "/account/keys", headers: { accept: "application/json" } });
    expect(response.status).toBe(401);
    expect(response.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(JSON.parse(response.body)).toEqual({ error: "unauthenticated" });
  });

  test("each asset type answers with its own content type", async () => {
    const assets = [
      ["/app.js", "text/javascript; charset=utf-8"],
      ["/boot.js", "text/javascript; charset=utf-8"],
      ["/identity.js", "text/javascript; charset=utf-8"],
      ["/app.css", "text/css; charset=utf-8"],
      ["/identity.css", "text/css; charset=utf-8"],
      ["/assets/fonts/atkinson-hyperlegible-next-latin-wght-normal.woff2", "font/woff2"],
      ["/assets/gate.svg", "image/svg+xml"],
      ["/assets/marks/passed.svg", "image/svg+xml"],
      ["/assets/images/room-beam-1536.webp", "image/webp"],
      ["/assets/fonts/OFL-source-serif-4.txt", "text/plain; charset=utf-8"],
    ] as const;
    for (const [asset, type] of assets) {
      const response = await loopbackRequest(port, { method: "GET", path: asset });
      expect({ asset, status: response.status, type: response.headers["content-type"] }).toEqual({ asset, status: 200, type });
    }
  });

  test("the Checks screens' lazy chunks and their own sheet are served from the bundle with their types", async () => {
    const files = (await readdir(dist)).sort();
    const lazy = [
      ...files.filter((name) => /^checks-[0-9a-z]{8}\.js$/.test(name) || /^check-set-[0-9a-z]{8}\.js$/.test(name)).map((name) => [`/${name}`, "text/javascript; charset=utf-8"] as const),
      ...files.filter((name) => /^l-g-[a-f0-9]{64}\.css$/.test(name)).map((name) => [`/${name}`, "text/css; charset=utf-8"] as const),
    ];
    expect(lazy).toHaveLength(3);
    for (const [asset, type] of lazy) {
      const response = await loopbackRequest(port, { method: "GET", path: asset });
      expect({ asset, status: response.status, type: response.headers["content-type"] }).toEqual({ asset, status: 200, type });
      expect(response.body).toBe(await readFile(path.join(dist, asset.slice(1)), "utf8"));
    }
  });

  test("the boot fallback is revalidated across deployments", async () => {
    const response = await loopbackRequest(port, { method: "GET", path: "/boot.js" });
    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-cache");
    expect(response.headers["content-security-policy"]).toBe(CSP);
  });

  test("an unknown browser page receives the shell with a 404 and the same policy and cache headers", async () => {
    const response = await loopbackRequest(port, { method: "GET", path: "/not-a-screen", headers: { accept: "text/html" } });
    const shell = await loopbackRequest(port, { method: "GET", path: "/signin", headers: { accept: "text/html" } });
    expect(response.status).toBe(404);
    expect(response.body).toBe(shell.body);
    expect(response.body).toContain('<script type="module" src="/app.js"></script>');
    for (const header of ["content-type", "content-security-policy", "cache-control", "x-content-type-options", "referrer-policy", "x-studio-revision"]) {
      expect(response.headers[header]).toBe(shell.headers[header]);
    }
    expect(response.headers["content-security-policy"]).toBe(CSP);
  });

  test("unknown JSON reads, API namespaces and asset paths keep their 404 responses", async () => {
    const noAccept = await loopbackRequest(port, { method: "GET", path: "/not-a-screen" });
    const json = await loopbackRequest(port, { method: "GET", path: "/not-a-screen", headers: { accept: "application/json" } });
    for (const response of [noAccept, json]) {
      expect(response.status).toBe(404);
      expect(JSON.parse(response.body)).toEqual({ error: "not_found" });
    }
    for (const path of ["/api/nowhere", "/auth/nowhere", "/oauth/nowhere", "/mcp/nowhere", "/__operator/nowhere", "/.well-known/missing", "/assets/missing", "/fonts/missing", "/images/missing", "/missing.js", "/missing%2Ejs"]) {
      const response = await loopbackRequest(port, { method: "GET", path, headers: { accept: "text/html" } });
      expect({ path, status: response.status }).toEqual({ path, status: 404 });
      expect(JSON.parse(response.body)).toEqual({ error: "not_found" });
    }
    const wrongMethod = await loopbackRequest(port, { method: "POST", path: "/not-a-screen", headers: { accept: "text/html" } });
    expect(wrongMethod.status).toBe(404);
    expect(JSON.parse(wrongMethod.body)).toEqual({ error: "not_found" });
  });
});
