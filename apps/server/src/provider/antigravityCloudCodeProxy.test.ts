// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - 测试本地 HTTP/1.1 到上游 HTTP/2 PING 保活代理的真实套接字、CONNECT 隧道、流式传输与取消传播。
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect } from "vite-plus/test";

import {
  acquireAntigravityCloudCodeProxy,
  ANTIGRAVITY_DEFAULT_CLOUD_CODE_ENDPOINT,
  formatUpstreamErrorDetail,
  isAntigravityCloudCodeProxyEnabled,
  parseScutilProxyOutput,
  resolveProxyForUpstream,
  resolveProxyForUpstreamWithSystemFallback,
  resolveProxyFromSystemConfig,
  startAntigravityCloudCodeProxy,
  type AntigravityCloudCodeProxyHandle,
  type AntigravityCloudCodeProxyPingFailureEvent,
  type AntigravityCloudCodeProxyUpstreamErrorEvent,
} from "./antigravityCloudCodeProxy.ts";

// Self-signed 127.0.0.1 test certificate used strictly for local loopback HTTP/2 test servers.
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg3EwCztQysKTvzdcR
g0LWq+axzUd4tHi9PyMdqh7PlGShRANCAARfQpoLgv/tOsHWCLriDza7Ruaey2b7
mR/nS6mLu6W7+agkEqDm0mE3F/ngpPjL4Jj0IGadeMcKNKFRSBgiLdfn
-----END PRIVATE KEY-----
`;
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBsDCCAVagAwIBAgIUWbn2Wt5kTxii1UU57NJMt/wTaUgwCgYIKoZIzj0EAwIw
JDEiMCAGA1UEAwwZdDNjb2RlIG91dGJvdW5kIGh0dHAgdGVzdDAgFw0yNjEwMTEy
MjQyMzZaGA8yMTI2MDkxNzIyNDIzNlowJDEiMCAGA1UEAwwZdDNjb2RlIG91dGJv
dW5kIGh0dHAgdGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABF9CmguC/+06
wdYIuuIPNrtG5p7LZvuZH+dLqYu7pbv5qCQSoObSYTcX+eCk+MvgmPQgZp14xwo0
oVFIGCIt1+ejZDBiMB0GA1UdDgQWBBSsekAc30Q/zdIE/tvVDQKJL5oiCDAfBgNV
HSMEGDAWgBSsekAc30Q/zdIE/tvVDQKJL5oiCDAPBgNVHRMBAf8EBTADAQH/MA8G
A1UdEQQIMAaHBH8AAAEwCgYIKoZIzj0EAwIDSAAwRQIgebUrkyP56242EJB7nCV7
A+Ke/q0rNPya3fjQa9O5B+kCIQC1SfmdNaFcNJ4JINlus4FfrRnfKiADS2MIJR9f
99BN0A==
-----END CERTIFICATE-----
`;

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop()!;
    await close().catch(() => undefined);
  }
});

