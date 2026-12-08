import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const base = process.env.T3CODE_HOME || NodePath.join(NodeOS.homedir(), ".t3");
const cli = NodePath.join(base, "bin", "t3");
const requests = JSON.parse(await NodeFSP.readFile(process.argv[2], "utf8"));
if (!Array.isArray(requests) || requests.some((request) => !request.nativeSessionIds?.length)) {
  throw new Error("Only explicit native IDs may be imported.");
}
const runtime = JSON.parse(
  await NodeFSP.readFile(NodePath.join(base, "userdata/server-runtime.json"), "utf8"),
);
const url = new URL(runtime.origin);
if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
  throw new Error("Incremental sync requires the local T3 server.");
}
const { stdout } = await exec(
  cli,
  [
    "auth",
    "session",
    "issue",
    "--base-dir",
    base,
    "--scope",
    "orchestration:operate",
    "--ttl",
    "3m",
    "--label",
    "Local incremental conversation sync",
    "--json",
  ],
  { timeout: 6000 },
);
const { sessionId, token } = JSON.parse(stdout);
let socket;
try {
  const response = await fetch(new URL("/api/auth/websocket-ticket", url), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "x-t3-orchestration-protocol": "2" },
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`T3 websocket ticket returned ${response.status}`);
  const { ticket } = await response.json();
  const endpoint = new URL("/ws", url);
  endpoint.protocol = "ws:";
  endpoint.searchParams.set("orchestrationProtocol", "2");
  endpoint.searchParams.set("wsTicket", ticket);
  socket = new WebSocket(endpoint);

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("T3 socket timeout")), 6000);
    socket.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
    socket.onerror = () => {
      clearTimeout(timer);
      reject(new Error("T3 socket failed"));
    };
  });

  const results = [];
  for (const [index, payload] of requests.entries()) {
    const id = String(index + 1);
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("T3 selected import timeout")), 45000);
      socket.onmessage = ({ data }) => {
        const message = JSON.parse(data);
        if (message._tag === "Ping") {
          socket.send(JSON.stringify({ _tag: "Pong" }));
          return;
        }
        if (message._tag === "Exit" && message.requestId === id) {
          clearTimeout(timer);
          resolve(message.exit);
        }
      };
      // 旧服务器无法识别新方法，不能回退到会导入整个项目的旧接口。
      socket.send(
        JSON.stringify({
          _tag: "Request",
          id,
          tag: "agentSessions.importSelected",
          payload,
          headers: [],
        }),
      );
    });
    if (result._tag !== "Success") throw new Error("T3 selected import is unavailable or failed.");
    results.push(result.value);
  }
  console.log(JSON.stringify(results));
} finally {
  socket?.close();
  await exec(cli, ["auth", "session", "revoke", sessionId, "--base-dir", base], {
    timeout: 6000,
  }).catch(() => {});
}
