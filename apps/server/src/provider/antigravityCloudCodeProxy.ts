// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off - 本地 HTTP/1.1 到上游 HTTP/2 PING 保活转发器需要直接操作 Node 原生 socket/http2 帧与定时器。
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

export const ANTIGRAVITY_DEFAULT_CLOUD_CODE_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
export const ANTIGRAVITY_CLOUD_CODE_PROXY_MARKER = "antigravity-cloudcode-h2-proxy";

const DEFAULT_PING_INTERVAL_MS = 10_000;
const DEFAULT_PING_TIMEOUT_MS = 15_000;
const DEFAULT_PING_MAX_FAILURES = 2;
const DEFAULT_IDLE_CLOSE_MS = 120_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 20_000;
const SERVER_KEEP_ALIVE_TIMEOUT_MS = 60_000;
const SOCKET_TCP_KEEPALIVE_DELAY_MS = 30_000;
const SYSTEM_PROXY_COMMAND_TIMEOUT_MS = 1_500;
const SYSTEM_PROXY_CACHE_TTL_MS = 5_000;
const MAX_ERROR_DETAIL_LENGTH = 240;

const DISABLED_ENV_VALUES = new Set(["0", "false", "off", "no"]);

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "http2-settings",
]);

const METHODS_WITHOUT_BODY = new Set(["GET", "HEAD"]);
const ALLOWED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks:", "socks5:", "socks5h:"]);

export interface SystemProxyEndpoint {
  readonly host: string;
  readonly port?: string;
}

export interface MacOsSystemProxyConfig {
  readonly httpProxy?: SystemProxyEndpoint;
  readonly httpsProxy?: SystemProxyEndpoint;
  readonly socksProxy?: SystemProxyEndpoint;
  readonly exceptions?: ReadonlyArray<string>;
  readonly excludeSimpleHostnames?: boolean;
}

export interface AntigravityCloudCodeProxyPingFailureEvent {
  readonly consecutiveFailures: number;
  readonly maxFailures: number;
  readonly reason: string;
  readonly tripped: boolean;
}

export interface AntigravityCloudCodeProxyUpstreamErrorEvent {
  readonly stage: "connect" | "stream";
  readonly detail: string;
  readonly headersSent: boolean;
}

export interface AntigravityCloudCodeProxyOptions {
  readonly upstreamUrl?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly systemProxyLookup?: () =>
    | Promise<MacOsSystemProxyConfig | undefined>
    | MacOsSystemProxyConfig
    | undefined;
  readonly pingIntervalMs?: number;
  readonly pingTimeoutMs?: number;
  readonly pingMaxFailures?: number;
  readonly idleCloseMs?: number;
  readonly connectTimeoutMs?: number;
  readonly tlsRejectUnauthorized?: boolean;
  readonly onPingAck?: (durationMs: number) => void;
  readonly onPingFailure?: (event: AntigravityCloudCodeProxyPingFailureEvent) => void;
  readonly onUpstreamError?: (event: AntigravityCloudCodeProxyUpstreamErrorEvent) => void;
  readonly onGoaway?: () => void;
}

export interface AntigravityCloudCodeProxyHandle {
  readonly endpoint: string;
  readonly upstream: string;
  readonly proxyUrl: string | undefined;
  readonly close: () => Promise<void>;
}

