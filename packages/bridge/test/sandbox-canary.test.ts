import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { constants } from "node:os";
import {
  EGRESS_PASS,
  NET_CENSUS,
  NET_PROBE,
  classifyNetProbe,
  hasExternalRoute,
  isNoRoute,
  loopbackOnly,
  parseNetCensus,
  parseProbeOutput,
  probeMissingSandbox,
} from "../src/sandbox-canary.ts";
import { SANDBOX_LAUNCHER } from "../src/sandbox-launch.ts";

describe("missing sandbox canary probe", () => {
  const fake = `
const [mode, op, flag, name] = process.argv.slice(1);
if (op !== "delete" || flag !== "--force") process.exit(9);
if (mode === "missing" || mode === "wrong-code") {
  process.stderr.write("Error: sandbox not found: sandbox " + name + " is not running\\n");
  process.exit(mode === "missing" ? 1 : 2);
}
if (mode === "denied") {
  process.stderr.write("permission denied\\n");
  process.exit(1);
}
`;
  const fakeLauncher = (mode: string) => (command: string, args: readonly string[]) => {
    expect(command).toBe(SANDBOX_LAUNCHER);
    expect(args).toHaveLength(3);
    expect(args[0]).toBe("delete");
    expect(args[1]).toBe("--force");
    expect(args[2]).toMatch(/^backlot-missing-[0-9a-f]{24}$/);
    return spawnSync(process.execPath, ["-e", fake, mode, ...args]);
  };

  it("reports the exit-zero answer from the fake launcher", () => {
    const output: string[] = [];
    probeMissingSandbox(fakeLauncher("success"), message => output.push(message));
    expect(output).toEqual(["delete nonexistent sandbox: deleted (code=0)"]);
  });
  it("reports the exact exit-one missing-sandbox answer", () => {
    const output: string[] = [];
    probeMissingSandbox(fakeLauncher("missing"), message => output.push(message));
    expect(output).toEqual(["delete nonexistent sandbox: already absent (code=1)"]);
  });
  it("fails without reporting success for other messages or exit codes", () => {
    const output: string[] = [];
    expect(() => probeMissingSandbox(fakeLauncher("denied"), message => output.push(message))).toThrow('stderr="permission denied\\n"');
    expect(() => probeMissingSandbox(fakeLauncher("wrong-code"), message => output.push(message))).toThrow("code=2 signal=none error=none");
    expect(output).toEqual([]);
  });
  it("escapes and bounds both launcher output streams on failure", () => {
    const base = spawnSync(process.execPath, ["-e", "process.exit(1)"]);
    const run = () => ({ ...base, stdout: Buffer.from(" out\n\t"), stderr: Buffer.from(` denied\r\n${"x".repeat(5000)}`) });
    expect(() => probeMissingSandbox(run)).toThrow('stdout=" out\\n\\t"');
    try {
      probeMissingSandbox(run);
      throw new Error("expected failure");
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain('stderr=" denied\\r\\n');
      expect(message).toContain("[truncated]");
      expect(message.length).toBeLessThan(2500);
    }
  });
});

