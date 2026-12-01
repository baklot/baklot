import { describe, expect, test } from "bun:test";
import { createServer, type Server, type Socket } from "node:net";
import { openLiveStream } from "./live-stream.ts";

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
}

describe("the live stream reader", () => {
  test("rejects with the failure of a handshake that is cut off before it answers, not with its deadline", async () => {
    for (const cut of [(socket: Socket) => socket.destroy(), (socket: Socket) => socket.end()]) {
      const server = createServer((socket) => { socket.once("data", () => cut(socket)); });
      try {
        // A long deadline: the rejection that arrives is the cut's own.
        await expect(openLiveStream(await listen(server), "/live", "", 30_000)).rejects.toThrow(/before it answered/);
      } finally {
        server.close();
      }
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

  test("a wait that the stream's end interrupts fails with the end and with the frames that arrived", async () => {
    const held = Promise.withResolvers<Socket>();
    const server = createServer((socket) => {
      socket.once("data", () => {
        socket.write("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\nevent: ready\ndata: {}\n\n");
        held.resolve(socket);
      });
    });
    let stream: Awaited<ReturnType<typeof openLiveStream>> | undefined;
    let socket: Socket | undefined;
    try {
      stream = await openLiveStream(await listen(server), "/live", "");
      socket = await held.promise;
      // The ready frame has arrived once the wait has seen it; the end comes only after that, when the test lets the server's socket go.
      await stream.waitForCount((frame) => frame.event === "ready", 1);
      const waiting = stream.waitForCount((frame) => frame.event === "change", 1);
      socket.end();
      await expect(waiting).rejects.toThrow(/the server closed the stream: 0 of 1 matching frames in \[\["ready"/);
    } finally {
      // However the wait ended, neither side outlives the test.
      stream?.close();
      socket?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