interface ManagedH2Session {
  readonly session: NodeHttp2.ClientHttp2Session;
  activeStreams: number;
  lastActivityAt: number;
  lastInboundAt: number;
  consecutivePingFailures: number;
  pingAttemptSeq: number;
  pingInFlight: boolean;
  retired: boolean;
  keepaliveTimer: ReturnType<typeof setInterval> | undefined;
  pingTimeoutTimer: ReturnType<typeof setTimeout> | undefined;
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function defaultPortForProtocol(protocol: string): string {
  if (protocol === "https:") return "443";
  if (protocol === "http:") return "80";
  if (protocol === "socks:" || protocol === "socks5:" || protocol === "socks5h:") return "1080";
  return "";
}

function formatHostHeaderPort(host: string, port: number): string {
  return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}

function parsePositiveIntOption(
  explicit: number | undefined,
  envValue: string | undefined,
  fallback: number,
): number {
  if (explicit !== undefined && Number.isInteger(explicit) && explicit > 0) {
    return explicit;
  }
  if (envValue !== undefined) {
    const trimmed = envValue.trim();
    if (trimmed !== "") {
      const parsed = Number(trimmed);
      if (Number.isInteger(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return fallback;
}

export function isAntigravityCloudCodeProxyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.T3CODE_ANTIGRAVITY_H2_KEEPALIVE_PROXY;
  if (raw === undefined) return true;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "") return true;
  return !DISABLED_ENV_VALUES.has(normalized);
}

function parseIpv4ToUint32(host: string): number | undefined {
  if (NodeNet.isIPv4(host) === false) return undefined;
  const parts = host.split(".");
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return undefined;
    value = value * 256 + octet;
  }
  return value >>> 0;
}

function matchesIpv4Cidr(host: string, cidr: string): boolean {
  const slash = cidr.indexOf("/");
  if (slash === -1) return false;
  const baseIp = parseIpv4ToUint32(cidr.slice(0, slash));
  const prefixLength = Number(cidr.slice(slash + 1));
  if (
    baseIp === undefined ||
    !Number.isInteger(prefixLength) ||
    prefixLength < 0 ||
    prefixLength > 32
  ) {
    return false;
  }
  const targetIp = parseIpv4ToUint32(host);
  if (targetIp === undefined) return false;
  if (prefixLength === 0) return true;
  const mask = (0xffffffff << (32 - prefixLength)) >>> 0;
  return (targetIp & mask) === (baseIp & mask);
}

function isLoopbackHost(host: string): boolean {
  const normalized = stripIpv6Brackets(host).trim().toLowerCase();
  if (normalized === "localhost" || normalized.endsWith(".localhost") || normalized === "::1") {
    return true;
  }
  return matchesIpv4Cidr(normalized, "127.0.0.0/8");
}

function matchesNoProxyEntry(
  upstreamHost: string,
  upstreamPort: string,
  rawEntry: string,
): boolean {
  const entry = rawEntry.trim().toLowerCase();
  if (entry === "") return false;
  if (entry === "*") return true;
  if (entry === "<local>") {
    return !upstreamHost.includes(".") && NodeNet.isIP(upstreamHost) === 0;
  }
  if (entry.includes("/") && matchesIpv4Cidr(upstreamHost, entry)) {
    return true;
  }

  let entryHost = entry;
  let entryPort: string | undefined;

  if (entry.startsWith("[")) {
    const closeBracket = entry.indexOf("]");
    if (closeBracket === -1) return false;
    entryHost = entry.slice(1, closeBracket);
    const rest = entry.slice(closeBracket + 1);
    if (rest.startsWith(":")) {
      entryPort = rest.slice(1);
    } else if (rest !== "") {
      return false;
    }
  } else {
    const firstColon = entry.indexOf(":");
    const lastColon = entry.lastIndexOf(":");
    if (firstColon !== -1 && firstColon === lastColon) {
      entryHost = entry.slice(0, firstColon);
      entryPort = entry.slice(firstColon + 1);
    }
  }

  if (entryPort !== undefined && entryPort !== "" && entryPort !== upstreamPort) {
    return false;
  }

  let normalizedEntryHost = entryHost;
  if (normalizedEntryHost.startsWith("*.")) {
    normalizedEntryHost = normalizedEntryHost.slice(2);
  } else if (normalizedEntryHost.startsWith(".")) {
    normalizedEntryHost = normalizedEntryHost.slice(1);
  }
  if (normalizedEntryHost === "") return false;

  return upstreamHost === normalizedEntryHost || upstreamHost.endsWith(`.${normalizedEntryHost}`);
}

function isBypassedByNoProxy(upstream: URL, env: NodeJS.ProcessEnv): boolean {
  const rawNoProxy = env.NO_PROXY ?? env.no_proxy;
  if (!rawNoProxy) return false;
  const upstreamHost = stripIpv6Brackets(upstream.hostname).toLowerCase();
  const upstreamPort = upstream.port || defaultPortForProtocol(upstream.protocol);
  for (const part of rawNoProxy.split(",")) {
    if (matchesNoProxyEntry(upstreamHost, upstreamPort, part)) {
      return true;
    }
  }
  return false;
}

function parseSystemProxyEndpointUrl(
  endpoint: SystemProxyEndpoint | undefined,
  defaultScheme: "http:" | "socks5h:",
): URL | undefined {
  if (!endpoint) return undefined;
  const rawHost = endpoint.host.trim();
  if (!rawHost) return undefined;

  if (rawHost.includes("://")) {
    try {
      const parsed = new URL(rawHost);
      if (ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol) && parsed.hostname) {
        if (!parsed.port && endpoint.port?.trim()) {
          parsed.port = endpoint.port.trim();
        }
        return parsed;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  const hostWithoutBrackets = stripIpv6Brackets(rawHost);
  const formattedHost = hostWithoutBrackets.includes(":")
    ? `[${hostWithoutBrackets}]`
    : hostWithoutBrackets;
  const rawPort = endpoint.port?.trim();
  if (rawPort !== undefined && rawPort !== "" && !/^\d+$/.test(rawPort)) {
    return undefined;
  }
  try {
    const parsed = new URL(`${defaultScheme}//${formattedHost}${rawPort ? `:${rawPort}` : ""}`);
    return ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol) && parsed.hostname ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function parseScutilProxyOutput(stdout: string): MacOsSystemProxyConfig {
  const topLevel = new Map<string, string>();
  const exceptions: Array<string> = [];
  let inExceptionsList = false;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (inExceptionsList) {
      if (trimmed === "}") {
        inExceptionsList = false;
        continue;
      }
      const itemMatch = /^\d+\s*:\s*(.+)$/.exec(trimmed);
      if (itemMatch?.[1]) {
        const value = itemMatch[1].trim();
        if (value) exceptions.push(value);
      }
      continue;
    }

    if (/^ExceptionsList\s*:\s*<array>\s*\{$/i.test(trimmed)) {
      inExceptionsList = true;
      continue;
    }

    const kvMatch = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!kvMatch?.[1]) continue;
    const key = kvMatch[1];
    const value = (kvMatch[2] ?? "").trim();
    if (value.startsWith("<dictionary>") || value.startsWith("<array>")) continue;
    topLevel.set(key, value);
  }

  const makeEndpoint = (
    enableKey: string,
    hostKey: string,
    portKey: string,
  ): SystemProxyEndpoint | undefined => {
    if (topLevel.get(enableKey) !== "1") return undefined;
    const host = topLevel.get(hostKey)?.trim();
    if (!host) return undefined;
    const port = topLevel.get(portKey)?.trim();
    return port ? { host, port } : { host };
  };

  const httpProxy = makeEndpoint("HTTPEnable", "HTTPProxy", "HTTPPort");
  const httpsProxy = makeEndpoint("HTTPSEnable", "HTTPSProxy", "HTTPSPort");
  const socksProxy = makeEndpoint("SOCKSEnable", "SOCKSProxy", "SOCKSPort");
  const excludeSimpleHostnames = topLevel.get("ExcludeSimpleHostnames") === "1";

  return {
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    ...(socksProxy ? { socksProxy } : {}),
    ...(exceptions.length > 0 ? { exceptions } : {}),
    ...(excludeSimpleHostnames ? { excludeSimpleHostnames } : {}),
  };
}

export function resolveProxyFromSystemConfig(
  upstream: URL,
  config: MacOsSystemProxyConfig,
): URL | undefined {
  const upstreamHost = stripIpv6Brackets(upstream.hostname).toLowerCase();
  if (isLoopbackHost(upstreamHost)) {
    return undefined;
  }
  if (
    config.excludeSimpleHostnames === true &&
    !upstreamHost.includes(".") &&
    NodeNet.isIP(upstreamHost) === 0
  ) {
    return undefined;
  }
  const upstreamPort = upstream.port || defaultPortForProtocol(upstream.protocol);
  if (config.exceptions) {
    for (const entry of config.exceptions) {
      if (matchesNoProxyEntry(upstreamHost, upstreamPort, entry)) {
        return undefined;
      }
    }
  }

  if (upstream.protocol === "http:") {
    return (
      parseSystemProxyEndpointUrl(config.httpProxy, "http:") ??
      parseSystemProxyEndpointUrl(config.socksProxy, "socks5h:")
    );
  }
  return (
    parseSystemProxyEndpointUrl(config.httpsProxy, "http:") ??
    parseSystemProxyEndpointUrl(config.socksProxy, "socks5h:")
  );
}

export async function readMacOsSystemProxy(options?: {
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
}): Promise<MacOsSystemProxyConfig | undefined> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Plain Node proxy helper can run outside an Effect runtime.
  if ((options?.platform ?? process.platform) !== "darwin") {
    return undefined;
  }
  const timeoutMs = options?.timeoutMs ?? SYSTEM_PROXY_COMMAND_TIMEOUT_MS;
  const scutilPath = NodeFS.existsSync("/usr/sbin/scutil") ? "/usr/sbin/scutil" : "scutil";
  return await new Promise<MacOsSystemProxyConfig | undefined>((resolve) => {
    NodeChildProcess.execFile(
      scutilPath,
      ["--proxy"],
      { timeout: timeoutMs, windowsHide: true, encoding: "utf8" },
      (error, stdout) => {
        if (error || !stdout) {
          resolve(undefined);
          return;
        }
        resolve(parseScutilProxyOutput(stdout));
      },
    );
  });
}

export function resolveProxyForUpstream(
  upstream: URL,
  env: NodeJS.ProcessEnv = process.env,
): URL | undefined {
  if (isBypassedByNoProxy(upstream, env)) {
    return undefined;
  }

  const candidates =
    upstream.protocol === "http:"
      ? [env.HTTP_PROXY, env.http_proxy, env.ALL_PROXY, env.all_proxy]
      : [env.HTTPS_PROXY, env.https_proxy, env.ALL_PROXY, env.all_proxy];

  for (const raw of candidates) {
    if (!raw) continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol) && parsed.hostname) {
        return parsed;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

export async function resolveProxyForUpstreamWithSystemFallback(
  upstream: URL,
  env: NodeJS.ProcessEnv = process.env,
  options?: {
    readonly systemProxyLookup?: () =>
      | Promise<MacOsSystemProxyConfig | undefined>
      | MacOsSystemProxyConfig
      | undefined;
    readonly platform?: NodeJS.Platform;
  },
): Promise<URL | undefined> {
  if (isBypassedByNoProxy(upstream, env)) {
    return undefined;
  }
  const envProxy = resolveProxyForUpstream(upstream, env);
  if (envProxy) {
    return envProxy;
  }
  if (isLoopbackHost(upstream.hostname)) {
    return undefined;
  }
  const systemConfig = options?.systemProxyLookup
    ? await options.systemProxyLookup()
    : await readMacOsSystemProxy(options?.platform ? { platform: options.platform } : undefined);
  if (!systemConfig) {
    return undefined;
  }
  return resolveProxyFromSystemConfig(upstream, systemConfig);
}

function loadCustomCaBundle(env: NodeJS.ProcessEnv): ReadonlyArray<string> | undefined {
  const certFile = env.SSL_CERT_FILE?.trim();
  if (!certFile) return undefined;
  try {
    const customCa = NodeFS.readFileSync(certFile, "utf8");
    if (!customCa.trim()) return undefined;
    return [...NodeTls.rootCertificates, customCa];
  } catch {
    return undefined;
  }
}

function tuneSocket(socket: NodeNet.Socket): void {
  socket.setKeepAlive(true, SOCKET_TCP_KEEPALIVE_DELAY_MS);
  socket.setNoDelay(true);
}

function formatProxyLabel(proxyUrl: URL | undefined): string | undefined {
  if (!proxyUrl) return undefined;
  const port = proxyUrl.port || defaultPortForProtocol(proxyUrl.protocol);
  return `${proxyUrl.protocol}//${proxyUrl.hostname}${port ? `:${port}` : ""}`;
}

export function formatUpstreamErrorDetail(err: unknown): string {
  const errorObj =
    err && typeof err === "object" ? (err as { code?: unknown; message?: unknown }) : undefined;
  const rawCode = typeof errorObj?.code === "string" ? errorObj.code.trim() : "";
  const rawMessage =
    typeof errorObj?.message === "string" ? errorObj.message : typeof err === "string" ? err : "";
  const sanitizedMessage = rawMessage
    .replaceAll(/\b((?:https?|socks5h?|socks):\/\/)[^/\s@]+@/gi, "$1***@")
    .replaceAll(/\s+/g, " ")
    .trim();

  let combined = sanitizedMessage;
  if (rawCode && !sanitizedMessage.includes(rawCode)) {
    combined = sanitizedMessage ? `${rawCode}: ${sanitizedMessage}` : rawCode;
  }
  if (!combined) {
    return "";
  }
  if (combined.length > MAX_ERROR_DETAIL_LENGTH) {
    return `${combined.slice(0, MAX_ERROR_DETAIL_LENGTH - 3)}...`;
  }
  return combined;
}

async function connectTlsOverSocket(options: {
  readonly socket?: NodeNet.Socket;
  readonly targetHost: string;
  readonly targetPort: number;
  readonly rejectUnauthorized: boolean;
  readonly ca: ReadonlyArray<string> | undefined;
  readonly alpnProtocols: string[];
  readonly timeoutMs: number;
}): Promise<NodeTls.TLSSocket> {
  return await new Promise<NodeTls.TLSSocket>((resolve, reject) => {
    let settled = false;
    const tlsOptions: NodeTls.ConnectionOptions = {
      ...(options.socket
        ? { socket: options.socket }
        : { host: options.targetHost, port: options.targetPort }),
      servername: NodeNet.isIP(options.targetHost) ? undefined : options.targetHost,
      ALPNProtocols: options.alpnProtocols,
      rejectUnauthorized: options.rejectUnauthorized,
      ...(options.ca ? { ca: [...options.ca] } : {}),
    };
    const tlsSocket = NodeTls.connect(tlsOptions);

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      tlsSocket.destroy(
        new Error(`TLS handshake to ${options.targetHost}:${options.targetPort} timed out`),
      );
      reject(new Error(`TLS handshake to ${options.targetHost}:${options.targetPort} timed out`));
    }, options.timeoutMs);
    timer.unref?.();

    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      tlsSocket.destroy();
      reject(err);
    };
    const noopError = () => {};

    tlsSocket.once("error", finishError);
    tlsSocket.once("close", () => {
      finishError(new Error(`TLS connection closed before handshake completed`));
    });
    tlsSocket.once("secureConnect", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Retain a fallback error listener across the microtask boundary until http2.connect takes over.
      tlsSocket.on("error", noopError);
      tlsSocket.removeListener("error", finishError);
      tuneSocket(tlsSocket);
      resolve(tlsSocket);
    });
  });
}

