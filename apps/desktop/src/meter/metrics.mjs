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
function finiteNonNegative(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function cacheReadRatioPct(cacheRead, totalInput) {
  if (!Number.isFinite(cacheRead) || !Number.isFinite(totalInput) || totalInput <= 0) return null;
  return Number((Math.max(0, Math.min(1, cacheRead / totalInput)) * 100).toFixed(1));
}

function agMetrics(native) {
  if (!/^[\da-f-]{36}$/i.test(native)) return {};
  const profiles = user + "/providers/antigravity";
  const paths = NodeFS.readdirSync(profiles)
    .map((p) => profiles + "/" + p + "/antigravity-acp/conversations/" + native + ".db")
    .filter(NodeFS.existsSync);
  if (paths.length !== 1) return {};
  const db = openDB(paths[0]);
  try {
    const rows = db.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx DESC").iterate();
    let latestSpeed = null;
    let latestUsage = null;
    let requestCount = 0;
    let evaluatedRequests = 0;
    let cacheHitRequests = 0;
    let sessionUncachedInput = 0;
    let sessionCacheRead = 0;
    let sessionTotalInput = 0;
    let sessionOutputTokens = 0;
    let sessionThinkingTokens = 0;
    let hasThinkingField = false;

    for (const row of rows) {
      let chat;
      try {
        chat = fields(row.data).get(1);
      } catch {
        continue;
      }
      if (!chat) continue;
      let cm, usageBlob;
      try {
        cm = fields(chat);
        usageBlob = cm.get(4);
      } catch {
        continue;
      }
      if (!usageBlob) continue;
      let usage;
      try {
        usage = fields(usageBlob);
      } catch {
        continue;
      }

      const rawInput = finiteNonNegative(usage.get(2));
      const rawOutput = finiteNonNegative(usage.get(3));
      const rawCacheRead = finiteNonNegative(usage.get(5));
      const rawResponseOutput = finiteNonNegative(usage.get(9));
      const rawThinkingOutput = finiteNonNegative(usage.get(10));
      const hasInputOrCache = rawInput !== null || rawCacheRead !== null;
      const uncachedInput = hasInputOrCache ? (rawInput ?? 0) : null;
      const cacheRead = hasInputOrCache ? (rawCacheRead ?? 0) : null;
      const totalInput = hasInputOrCache ? uncachedInput + cacheRead : null;

      requestCount++;
      if (rawOutput !== null) sessionOutputTokens += rawOutput;
      if (rawThinkingOutput !== null) {
        sessionThinkingTokens += rawThinkingOutput;
        hasThinkingField = true;
      }
      if (hasInputOrCache && totalInput > 0) {
        evaluatedRequests++;
        sessionUncachedInput += uncachedInput;
        sessionCacheRead += cacheRead;
        sessionTotalInput += totalInput;
        if (cacheRead > 0) cacheHitRequests++;
      }

      if (!latestUsage && (hasInputOrCache || rawOutput !== null)) {
        const outputTokens =
          rawOutput ??
          (rawResponseOutput !== null || rawThinkingOutput !== null
            ? (rawResponseOutput ?? 0) + (rawThinkingOutput ?? 0)
            : null);
        const responseOutputTokens =
          rawResponseOutput ??
          (outputTokens !== null && rawThinkingOutput !== null
            ? Math.max(0, outputTokens - rawThinkingOutput)
            : null);
        latestUsage = {
          inputTokens: uncachedInput,
          cacheReadTokens: cacheRead,
          totalInputTokens: totalInput,
          cacheReadPct: cacheReadRatioPct(cacheRead, totalInput),
          outputTokens,
          responseOutputTokens,
          thinkingOutputTokens: rawThinkingOutput,
        };
      }

      if (!latestSpeed) {
        const first = duration(cm.get(11)),
          streaming = duration(cm.get(12));
        if (first != null || streaming) {
          latestSpeed = {
            first,
            rate:
              rawOutput > 0 && streaming >= 0.05 && (streaming >= 0.45 || rawOutput >= 12)
                ? rawOutput / streaming
                : null,
            outputTokens: rawOutput,
            seconds: streaming,
          };
        }
      }
    }

    return {
      ...latestSpeed,
      ...latestUsage,
      requestCount: requestCount > 0 ? requestCount : null,
      session:
        requestCount > 0
          ? {
              requestCount,
              evaluatedRequests,
              cacheHitRequests,
              uncachedInputTokens: evaluatedRequests > 0 ? sessionUncachedInput : null,
              cacheReadTokens: evaluatedRequests > 0 ? sessionCacheRead : null,
              totalInputTokens: evaluatedRequests > 0 ? sessionTotalInput : null,
              cacheReadPct: cacheReadRatioPct(sessionCacheRead, sessionTotalInput),
              outputTokens: sessionOutputTokens,
              thinkingOutputTokens: hasThinkingField ? sessionThinkingTokens : null,
              totalTokens: sessionTotalInput + sessionOutputTokens,
            }
          : null,
    };
  } finally {
    db.close();
  }
}

async function codexMetrics(native, turn) {
  if (!native) return {};
  const key = turn ? native + ":" + turn : null;
  if (key && key === cachedKey) return cachedSpeed;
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
    completeCounts = true,
    totalCalls = 0,
    evaluatedCalls = 0,
    hitCalls = 0,
    lastUsage = null,
    totalUsage = null;
  const stream = NodeFS.createReadStream(path, { encoding: "utf8" }),
    lines = NodeReadline.createInterface({ input: stream, crlfDelay: Infinity });
  const buildCodexUsage = () => {
    let latestExtra = {};
    if (lastUsage) {
      const rawIn = finiteNonNegative(lastUsage.input_tokens);
      const rawCached = finiteNonNegative(lastUsage.cached_input_tokens);
      const hasIn = rawIn !== null || rawCached !== null;
      const totalInputTokens = hasIn ? Math.max(rawIn ?? 0, rawCached ?? 0) : null;
      const cacheReadTokens = hasIn ? (rawCached ?? 0) : null;
      const inputTokens = hasIn ? Math.max(0, totalInputTokens - cacheReadTokens) : null;
      const lastOut = finiteNonNegative(lastUsage.output_tokens);
      const lastReason = finiteNonNegative(lastUsage.reasoning_output_tokens);
      latestExtra = {
        inputTokens,
        cacheReadTokens,
        totalInputTokens,
        cacheReadPct: cacheReadRatioPct(cacheReadTokens, totalInputTokens),
        thinkingOutputTokens: lastReason,
        responseOutputTokens:
          lastOut !== null && lastReason !== null ? Math.max(0, lastOut - lastReason) : null,
      };
    }

    let session = null;
    if (totalUsage) {
      const rawIn = finiteNonNegative(totalUsage.input_tokens);
      const rawCached = finiteNonNegative(totalUsage.cached_input_tokens);
      const hasIn = rawIn !== null || rawCached !== null;
      const totalInputTokens = hasIn ? Math.max(rawIn ?? 0, rawCached ?? 0) : null;
      const cacheReadTokens = hasIn ? (rawCached ?? 0) : null;
      const uncachedInputTokens = hasIn ? Math.max(0, totalInputTokens - cacheReadTokens) : null;
      const outTok = finiteNonNegative(totalUsage.output_tokens) ?? 0;
      const reasonTok = finiteNonNegative(totalUsage.reasoning_output_tokens);
      session = {
        requestCount: totalCalls,
        evaluatedRequests: evaluatedCalls,
        cacheHitRequests: hitCalls,
        uncachedInputTokens,
        cacheReadTokens,
        totalInputTokens,
        cacheReadPct: cacheReadRatioPct(cacheReadTokens, totalInputTokens),
        outputTokens: outTok,
        thinkingOutputTokens: reasonTok,
        totalTokens: (totalInputTokens ?? 0) + outTok,
      };
    }
    return {
      ...latestExtra,
      requestCount: totalCalls > 0 ? totalCalls : null,
      session,
    };
  };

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
        if (p.info?.total_token_usage) totalUsage = p.info.total_token_usage;
        if (Number.isFinite(total)) {
          if (total !== previousTotal) {
            requests++;
            totalCalls++;
            const lu = p.info?.last_token_usage;
            if (lu) {
              lastUsage = lu;
              const inp = finiteNonNegative(lu.input_tokens);
              const cached = finiteNonNegative(lu.cached_input_tokens);
              if (inp !== null || cached !== null) {
                const totIn = Math.max(inp ?? 0, cached ?? 0);
                if (totIn > 0) {
                  evaluatedCalls++;
                  if ((cached ?? 0) > 0) hitCalls++;
                }
              }
            }
            const delta = lu?.output_tokens;
            if (Number.isFinite(delta)) callTokens += delta;
            else completeCounts = false;
          }
          previousTotal = total;
          if (baseline !== null) output = total - baseline;
        }
      }
      if (turn && p.type === "task_complete" && p.turn_id === turn) {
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
          outputTokens: tokens,
          seconds,
          ...buildCodexUsage(),
        };
        cachedKey = key;
        return cachedSpeed;
      }
    }
    return buildCodexUsage();
  } finally {
    lines.close();
    stream.destroy();
  }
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
    let detail = {};
    try {
      if (driver === "antigravity" && native) detail = agMetrics(native);
      if (driver === "codex" && native)
        detail = await codexMetrics(
          native,
          turnData.completedAt ? turnData.nativeTurnRef?.nativeId : null,
        );
    } catch {
      /* 源端暂未落盘时保留未上报状态。 */
    }
    const usage = data.contextUsage || turnData.tokenUsage;
    const model = shell.modelSelection?.model || "";
    const limits = await quota(thread.provider_instance_id || driver, model, driver);
    const contextUsed = finiteNonNegative(usage?.usedTokens) ?? detail.totalInputTokens ?? null;
    const contextLimit = finiteNonNegative(usage?.maxTokens);
    const contextRemaining =
      contextUsed !== null && contextLimit !== null && contextLimit > 0
        ? Math.max(0, contextLimit - contextUsed)
        : null;
    return {
      model,
      speed: detail.rate,
      first: detail.first,
      average: detail.average,
      outputTokens: detail.outputTokens,
      responseOutputTokens: detail.responseOutputTokens,
      thinkingOutputTokens: detail.thinkingOutputTokens,
      seconds: detail.seconds,
      inputTokens: detail.inputTokens,
      cacheReadTokens: detail.cacheReadTokens,
      totalInputTokens: detail.totalInputTokens,
      cacheReadPct: detail.cacheReadPct,
      requestCount: detail.requestCount,
      session: detail.session ?? null,
      contextUsed,
      contextLimit,
      contextRemaining,
      limits,
    };
  } finally {
    db.close();
  }
}