describe("parseProbeOutput", () => {
  const nonce = "0123456789abcdef0123456789abcdef";

  it("parses exited with a body and status 7", () => {
    const stdout = Buffer.from(`${nonce}\nsome body content\n${nonce}:7\n`, "latin1");
    const result = parseProbeOutput(stdout, nonce);
    expect(result).toEqual({
      kind: "exited",
      status: 7,
      body: Buffer.from("some body content", "latin1"),
    });
  });

  it("parses exited with an empty body and status 0", () => {
    const stdout = Buffer.from(`${nonce}\n\n${nonce}:0\n`, "latin1");
    const result = parseProbeOutput(stdout, nonce);
    expect(result).toEqual({
      kind: "exited",
      status: 0,
      body: Buffer.alloc(0),
    });
  });

  it("parses a forged trailer in the middle of output followed by real trailer :1 as status 1", () => {
    const stdout = Buffer.from(`${nonce}\nforged content:\n${nonce}:99\nmore content\n${nonce}:1\n`, "latin1");
    const result = parseProbeOutput(stdout, nonce);
    expect(result).toEqual({
      kind: "exited",
      status: 1,
      body: Buffer.from(`forged content:\n${nonce}:99\nmore content`, "latin1"),
    });
  });

  it("returns not_started for empty output or head with different nonce", () => {
    expect(parseProbeOutput(Buffer.alloc(0), nonce)).toEqual({ kind: "not_started" });
    const wrongNonce = "fedcba9876543210fedcba9876543210";
    const stdout = Buffer.from(`${wrongNonce}\nsome body\n${nonce}:0\n`, "latin1");
    expect(parseProbeOutput(stdout, nonce)).toEqual({ kind: "not_started" });
  });

  it("returns interrupted for incomplete, corrupt, or invalid trailers", () => {
    // Head only
    expect(parseProbeOutput(Buffer.from(`${nonce}\n`, "latin1"), nonce)).toEqual({ kind: "interrupted" });
    // Trailer with another nonce
    const wrongNonce = "fedcba9876543210fedcba9876543210";
    expect(parseProbeOutput(Buffer.from(`${nonce}\nsome body\n${wrongNonce}:0\n`, "latin1"), nonce)).toEqual({ kind: "interrupted" });
    // Trailer followed by extra bytes
    expect(parseProbeOutput(Buffer.from(`${nonce}\nsome body\n${nonce}:0\nextra bytes`, "latin1"), nonce)).toEqual({ kind: "interrupted" });
    // Status 256 (> 255)
    expect(parseProbeOutput(Buffer.from(`${nonce}\nsome body\n${nonce}:256\n`, "latin1"), nonce)).toEqual({ kind: "interrupted" });
    // Status 07 (leading zero)
    expect(parseProbeOutput(Buffer.from(`${nonce}\nsome body\n${nonce}:07\n`, "latin1"), nonce)).toEqual({ kind: "interrupted" });
  });
});

describe("network contracts", () => {
  it("NET_PROBE sha256 equals contract hash", () => {
    const hash = createHash("sha256").update(NET_PROBE).digest("hex");
    expect(hash).toBe("7f74efc4ad3836dcb983fb0070185d8469a6589079af09500568973fba5a12cf");
  });

  it("NET_CENSUS sha256 equals contract hash", () => {
    const hash = createHash("sha256").update(NET_CENSUS).digest("hex");
    expect(hash).toBe("af67c2c34455f63c1c55a53a3915c326ea314371cad116e543661468eac6e6a0");
  });
});

describe("classifyNetProbe", () => {
  const nonce = "abc123";

  it("gives connected for exact matching connected output", () => {
    expect(classifyNetProbe(`connected ${nonce}\n`, nonce)).toEqual({ kind: "connected" });
  });

  it("gives other for another nonce", () => {
    expect(classifyNetProbe("connected wrongnonce\n", nonce)).toEqual({
      kind: "other",
      text: "connected wrongnonce\n",
    });
  });

  it("gives errno 101 for errno 101\\n", () => {
    expect(classifyNetProbe("errno 101\n", nonce)).toEqual({ kind: "errno", errno: 101 });
  });

  it("gives other for no trailing newline, leading zero, or trailing content", () => {
    expect(classifyNetProbe("errno 101", nonce).kind).toBe("other");
    expect(classifyNetProbe("errno 0101\n", nonce).kind).toBe("other");
    expect(classifyNetProbe("errno 101\nextra", nonce).kind).toBe("other");
  });
});

describe("isNoRoute", () => {
  it("is true only for constants.errno.ENETUNREACH", () => {
    expect(isNoRoute({ kind: "errno", errno: constants.errno.ENETUNREACH })).toBe(true);
    expect(isNoRoute({ kind: "errno", errno: constants.errno.ECONNREFUSED })).toBe(false);
    expect(isNoRoute({ kind: "errno", errno: constants.errno.EHOSTUNREACH })).toBe(false);
    expect(isNoRoute({ kind: "errno", errno: constants.errno.ETIMEDOUT })).toBe(false);
    expect(isNoRoute({ kind: "connected" })).toBe(false);
    expect(isNoRoute({ kind: "other", text: "other" })).toBe(false);
  });
});

