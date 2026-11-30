import { describe, expect, test } from "bun:test";
import { withBrowser } from "./browser-fixture.ts";

/** A server and a browser that record, in order, when each closes. Either can be made to fail. */
function run(options: { readonly browserFailsToStart?: boolean; readonly sessionFailsToClose?: boolean } = {}) {
  const events: string[] = [];
  return {
    events,
    closeServer: async (): Promise<void> => {
      events.push("server closed");
    },
    open: async (): Promise<{ close(): Promise<void> }> => {
      if (options.browserFailsToStart === true) throw new Error("the browser did not start");
      return {
        close: async (): Promise<void> => {
          events.push("session closed");
          if (options.sessionFailsToClose === true) throw new Error("the session did not close");
        },
      };
    },
  };
}

describe("a test's browser and the server it runs on close together, whatever happens", () => {
  test("after a body that returns, the session closes and then the server, and the result comes through", async () => {
    const fixture = run();
    expect(await withBrowser(fixture.closeServer, fixture.open, async () => "result")).toBe("result");
    expect(fixture.events).toEqual(["session closed", "server closed"]);
  });

  test("after a body that throws, both close and the failure is the body's", async () => {
    const fixture = run();
    await expect(withBrowser(fixture.closeServer, fixture.open, async () => {
      throw new Error("the body failed");
    })).rejects.toThrow("the body failed");
    expect(fixture.events).toEqual(["session closed", "server closed"]);
  });

  test("a session that fails to close does not keep the server open, and its failure is reported", async () => {
    const fixture = run({ sessionFailsToClose: true });
    await expect(withBrowser(fixture.closeServer, fixture.open, async () => undefined)).rejects.toThrow("the session did not close");
    expect(fixture.events).toEqual(["session closed", "server closed"]);
  });

  test("a browser that cannot start still closes the server, and the body never runs", async () => {
    const fixture = run({ browserFailsToStart: true });
    let ran = false;
    await expect(withBrowser(fixture.closeServer, fixture.open, async () => {
      ran = true;
    })).rejects.toThrow("the browser did not start");
    expect(ran).toBe(false);
    expect(fixture.events).toEqual(["server closed"]);
  });
});