async function openHttpConnectTunnel(options: {
  readonly proxyUrl: URL;
  readonly targetHost: string;
  readonly targetPort: number;
  readonly timeoutMs: number;
  readonly rejectUnauthorized: boolean;
  readonly ca: ReadonlyArray<string> | undefined;
}): Promise<NodeNet.Socket> {
  return await new Promise<NodeNet.Socket>((resolve, reject) => {
    let settled = false;
    const proxyHost = stripIpv6Brackets(options.proxyUrl.hostname);
    const proxyPort = Number(
      options.proxyUrl.port || defaultPortForProtocol(options.proxyUrl.protocol),
    );
    const authority = formatHostHeaderPort(options.targetHost, options.targetPort);
    const headers: Record<string, string> = { Host: authority };

    if (options.proxyUrl.username || options.proxyUrl.password) {
      const credentials = `${decodeURIComponent(options.proxyUrl.username)}:${decodeURIComponent(options.proxyUrl.password)}`;
      headers["Proxy-Authorization"] =
        `Basic ${Buffer.from(credentials, "utf8").toString("base64")}`;
    }

    const requestOptions: NodeHttp.RequestOptions & NodeHttps.RequestOptions = {
      host: proxyHost,
      port: proxyPort,
      method: "CONNECT",
      path: authority,
      headers,
      ...(options.proxyUrl.protocol === "https:"
        ? {
            servername: NodeNet.isIP(proxyHost) ? undefined : proxyHost,
            rejectUnauthorized: options.rejectUnauthorized,
            ...(options.ca ? { ca: [...options.ca] } : {}),
          }
        : {}),
    };

    const transport = options.proxyUrl.protocol === "https:" ? NodeHttps : NodeHttp;
    const req = transport.request(requestOptions);

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy(new Error(`Proxy CONNECT to ${authority} timed out`));
      reject(new Error(`Proxy CONNECT to ${authority} timed out`));
    }, options.timeoutMs);
    timer.unref?.();

    const fail = (err: Error, socket?: NodeNet.Socket) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.destroy();
      req.destroy();
      reject(err);
    };

    req.once("error", (err) => fail(err));
    req.once("connect", (res, socket, head) => {
      if (settled) {
        socket.destroy();
        return;
      }
      if (res.statusCode !== 200) {
        fail(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode ?? "unknown"}`), socket);
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.on("error", () => {});
      req.removeAllListeners("error");
      req.on("error", () => {});
      tuneSocket(socket);
      if (head.length > 0) {
        socket.unshift(head);
      }
      resolve(socket);
    });
    req.end();
  });
}

function socks5ReplyLength(buf: Buffer): number | "short" | "invalid" {
  if (buf.length < 4) return "short";
  if (buf[0] !== 0x05) return "invalid";
  const atyp = buf[3];
  if (atyp === 0x01) return 10;
  if (atyp === 0x04) return 22;
  if (atyp === 0x03) {
    if (buf.length < 5) return "short";
    return 7 + buf[4]!;
  }
  return "invalid";
}

async function openSocks5Tunnel(options: {
  readonly proxyUrl: URL;
  readonly targetHost: string;
  readonly targetPort: number;
  readonly timeoutMs: number;
}): Promise<NodeNet.Socket> {
  return await new Promise<NodeNet.Socket>((resolve, reject) => {
    let settled = false;
    const proxyHost = stripIpv6Brackets(options.proxyUrl.hostname);
    const proxyPort = Number(
      options.proxyUrl.port || defaultPortForProtocol(options.proxyUrl.protocol),
    );
    const hasAuth = Boolean(options.proxyUrl.username || options.proxyUrl.password);
    const hostBytes = Buffer.from(options.targetHost, "utf8");
    if (hostBytes.length > 255) {
      reject(new Error(`Target host exceeds SOCKS5 limit: ${options.targetHost}`));
      return;
    }

    const socket = NodeNet.connect({ host: proxyHost, port: proxyPort });
    let phase: "greeting" | "auth" | "reply" = "greeting";
    let buffer = Buffer.alloc(0);

    const timer = setTimeout(() => {
      fail(new Error(`SOCKS5 tunnel to ${options.targetHost}:${options.targetPort} timed out`));
    }, options.timeoutMs);
    timer.unref?.();

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners("data");
      socket.destroy();
      reject(err);
    };

    const sendConnectRequest = () => {
      phase = "reply";
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(options.targetPort, 0);
      socket.write(
        Buffer.concat([
          Buffer.from([0x05, 0x01, 0x00, 0x03, hostBytes.length]),
          hostBytes,
          portBuf,
        ]),
      );
    };

    const onData = (chunk: Buffer) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      try {
        while (!settled) {
          if (phase === "greeting") {
            if (buffer.length < 2) return;
            const ver = buffer[0];
            const method = buffer[1];
            buffer = buffer.subarray(2);
            if (ver !== 0x05 || method === 0xff) {
              return fail(new Error("SOCKS5 proxy rejected authentication methods"));
            }
            if (method === 0x00) {
              sendConnectRequest();
              continue;
            }
            if (method === 0x02 && hasAuth) {
              const userBytes = Buffer.from(decodeURIComponent(options.proxyUrl.username), "utf8");
              const passBytes = Buffer.from(decodeURIComponent(options.proxyUrl.password), "utf8");
              if (userBytes.length > 255 || passBytes.length > 255) {
                return fail(new Error("SOCKS5 proxy credentials exceed 255 bytes"));
              }
              phase = "auth";
              socket.write(
                Buffer.concat([
                  Buffer.from([0x01, userBytes.length]),
                  userBytes,
                  Buffer.from([passBytes.length]),
                  passBytes,
                ]),
              );
              continue;
            }
            return fail(new Error(`SOCKS5 proxy selected unsupported auth method ${method}`));
          }

          if (phase === "auth") {
            if (buffer.length < 2) return;
            const authVer = buffer[0];
            const status = buffer[1];
            buffer = buffer.subarray(2);
            if (authVer !== 0x01 || status !== 0x00) {
              return fail(new Error(`SOCKS5 authentication failed with status ${status}`));
            }
            sendConnectRequest();
            continue;
          }

          if (phase === "reply") {
            const len = socks5ReplyLength(buffer);
            if (len === "short") return;
            if (len === "invalid") {
              return fail(new Error("SOCKS5 proxy returned an invalid connect reply"));
            }
            const rep = buffer[1]!;
            const rest = buffer.subarray(len);
            if (rep !== 0x00) {
              return fail(new Error(`SOCKS5 CONNECT rejected with code ${rep}`));
            }
            settled = true;
            clearTimeout(timer);
            socket.on("error", () => {});
            socket.removeListener("data", onData);
            socket.removeListener("error", fail);
            socket.removeListener("close", onEarlyClose);
            if (rest.length > 0) {
              socket.unshift(rest);
            }
            resolve(socket);
            return;
          }
        }
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    };

    const onEarlyClose = () => {
      fail(new Error("SOCKS5 proxy closed connection during handshake"));
    };

    socket.on("error", fail);
    socket.on("close", onEarlyClose);
    socket.on("data", onData);
    socket.once("connect", () => {
      tuneSocket(socket);
      const greeting = hasAuth
        ? Buffer.from([0x05, 0x02, 0x00, 0x02])
        : Buffer.from([0x05, 0x01, 0x00]);
      socket.write(greeting);
    });
  });
}

async function openUpstreamSocket(options: {
  readonly upstream: URL;
  readonly proxyUrl: URL | undefined;
  readonly timeoutMs: number;
  readonly rejectUnauthorized: boolean;
  readonly ca: ReadonlyArray<string> | undefined;
}): Promise<NodeNet.Socket | NodeTls.TLSSocket> {
  const targetHost = stripIpv6Brackets(options.upstream.hostname);
  const targetPort = Number(
    options.upstream.port || defaultPortForProtocol(options.upstream.protocol),
  );

  if (options.upstream.protocol === "http:") {
    return await new Promise<NodeNet.Socket>((resolve, reject) => {
      const socket = NodeNet.connect({ host: targetHost, port: targetPort });
      const timer = setTimeout(() => {
        socket.destroy(new Error(`TCP connect to ${targetHost}:${targetPort} timed out`));
        reject(new Error(`TCP connect to ${targetHost}:${targetPort} timed out`));
      }, options.timeoutMs);
      timer.unref?.();
      socket.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      socket.once("connect", () => {
        clearTimeout(timer);
        tuneSocket(socket);
        resolve(socket);
      });
    });
  }

  let tunnelSocket: NodeNet.Socket | undefined;
  if (options.proxyUrl) {
    if (options.proxyUrl.protocol === "http:" || options.proxyUrl.protocol === "https:") {
      tunnelSocket = await openHttpConnectTunnel({
        proxyUrl: options.proxyUrl,
        targetHost,
        targetPort,
        timeoutMs: options.timeoutMs,
        rejectUnauthorized: options.rejectUnauthorized,
        ca: options.ca,
      });
    } else {
      tunnelSocket = await openSocks5Tunnel({
        proxyUrl: options.proxyUrl,
        targetHost,
        targetPort,
        timeoutMs: options.timeoutMs,
      });
    }
  }

  return await connectTlsOverSocket({
    ...(tunnelSocket ? { socket: tunnelSocket } : {}),
    targetHost,
    targetPort,
    rejectUnauthorized: options.rejectUnauthorized,
    ca: options.ca,
    alpnProtocols: ["h2"],
    timeoutMs: options.timeoutMs,
  });
}

function parseConnectionHeaderTokens(
  headers: NodeHttp.IncomingHttpHeaders | NodeHttp2.IncomingHttpHeaders,
): Set<string> {
  const extra = new Set<string>();
  const raw = headers.connection;
  const values = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const item of values) {
    for (const token of item.split(",")) {
      const normalized = token.trim().toLowerCase();
      if (normalized) extra.add(normalized);
    }
  }
  return extra;
}

function buildH2RequestHeaders(
  req: NodeHttp.IncomingMessage,
  upstream: URL,
): NodeHttp2.OutgoingHttpHeaders {
  const basePath = upstream.pathname === "/" ? "" : upstream.pathname.replace(/\/+$/, "");
  const rawUrl = req.url && req.url.length > 0 ? req.url : "/";
  const reqPath = rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`;
  const headers: NodeHttp2.OutgoingHttpHeaders = {
    ":method": req.method ?? "GET",
    ":path": `${basePath}${reqPath}`,
    ":scheme": upstream.protocol === "http:" ? "http" : "https",
    ":authority": upstream.host,
  };
  const connectionTokens = parseConnectionHeaderTokens(req.headers);
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (lower.startsWith(":") || HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) {
      continue;
    }
    headers[lower] = value;
  }
  return headers;
}

function buildH1ResponseHeaders(
  headers: NodeHttp2.IncomingHttpHeaders,
): NodeHttp.OutgoingHttpHeaders {
  const out: NodeHttp.OutgoingHttpHeaders = {};
  const connectionTokens = parseConnectionHeaderTokens(headers);
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (lower.startsWith(":") || HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) {
      continue;
    }
    out[lower] = value;
  }
  return out;
}

