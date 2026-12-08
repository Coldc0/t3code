import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import * as NodeOS from "node:os";
import * as NodeFS from "node:fs";
const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const base = process.env.T3CODE_HOME || NodeOS.homedir() + "/.t3";
let cache,
  fetched = 0;
// 通过 T3 自己的只读接口获取当前实例的额度，避免混用终端里的另一账号。
export async function quota(provider, model) {
  if (Date.now() - fetched > 60000) {
    fetched = Date.now();
    try {
      cache = await snapshot();
    } catch {
      cache = null;
    }
  }
  const usage = cache?.find((p) => p.instanceId === provider)?.usageLimits;
  if (!usage || usage.unavailable || usage.needsUsageAccess) return "额度 未上报";
  const group = /^gemini/i.test(model) ? "gemini" : /claude|gpt/i.test(model) ? "3p" : null;
  const windows = usage.windows.filter(
    (w) =>
      (!w.modelIds?.length || w.modelIds.includes(model)) &&
      (provider !== "antigravity" || !/^(gemini|3p)-/.test(w.id) || w.id.startsWith(group + "-")),
  );
  const values = windows.map(
    (w) =>
      (w.kind === "weekly" ? "周" : w.windowDurationMins === 300 ? "5h" : w.label) +
      " " +
      Math.round(100 - w.usedPercent) +
      "%",
  );
  const at = new Date(usage.checkedAt);
  return values.length
    ? "剩余 " +
        values.join(" · ") +
        "（" +
        at.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }) +
        "）"
    : "额度 未上报";
}
async function snapshot() {
  const { origin } = JSON.parse(
    NodeFS.readFileSync(base + "/userdata/server-runtime.json", "utf8"),
  );
  if (new URL(origin).hostname !== "127.0.0.1" && new URL(origin).hostname !== "localhost")
    throw Error("local host required");
  const bundled = process.versions.electron && process.resourcesPath;
  const tool = bundled ? process.execPath : base + "/bin/t3";
  const prefix = bundled ? [process.resourcesPath + "/app.asar/apps/server/dist/bin.mjs"] : [];
  const options = { timeout: 5000, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } };

  const { stdout } = await exec(
    tool,
    [
      ...prefix,
      "auth",
      "session",
      "issue",
      "--base-dir",
      base,
      "--scope",
      "orchestration:read",
      "--ttl",
      "2m",
      "--label",
      "T3 Meter",
      "--json",
    ],
    options,
  );
  const { sessionId, token } = JSON.parse(stdout);
  let ws;
  try {
    const r = await fetch(origin + "/api/auth/websocket-ticket", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "x-t3-orchestration-protocol": "2" },
      signal: AbortSignal.timeout(4000),
    });
    if (!r.ok) throw Error("ticket");
    const { ticket } = await r.json();
    ws = new WebSocket(
      origin.replace("http:", "ws:") +
        "/ws?orchestrationProtocol=2&wsTicket=" +
        encodeURIComponent(ticket),
    );
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("quota timeout")), 7000);
      ws.onopen = () =>
        ws.send(
          JSON.stringify({
            _tag: "Request",
            id: "1",
            tag: "server.getConfig",
            payload: {},
            headers: [],
          }),
        );
      ws.onerror = () => {
        clearTimeout(timer);
        reject(Error("socket"));
      };
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data);
        if (m._tag !== "Exit") return;
        clearTimeout(timer);
        if (m.exit._tag === "Success")
          resolve(
            m.exit.value.providers.map((p) => ({
              instanceId: p.instanceId,
              usageLimits: p.usageLimits,
            })),
          );
        else reject(Error("config"));
      };
    });
  } finally {
    ws?.close();
    await exec(
      tool,
      [...prefix, "auth", "session", "revoke", sessionId, "--base-dir", base],
      options,
    ).catch(() => {});
  }
}
