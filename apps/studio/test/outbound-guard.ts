import net from "node:net";
import { GoogleAuth } from "google-auth-library";
import { RenderWorkerClient } from "../../../packages/bridge/src/render-client.ts";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const CREDENTIAL_READS = ["getIdTokenClient", "getClient", "getAccessToken", "getApplicationDefault"] as const;

export interface OutboundWatch {
  /** Reads of a Google credential: an ID token, a client, an access token, the application default. */
  googleReads(): number;
  /** Calls of the deployed render worker client, which reads one and opens its own HTTP/2 connection. */
  renderClientCalls(): number;
  /** The addresses a socket was asked to connect to that are not loopback, in order. */
  remoteConnects(): readonly string[];
  restore(): void;
}

function hostOf(args: readonly unknown[]): string | null {
  const first = args[0];
  if (typeof first === "object" && first !== null) {
    const options = first as { readonly host?: unknown; readonly path?: unknown; readonly port?: unknown };
    if (typeof options.path === "string") return null;
    return typeof options.host === "string" ? options.host : "localhost";
  }
  if (typeof first === "string") return null;
  return typeof args[1] === "string" ? args[1] : "localhost";
}

/** The wrappers replace process-wide methods, so one owner holds them at a time: a second watcher would save the first one's wrappers as the originals. */
let watching = false;

/**
 * Watches what a run reaches outside the process while it is in force: any read of a Google credential and any call of the render
 * worker client is counted and refused, and every socket asked to connect to an address that is not loopback is recorded.
 */
export function watchOutbound(): OutboundWatch {
  if (watching) throw new Error("an outbound watcher is already installed in this process: one run at a time owns the trapped methods");
  watching = true;
  let google = 0;
  let renders = 0;
  const remote: string[] = [];
  const restores: (() => void)[] = [];
  const prototype = GoogleAuth.prototype as unknown as Record<string, unknown>;
  for (const name of CREDENTIAL_READS) {
    const original = prototype[name];
    if (typeof original !== "function") continue;
    prototype[name] = async () => { google++; throw new Error(`the run read a Google credential (${name})`); };
    restores.push(() => { prototype[name] = original; });
  }
  const render = RenderWorkerClient.prototype.render;
  RenderWorkerClient.prototype.render = async () => { renders++; throw new Error("the run called the render worker client"); };
  restores.push(() => { RenderWorkerClient.prototype.render = render; });
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    const host = hostOf(args);
    if (host !== null && !LOOPBACK.has(host)) remote.push(host);
    return (connect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof connect;
  restores.push(() => { net.Socket.prototype.connect = connect; });
  let released = false;
  return {
    googleReads: () => google, renderClientCalls: () => renders, remoteConnects: () => [...remote],
    // Single use: a handle that has restored gives nothing back again, so an old handle cannot release the owner that came after it.
    restore: () => {
      if (released) return;
      released = true;
      for (const restore of restores.splice(0).reverse()) restore();
      watching = false;
    },
  };
}