async function startUpstreamH2Server(
  onStream: (stream: NodeHttp2.ServerHttp2Stream, headers: NodeHttp2.IncomingHttpHeaders) => void,
) {
  const sessions = new Set<NodeHttp2.ServerHttp2Session>();
  const pingFrames: Array<Buffer> = [];
  const server = NodeHttp2.createSecureServer({
    key: TEST_KEY,
    cert: TEST_CERT,
    ALPNProtocols: ["h2"],
  });
  server.on("session", (session) => {
    sessions.add(session);
    session.on("error", () => undefined);
    session.on("close", () => sessions.delete(session));
    session.on("ping", (payload) => {
      pingFrames.push(Buffer.from(payload));
    });
  });
  server.on("stream", (stream, headers) => {
    stream.on("error", () => undefined);
    onStream(stream, headers);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as NodeNet.AddressInfo).port;
  const close = async () => {
    for (const s of sessions) {
      if (!s.destroyed) s.destroy();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  closers.push(close);
  return { server, sessions, pingFrames, origin: `https://127.0.0.1:${port}`, close };
}

function trackProxy(handle: AntigravityCloudCodeProxyHandle) {
  closers.push(() => handle.close());
  return handle;
}

describe("antigravityCloudCodeProxy", () => {
  it("parses enablement flag with default true and explicit opt-out values", () => {
    expect(isAntigravityCloudCodeProxyEnabled({})).toBe(true);
    expect(isAntigravityCloudCodeProxyEnabled({ T3CODE_ANTIGRAVITY_H2_KEEPALIVE_PROXY: "" })).toBe(
      true,
    );
    expect(isAntigravityCloudCodeProxyEnabled({ T3CODE_ANTIGRAVITY_H2_KEEPALIVE_PROXY: "1" })).toBe(
      true,
    );
    expect(
      isAntigravityCloudCodeProxyEnabled({ T3CODE_ANTIGRAVITY_H2_KEEPALIVE_PROXY: "true" }),
    ).toBe(true);
    for (const value of ["0", "false", "FALSE", " off ", "No"]) {
      expect(
        isAntigravityCloudCodeProxyEnabled({ T3CODE_ANTIGRAVITY_H2_KEEPALIVE_PROXY: value }),
      ).toBe(false);
    }
  });

  it("resolves proxy URLs and honors NO_PROXY rules", () => {
    const upstream = new URL(ANTIGRAVITY_DEFAULT_CLOUD_CODE_ENDPOINT);
    expect(resolveProxyForUpstream(upstream, {})).toBeUndefined();
    expect(
      resolveProxyForUpstream(upstream, {
        HTTPS_PROXY: "http://127.0.0.1:7897",
        ALL_PROXY: "socks5h://127.0.0.1:1080",
      })?.toString(),
    ).toBe("http://127.0.0.1:7897/");
    expect(
      resolveProxyForUpstream(upstream, {
        https_proxy: "http://127.0.0.1:8899",
      })?.toString(),
    ).toBe("http://127.0.0.1:8899/");
    expect(
      resolveProxyForUpstream(upstream, {
        ALL_PROXY: "socks5h://127.0.0.1:1080",
      })?.toString(),
    ).toBe("socks5h://127.0.0.1:1080");
    expect(
      resolveProxyForUpstream(new URL("http://127.0.0.1:8080"), {
        HTTP_PROXY: "http://127.0.0.1:7897",
      })?.toString(),
    ).toBe("http://127.0.0.1:7897/");

    for (const noProxy of [
      "*",
      "daily-cloudcode-pa.googleapis.com",
      ".googleapis.com",
      "daily-cloudcode-pa.googleapis.com:443",
      "localhost,.googleapis.com",
    ]) {
      expect(
        resolveProxyForUpstream(upstream, {
          HTTPS_PROXY: "http://127.0.0.1:7897",
          NO_PROXY: noProxy,
        }),
      ).toBeUndefined();
    }

    expect(
      resolveProxyForUpstream(upstream, {
        HTTPS_PROXY: "http://127.0.0.1:7897",
        NO_PROXY: "notgoogleapis.com,daily-cloudcode-pa.googleapis.com:8443",
      })?.toString(),
    ).toBe("http://127.0.0.1:7897/");

    expect(
      resolveProxyForUpstream(upstream, {
        HTTPS_PROXY: "not a valid proxy url",
        ALL_PROXY: "invalid-scheme://",
      }),
    ).toBeUndefined();

    expect(
      resolveProxyForUpstream(new URL("https://10.96.21.90:443"), {
        HTTPS_PROXY: "http://127.0.0.1:7897",
        NO_PROXY: "10.0.0.0/8,*.sankuai.com",
      }),
    ).toBeUndefined();
    expect(
      resolveProxyForUpstream(new URL("https://km.sankuai.com"), {
        HTTPS_PROXY: "http://127.0.0.1:7897",
        NO_PROXY: "10.0.0.0/8,*.sankuai.com",
      }),
    ).toBeUndefined();
  });

  it("parses macOS scutil --proxy output and resolves system proxy fallback with exceptions and loopback bypass", async () => {
    const parsed = parseScutilProxyOutput(`<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : 192.168.0.0/16
    2 : 10.0.0.0/8
    3 : localhost
    4 : *.local
    5 : <local>
    6 : *.sankuai.com
  }
  ExcludeSimpleHostnames : 1
  HTTPEnable : 1
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 7898
  SOCKSProxy : 127.0.0.1
}`);
    expect(parsed).toEqual({
      httpProxy: { host: "127.0.0.1", port: "7897" },
      httpsProxy: { host: "127.0.0.1", port: "7897" },
      socksProxy: { host: "127.0.0.1", port: "7898" },
      exceptions: [
        "127.0.0.1",
        "192.168.0.0/16",
        "10.0.0.0/8",
        "localhost",
        "*.local",
        "<local>",
        "*.sankuai.com",
      ],
      excludeSimpleHostnames: true,
    });

    const upstream = new URL(ANTIGRAVITY_DEFAULT_CLOUD_CODE_ENDPOINT);
    expect(resolveProxyFromSystemConfig(upstream, parsed)?.toString()).toBe(
      "http://127.0.0.1:7897/",
    );
    expect(
      resolveProxyFromSystemConfig(upstream, {
        socksProxy: { host: "127.0.0.1", port: "7898" },
      })?.toString(),
    ).toBe("socks5h://127.0.0.1:7898");
    expect(
      resolveProxyFromSystemConfig(upstream, {
        httpsProxy: { host: "::1", port: "7897" },
      })?.toString(),
    ).toBe("http://[::1]:7897/");

    for (const bypassed of [
      "https://127.0.0.1:443",
      "https://localhost:8443",
      "https://[::1]:443",
      "https://192.168.1.50",
      "https://10.176.19.172",
      "https://km.sankuai.com",
      "https://intranet",
    ]) {
      expect(resolveProxyFromSystemConfig(new URL(bypassed), parsed)).toBeUndefined();
    }

    let lookupCount = 0;
    const lookup = () => {
      lookupCount += 1;
      return parsed;
    };

    expect(
      (
        await resolveProxyForUpstreamWithSystemFallback(
          upstream,
          { HTTPS_PROXY: "http://127.0.0.1:9999" },
          { systemProxyLookup: lookup },
        )
      )?.toString(),
    ).toBe("http://127.0.0.1:9999/");
    expect(lookupCount).toBe(0);

    expect(
      await resolveProxyForUpstreamWithSystemFallback(
        upstream,
        { NO_PROXY: ".googleapis.com" },
        { systemProxyLookup: lookup },
      ),
    ).toBeUndefined();
    expect(lookupCount).toBe(0);

    expect(
      (
        await resolveProxyForUpstreamWithSystemFallback(upstream, {}, { systemProxyLookup: lookup })
      )?.toString(),
    ).toBe("http://127.0.0.1:7897/");
    expect(lookupCount).toBe(1);

    const disabledParsed = parseScutilProxyOutput(`<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
  SOCKSEnable : 0
}`);
    expect(resolveProxyFromSystemConfig(upstream, disabledParsed)).toBeUndefined();

    const handle = trackProxy(
      await startAntigravityCloudCodeProxy({
        upstreamUrl: ANTIGRAVITY_DEFAULT_CLOUD_CODE_ENDPOINT,
        env: {},
        systemProxyLookup: () => parsed,
      }),
    );
    expect(handle.proxyUrl).toBe("http://127.0.0.1:7897");
  });

  it("forwards JSON POST over TLS HTTP/2 and strips hop-by-hop headers", async () => {
    let seenHeaders: NodeHttp2.IncomingHttpHeaders | undefined;
    let seenBody = "";
    const upstream = await startUpstreamH2Server((stream, headers) => {
      seenHeaders = headers;
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        seenBody += chunk;
      });
      stream.on("end", () => {
        stream.respond({ ":status": 200, "content-type": "application/json" });
        stream.end(JSON.stringify({ ok: true }));
      });
    });

    const proxy = trackProxy(
      await startAntigravityCloudCodeProxy({
        upstreamUrl: `${upstream.origin}/prefix`,
        env: {},
        tlsRejectUnauthorized: false,
      }),
    );

    const responseText = await new Promise<string>((resolve, reject) => {
      const req = NodeHttp.request(
        `${proxy.endpoint}/v1internal:loadCodeAssist?foo=bar`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-custom-test": "hello",
            connection: "keep-alive, x-custom-hop",
            "x-custom-hop": "drop-me",
            "proxy-authorization": "Basic c2VjcmV0",
          },
        },
        (res) => {
          expect(res.statusCode).toBe(200);
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            body += chunk;
          });
          res.on("end", () => resolve(body));
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ query: "ping" }));
    });

    expect(JSON.parse(responseText)).toEqual({ ok: true });
    expect(seenBody).toBe(JSON.stringify({ query: "ping" }));
    expect(seenHeaders?.[":path"]).toBe("/prefix/v1internal:loadCodeAssist?foo=bar");
    expect(seenHeaders?.["x-custom-test"]).toBe("hello");
    expect(seenHeaders?.["x-custom-hop"]).toBeUndefined();
    expect(seenHeaders?.["proxy-authorization"]).toBeUndefined();
    expect(seenHeaders?.connection).toBeUndefined();
  });

  it("streams SSE incrementally while sending periodic HTTP/2 PING frames", async () => {
    const ackDurations: Array<number> = [];
    let activeServerStream: NodeHttp2.ServerHttp2Stream | undefined;

    const upstream = await startUpstreamH2Server((stream) => {
      activeServerStream = stream;
      stream.resume();
      stream.respond({
        ":status": 200,
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      stream.write("data: first\n\n");
    });

    let sawTwoPings!: () => void;
    const twoPingsPromise = new Promise<void>((resolve) => {
      sawTwoPings = resolve;
    });

    const proxy = trackProxy(
      await startAntigravityCloudCodeProxy({
        upstreamUrl: upstream.origin,
        env: {},
        pingIntervalMs: 40,
        pingTimeoutMs: 2_000,
        tlsRejectUnauthorized: false,
        onPingAck: (durationMs) => {
          ackDurations.push(durationMs);
          if (ackDurations.length >= 2) {
            sawTwoPings();
          }
        },
      }),
    );

    const chunks: Array<string> = [];
    let sawFirstChunk!: () => void;
    const firstChunkPromise = new Promise<void>((resolve) => {
      sawFirstChunk = resolve;
    });
    const completed = new Promise<void>((resolve, reject) => {
      const req = NodeHttp.request(
        `${proxy.endpoint}/v1internal:streamGenerateContent?alt=sse`,
        { method: "POST" },
        (res) => {
          expect(res.statusCode).toBe(200);
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            chunks.push(chunk);
            if (chunk.includes("data: first")) sawFirstChunk();
          });
          res.on("end", resolve);
        },
      );
      req.on("error", reject);
      req.end("{}");
    });

    // The first SSE event must flush before the server completes the stream.
    await firstChunkPromise;
    expect(chunks.join("")).toContain("data: first");

    // Wait for at least two HTTP/2 PING ACKs while the stream stays idle.
    await twoPingsPromise;
    activeServerStream!.end("data: second\n\n");
    await completed;

    expect(chunks.join("")).toBe("data: first\n\ndata: second\n\n");
    expect(ackDurations.length).toBeGreaterThanOrEqual(2);
    expect(upstream.pingFrames.length).toBeGreaterThanOrEqual(2);
  });

  it("cancels upstream HTTP/2 stream when local client aborts early", async () => {
    let streamClosedRejectOrCancel!: () => void;
    const upstreamClosed = new Promise<void>((resolve) => {
      streamClosedRejectOrCancel = resolve;
    });
    let firstEventArrived!: () => void;
    const arrivedPromise = new Promise<void>((resolve) => {
      firstEventArrived = resolve;
    });

    const upstream = await startUpstreamH2Server((stream) => {
      stream.resume();
      stream.on("close", () => {
        streamClosedRejectOrCancel();
      });
      stream.respond({ ":status": 200, "content-type": "text/event-stream" });
      stream.write("data: open\n\n");
    });

    const proxy = trackProxy(
      await startAntigravityCloudCodeProxy({
        upstreamUrl: upstream.origin,
        env: {},
        tlsRejectUnauthorized: false,
      }),
    );

    const req = NodeHttp.request(
      `${proxy.endpoint}/v1internal:stream`,
      { method: "POST" },
      (res) => {
        res.once("data", () => {
          firstEventArrived();
        });
        res.on("error", () => undefined);
      },
    );
    req.on("error", () => undefined);
    req.end("{}");

    await arrivedPromise;
    req.destroy();
    await upstreamClosed;
  });

  it("tunnels TLS HTTP/2 and PING keepalive through an HTTP CONNECT proxy", async () => {
    const connectRequests: Array<{ url: string | undefined; auth: string | undefined }> = [];
    const ackDurations: Array<number> = [];

    const upstream = await startUpstreamH2Server((stream) => {
      stream.resume();
      stream.respond({ ":status": 200 });
      stream.end("via-connect");
    });

    const connectProxy = NodeHttp.createServer();
    connectProxy.on("connect", (req, clientSocket, head) => {
      connectRequests.push({
        url: req.url,
        auth: req.headers["proxy-authorization"],
      });
      const [host, portStr] = (req.url ?? "").split(":");
      const targetSocket = NodeNet.connect(Number(portStr), host!, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) targetSocket.write(head);
        targetSocket.pipe(clientSocket);
        clientSocket.pipe(targetSocket);
      });
      targetSocket.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => targetSocket.destroy());
    });
    await new Promise<void>((resolve) => connectProxy.listen(0, "127.0.0.1", resolve));
    const connectPort = (connectProxy.address() as NodeNet.AddressInfo).port;
    closers.push(() => new Promise((resolve) => connectProxy.close(() => resolve())));

    let sawTwoConnectPings!: () => void;
    const twoConnectPingsPromise = new Promise<void>((resolve) => {
      sawTwoConnectPings = resolve;
    });

    const proxy = trackProxy(
      await startAntigravityCloudCodeProxy({
        upstreamUrl: upstream.origin,
        env: { HTTPS_PROXY: `http://user:pass%3A1@127.0.0.1:${connectPort}` },
        pingIntervalMs: 35,
        tlsRejectUnauthorized: false,
        onPingAck: (dur) => {
          ackDurations.push(dur);
          if (ackDurations.length >= 2) {
            sawTwoConnectPings();
          }
        },
      }),
    );

    expect(proxy.proxyUrl).toBe(`http://127.0.0.1:${connectPort}`);

    const text = await new Promise<string>((resolve, reject) => {
      NodeHttp.get(`${proxy.endpoint}/ping`, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve(body));
      }).on("error", reject);
    });
    expect(text).toBe("via-connect");
    expect(connectRequests).toEqual([
      {
        url: `127.0.0.1:${new URL(upstream.origin).port}`,
        auth: `Basic ${Buffer.from("user:pass:1", "utf8").toString("base64")}`,
      },
    ]);

    await twoConnectPingsPromise;
    expect(ackDurations.length).toBeGreaterThanOrEqual(2);
  });

  it("tunnels TLS HTTP/2 through a SOCKS5h proxy with username/password auth", async () => {
    const socksRequests: Array<{ user: string; pass: string; host: string; port: number }> = [];
    const upstream = await startUpstreamH2Server((stream) => {
      stream.resume();
      stream.respond({ ":status": 200 });
      stream.end("via-socks5");
    });

    const socksServer = NodeNet.createServer((client) => {
      let step: "greet" | "auth" | "connect" | "piped" = "greet";
      let buf = Buffer.alloc(0);
      let seenUser = "";
      let seenPass = "";
      client.on("data", (chunk: Buffer) => {
        if (step === "piped") return;
        buf = Buffer.concat([buf, chunk]);
        while (step !== "piped") {
          if (step === "greet") {
            if (buf.length < 2 || buf.length < 2 + buf[1]!) return;
            buf = buf.subarray(2 + buf[1]!);
            step = "auth";
            client.write(Buffer.from([0x05, 0x02]));
          } else if (step === "auth") {
            if (buf.length < 2) return;
            const ulen = buf[1]!;
            if (buf.length < 3 + ulen) return;
            const plen = buf[2 + ulen]!;
            if (buf.length < 3 + ulen + plen) return;
            seenUser = buf.subarray(2, 2 + ulen).toString("utf8");
            seenPass = buf.subarray(3 + ulen, 3 + ulen + plen).toString("utf8");
            buf = buf.subarray(3 + ulen + plen);
            step = "connect";
            client.write(Buffer.from([0x01, 0x00]));
          } else if (step === "connect") {
            if (buf.length < 5 || buf[3] !== 0x03) return;
            const hlen = buf[4]!;
            const total = 7 + hlen;
            if (buf.length < total) return;
            const host = buf.subarray(5, 5 + hlen).toString("utf8");
            const port = buf.readUInt16BE(5 + hlen);
            const rest = buf.subarray(total);
            socksRequests.push({ user: seenUser, pass: seenPass, host, port });
            step = "piped";
            const target = NodeNet.connect(port, host, () => {
              client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
              if (rest.length > 0) target.write(rest);
              target.pipe(client);
              client.pipe(target);
            });
            target.on("error", () => client.destroy());
            client.on("error", () => target.destroy());
            return;
          }
        }
      });
    });
    await new Promise<void>((resolve) => socksServer.listen(0, "127.0.0.1", resolve));
    const socksPort = (socksServer.address() as NodeNet.AddressInfo).port;
    closers.push(() => new Promise((resolve) => socksServer.close(() => resolve())));

    const proxy = trackProxy(
      await startAntigravityCloudCodeProxy({
        upstreamUrl: upstream.origin,
        env: { ALL_PROXY: `socks5h://alice:s3cr3t@127.0.0.1:${socksPort}` },
        tlsRejectUnauthorized: false,
      }),
    );

    const text = await new Promise<string>((resolve, reject) => {
      NodeHttp.get(`${proxy.endpoint}/socks`, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve(body));
      }).on("error", reject);
    });
    expect(text).toBe("via-socks5");
    expect(socksRequests).toEqual([
      {
        user: "alice",
        pass: "s3cr3t",
        host: "127.0.0.1",
        port: Number(new URL(upstream.origin).port),
      },
    ]);
  });

  it("opens a new HTTP/2 session transparently after upstream GOAWAY", async () => {
    let requestCount = 0;
    const seenSessions = new Set<NodeHttp2.Http2Session>();
    let sawGoaway!: () => void;
    const goawaySeen = new Promise<void>((resolve) => {
      sawGoaway = resolve;
    });
    const upstream = await startUpstreamH2Server((stream) => {
      seenSessions.add(stream.session!);
      requestCount += 1;
      const current = requestCount;
      stream.resume();
      stream.respond({ ":status": 200 });
      stream.end(`resp-${current}`);
    });

    const proxy = trackProxy(
      await startAntigravityCloudCodeProxy({
        upstreamUrl: upstream.origin,
        env: {},
        tlsRejectUnauthorized: false,
        onGoaway: sawGoaway,
      }),
    );

    const fetchOnce = () =>
      new Promise<string>((resolve, reject) => {
        NodeHttp.get(`${proxy.endpoint}/check`, (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (d) => (body += d));
          res.on("end", () => resolve(body));
        }).on("error", reject);
      });

    expect(await fetchOnce()).toBe("resp-1");
    expect(upstream.sessions.size).toBe(1);
    const [firstSession] = [...upstream.sessions];
    firstSession!.goaway(NodeHttp2.constants.NGHTTP2_NO_ERROR);

    await goawaySeen;
    expect(await fetchOnce()).toBe("resp-2");
    expect(seenSessions.size).toBe(2);
  });

  it("formats upstream error details cleanly and masks proxy credentials", () => {
    const withCode = Object.assign(
      new Error("connect failed via http://alice:secret@127.0.0.1:7897\nretry"),
      {
        code: "ECONNRESET",
      },
    );
    expect(formatUpstreamErrorDetail(withCode)).toBe(
      "ECONNRESET: connect failed via http://***@127.0.0.1:7897 retry",
    );
    expect(formatUpstreamErrorDetail(new Error("ECONNREFUSED 127.0.0.1:9"))).toBe(
      "ECONNREFUSED 127.0.0.1:9",
    );
    expect(
      formatUpstreamErrorDetail({ code: "ERR_HTTP2_STREAM_ERROR", message: "Stream closed" }),
    ).toBe("ERR_HTTP2_STREAM_ERROR: Stream closed");
  });

  it("tolerates a single transient PING timeout without killing in-flight streams and trips after consecutive failures with detailed 502", async () => {
    let releaseResponse!: () => void;
    let requestArrived!: () => void;
    const arrivedPromise = new Promise<void>((resolve) => {
      requestArrived = resolve;
    });
    const upstream = await startUpstreamH2Server((stream) => {
      stream.resume();
      requestArrived();
      releaseResponse = () => {
        if (!stream.closed && !stream.destroyed) {
          stream.respond({ ":status": 200 });
          stream.end("survived-transient-jitter");
        }
      };
    });

    // Build a controllable TCP relay in front of the upstream TLS/HTTP2 server so we can
    // pause upstream->client packets (blocking PING ACK) deterministically.
    const upstreamPort = Number(new URL(upstream.origin).port);
    let pauseUpstreamToClient = false;
    const queuedUpstreamChunks: Buffer[] = [];
    let activeClientSocket: NodeNet.Socket | undefined;
    const relayServer = NodeNet.createServer((clientSock) => {
      activeClientSocket = clientSock;
      const upstreamSock = NodeNet.connect(upstreamPort, "127.0.0.1");
      clientSock.pipe(upstreamSock);
      upstreamSock.on("data", (chunk: Buffer) => {
        if (pauseUpstreamToClient) {
          queuedUpstreamChunks.push(chunk);
          return;
        }
        clientSock.write(chunk);
      });
      upstreamSock.on("end", () => clientSock.end());
      upstreamSock.on("error", () => clientSock.destroy());
      clientSock.on("error", () => upstreamSock.destroy());
    });
    await new Promise<void>((resolve) => relayServer.listen(0, "127.0.0.1", resolve));
    const relayPort = (relayServer.address() as NodeNet.AddressInfo).port;
    closers.push(() => new Promise((resolve) => relayServer.close(() => resolve())));

    const flushRelay = () => {
      pauseUpstreamToClient = false;
      if (activeClientSocket && !activeClientSocket.destroyed) {
        while (queuedUpstreamChunks.length > 0) {
          activeClientSocket.write(queuedUpstreamChunks.shift()!);
        }
      }
    };

    // Case 1: Single PING timeout recovers once packets resume; in-flight stream returns 200.
    const transientFailures: AntigravityCloudCodeProxyPingFailureEvent[] = [];
    let firstFailureSeen!: () => void;
    const firstFailurePromise = new Promise<void>((resolve) => {
      firstFailureSeen = resolve;
    });
    const proxyRecover = trackProxy(
      await startAntigravityCloudCodeProxy({
        upstreamUrl: `https://127.0.0.1:${relayPort}`,
        env: {},
        tlsRejectUnauthorized: false,
        pingIntervalMs: 35,
        pingTimeoutMs: 45,
        pingMaxFailures: 2,
        onPingFailure: (event) => {
          transientFailures.push(event);
          if (transientFailures.length === 1) {
            firstFailureSeen();
          }
        },
      }),
    );

    const reqPromise1 = new Promise<{ status: number; body: string }>((resolve, reject) => {
      NodeHttp.get(`${proxyRecover.endpoint}/recover`, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      }).on("error", reject);
    });

    await arrivedPromise;
    pauseUpstreamToClient = true;
    await firstFailurePromise;
    expect(transientFailures[0]?.consecutiveFailures).toBe(1);
    expect(transientFailures[0]?.tripped).toBe(false);

    flushRelay();
    releaseResponse();
    const res1 = await reqPromise1;
    expect(res1.status).toBe(200);
    expect(res1.body).toBe("survived-transient-jitter");

    // Case 2: Two consecutive PING timeouts trip the session and surface the exact reason in 502.
    let secondRequestArrived!: () => void;
    const secondArrivedPromise = new Promise<void>((resolve) => {
      secondRequestArrived = resolve;
    });
    const upstream2 = await startUpstreamH2Server((stream) => {
      stream.resume();
      secondRequestArrived();
      // Keep stream open until proxy trips.
    });
    const upstream2Port = Number(new URL(upstream2.origin).port);
    let dropPackets2 = false;
    const relayServer2 = NodeNet.createServer((clientSock) => {
      const upstreamSock = NodeNet.connect(upstream2Port, "127.0.0.1");
      clientSock.pipe(upstreamSock);
      upstreamSock.on("data", (chunk: Buffer) => {
        if (!dropPackets2) {
          clientSock.write(chunk);
        }
      });
      upstreamSock.on("end", () => clientSock.end());
      upstreamSock.on("error", () => clientSock.destroy());
      clientSock.on("error", () => upstreamSock.destroy());
    });
    await new Promise<void>((resolve) => relayServer2.listen(0, "127.0.0.1", resolve));
    const relay2Port = (relayServer2.address() as NodeNet.AddressInfo).port;
    closers.push(() => new Promise((resolve) => relayServer2.close(() => resolve())));

    const hardFailures: AntigravityCloudCodeProxyPingFailureEvent[] = [];
    const upstreamErrors: AntigravityCloudCodeProxyUpstreamErrorEvent[] = [];
    const proxyTrip = trackProxy(
      await startAntigravityCloudCodeProxy({
        upstreamUrl: `https://127.0.0.1:${relay2Port}`,
        env: {},
        tlsRejectUnauthorized: false,
        pingIntervalMs: 30,
        pingTimeoutMs: 40,
        pingMaxFailures: 2,
        onPingFailure: (event) => hardFailures.push(event),
        onUpstreamError: (event) => upstreamErrors.push(event),
      }),
    );

    const reqPromise2 = new Promise<{ status: number; body: string }>((resolve, reject) => {
      NodeHttp.get(`${proxyTrip.endpoint}/trip`, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      }).on("error", reject);
    });

    await secondArrivedPromise;
    dropPackets2 = true;
    const res2 = await reqPromise2;
    expect(res2.status).toBe(502);
    expect(res2.body).toContain(
      "Upstream HTTP/2 stream failed: HTTP/2 PING timeout after 2 consecutive failures (40ms)",
    );
    expect(
      hardFailures.map((event) => ({ n: event.consecutiveFailures, tripped: event.tripped })),
    ).toEqual([
      { n: 1, tripped: false },
      { n: 2, tripped: true },
    ]);
    expect(upstreamErrors[0]?.stage).toBe("stream");
    expect(upstreamErrors[0]?.detail).toContain("HTTP/2 PING timeout after 2 consecutive failures");
  });

  it("includes underlying error detail in 502 response when upstream connect fails", async () => {
    const unusedServer = NodeNet.createServer();
    await new Promise<void>((resolve) => unusedServer.listen(0, "127.0.0.1", resolve));
    const closedPort = (unusedServer.address() as NodeNet.AddressInfo).port;
    await new Promise<void>((resolve) => unusedServer.close(() => resolve()));

    const upstreamErrors: AntigravityCloudCodeProxyUpstreamErrorEvent[] = [];
    const proxy = trackProxy(
      await startAntigravityCloudCodeProxy({
        upstreamUrl: `https://127.0.0.1:${closedPort}`,
        env: {},
        tlsRejectUnauthorized: false,
        onUpstreamError: (event) => upstreamErrors.push(event),
      }),
    );

    const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      NodeHttp.get(`${proxy.endpoint}/unreachable`, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      }).on("error", reject);
    });

    expect(result.status).toBe(502);
    expect(result.body).toMatch(/^Upstream HTTP\/2 connection failed: .+ECONNREFUSED/);
    expect(upstreamErrors[0]?.stage).toBe("connect");
    expect(upstreamErrors[0]?.detail).toContain("ECONNREFUSED");
  });

  it.effect("closes the loopback server when the Effect scope closes", () =>
    Effect.gen(function* () {
      const endpoint = yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* acquireAntigravityCloudCodeProxy({ env: {} });
          expect(handle.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
          return handle.endpoint;
        }),
      );

      const url = new URL(endpoint);
      const err = yield* Effect.promise(
        () =>
          new Promise<Error | null>((resolve) => {
            const req = NodeHttp.get({ host: url.hostname, port: Number(url.port), path: "/" });
            req.on("error", (e) => resolve(e));
            req.on("response", () => resolve(null));
          }),
      );
      expect(err).not.toBeNull();
    }),
  );
});