function requestHasNoBody(req: NodeHttp.IncomingMessage): boolean {
  const method = (req.method ?? "GET").toUpperCase();
  if (!METHODS_WITHOUT_BODY.has(method)) return false;
  return (
    req.headers["content-length"] === undefined && req.headers["transfer-encoding"] === undefined
  );
}

export async function startAntigravityCloudCodeProxy(
  options: AntigravityCloudCodeProxyOptions = {},
): Promise<AntigravityCloudCodeProxyHandle> {
  const env = options.env ?? process.env;
  const upstream = new URL(options.upstreamUrl ?? ANTIGRAVITY_DEFAULT_CLOUD_CODE_ENDPOINT);
  let cachedSystemProxyUrl: URL | undefined;
  let systemProxyCachedAt = 0;
  const resolveCurrentProxyUrl = async (): Promise<URL | undefined> => {
    if (isBypassedByNoProxy(upstream, env)) {
      return undefined;
    }
    const envProxy = resolveProxyForUpstream(upstream, env);
    if (envProxy) {
      return envProxy;
    }
    if (isLoopbackHost(upstream.hostname)) {
      return undefined;
    }
    const now = Date.now();
    if (systemProxyCachedAt > 0 && now - systemProxyCachedAt < SYSTEM_PROXY_CACHE_TTL_MS) {
      return cachedSystemProxyUrl;
    }
    const resolved = await resolveProxyForUpstreamWithSystemFallback(upstream, env, {
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.systemProxyLookup ? { systemProxyLookup: options.systemProxyLookup } : {}),
    });
    cachedSystemProxyUrl = resolved;
    systemProxyCachedAt = Date.now();
    return resolved;
  };
  const initialProxyUrl = await resolveCurrentProxyUrl();
  const ca = loadCustomCaBundle(env);
  const pingIntervalMs = parsePositiveIntOption(
    options.pingIntervalMs,
    env.T3CODE_ANTIGRAVITY_H2_PING_INTERVAL_MS,
    DEFAULT_PING_INTERVAL_MS,
  );
  const pingTimeoutMs = parsePositiveIntOption(
    options.pingTimeoutMs,
    env.T3CODE_ANTIGRAVITY_H2_PING_TIMEOUT_MS,
    DEFAULT_PING_TIMEOUT_MS,
  );
  const pingMaxFailures = parsePositiveIntOption(
    options.pingMaxFailures,
    env.T3CODE_ANTIGRAVITY_H2_PING_MAX_FAILURES,
    DEFAULT_PING_MAX_FAILURES,
  );
  const idleCloseMs = parsePositiveIntOption(options.idleCloseMs, undefined, DEFAULT_IDLE_CLOSE_MS);
  const connectTimeoutMs = parsePositiveIntOption(
    options.connectTimeoutMs,
    undefined,
    DEFAULT_CONNECT_TIMEOUT_MS,
  );
  const rejectUnauthorized = options.tlsRejectUnauthorized ?? true;

  let closed = false;
  let activeSlot: ManagedH2Session | undefined;
  let connectingPromise: Promise<ManagedH2Session> | undefined;
  const liveSessions = new Set<ManagedH2Session>();

  const clearTimers = (managed: ManagedH2Session) => {
    if (managed.keepaliveTimer) {
      clearInterval(managed.keepaliveTimer);
      managed.keepaliveTimer = undefined;
    }
    if (managed.pingTimeoutTimer) {
      clearTimeout(managed.pingTimeoutTimer);
      managed.pingTimeoutTimer = undefined;
    }
    managed.pingInFlight = false;
  };

  const retireFromSlot = (managed: ManagedH2Session) => {
    managed.retired = true;
    if (activeSlot === managed) {
      activeSlot = undefined;
    }
  };

  const destroyManagedSession = (managed: ManagedH2Session, error?: Error) => {
    retireFromSlot(managed);
    clearTimers(managed);
    if (!managed.session.destroyed) {
      managed.session.destroy(error);
    }
  };

  const closeIdleManagedSession = (managed: ManagedH2Session) => {
    retireFromSlot(managed);
    clearTimers(managed);
    if (!managed.session.closed && !managed.session.destroyed) {
      managed.session.close();
    }
  };

  const createManagedSession = async (): Promise<ManagedH2Session> => {
    if (closed) {
      throw new Error("Antigravity Cloud Code proxy is closed");
    }
    const currentProxyUrl = await resolveCurrentProxyUrl();
    const rawSocket = await openUpstreamSocket({
      upstream,
      proxyUrl: currentProxyUrl,
      timeoutMs: connectTimeoutMs,
      rejectUnauthorized,
      ca,
    });
    if (closed) {
      rawSocket.destroy();
      throw new Error("Antigravity Cloud Code proxy is closed");
    }

    const client = NodeHttp2.connect(upstream.origin, {
      createConnection: () => rawSocket,
    });
    client.setTimeout(0);

    const connectedAt = Date.now();
    const managed: ManagedH2Session = {
      session: client,
      activeStreams: 0,
      lastActivityAt: connectedAt,
      lastInboundAt: connectedAt,
      consecutivePingFailures: 0,
      pingAttemptSeq: 0,
      pingInFlight: false,
      retired: false,
      keepaliveTimer: undefined,
      pingTimeoutTimer: undefined,
    };
    liveSessions.add(managed);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        client.destroy(new Error("HTTP/2 session connect timed out"));
        reject(new Error("HTTP/2 session connect timed out"));
      }, connectTimeoutMs);
      timer.unref?.();

      const onConnect = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client.removeListener("error", onEarlyError);
        client.removeListener("close", onEarlyClose);
        resolve();
      };
      const onEarlyError = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client.removeListener("connect", onConnect);
        client.removeListener("close", onEarlyClose);
        reject(err);
      };
      const onEarlyClose = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client.removeListener("connect", onConnect);
        client.removeListener("error", onEarlyError);
        reject(new Error("HTTP/2 session closed before connect"));
      };

      client.once("connect", onConnect);
      client.once("error", onEarlyError);
      client.once("close", onEarlyClose);
    });

    client.on("goaway", () => {
      retireFromSlot(managed);
      options.onGoaway?.();
      if (managed.activeStreams === 0) {
        closeIdleManagedSession(managed);
      }
    });

    const cleanupSession = () => {
      retireFromSlot(managed);
      clearTimers(managed);
      liveSessions.delete(managed);
    };
    client.on("close", cleanupSession);
    client.on("error", () => {
      cleanupSession();
    });

    managed.keepaliveTimer = setInterval(() => {
      if (closed || managed.retired || client.closed || client.destroyed) {
        clearTimers(managed);
        return;
      }
      if (managed.activeStreams === 0 && Date.now() - managed.lastActivityAt >= idleCloseMs) {
        closeIdleManagedSession(managed);
        return;
      }
      if (managed.pingInFlight) {
        return;
      }

      const attemptSeq = ++managed.pingAttemptSeq;
      const pingStartedAt = Date.now();
      let pingSettled = false;
      managed.pingInFlight = true;
      const timeoutTimer = setTimeout(() => {
        if (pingSettled) return;
        pingSettled = true;
        if (managed.pingTimeoutTimer === timeoutTimer) {
          managed.pingTimeoutTimer = undefined;
        }
        if (managed.pingAttemptSeq === attemptSeq) {
          managed.pingInFlight = false;
        }
        if (closed || managed.retired || client.closed || client.destroyed) {
          return;
        }
        if (managed.lastInboundAt > pingStartedAt) {
          managed.consecutivePingFailures = 0;
          return;
        }
        managed.consecutivePingFailures += 1;
        const tripped = managed.consecutivePingFailures >= pingMaxFailures;
        const reason = tripped
          ? `HTTP/2 PING timeout after ${managed.consecutivePingFailures} consecutive failures (${pingTimeoutMs}ms)`
          : `HTTP/2 PING timeout (${managed.consecutivePingFailures}/${pingMaxFailures}, ${pingTimeoutMs}ms)`;
        options.onPingFailure?.({
          consecutiveFailures: managed.consecutivePingFailures,
          maxFailures: pingMaxFailures,
          reason,
          tripped,
        });
        if (tripped) {
          destroyManagedSession(managed, new Error(reason));
        }
      }, pingTimeoutMs);
      timeoutTimer.unref?.();
      managed.pingTimeoutTimer = timeoutTimer;

      let dispatched = false;
      try {
        dispatched = client.ping((err, durationMs) => {
          if (pingSettled) {
            if (!err && !closed && !managed.retired && !client.closed && !client.destroyed) {
              managed.consecutivePingFailures = 0;
              managed.lastInboundAt = Date.now();
              options.onPingAck?.(durationMs);
            }
            return;
          }
          pingSettled = true;
          clearTimeout(timeoutTimer);
          if (managed.pingTimeoutTimer === timeoutTimer) {
            managed.pingTimeoutTimer = undefined;
          }
          if (managed.pingAttemptSeq === attemptSeq) {
            managed.pingInFlight = false;
          }
          if (err) {
            if (!closed && !client.closed && !client.destroyed) {
              const reason = formatUpstreamErrorDetail(err) || "HTTP/2 PING failed";
              managed.consecutivePingFailures += 1;
              options.onPingFailure?.({
                consecutiveFailures: managed.consecutivePingFailures,
                maxFailures: pingMaxFailures,
                reason,
                tripped: true,
              });
              destroyManagedSession(managed, err);
            }
            return;
          }
          managed.consecutivePingFailures = 0;
          managed.lastInboundAt = Date.now();
          options.onPingAck?.(durationMs);
        });
      } catch (err) {
        dispatched = false;
        pingSettled = true;
        clearTimeout(timeoutTimer);
        if (managed.pingTimeoutTimer === timeoutTimer) {
          managed.pingTimeoutTimer = undefined;
        }
        if (managed.pingAttemptSeq === attemptSeq) {
          managed.pingInFlight = false;
        }
        if (!closed && !client.closed && !client.destroyed) {
          const reason = formatUpstreamErrorDetail(err) || "HTTP/2 PING failed";
          managed.consecutivePingFailures += 1;
          options.onPingFailure?.({
            consecutiveFailures: managed.consecutivePingFailures,
            maxFailures: pingMaxFailures,
            reason,
            tripped: true,
          });
          destroyManagedSession(
            managed,
            err instanceof Error ? err : new Error("HTTP/2 PING failed"),
          );
        }
        return;
      }
      if (!dispatched) {
        pingSettled = true;
        clearTimeout(timeoutTimer);
        if (managed.pingTimeoutTimer === timeoutTimer) {
          managed.pingTimeoutTimer = undefined;
        }
        if (managed.pingAttemptSeq === attemptSeq) {
          managed.pingInFlight = false;
        }
      }
    }, pingIntervalMs);
    managed.keepaliveTimer.unref?.();

    if (closed) {
      destroyManagedSession(managed);
      throw new Error("Antigravity Cloud Code proxy is closed");
    }

    activeSlot = managed;
    return managed;
  };

  const getManagedSession = async (): Promise<ManagedH2Session> => {
    if (
      activeSlot &&
      !activeSlot.retired &&
      !activeSlot.session.closed &&
      !activeSlot.session.destroyed
    ) {
      return activeSlot;
    }
    activeSlot = undefined;
    if (!connectingPromise) {
      connectingPromise = createManagedSession().finally(() => {
        connectingPromise = undefined;
      });
    }
    return await connectingPromise;
  };

  const openStreamWithSingleReconnect = async (
    headers: NodeHttp2.OutgoingHttpHeaders,
    endStream: boolean,
  ): Promise<{
    readonly managed: ManagedH2Session;
    readonly h2Req: NodeHttp2.ClientHttp2Stream;
  }> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const managed = await getManagedSession();
      try {
        const h2Req = managed.session.request(headers, endStream ? { endStream: true } : undefined);
        return { managed, h2Req };
      } catch (err) {
        retireFromSlot(managed);
        if (attempt === 1 || closed) {
          throw err;
        }
      }
    }
    throw new Error("Failed to open HTTP/2 stream");
  };

  const server = NodeHttp.createServer(async (req, res) => {
    req.socket?.setNoDelay(true);
    if (closed) {
      res.writeHead(503);
      res.end("Proxy closing");
      return;
    }

    const h2Headers = buildH2RequestHeaders(req, upstream);
    const noBody = requestHasNoBody(req);

    let managed: ManagedH2Session;
    let h2Req: NodeHttp2.ClientHttp2Stream;
    try {
      const opened = await openStreamWithSingleReconnect(h2Headers, noBody);
      managed = opened.managed;
      h2Req = opened.h2Req;
    } catch (err) {
      const detail = formatUpstreamErrorDetail(err);
      options.onUpstreamError?.({
        stage: "connect",
        detail: detail || "unknown error",
        headersSent: res.headersSent,
      });
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(502);
        res.end(
          detail
            ? `Upstream HTTP/2 connection failed: ${detail}`
            : "Upstream HTTP/2 connection failed",
        );
      } else if (!res.destroyed) {
        res.destroy();
      }
      return;
    }
    if (res.destroyed || res.writableEnded) {
      if (!h2Req.closed && !h2Req.destroyed) {
        h2Req.close(NodeHttp2.constants.NGHTTP2_CANCEL);
      }
      return;
    }

    let streamTracked = true;
    managed.activeStreams += 1;
    managed.lastActivityAt = Date.now();
    const releaseStream = () => {
      if (!streamTracked) return;
      streamTracked = false;
      managed.activeStreams = Math.max(0, managed.activeStreams - 1);
      managed.lastActivityAt = Date.now();
      if (managed.retired && managed.activeStreams === 0) {
        closeIdleManagedSession(managed);
      }
    };

    const onResponseClosedEarly = () => {
      if (!res.writableEnded && !h2Req.closed && !h2Req.destroyed) {
        h2Req.close(NodeHttp2.constants.NGHTTP2_CANCEL);
      }
    };
    res.once("close", onResponseClosedEarly);

    if (!noBody) {
      req.on("error", (err) => {
        if (!h2Req.destroyed && !h2Req.closed) {
          h2Req.destroy(err);
        }
      });
      req.pipe(h2Req);
    }

    h2Req.once("response", (responseHeaders) => {
      const now = Date.now();
      managed.lastActivityAt = now;
      managed.lastInboundAt = now;
      if (res.destroyed || res.writableEnded) {
        return;
      }
      const status = Number(responseHeaders[":status"] ?? 502);
      const outHeaders = buildH1ResponseHeaders(responseHeaders);
      res.writeHead(status, outHeaders);
      res.flushHeaders();
    });

    const resumeStream = () => {
      if (!h2Req.destroyed && !h2Req.closed) {
        h2Req.resume();
      }
    };
    res.on("drain", resumeStream);

    h2Req.on("data", (chunk: Buffer) => {
      const now = Date.now();
      managed.lastActivityAt = now;
      managed.lastInboundAt = now;
      if (res.destroyed || res.writableEnded) {
        return;
      }
      if (!res.write(chunk)) {
        h2Req.pause();
      }
    });

    h2Req.once("end", () => {
      const now = Date.now();
      managed.lastActivityAt = now;
      managed.lastInboundAt = now;
      res.removeListener("drain", resumeStream);
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    });

    h2Req.once("error", (err) => {
      res.removeListener("drain", resumeStream);
      releaseStream();
      const detail = formatUpstreamErrorDetail(err);
      options.onUpstreamError?.({
        stage: "stream",
        detail: detail || "unknown error",
        headersSent: res.headersSent,
      });
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        res.writeHead(502);
        res.end(
          detail ? `Upstream HTTP/2 stream failed: ${detail}` : "Upstream HTTP/2 stream failed",
        );
      } else if (!res.writableEnded && !res.destroyed) {
        res.destroy();
      }
    });

    h2Req.once("close", () => {
      res.removeListener("drain", resumeStream);
      res.removeListener("close", onResponseClosedEarly);
      releaseStream();
    });
  });

  server.requestTimeout = 0;
  server.timeout = 0;
  server.keepAliveTimeout = SERVER_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = SERVER_KEEP_ALIVE_TIMEOUT_MS;

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Antigravity Cloud Code proxy failed to bind a loopback TCP port");
  }
  const endpoint = `http://127.0.0.1:${address.port}`;

  let closePromise: Promise<void> | undefined;
  const close = async (): Promise<void> => {
    if (closePromise) return await closePromise;
    closed = true;
    closePromise = (async () => {
      for (const managed of liveSessions) {
        destroyManagedSession(managed);
      }
      liveSessions.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    })();
    return await closePromise;
  };

  return {
    endpoint,
    upstream: upstream.origin,
    proxyUrl: formatProxyLabel(initialProxyUrl),
    close,
  };
}

export const acquireAntigravityCloudCodeProxy = (
  options: AntigravityCloudCodeProxyOptions = {},
): Effect.Effect<AntigravityCloudCodeProxyHandle, Error, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () => startAntigravityCloudCodeProxy(options),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
    (handle) => Effect.promise(() => handle.close()).pipe(Effect.ignore),
  );
