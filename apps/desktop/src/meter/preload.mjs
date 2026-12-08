import { ipcRenderer } from "electron";

window.addEventListener(
  "DOMContentLoaded",
  () => {
    const style = document.createElement("style");
    style.textContent = `
    [data-chat-header]:has(.t3-native-meter)::after { display:none!important }
    .t3-native-meter { display:flex; align-items:center; gap:12px; margin-left:auto; margin-right:100px; flex:none; white-space:nowrap; color:var(--muted-foreground,#999); font:600 12px system-ui; font-variant-numeric:tabular-nums }
    .t3-native-meter span { display:inline-flex; gap:4px; align-items:center }
    .t3-native-meter i { width:13px;height:13px;border-radius:50%;background:conic-gradient(var(--color) var(--pct),#85858b55 0);mask:radial-gradient(circle,transparent 44%,black 48%) }
    .t3-native-meter sup { font-size:9px;align-self:flex-start }
    @media(max-width:760px){.t3-native-meter{display:none}}
  `;
    document.head.append(style);
    const bar = document.createElement("div");
    bar.className = "t3-native-meter";
    function cell(label, icon, color, ring = false) {
      const cell = document.createElement("span"),
        mark = document.createElement(ring ? "i" : "b"),
        value = document.createTextNode("");
      cell.title = label;
      mark.textContent = icon;
      mark.style.color = color;
      mark.style.setProperty("--color", color);
      cell.append(mark, value);
      bar.append(cell);
      return { cell, mark, value };
    }
    const quota = cell("剩余额度", "", "#28c466", true),
      period = document.createElement("sup");
    quota.cell.append(period);
    const context = cell("上下文使用量", "", "#a5a6ad", true),
      speed = cell("生成速度", "⚡", "#eab446"),
      first = cell("首 token 耗时", "◷", "#a485e3");
    function paint(data) {
      const match = /^剩余 (.+?) (\d+)%/.exec(data?.limits ?? "");
      for (const [entry, pct] of [
        [quota, match ? Number(match[2]) : null],
        [context, data?.context],
      ]) {
        entry.value.data = Number.isFinite(pct) ? pct + "%" : "--%";
        entry.mark.style.setProperty("--pct", Math.max(0, Math.min(100, pct || 0)) + "%");
      }
      quota.cell.title = data?.limits || "剩余额度未上报";
      period.textContent = match?.[1] || "";
      context.cell.title = "上下文 " + (data?.tokens || "未上报");
      speed.value.data =
        (Number.isFinite(data?.speed) ? data.speed.toFixed(1) : "--") +
        " tok/s" +
        (data?.average ? " 均" : "");
      speed.cell.title = data?.average ? "整轮平均速度（含工具耗时）" : "模型生成速度";
      first.value.data = (Number.isFinite(data?.first) ? data.first.toFixed(2) : "--") + " s";
    }
    let key = "",
      busy = false,
      next = 0;
    // 标题栏随主窗口合成。定时器只刷新数字，拖动过程中无需重新定位。
    async function refresh() {
      const header = document.querySelector("[data-chat-header]");
      const path = location.hash.startsWith("#/") ? location.hash.slice(1) : location.pathname;
      if (key !== path) {
        key = path;
        next = 0;
        paint(null);
      }
      if (!header) {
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
        if (key === path) {
          paint(data);
          next = Date.now() + 3000;
        }
      } catch {
        if (key === path) {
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
