import { describe, expect, test } from "bun:test";
import { createServer, type Server, type Socket } from "node:net";
import { openLiveStream } from "./live-stream.ts";

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
}

describe("the live stream reader", () => {
  test("rejects a handshake that is closed before it answers", async () => {
    const server = createServer((socket) => socket.destroy());
    try {
      await expect(openLiveStream(await listen(server), "/live", "")).rejects.toThrow();
    } finally {
      server.close();
    }
  });

  test("rejects a handshake that does not answer within its deadline", async () => {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => { sockets.add(socket); });
    try {
      await expect(openLiveStream(await listen(server), "/live", "", 200)).rejects.toThrow("did not answer within 200 ms");
    } finally {
      for (const socket of sockets) socket.destroy();
      server.close();
    }
  });

  test("reports what arrived when the stream ends before the frames a wait asked for", async () => {
    const server = createServer((socket) => {
      socket.once("data", () => {
        socket.write("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\nevent: ready\ndata: {}\n\n");
        setTimeout(() => socket.end(), 50);
      });
    });
    try {
      const stream = await openLiveStream(await listen(server), "/live", "");
      await expect(stream.waitForCount((frame) => frame.event === "change", 1)).rejects.toThrow("the server closed the stream");
      expect(stream.dump()).toContain("ready");
    } finally {
      server.close();
    }
  });
});
