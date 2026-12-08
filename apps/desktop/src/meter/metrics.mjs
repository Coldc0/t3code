import * as NodeSqlite from "node:sqlite";
import * as NodeOS from "node:os";
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";
import { quota } from "./quota.mjs";
const home = NodeOS.homedir(),
  user = (process.env.T3CODE_HOME || home + "/.t3") + "/userdata";
const openDB = (path) => new NodeSqlite.DatabaseSync(path, { readOnly: true, timeout: 800 });
let cachedKey, cachedSpeed;
// 只解码生成元数据中的数值字段；提示词、回复正文和账号凭证均不参与测速。
function fields(buf) {
  const result = new Map();
  let i = 0;
  function integer() {
    let value = 0;
    for (let n = 0; n < 10 && i < buf.length; n++) {
      const b = buf[i++];
      value += (b & 127) * 2 ** (7 * n);
      if (b < 128) return value;
    }
    throw Error("invalid protobuf");
  }
  while (i < buf.length) {
    const key = integer(),
      tag = Math.floor(key / 8),
      wire = key % 8;
    if (wire === 0) {
      result.set(tag, integer());
      continue;
    }
    const size = wire === 2 ? integer() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
    if (size < 0 || i + size > buf.length) throw Error("invalid field");
    result.set(tag, buf.subarray(i, i + size));
    i += size;
  }
  return result;
}
function duration(blob) {
  if (!blob) return null;
  const v = fields(blob);
  return (v.get(1) || 0) + (v.get(2) || 0) / 1e9;
}
function agSpeed(native) {
  if (!/^[\da-f-]{36}$/i.test(native)) return {};
  const profiles = user + "/providers/antigravity";
  const paths = NodeFS.readdirSync(profiles)
    .map((p) => profiles + "/" + p + "/antigravity-acp/conversations/" + native + ".db")
    .filter(NodeFS.existsSync);
  if (paths.length !== 1) return {};
  const db = openDB(paths[0]);
  try {
    const rows = db
      .prepare("SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT 3")
      .iterate();
    for (const row of rows) {
      const chat = fields(row.data).get(1);
      if (!chat) continue;
      const cm = fields(chat);
      const usage = cm.get(4);
      if (!usage) continue;
      const output = fields(usage).get(3),
        first = duration(cm.get(11)),
        streaming = duration(cm.get(12));
      if (first == null && !streaming) continue;
      return {
        first,
        rate:
          output > 0 && streaming >= 0.05 && (streaming >= 0.45 || output >= 12)
            ? output / streaming
            : null,
      };
    }
    return {};
  } finally {
    db.close();
  }
}
async function codexSpeed(native, turn) {
  if (!native || !turn) return {};
  const key = native + ":" + turn;
  if (key === cachedKey) return cachedSpeed;
  const db = openDB(home + "/.codex/state_5.sqlite");
  let path;
  try {
    path = db.prepare("SELECT rollout_path FROM threads WHERE id=?").get(native)?.rollout_path;
  } finally {
    db.close();
  }
  if (!path || !NodeFS.existsSync(path)) return {};
  let current = null,
    previousTotal = null,
    baseline = null,
    output = null,
    callTokens = 0,
    requests = 0,
    completeCounts = true;
  const stream = NodeFS.createReadStream(path, { encoding: "utf8" }),
    lines = NodeReadline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.includes('"event_msg"')) continue;
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (e.type !== "event_msg") continue;
      const p = e.payload;
      if (p.type === "task_started") {
        current = p.turn_id;
        baseline = previousTotal;
        output = null;
        callTokens = 0;
        requests = 0;
        completeCounts = true;
      }
      if (p.type === "token_count") {
        const total = p.info?.total_token_usage?.output_tokens;
        if (Number.isFinite(total)) {
          if (total !== previousTotal) {
            requests++;
            const delta = p.info?.last_token_usage?.output_tokens;
            if (Number.isFinite(delta)) callTokens += delta;
            else completeCounts = false;
          }
          previousTotal = total;
          if (baseline !== null) output = total - baseline;
        }
      }
      if (p.type === "task_complete" && p.turn_id === turn) {
        const first = Number.isFinite(p.time_to_first_token_ms)
          ? p.time_to_first_token_ms / 1000
          : null;
        const seconds = Number.isFinite(p.duration_ms) ? p.duration_ms / 1000 : null;
        const tokens =
          current === turn ? (output ?? (requests && completeCounts ? callTokens : null)) : null;
        // Codex 的轮次耗时可能包含工具执行，只标为轮均速度。
        cachedSpeed = {
          first,
          rate: seconds > 0 && tokens > 0 ? tokens / seconds : null,
          average: true,
        };
        cachedKey = key;
        return cachedSpeed;
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return {};
}
export async function metrics(environment, id) {
  if (environment !== NodeFS.readFileSync(user + "/environment-id", "utf8").trim()) return null;
  const db = openDB(user + "/statev2.sqlite");
  try {
    const thread = db
      .prepare(
        "SELECT * FROM orchestration_v2_projection_threads WHERE thread_id=? AND deleted_at IS NULL",
      )
      .get(id);
    if (!thread) return null;
    const shell = JSON.parse(thread.payload_json);
    const binding =
      shell.activeProviderThreadId &&
      db
        .prepare(
          "SELECT payload_json FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id=?",
        )
        .get(shell.activeProviderThreadId);
    const data = binding ? JSON.parse(binding.payload_json) : {},
      driver = data.driver || thread.default_provider,
      native = data.nativeThreadRef?.nativeId;
    const turn =
      binding &&
      db
        .prepare(
          "SELECT payload_json FROM orchestration_v2_projection_provider_turns WHERE provider_thread_id=? ORDER BY ordinal DESC LIMIT 1",
        )
        .get(shell.activeProviderThreadId);
    const turnData = turn ? JSON.parse(turn.payload_json) : {};
    let speed = {};
    try {
      if (driver === "antigravity" && native) speed = agSpeed(native);
      if (driver === "codex" && turnData.completedAt)
        speed = await codexSpeed(native, turnData.nativeTurnRef?.nativeId);
    } catch {
      /* 源端暂未落盘时保留未上报状态。 */
    }
    const usage = data.contextUsage || turnData.tokenUsage;
    const fmt = (n) =>
      Intl.NumberFormat("zh-CN", { notation: "compact", maximumFractionDigits: 1 }).format(n);
    const limits = await quota(
      thread.provider_instance_id || driver,
      shell.modelSelection?.model || "",
    );
    return {
      speed: speed.rate,
      first: speed.first,
      average: speed.average,
      context:
        Number.isFinite(usage?.usedTokens) && usage.maxTokens > 0
          ? Math.round((100 * usage.usedTokens) / usage.maxTokens)
          : null,
      tokens: Number.isFinite(usage?.usedTokens)
        ? fmt(usage.usedTokens) + (usage.maxTokens > 0 ? " / " + fmt(usage.maxTokens) : "")
        : "未上报",
      limits,
    };
  } finally {
    db.close();
  }
}
