/* 跑批进度 —— 合并进面板自带的「后台任务」浮层
 *
 * 数据来源：后端补丁在任务边界推的 task.progress 事件
 *   {account_id, index, total, task_type, status, at}
 *
 * 为什么不自己再挂一张卡片：面板右下角已经有 ActivityDock（预编译 SPA 组件），
 * 两张卡片会互相压住。这里直接把进度写进那个浮层的标题区：
 *   「跑批进度 14/14」+ 一行明细 + 一条进度条（用 CSS 变量画，不动 DOM 结构）。
 *
 * Vue 重新渲染会把文字盖回去，所以用 MutationObserver 盯着，被覆盖就再写一遍。
 * 浮层不存在（比如纯登录页）才退回自带的小卡片。
 */
(function () {
  "use strict";

  var CARD_ID = "caiyun-progress-card";
  var STYLE_ID = "caiyun-progress-style";
  var IDLE_HIDE_MS = 150000;

  var state = { index: 0, total: 0, task: "", status: "", accountId: 0 };
  var accountLabels = {};
  var lastAt = 0;
  var original = null;      // { strong, small, dock } 原始文案，恢复用
  var observer = null;
  var es = null;
  var repaintTimer = null;

  // ---------- 公共小工具 ----------

  function mask(phone) {
    var s = String(phone || "");
    if (s.length < 7) return s;
    return s.slice(0, 3) + "****" + s.slice(-4);
  }

  function statusText(s) {
    if (s === "success") return "成功";
    if (s === "failed") return "失败";
    if (s === "skipped") return "跳过";
    return s || "";
  }

  function summaryLine() {
    var parts = [];
    var who = accountLabels[state.accountId];
    if (who) parts.push(who);
    if (state.task) parts.push("刚完成 " + state.task);
    if (state.status) parts.push(statusText(state.status));
    return parts.join(" · ");
  }

  function percent() {
    if (!state.total) return 0;
    return Math.min(100, Math.round((state.index / state.total) * 100));
  }

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var st = document.createElement("style");
    st.id = STYLE_ID;
    // 用 ::after + CSS 变量画进度条，不往 Vue 管理的节点里塞子元素
    st.textContent =
      ".activity-dock-copy small.caiyun-has-progress{padding-bottom:7px;}" +
      ".activity-dock-copy small.caiyun-has-progress::after{" +
      "content:'';display:block;position:absolute;left:0;right:0;bottom:2px;height:3px;" +
      "border-radius:2px;background:#eef2f8;}" +
      ".activity-dock-copy small.caiyun-has-progress::before{" +
      "content:'';display:block;position:absolute;left:0;bottom:2px;height:3px;z-index:1;" +
      "border-radius:2px;width:var(--caiyun-progress,0%);" +
      "background:linear-gradient(90deg,#1f7ae0,#0eb58a);transition:width .35s ease;}" +
      ".activity-dock-copy{position:relative;}";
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

  function applyToDock() {
    var parts = dockParts();
    if (!parts) return false;
    ensureStyle();
    if (!original) {
      original = { strong: parts.strong.textContent, small: parts.small.textContent, el: parts.small };
    }
    var count = state.index + "/" + (state.total || "?");
    var title = "跑批进度 " + count;
    var line = summaryLine() || "正在执行…";

    if (parts.strong.textContent !== title) parts.strong.textContent = title;
    if (parts.small.textContent !== line) parts.small.textContent = line;
    if (!parts.small.classList.contains("caiyun-has-progress")) {
      parts.small.classList.add("caiyun-has-progress");
    }
    document.documentElement.style.setProperty("--caiyun-progress", percent() + "%");
    return true;
  }

  function restoreDock() {
    if (original && original.el && document.body.contains(original.el)) {
      original.el.classList.remove("caiyun-has-progress");
    }
    var parts = dockParts();
    if (parts && original) {
      parts.strong.textContent = original.strong;
      parts.small.textContent = original.small;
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
      // Vue 重渲染把文案盖回去时补写；只在不处于空闲时补
      if (!lastAt || Date.now() - lastAt > IDLE_HIDE_MS) return;
      if (repaintTimer) return;
      repaintTimer = setTimeout(function () {
        repaintTimer = null;
        applyToDock();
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

  function ensureCard() {
    var card = document.getElementById(CARD_ID);
    if (card) return card;

    card = el("div",
      "position:fixed;right:24px;bottom:24px;z-index:2002;" +
      "min-width:232px;max-width:300px;padding:10px 14px;" +
      "background:#fff;border:1px solid #e4e9f2;border-radius:10px;" +
      "box-shadow:0 6px 20px rgba(31,53,88,.12);" +
      "font:12px/1.5 -apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;" +
      "color:#1f2d3d;");
    card.id = CARD_ID;

    var head = el("div", "display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:6px;");
    var title = el("span", "font-weight:600;font-size:12px;", "跑批进度");
    var pct = el("span", "font-weight:600;color:#1f7ae0;", "0/0");
    pct.id = CARD_ID + "-count";
    head.appendChild(title);
    head.appendChild(pct);

    var track = el("div", "height:6px;background:#eef2f8;border-radius:4px;overflow:hidden;");
    var bar = el("div", "height:100%;width:0;background:linear-gradient(90deg,#1f7ae0,#0eb58a);transition:width .35s ease;");
    bar.id = CARD_ID + "-bar";
    track.appendChild(bar);

    var detail = el("div", "margin-top:6px;color:#7b8794;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;", "");
    detail.id = CARD_ID + "-detail";

    card.appendChild(head);
    card.appendChild(track);
    card.appendChild(detail);
    document.body.appendChild(card);
    return card;
  }

  function renderFallbackCard() {
    var card = ensureCard();
    var count = document.getElementById(CARD_ID + "-count");
    if (count) count.textContent = state.index + "/" + (state.total || "?");
    var bar = document.getElementById(CARD_ID + "-bar");
    if (bar) bar.style.width = percent() + "%";
    var detail = document.getElementById(CARD_ID + "-detail");
    if (detail) detail.textContent = summaryLine() || "等待任务开始…";
    card.style.display = "block";
  }

  function hideFallbackCard() {
    var card = document.getElementById(CARD_ID);
    if (card) card.style.display = "none";
  }

  // ---------- 渲染 ----------

  function render() {
    if (applyToDock()) {
      hideFallbackCard();
      watchDock();
    } else {
      renderFallbackCard();
    }
  }

  function onIdle() {
    restoreDock();
    hideFallbackCard();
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
        .catch(function () { /* 拿不到就只显示编号 */ });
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
      state.index = d.index || 0;
      state.total = d.total || 0;
      state.task = d.task_type || "";
      state.status = d.status || "";
      state.accountId = d.account_id || 0;
      lastAt = Date.now();
      render();
    };
  }

  // ---------- 启动 ----------

  setInterval(function () {
    if (lastAt && Date.now() - lastAt > IDLE_HIDE_MS) onIdle();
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
