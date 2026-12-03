/* 跑批进度 —— 合并进面板自带的「后台任务」浮层，每个账号一行
 *
 * 数据来源：后端补丁在任务边界推的 task.progress
 *   {account_id, index, total, task_type, status, at}
 *
 * 面板右下角本来就有 ActivityDock（预编译 SPA 组件），再挂一张卡会互相压住，
 * 所以直接接管它的标题区：标题写总体进度，副标题按账号分行列出各自进度，
 * 每个账号带一条字符进度条。底下原本那几行「后台操作 执行中」在跑批期间隐藏，
 * 避免同一个账号出现两遍；跑完/失败的记录照常保留。
 *
 * Vue 重新渲染会把文案盖回去，用 MutationObserver 盯着补写。
 */
(function () {
  "use strict";

  var CARD_ID = "caiyun-progress-card";
  var STYLE_ID = "caiyun-progress-style";
  var LIVE_CLASS = "caiyun-progress-live";
  var IDLE_HIDE_MS = 150000;
  var STALE_MS = 300000;   // 单个账号超过 5 分钟没动静就不再显示

  var progress = {};       // accountId -> {index,total,task,status,at}
  var accountLabels = {};
  var lastAt = 0;
  var original = null;
  var observer = null;
  var es = null;
  var repaintTimer = null;

  // ---------- 小工具 ----------

  function mask(phone) {
    var s = String(phone || "");
    if (s.length < 7) return s;
    return s.slice(0, 3) + "****" + s.slice(-4);
  }

  function bar(done, total, width) {
    width = width || 8;
    if (!total) return "";
    var n = Math.max(0, Math.min(width, Math.round((done / total) * width)));
    var s = "";
    for (var i = 0; i < width; i++) s += i < n ? "█" : "░";
    return s;
  }

  function label(id) {
    return accountLabels[id] || ("账号 #" + id);
  }

  function liveEntries() {
    var now = Date.now();
    var ids = Object.keys(progress);
    var out = [];
    for (var i = 0; i < ids.length; i++) {
      var p = progress[ids[i]];
      if (!p || now - p.at > STALE_MS) { delete progress[ids[i]]; continue; }
      out.push({ id: Number(ids[i]), p: p });
    }
    out.sort(function (a, b) { return a.id - b.id; });
    return out;
  }

  function totals(list) {
    var done = 0, total = 0;
    for (var i = 0; i < list.length; i++) {
      done += list[i].p.index || 0;
      total += list[i].p.total || 0;
    }
    var finished = 0;
    for (var j = 0; j < list.length; j++) {
      var p = list[j].p;
      if (p.total && p.index >= p.total) finished++;
    }
    return { done: done, total: total, finished: finished, accounts: list.length };
  }

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var st = document.createElement("style");
    st.id = STYLE_ID;
    st.textContent =
      // 每个账号一行
      ".activity-dock-copy small.caiyun-has-progress{white-space:pre-line;line-height:1.55;" +
      "font-variant-numeric:tabular-nums;letter-spacing:.2px;}" +
      // 总进度条画在标题下方，避免和最后一行混在一起被误读成某个账号的进度
      ".activity-dock-copy strong.caiyun-has-progress{position:relative;display:block;padding-bottom:7px;}" +
      ".activity-dock-copy strong.caiyun-has-progress::after{" +
      "content:'';display:block;position:absolute;left:0;right:0;bottom:1px;height:3px;" +
      "border-radius:2px;background:#eef2f8;}" +
      ".activity-dock-copy strong.caiyun-has-progress::before{" +
      "content:'';display:block;position:absolute;left:0;bottom:1px;height:3px;z-index:1;" +
      "border-radius:2px;width:var(--caiyun-progress,0%);" +
      "background:linear-gradient(90deg,#1f7ae0,#0eb58a);transition:width .35s ease;}" +
      ".activity-dock-copy{position:relative;}" +
      // 跑批期间隐藏「后台操作 执行中」这些重复行，失败/完成的行保留
      ".caiyun-progress-live .activity-detail-list .activity-detail:has(.status-dot.running){display:none;}";
    document.head.appendChild(st);
  }

  // ---------- 写进 dock ----------

  function dockParts() {
    var dock = document.querySelector("aside.activity-dock");
    if (!dock) return null;
    var strong = dock.querySelector(".activity-dock-copy strong");
    var small = dock.querySelector(".activity-dock-copy small");
    if (!strong || !small) return null;
    return { dock: dock, strong: strong, small: small };
  }

  function applyToDock(list) {
    var parts = dockParts();
    if (!parts) return false;
    ensureStyle();

    if (!original) {
      original = {
        strong: parts.strong.textContent,
        small: parts.small.textContent,
        el: parts.small,
        titleEl: parts.strong
      };
    }

    var t = totals(list);
    var title = t.accounts > 1
      ? "跑批进度 " + t.finished + "/" + t.accounts + " 个账号"
      : "跑批进度 " + t.done + "/" + (t.total || "?");

    var lines = [];
    for (var i = 0; i < list.length; i++) {
      var p = list[i].p;
      lines.push(label(list[i].id) + " " + bar(p.index, p.total) + " " + p.index + "/" + (p.total || "?"));
    }

    if (parts.strong.textContent !== title) parts.strong.textContent = title;
    var text = lines.join("\n");
    if (parts.small.textContent !== text) parts.small.textContent = text;
    if (!parts.small.classList.contains("caiyun-has-progress")) {
      parts.small.classList.add("caiyun-has-progress");
    }
    if (!parts.strong.classList.contains("caiyun-has-progress")) {
      parts.strong.classList.add("caiyun-has-progress");
    }
    if (!parts.dock.classList.contains(LIVE_CLASS)) parts.dock.classList.add(LIVE_CLASS);

    var pct = t.total ? Math.min(100, Math.round((t.done / t.total) * 100)) : 0;
    document.documentElement.style.setProperty("--caiyun-progress", pct + "%");
    return true;
  }

  function restoreDock() {
    var parts = dockParts();
    if (original && original.el && document.body.contains(original.el)) {
      original.el.classList.remove("caiyun-has-progress");
    }
    if (original && original.titleEl && document.body.contains(original.titleEl)) {
      original.titleEl.classList.remove("caiyun-has-progress");
    }
    if (parts) {
      if (original) {
        parts.strong.textContent = original.strong;
        parts.small.textContent = original.small;
      }
      parts.dock.classList.remove(LIVE_CLASS);
    }
    original = null;
    document.documentElement.style.removeProperty("--caiyun-progress");
    if (observer) { observer.disconnect(); observer = null; }
  }

  function watchDock() {
    if (observer) return;
    var parts = dockParts();
    if (!parts) return;
    observer = new MutationObserver(function () {
      if (!lastAt || Date.now() - lastAt > IDLE_HIDE_MS) return;
      if (repaintTimer) return;
      repaintTimer = setTimeout(function () {
        repaintTimer = null;
        render();
      }, 60);
    });
    observer.observe(parts.dock, { childList: true, subtree: true, characterData: true });
  }

  // ---------- 兜底卡片（dock 不存在时） ----------

  function el(tag, css, text) {
    var n = document.createElement(tag);
    if (css) n.style.cssText = css;
    if (text != null) n.textContent = text;
    return n;
  }

  function renderFallbackCard(list) {
    var card = document.getElementById(CARD_ID);
    if (!card) {
      card = el("div",
        "position:fixed;right:24px;bottom:24px;z-index:2002;" +
        "min-width:232px;max-width:320px;padding:10px 14px;" +
        "background:#fff;border:1px solid #e4e9f2;border-radius:10px;" +
        "box-shadow:0 6px 20px rgba(31,53,88,.12);" +
        "font:12px/1.6 -apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;" +
        "color:#1f2d3d;white-space:pre-line;");
      card.id = CARD_ID;
      document.body.appendChild(card);
    }
    var t = totals(list);
    var head = "跑批进度 " + t.finished + "/" + t.accounts + " 个账号";
    var body = list.map(function (x) {
      var p = x.p;
      return label(x.id) + " " + bar(p.index, p.total) + " " + p.index + "/" + (p.total || "?");
    }).join("\n");
    card.textContent = head + "\n" + body;
    card.style.display = "block";
  }

  function hideFallbackCard() {
    var card = document.getElementById(CARD_ID);
    if (card) card.style.display = "none";
  }

  // ---------- 渲染 ----------

  function render() {
    var list = liveEntries();
    if (!list.length) return;
    if (applyToDock(list)) {
      hideFallbackCard();
      watchDock();
    } else {
      renderFallbackCard(list);
    }
  }

  function onIdle() {
    restoreDock();
    hideFallbackCard();
    progress = {};
    lastAt = 0;
  }

  // ---------- 数据 ----------

  function loadAccounts() {
    try {
      fetch("/api/v1/accounts?page=1&page_size=200", { credentials: "same-origin" })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) {
          var list = (j && j.data && (j.data.accounts || j.data.items)) || [];
          for (var i = 0; i < list.length; i++) {
            if (list[i] && list[i].id) accountLabels[list[i].id] = mask(list[i].phone);
          }
          if (lastAt) render();
        })
        .catch(function () { /* 拿不到就显示账号编号 */ });
    } catch (e) { /* ignore */ }
  }

  function connect() {
    if (es || typeof EventSource === "undefined") return;
    es = new EventSource("/events", { withCredentials: true });
    es.onmessage = function (e) {
      var msg;
      try { msg = JSON.parse(e.data); } catch (err) { return; }
      if (!msg || msg.type !== "task.progress" || !msg.data) return;
      var d = msg.data;
      var id = d.account_id || 0;
      if (!id) return;
      progress[id] = {
        index: d.index || 0,
        total: d.total || 0,
        task: d.task_type || "",
        status: d.status || "",
        at: Date.now()
      };
      lastAt = Date.now();
      render();
    };
  }

  // ---------- 启动 ----------

  setInterval(function () {
    if (!lastAt) return;
    if (Date.now() - lastAt > IDLE_HIDE_MS) { onIdle(); return; }
    render();   // 定期重画：剔除过期账号、跟随 Vue 重渲染
  }, 10000);

  var booted = false;
  function boot() {
    if (booted) return;
    if (!document.querySelector("aside.sidebar")) return;
    booted = true;
    loadAccounts();
    connect();
  }

  function waitForShell(n) {
    boot();
    if (booted || n <= 0) return;
    setTimeout(function () { waitForShell(n - 1); }, 500);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { waitForShell(120); });
  } else {
    waitForShell(120);
  }
})();
