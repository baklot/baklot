import { request } from "node:http";

/** Test JSON transport to the owned loopback server; the global fetch guard stays installed. */
export function postToolFixture(port: number, payload: unknown): Promise<unknown> {
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  const req = request({ host: "127.0.0.1", port, path: "/render", method: "POST", agent: false, headers: { "content-type": "application/json" } }, async (response) => {
    try {
      if (response.statusCode === undefined || response.statusCode < 200 || response.statusCode >= 300) {
        response.resume();
        throw new Error("loopback tool request failed");
      }
      const chunks: Buffer[] = [];
      for await (const chunk of response) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown);
    } catch (error) { reject(error); }
  });
  req.once("error", reject);
  req.end(JSON.stringify(payload));
  return promise;
}
