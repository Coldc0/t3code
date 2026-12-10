import { ipcRenderer } from "electron";

const tokens = new Intl.NumberFormat("zh-CN");
const time = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const dateTime = new Intl.DateTimeFormat("zh-CN", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const percent = (value) => (Number.isFinite(value) ? `${value}%` : "--%");
const percentDecimal = (value) => (Number.isFinite(value) ? `${Number(value).toFixed(1)}%` : "--");
const scale = (value) => `${Math.max(0, Math.min(100, value ?? 0))}%`;
function shortTokens(value) {
  if (!Number.isFinite(value)) return "--";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return tokens.format(value);
}

function period(window, short = false) {
  if (window?.durationMinutes === 300) return short ? "5h" : "5 小时";
  if (window?.kind === "weekly") return short ? "周" : "每周";
  if (window?.kind === "monthly") return short ? "月" : "每月";
  return window?.label ?? "";
}

function resetText(at) {
  if (!Number.isFinite(at)) return "重置时间未上报";
  const minutes = Math.ceil((at - Date.now()) / 60000);
  if (minutes <= 0) return `${dateTime.format(at)} 重置`;
  const hours = Math.floor(minutes / 60);
  const parts =
    hours >= 24
      ? [`${Math.floor(hours / 24)} 天`, hours % 24 && `${hours % 24} 小时`]
      : [hours && `${hours} 小时`, minutes % 60 && `${minutes % 60} 分钟`];
  return `${parts.filter(Boolean).join(" ")}后重置`;
}

window.addEventListener(
  "DOMContentLoaded",
  () => {
    const style = document.createElement("style");
    style.textContent = `
    [data-chat-header]:has(.t3-native-meter)::after { display:none!important }
    .t3-native-meter { anchor-name:--t3-meter; -webkit-app-region:no-drag; display:flex; align-items:center; gap:12px; margin-left:auto; margin-right:100px; padding:5px 7px; border:0; border-radius:6px; background:transparent; cursor:pointer; flex:none; white-space:nowrap; color:var(--muted-foreground,#999); font:600 12px system-ui; font-variant-numeric:tabular-nums }
    .t3-native-meter:hover, .t3-native-meter[aria-expanded=true] { background:var(--accent,#85858b22); color:var(--foreground,#eee) }
    .t3-native-meter:focus-visible { outline:2px solid var(--ring,#8c8c94); outline-offset:2px }
    .t3-native-meter .t3-meter-cell { display:inline-flex; gap:4px; align-items:center }
    .t3-native-meter i { width:13px;height:13px;border-radius:50%;background:conic-gradient(var(--color) var(--pct),#85858b55 0);mask:radial-gradient(circle,transparent 44%,black 48%) }
    .t3-native-meter sup { font-size:9px;align-self:flex-start }
    .t3-meter-chevron { width:6px; height:6px; margin:0 2px 3px 0; border:solid currentColor; border-width:0 1px 1px 0; transform:rotate(45deg); opacity:.7 }
    .t3-native-meter[aria-expanded=true] .t3-meter-chevron { transform:rotate(225deg); margin-bottom:0 }
    .t3-meter-compact { display:none }
    .t3-meter-detail { position:fixed; position-anchor:--t3-meter; inset:auto; top:anchor(bottom); right:anchor(right); -webkit-app-region:no-drag; box-sizing:border-box; width:min(380px, calc(100vw - 24px)); max-height:calc(100dvh - 64px); overflow:auto; margin:8px 0 0; padding:14px 16px; border:1px solid var(--border,#38383a); border-radius:12px; background:var(--popover,#202023); color:var(--popover-foreground,#efeff1); box-shadow:0 10px 30px #0004; font:12px/1.45 system-ui; font-variant-numeric:tabular-nums; user-select:text }
    .t3-meter-detail h2 { margin:0; font-size:14px; font-weight:650 }
    .t3-meter-detail h3 { margin:0 0 8px; font-size:12px; font-weight:650 }
    .t3-meter-detail [hidden] { display:none }
    .t3-meter-head { display:flex; justify-content:space-between; align-items:baseline; gap:8px }
    .t3-meter-badge { font-size:11px; color:var(--muted-foreground,#a1a1a8); white-space:nowrap }
    .t3-meter-model { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; margin-top:2px }
    .t3-meter-muted, .t3-meter-model { color:var(--muted-foreground,#a1a1a8) }
    .t3-meter-accent { color:#28c466; font-weight:650 }
    .t3-meter-detail dl { display:grid; grid-template-columns:1fr 1fr; gap:10px; margin:11px 0 0 }
    .t3-meter-detail dt { color:var(--muted-foreground,#a1a1a8) }
    .t3-meter-detail dd { margin:2px 0 0; font-size:16px; font-weight:640 }
    .t3-meter-detail section { margin-top:12px; padding-top:11px; border-top:1px solid var(--border,#38383a) }
    .t3-meter-detail .t3-meter-row { display:flex; justify-content:space-between; align-items:baseline; gap:8px }
    .t3-meter-detail .t3-meter-row + .t3-meter-row { margin-top:5px }
    .t3-meter-detail .t3-meter-row strong { white-space:nowrap; font-weight:650 }
    .t3-meter-kv { margin-top:8px; padding:8px 10px; border-radius:8px; background:color-mix(in srgb,currentColor 5%,transparent) }
    .t3-meter-kv-row { display:flex; justify-content:space-between; align-items:baseline; gap:8px }
    .t3-meter-kv-row + .t3-meter-kv-row { margin-top:4px }
    .t3-meter-kv-val { font-weight:600; text-align:right }
    .t3-meter-detail p { margin:4px 0 0 }
    .t3-meter-detail [data-meter-output]{ margin-top:6px }
    .t3-meter-detail [data-meter-quotas] > div + div { margin-top:9px }
    .t3-meter-fill { height:5px; overflow:hidden; margin-top:5px; border-radius:3px; background:color-mix(in srgb,currentColor 12%,transparent) }
    .t3-meter-fill::after { content:""; display:block; width:var(--pct,0%); height:100%; border-radius:inherit; background:var(--meter-fill,#8878d7) }
    .t3-meter-fill-cache { --meter-fill:#28ae62 }
    [data-meter-quotas] .t3-meter-fill { --meter-fill:#28ae62 }
    .t3-meter-detail footer { margin-top:10px; font-size:11px; text-align:right }
    @supports not (top:anchor(bottom)) {
      .t3-meter-detail { top:var(--workspace-topbar-height,44px); right:12px }
    }
    @media(max-width:760px) {
      .t3-native-meter { gap:6px }
      .t3-native-meter .t3-meter-cell { display:none }
      .t3-meter-compact { display:inline }
    }
  `;
    document.head.append(style);
    const bar = document.createElement("button");
    bar.className = "t3-native-meter";
    bar.type = "button";
    bar.setAttribute("aria-label", "用量详情");
    bar.setAttribute("aria-expanded", "false");
    const details = document.createElement("article");
    details.className = "t3-meter-detail";
    details.id = "t3-meter-details";
    details.setAttribute("popover", "auto");
    details.setAttribute("role", "dialog");
    details.setAttribute("aria-labelledby", "t3-meter-title");
    details.innerHTML = `
      <div class="t3-meter-head">
        <h2 id="t3-meter-title">用量详情</h2>
        <span class="t3-meter-badge" data-meter-calls hidden></span>
      </div>
      <div class="t3-meter-model" data-meter-model hidden></div>
      <section>
        <div class="t3-meter-row"><h3>上下文窗口</h3><strong data-meter-context-percent></strong></div>
        <div class="t3-meter-fill" data-meter-context-bar aria-hidden="true"></div>
        <div class="t3-meter-kv">
          <div class="t3-meter-kv-row"><span class="t3-meter-muted">当前占用 / 总容量</span><span class="t3-meter-kv-val" data-meter-context-tokens></span></div>
          <div class="t3-meter-kv-row" data-meter-context-remain-row hidden><span class="t3-meter-muted">剩余可用空间</span><span class="t3-meter-kv-val" data-meter-context-remain></span></div>
        </div>
      </section>
      <section data-meter-cache-section>
        <div class="t3-meter-row"><h3>缓存读取占比</h3><strong class="t3-meter-accent" data-meter-cache-pct></strong></div>
        <div class="t3-meter-fill t3-meter-fill-cache" data-meter-cache-bar aria-hidden="true"></div>
        <div class="t3-meter-kv">
          <div class="t3-meter-kv-row"><span class="t3-meter-muted">最近缓存读 / 新输入</span><span class="t3-meter-kv-val" data-meter-cache-split></span></div>
          <div class="t3-meter-kv-row" data-meter-session-cache-row hidden><span class="t3-meter-muted">会话累计缓存读</span><span class="t3-meter-kv-val" data-meter-session-cache></span></div>
          <div class="t3-meter-kv-row" data-meter-session-totals-row hidden><span class="t3-meter-muted">会话累计输入 / 输出</span><span class="t3-meter-kv-val" data-meter-session-totals></span></div>
        </div>
      </section>
      <section>
        <h3>生成性能</h3>
        <dl>
          <div><dt>首 token 耗时</dt><dd data-meter-first></dd></div>
          <div><dt data-meter-speed-label>生成速度</dt><dd data-meter-speed></dd></div>
        </dl>
        <p class="t3-meter-muted" data-meter-output hidden></p>
      </section>
      <section>
        <h3>剩余额度</h3>
        <div data-meter-quotas></div>
        <footer class="t3-meter-muted" data-meter-updated hidden></footer>
      </section>`;
    document.body.append(details);
    bar.popoverTargetElement = details;
    let latest = null;
    const field = (name) => details.querySelector(`[data-meter-${name}]`);
    const model = field("model"),
      callsBadge = field("calls"),
      detailFirst = field("first"),
      detailSpeed = field("speed"),
      detailSpeedLabel = field("speed-label"),
      output = field("output"),
      contextPercent = field("context-percent"),
      contextBar = field("context-bar"),
      contextTokens = field("context-tokens"),
      contextRemainRow = field("context-remain-row"),
      contextRemain = field("context-remain"),
      cachePct = field("cache-pct"),
      cacheBar = field("cache-bar"),
      cacheSplit = field("cache-split"),
      sessionCacheRow = field("session-cache-row"),
      sessionCache = field("session-cache"),
      sessionTotalsRow = field("session-totals-row"),
      sessionTotals = field("session-totals"),
      quotaRows = field("quotas"),
      updated = field("updated");

    function cell(label, icon, color, ring = false) {
      const cell = document.createElement("span"),
        mark = document.createElement(ring ? "i" : "b"),
        value = document.createTextNode("");
      cell.title = label;
      cell.className = "t3-meter-cell";
      mark.textContent = icon;
      mark.style.color = color;
      mark.style.setProperty("--color", color);
      cell.append(mark, value);
      bar.append(cell);
      return { cell, mark, value };
    }
    const quota = cell("剩余额度", "", "#28c466", true),
      quotaPeriod = document.createElement("sup");
    quota.cell.append(quotaPeriod);
    const context = cell("上下文使用量", "", "#a5a6ad", true),
      speed = cell("生成速度", "⚡", "#eab446"),
      first = cell("首 token 耗时", "◷", "#a485e3");
    const compact = document.createElement("span"),
      chevron = document.createElement("span");
    compact.className = "t3-meter-compact";
    compact.textContent = "用量";
    chevron.className = "t3-meter-chevron";
    chevron.setAttribute("aria-hidden", "true");
    bar.append(compact, chevron);

    function contextValue(data) {
      if (!Number.isFinite(data?.contextUsed)) return null;
      return Number.isFinite(data.contextLimit) && data.contextLimit > 0
        ? Math.round((data.contextUsed / data.contextLimit) * 100)
        : null;
    }

    function showQuota(window, label) {
      const item = document.createElement("div");
      const row = document.createElement("div");
      const name = document.createElement("span");
      const value = document.createElement("strong");
      const progress = document.createElement("div");
      const reset = document.createElement("p");
      name.textContent = label;
      value.textContent = percent(window.remainingPercent);
      row.className = "t3-meter-row";
      row.append(name, value);
      progress.className = "t3-meter-fill";
      progress.style.setProperty("--pct", scale(window.remainingPercent));
      progress.setAttribute("aria-hidden", "true");
      reset.className = "t3-meter-muted";
      const at = Date.parse(window.resetsAt);
      reset.textContent = resetText(at);
      if (Number.isFinite(at)) reset.title = dateTime.format(at);
      item.append(row, progress, reset);
      return item;
    }

    function paintDetails(data) {
      model.hidden = !data?.model;
      model.textContent = data?.model ?? "";
      model.title = model.textContent;
      const calls = data?.requestCount;
      callsBadge.hidden = !Number.isFinite(calls) || calls <= 0;
      callsBadge.textContent = callsBadge.hidden ? "" : `本会话 ${tokens.format(calls)} 次调用`;

      const contextPct = contextValue(data);
      const exactContextPct =
        Number.isFinite(data?.contextUsed) &&
        Number.isFinite(data?.contextLimit) &&
        data.contextLimit > 0
          ? Number(((data.contextUsed / data.contextLimit) * 100).toFixed(1))
          : null;
      contextPercent.textContent = exactContextPct === null ? "" : percentDecimal(exactContextPct);
      contextBar.hidden = contextPct === null;
      contextBar.style.setProperty("--pct", scale(exactContextPct ?? contextPct));
      contextTokens.textContent = Number.isFinite(data?.contextUsed)
        ? `${tokens.format(data.contextUsed)}${data.contextLimit > 0 ? ` / ${tokens.format(data.contextLimit)}` : ""} tokens`
        : "上下文未上报";
      const hasRemain = Number.isFinite(data?.contextRemaining);
      contextRemainRow.hidden = !hasRemain;
      contextRemain.textContent = hasRemain
        ? `${tokens.format(data.contextRemaining)} tokens (${shortTokens(data.contextRemaining)})`
        : "";

      const latestCachePct = Number.isFinite(data?.cacheReadPct) ? data.cacheReadPct : null;
      cachePct.textContent = latestCachePct === null ? "未上报" : percentDecimal(latestCachePct);
      cacheBar.hidden = latestCachePct === null;
      cacheBar.style.setProperty("--pct", scale(latestCachePct));
      if (Number.isFinite(data?.cacheReadTokens) || Number.isFinite(data?.inputTokens)) {
        const cacheVal = data?.cacheReadTokens ?? 0;
        const freshVal = data?.inputTokens ?? 0;
        cacheSplit.textContent = `${tokens.format(cacheVal)} / ${tokens.format(freshVal)}`;
        cacheSplit.title = `缓存读取 ${tokens.format(cacheVal)} · 未缓存新输入 ${tokens.format(freshVal)} · 总输入 ${tokens.format(cacheVal + freshVal)} tokens`;
      } else {
        cacheSplit.textContent = "未上报";
        cacheSplit.title = "";
      }

      const sess = data?.session;
      const hasSessCache = sess && Number.isFinite(sess.cacheReadPct);
      sessionCacheRow.hidden = !hasSessCache;
      if (hasSessCache) {
        const hitInfo =
          Number.isFinite(sess.cacheHitRequests) &&
          Number.isFinite(sess.evaluatedRequests) &&
          sess.evaluatedRequests > 0
            ? ` (命中 ${sess.cacheHitRequests}/${sess.evaluatedRequests})`
            : "";
        sessionCache.textContent = `${percentDecimal(sess.cacheReadPct)}${hitInfo}`;
        sessionCache.title = `累计缓存读取 ${tokens.format(sess.cacheReadTokens ?? 0)} / 累计总输入 ${tokens.format(sess.totalInputTokens ?? 0)} tokens`;
      }

      const hasSessTotals =
        sess && (Number.isFinite(sess.totalInputTokens) || Number.isFinite(sess.outputTokens));
      sessionTotalsRow.hidden = !hasSessTotals;
      if (hasSessTotals) {
        const inPart = Number.isFinite(sess.totalInputTokens)
          ? shortTokens(sess.totalInputTokens)
          : "--";
        const outPart = Number.isFinite(sess.outputTokens) ? shortTokens(sess.outputTokens) : "--";
        sessionTotals.textContent = `${inPart} / ${outPart}`;
        const thinkSuffix = Number.isFinite(sess.thinkingOutputTokens)
          ? ` (含思考 ${tokens.format(sess.thinkingOutputTokens)})`
          : "";
        sessionTotals.title = `累计总输入 ${tokens.format(sess.totalInputTokens ?? 0)}（缓存 ${tokens.format(sess.cacheReadTokens ?? 0)} + 新输入 ${tokens.format(sess.uncachedInputTokens ?? 0)}）· 累计输出 ${tokens.format(sess.outputTokens ?? 0)}${thinkSuffix}`;
      }

      detailFirst.textContent = Number.isFinite(data?.first)
        ? `${data.first.toFixed(2)} s`
        : "未上报";
      detailSpeed.textContent = Number.isFinite(data?.speed)
        ? `${data.speed.toFixed(1)} tok/s`
        : "未上报";
      detailSpeedLabel.textContent = data?.average ? "整轮平均速度" : "生成速度";
      detailSpeedLabel.title = data?.average ? "整轮耗时包含工具执行" : "";
      const parts = [];
      if (Number.isFinite(data?.outputTokens)) {
        const breakdown = [];
        if (Number.isFinite(data?.thinkingOutputTokens))
          breakdown.push(`思考 ${tokens.format(data.thinkingOutputTokens)}`);
        if (Number.isFinite(data?.responseOutputTokens))
          breakdown.push(`正文 ${tokens.format(data.responseOutputTokens)}`);
        parts.push(
          `输出 ${tokens.format(data.outputTokens)} tokens${breakdown.length ? ` (${breakdown.join(" · ")})` : ""}`,
        );
      }
      if (Number.isFinite(data?.seconds)) {
        parts.push(`${data.average ? "整轮" : "生成"} ${data.seconds.toFixed(2)} s`);
      }
      output.hidden = parts.length === 0;
      output.textContent = parts.join(" · ");

      const windows = data?.limits?.windows ?? [];
      const labels = windows.map((window) => period(window));
      quotaRows.className = windows.length ? "" : "t3-meter-muted";
      if (windows.length) {
        quotaRows.replaceChildren(
          ...windows.map((window, index) =>
            showQuota(
              window,
              labels.indexOf(labels[index]) === labels.lastIndexOf(labels[index])
                ? labels[index]
                : window.label,
            ),
          ),
        );
      } else {
        quotaRows.textContent = "额度未上报";
      }
      const checkedAt = Date.parse(data?.limits?.checkedAt);
      updated.hidden = !windows.length || !Number.isFinite(checkedAt);
      updated.textContent = updated.hidden ? "" : `额度更新于 ${time.format(checkedAt)}`;
    }

    details.addEventListener("toggle", (event) => {
      const open = event.newState === "open";
      bar.setAttribute("aria-expanded", String(open));
      if (open) paintDetails(latest);
    });

    function paint(data) {
      latest = data;
      const windows = data?.limits?.windows ?? [];
      for (const [entry, pct] of [
        [quota, windows[0]?.remainingPercent],
        [context, contextValue(data)],
      ]) {
        entry.value.data = percent(pct);
        entry.mark.style.setProperty("--pct", scale(pct));
      }
      quota.cell.title = windows.length
        ? windows
            .map((window) => `${period(window)} ${percent(window.remainingPercent)}`)
            .join(" · ")
        : "剩余额度未上报";
      quotaPeriod.textContent = period(windows[0], true);
      if (Number.isFinite(data?.contextUsed)) {
        const cap = data.contextLimit > 0 ? ` / ${tokens.format(data.contextLimit)}` : "";
        const cacheHint = Number.isFinite(data?.cacheReadPct)
          ? ` · 缓存读 ${percentDecimal(data.cacheReadPct)}`
          : "";
        context.cell.title = `上下文 ${tokens.format(data.contextUsed)}${cap} tokens${cacheHint}`;
      } else {
        context.cell.title = "上下文未上报";
      }
      speed.value.data =
        (Number.isFinite(data?.speed) ? data.speed.toFixed(1) : "--") +
        " tok/s" +
        (data?.average ? " 均" : "");
      speed.cell.title = data?.average ? "整轮平均速度（含工具耗时）" : "模型生成速度";
      first.value.data = (Number.isFinite(data?.first) ? data.first.toFixed(2) : "--") + " s";
      if (details.matches(":popover-open")) paintDetails(data);
    }
    let key = "",
      busy = false,
      next = 0;
    const currentPath = () =>
      location.hash.startsWith("#/") ? location.hash.slice(1) : location.pathname;
    function closeDetails() {
      if (details.matches(":popover-open")) details.hidePopover();
    }
    // 标题栏随主窗口合成。定时器只刷新数字，拖动过程中无需重新定位。
    async function refresh() {
      const header = document.querySelector("[data-chat-header]");
      const path = currentPath();
      if (key !== path) {
        key = path;
        next = 0;
        closeDetails();
        paint(null);
      }
      if (!header) {
        closeDetails();
        bar.remove();
        return;
      }
      if (bar.parentNode !== header) header.append(bar);
      if (document.hidden || busy || Date.now() < next) return;
      const parts = path.split(/[?#]/)[0].split("/").filter(Boolean);
      if (parts.length !== 2) return;
      busy = true;
      try {
        const data = await ipcRenderer.invoke("t3-meter:read", ...parts.map(decodeURIComponent));
        if (currentPath() === path) {
          paint(data);
          next = Date.now() + 3000;
        }
      } catch {
        if (currentPath() === path) {
          paint(null);
          next = Date.now() + 3000;
        }
      } finally {
        busy = false;
      }
    }
    paint(null);
    void refresh();
    window.setInterval(refresh, 350);
  },
  { once: true },
);
