import { describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { createStudioServer } from "../server/app.ts";
import { readDeployedConfig } from "../server/config.ts";
import type { StudioSecretReader } from "../server/deps.ts";
import { studioCookieName, type StudioRouteModule } from "../server/http.ts";
import { startDeployedStudio, type DeployedInjection, type DeployedStudio } from "../server/main.ts";
import { MASTER, REVISION, RESEND, deployedEnv, type Env } from "./deployed-env.ts";
import { closeServer, listenLoopback, loopbackRequest, testDeps } from "./support.ts";
import { testBundleDirectory } from "./bundle.ts";

const MASTER_BYTES = Buffer.alloc(32, 7);
const RESEND_KEY = "re_test_fake_key";
const BUNDLE = testBundleDirectory();
const MAIL_FROM = "Baklot Studio <sign-in@studio.baklot.ai>";

interface FakeSecrets extends StudioSecretReader {
  readonly accessed: string[];
}

/** A Secret Manager fake: it records every version read and answers from the given values. */
function fakeSecrets(values: Readonly<Record<string, Uint8Array>>): FakeSecrets {
  const accessed: string[] = [];
  return {
    accessed,
    async access(name) {
      accessed.push(name);
      const value = values[name];
      if (value === undefined) throw new Error(`no fake secret ${name}`);
      return value;
    },
  };
}

/** The Firestore fake at the store seam: the project and database it was opened with. */
interface FakeFirestore {
  readonly opened: Array<{ projectId: string; databaseId: string }>;
  readonly openDatabase: DeployedInjection["openDatabase"];
}

function fakeFirestore(): FakeFirestore {
  const opened: Array<{ projectId: string; databaseId: string }> = [];
  return {
    opened,
    openDatabase: (projectId: string, databaseId: string): StateDatabase => {
      opened.push({ projectId, databaseId });
      return new MemoryStateDatabase();
    },
  };
}

/** A loopback port nothing listens on, so the deployed entry can bind it. */
async function freePort(): Promise<number> {
  const probe = createServer();
  const port = await listenLoopback(probe);
  await closeServer(probe);
  return port;
}

async function deployedWith(env: Env, secrets: FakeSecrets, firestore: FakeFirestore): Promise<DeployedStudio> {
  return startDeployedStudio({ ...env, STUDIO_BUNDLE_DIR: await BUNDLE }, { openDatabase: firestore.openDatabase, secrets });
}

describe("studio deployed entry", () => {
  test("with injected Firestore and Secret Manager fakes it reads the master once", async () => {
    const secrets = fakeSecrets({ [MASTER]: MASTER_BYTES });
    const firestore = fakeFirestore();
    const studio = await deployedWith(deployedEnv({ PORT: String(await freePort()) }), secrets, firestore);
    try {
      expect(secrets.accessed.filter((name) => name === MASTER)).toEqual([MASTER]);
      expect(Buffer.from(studio.deps.vaultMaster).equals(MASTER_BYTES)).toBe(true);
      expect(firestore.opened).toEqual([{ projectId: "backlot-studio", databaseId: "studio" }]);
    } finally {
      await studio.close();
    }
  });

  test("with injected Firestore and Secret Manager fakes it refuses a master that is not 32 bytes", async () => {
    const secrets = fakeSecrets({ [MASTER]: Buffer.alloc(31, 7) });
    const firestore = fakeFirestore();
    await expect(deployedWith(deployedEnv({ PORT: String(await freePort()) }), secrets, firestore)).rejects.toThrow("32 bytes");
    expect(secrets.accessed).toEqual([MASTER]);
    expect(firestore.opened).toEqual([]);
  });

  test("with injected Firestore and Secret Manager fakes it listens on 0.0.0.0", async () => {
    const secrets = fakeSecrets({ [MASTER]: MASTER_BYTES });
    const port = await freePort();
    const studio = await deployedWith(deployedEnv({ PORT: String(port) }), secrets, fakeFirestore());
    try {
      expect(studio.address).toBe("0.0.0.0");
      expect(studio.port).toBe(port);
      const health = await loopbackRequest(port, { method: "GET", path: "/healthz" });
      expect(health.status).toBe(200);
    } finally {
      await studio.close();
    }
  });

  test("with injected Firestore and Secret Manager fakes it reads the Resend key only when STUDIO_MAIL_FROM is set", async () => {
    const without = fakeSecrets({ [MASTER]: MASTER_BYTES, [RESEND]: Buffer.from(RESEND_KEY) });
    const off = await deployedWith(deployedEnv({ PORT: String(await freePort()) }), without, fakeFirestore());
    try {
      expect(without.accessed).not.toContain(RESEND);
      expect(off.deps.mail).toBeUndefined();
    } finally {
      await off.close();
    }

    const withMail = fakeSecrets({ [MASTER]: MASTER_BYTES, [RESEND]: Buffer.from(`${RESEND_KEY}\n`) });
    const on = await deployedWith(
      deployedEnv({ PORT: String(await freePort()), STUDIO_MAIL_FROM: MAIL_FROM, STUDIO_RESEND_KEY_SECRET: RESEND }),
      withMail,
      fakeFirestore(),
    );
    try {
      expect(withMail.accessed.filter((name) => name === RESEND)).toEqual([RESEND]);
      expect(on.deps.mail).toEqual({ from: MAIL_FROM, apiKey: RESEND_KEY });
    } finally {
      await on.close();
    }
  });

  test("the deployed entry refuses to start before any secret is read or store is opened", async () => {
    const env = deployedEnv({ PORT: String(await freePort()) });
    delete env["STUDIO_SOURCE_REVISION"];
    const secrets = fakeSecrets({ [MASTER]: MASTER_BYTES });
    const firestore = fakeFirestore();
    await expect(deployedWith(env, secrets, firestore)).rejects.toThrow("STUDIO_SOURCE_REVISION is required");
    expect(secrets.accessed).toEqual([]);
    expect(firestore.opened).toEqual([]);
  });

  test("every response carries x-studio-revision equal to STUDIO_SOURCE_REVISION", async () => {
    const probes: StudioRouteModule = [
      { method: "GET", path: "/test/throw", handle: () => { throw new Error("boom: internal detail"); } },
      { method: "POST", path: "/test/echo", handle: (ctx) => ctx.json(200, { ok: true }) },
    ];
    const config = readDeployedConfig(deployedEnv()).config;
    const server = createStudioServer(testDeps({ config }), [probes]);
    const port = await listenLoopback(server);
    try {
      const body = Buffer.alloc(64 * 1024 + 1, 0x61);
      const bodyHeaders = { "content-type": "application/json", "content-length": String(body.length) };
      const responses = [
        await loopbackRequest(port, { method: "GET", path: "/healthz" }),
        await loopbackRequest(port, { method: "GET", path: "/no/such/path" }),
        await loopbackRequest(port, { method: "POST", path: "/healthz" }),
        await loopbackRequest(port, { method: "POST", path: "/test/echo", headers: bodyHeaders, body }),
        await loopbackRequest(port, { method: "GET", path: "/test/throw" }),
      ];
      expect(responses.map((response) => response.status)).toEqual([200, 404, 405, 413, 500]);
      for (const response of responses) {
        expect(response.headers["x-studio-revision"]).toBe(REVISION);
      }
    } finally {
      await closeServer(server);
    }
  });

  test("behind an https public origin the session cookie is __Host- and Secure when the request arrives as plain http", async () => {
    const config = readDeployedConfig(deployedEnv()).config;
    const cookieRoute: StudioRouteModule = [
      {
        method: "GET",
        path: "/test/session",
        handle: (ctx) => {
          ctx.setSessionCookie("studio_session", "session-value", { maxAgeSeconds: 300 });
          ctx.json(200, { ok: true });
        },
      },
    ];
    const server = createStudioServer(testDeps({ config }), [cookieRoute]);
    const port = await listenLoopback(server);
    try {
      const response = await loopbackRequest(port, { method: "GET", path: "/test/session", headers: { "x-forwarded-proto": "http" } });
      expect(response.status).toBe(200);
      const cookie = response.headers["set-cookie"]?.[0] ?? "";
      expect(cookie.startsWith("__Host-studio_session=session-value;")).toBe(true);
      expect(cookie).toContain("; Secure");
      expect(cookie).toContain("; HttpOnly");
      expect(cookie).toContain("; Path=/");
      expect(cookie).toContain("; Max-Age=300");
    } finally {
      await closeServer(server);
    }
  });

  test("on a plain http local origin the session cookie is neither __Host- nor Secure", async () => {
    const cookieRoute: StudioRouteModule = [
      {
        method: "GET",
        path: "/test/session",
        handle: (ctx) => {
          ctx.setSessionCookie("studio_session", "session-value");
          ctx.json(200, { ok: true });
        },
      },
    ];
    const server = createStudioServer(testDeps(), [cookieRoute]);
    const port = await listenLoopback(server);
    try {
      const response = await loopbackRequest(port, { method: "GET", path: "/test/session" });
      const cookie = response.headers["set-cookie"]?.[0] ?? "";
      expect(cookie.startsWith("studio_session=session-value;")).toBe(true);
      expect(cookie).not.toContain("Secure");
      expect(studioCookieName("studio_session", false)).toBe("studio_session");
    } finally {
      await closeServer(server);
    }
  });
});