describe("NetCensus", () => {
  // Deployed Cloud Run census captures from run 42446615572.
  const hostCapture =
    "== dev\n" +
    "Inter-|   Receive                                                |  Transmit\n" +
    " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n" +
    "    lo:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0\n" +
    " tunl0:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0\n" +
    "ip6tnl0:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0\n" +
    "ipvlan-eth0:       0       0    0    0    0     0          0         0      196       2    0    0    0     0       0          0\n" +
    "ipvlan-eth1:       0       0    0    0    0     0          0         0       90       1    0    0    0     0       0          0\n" +
    "== route\n" +
    "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT                                                       \n" +
    "ipvlan-eth0\t00000000\tFE01FEA9\t0003\t0\t0\t0\t00000000\t0\t0\t0                                                                        \n" +
    "ipvlan-eth0\t0000FEA9\tFE01FEA9\t0003\t0\t0\t0\t0000FFFF\t0\t0\t0                                                                        \n" +
    "ipvlan-eth0\t0001FEA9\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0                                                                        \n" +
    "ipvlan-eth1\t0009FEA9\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0                                                                        \n" +
    "ipvlan-eth1\t00A9FEA9\t7EA9FEA9\t0003\t0\t0\t0\t80FFFFFF\t0\t0\t0                                                                        \n" +
    "== if_inet6\n" +
    "fe8000000000000042004e0001494300 07 40 20 c0 ipvlan-eth1\n" +
    "fe800000000000004200a90001fe0102 06 40 20 c0 ipvlan-eth0\n" +
    "00000000000000000000000000000001 01 80 10 80       lo\n" +
    "fddf3978feb1d745000000000000c001 06 40 00 82 ipvlan-eth0\n";

  const sandboxCapture =
    "== dev\n" +
    "Inter-|   Receive                                                |  Transmit\n" +
    " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n" +
    "    lo:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0\n" +
    "== route\n" +
    "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT                                                         \n" +
    "== if_inet6\n" +
    "00000000000000000000000000000001 01 80 00 00       lo\n";

  it("sandbox capture gives loopbackOnly true and hasExternalRoute false", () => {
    const parsed = parseNetCensus(sandboxCapture);
    expect(parsed).not.toBeNull();
    expect(loopbackOnly(parsed!)).toBe(true);
    expect(hasExternalRoute(parsed!)).toBe(false);
  });

  it("host capture gives loopbackOnly false and hasExternalRoute true", () => {
    const parsed = parseNetCensus(hostCapture);
    expect(parsed).not.toBeNull();
    expect(loopbackOnly(parsed!)).toBe(false);
    expect(hasExternalRoute(parsed!)).toBe(true);
  });

  it("adding an eth0 row to dev gives loopbackOnly false", () => {
    const mutated = sandboxCapture.replace(
      "== route",
      "  eth0:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0\n== route",
    );
    const parsed = parseNetCensus(mutated);
    expect(parsed).not.toBeNull();
    expect(loopbackOnly(parsed!)).toBe(false);
  });

  it("adding an eth0 row to route gives loopbackOnly false", () => {
    const mutated = sandboxCapture.replace(
      "== if_inet6",
      "eth0\t00000000\t0102A8C0\t0003\t0\t0\t0\t00000000\t0\t0\t0\n== if_inet6",
    );
    const parsed = parseNetCensus(mutated);
    expect(parsed).not.toBeNull();
    expect(loopbackOnly(parsed!)).toBe(false);
  });

  it("adding an eth0 row to if_inet6 gives loopbackOnly false", () => {
    const mutated = sandboxCapture + "fe800000000000000000000000000001 02 40 20 80     eth0\n";
    const parsed = parseNetCensus(mutated);
    expect(parsed).not.toBeNull();
    expect(loopbackOnly(parsed!)).toBe(false);
  });

  it("removing lo gives loopbackOnly false", () => {
    const mutated = sandboxCapture.replace(/^\s*lo:.*\n/m, "");
    const parsed = parseNetCensus(mutated);
    expect(parsed).not.toBeNull();
    expect(loopbackOnly(parsed!)).toBe(false);
  });

  it("an eth0 link-only route gives hasExternalRoute false", () => {
    const mutated = hostCapture.replace(/^ipvlan-eth0\t00000000.*\n/m, "");
    const parsed = parseNetCensus(mutated);
    expect(parsed).not.toBeNull();
    expect(hasExternalRoute(parsed!)).toBe(false);
  });

  it("absent in dev or route, a missing section, or a malformed dev line gives null", () => {
    expect(parseNetCensus(sandboxCapture.replace(/== dev\n[\s\S]*?(?=== route)/, "== dev\nabsent\n"))).toBeNull();
    expect(parseNetCensus(sandboxCapture.replace(/== route\n[\s\S]*?(?=== if_inet6)/, "== route\nabsent\n"))).toBeNull();
    expect(parseNetCensus(sandboxCapture.replace(/== route\n[\s\S]*?(?=== if_inet6)/, ""))).toBeNull();
    expect(parseNetCensus(sandboxCapture.replace("    lo:", "    lo "))).toBeNull();
  });

  it("accepts absent in if_inet6", () => {
    const mutated = sandboxCapture.replace(/== if_inet6\n[\s\S]*$/, "== if_inet6\nabsent\n");
    const parsed = parseNetCensus(mutated);
    expect(parsed).not.toBeNull();
    expect(parsed!.inet6).toBe("absent");
    expect(loopbackOnly(parsed!)).toBe(true);
  });
});


