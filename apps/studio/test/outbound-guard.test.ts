import { describe, expect, test } from "bun:test";
import net from "node:net";
import { GoogleAuth } from "google-auth-library";
import { RenderWorkerClient } from "../../../packages/bridge/src/render-client.ts";
import { watchOutbound } from "./outbound-guard.ts";

describe("the outbound watcher", () => {
  test("is held by one owner at a time, and a handle that has restored cannot release the owner that came after it", () => {
    const render = RenderWorkerClient.prototype.render;
    const credential = GoogleAuth.prototype.getIdTokenClient;
    const connect = net.Socket.prototype.connect;
    const old = watchOutbound();
    expect(() => watchOutbound()).toThrow("already installed");
    old.restore();
    expect(RenderWorkerClient.prototype.render).toBe(render);
    const current = watchOutbound();
    try {
      // The old handle restores again: nothing of the current owner's is given back, and the current owner still holds the traps.
      old.restore();
      expect(RenderWorkerClient.prototype.render).not.toBe(render);
      expect(() => watchOutbound()).toThrow("already installed");
    } finally {
      current.restore();
    }
    expect(RenderWorkerClient.prototype.render).toBe(render);
    expect(GoogleAuth.prototype.getIdTokenClient).toBe(credential);
    expect(net.Socket.prototype.connect).toBe(connect);
    // The owner that restored is free to be followed by another.
    watchOutbound().restore();
  });
});