describe("local perl probe", () => {
  it("loopback mode gives connected <nonce>\\n", () => {
    const out = spawnSync("/usr/bin/perl", ["-e", NET_PROBE, "loopback", "n1"], {
      encoding: "latin1",
      timeout: 15_000,
    }).stdout;
    expect(out).toBe("connected n1\n");
  });

  it("connects to a local listener, sends nonce, and reports connected <nonce>\\n", async () => {
    const lines: string[] = [];
    const received = Promise.withResolvers<void>();
    const server = createServer(socket => {
      let b = "";
      socket.setEncoding("latin1");
      socket.on("data", (chunk: string) => {
        b += chunk;
        const nl = b.indexOf("\n");
        if (nl >= 0) {
          lines.push(b.slice(0, nl));
          socket.destroy();
          received.resolve();
        }
      });
    });
    const listening = Promise.withResolvers<void>();
    server.listen(0, "127.0.0.1", () => listening.resolve());
    await listening.promise;

    const addr = server.address();
    if (!addr || typeof addr !== "object" || typeof addr.port !== "number") {
      throw new Error("Could not determine server address");
    }
    const port = addr.port;

    const out = spawnSync("/usr/bin/perl", ["-e", NET_PROBE, "connect", "127.0.0.1", String(port), "n2"], {
      encoding: "latin1",
      timeout: 15_000,
    }).stdout;
    expect(out).toBe("connected n2\n");

    await received.promise;
    expect(lines).toContain("n2");

    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;

    const closedOut = spawnSync("/usr/bin/perl", ["-e", NET_PROBE, "connect", "127.0.0.1", String(port), "n3"], {
      encoding: "latin1",
      timeout: 15_000,
    }).stdout;
    expect(closedOut).toBe(`errno ${constants.errno.ECONNREFUSED}\n`);
  });

  it("gives badaddr for unresolvable literal like localhost", () => {
    const out = spawnSync("/usr/bin/perl", ["-e", NET_PROBE, "connect", "localhost", "80", "n4"], {
      encoding: "latin1",
      timeout: 15_000,
    }).stdout;
    expect(out).toBe("badaddr\n");
  });

  it("gives usage for short argv", () => {
    const out = spawnSync("/usr/bin/perl", ["-e", NET_PROBE, "connect", "127.0.0.1"], {
      encoding: "latin1",
      timeout: 15_000,
    }).stdout;
    expect(out).toBe("usage\n");
  });
});
