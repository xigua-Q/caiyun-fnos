/* 跑批进度浮层
 *
 * 上游一条 operation 里串行跑 30+ 个任务，但只在整条 operation 结束时落库，
 * 面板上只能看到「后台操作 执行中」，看不出跑到第几个。
 * 后端补丁在任务边界推 task.progress，这里单独开一条 SSE 把它渲染出来。
 *
 * 数据：{account_id, index, total, task_type, status, at}
 * 无更新超过 150 秒自动隐藏（视为跑完或中断）。
 */
(function () {
  "use strict";

  var ID = "caiyun-progress-card";
  var IDLE_HIDE_MS = 150000;
  var lastAt = 0;
  var state = { index: 0, total: 0, task: "", status: "", accountId: 0 };
  var accountLabels = {};
  var es = null;

  function el(tag, css, text) {
    var n = document.createElement(tag);
    if (css) n.style.cssText = css;
    if (text != null) n.textContent = text;
    return n;
  }

  function ensureCard() {
    var card = document.getElementById(ID);
    if (card) return card;

    card = el("div",
      "position:fixed;right:24px;bottom:104px;z-index:2002;" +
      "min-width:232px;max-width:300px;padding:10px 14px;" +
      "background:#fff;border:1px solid #e4e9f2;border-radius:10px;" +
      "box-shadow:0 6px 20px rgba(31,53,88,.12);" +
      "font:12px/1.5 -apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;" +
      "color:#1f2d3d;");
    card.id = ID;

    var head = el("div", "display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:6px;");
    var title = el("span", "font-weight:600;font-size:12px;color:#1f2d3d;", "跑批进度");
    title.id = ID + "-title";
    var pct = el("span", "font-weight:600;color:#1f7ae0;", "0/0");
    pct.id = ID + "-count";
    head.appendChild(title);
    head.appendChild(pct);

    var track = el("div", "height:6px;background:#eef2f8;border-radius:4px;overflow:hidden;");
    var bar = el("div", "height:100%;width:0;background:linear-gradient(90deg,#1f7ae0,#0eb58a);transition:width .35s ease;");
    bar.id = ID + "-bar";
    track.appendChild(bar);

    var detail = el("div", "margin-top:6px;color:#7b8794;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;", "");
    detail.id = ID + "-detail";

    card.appendChild(head);
    card.appendChild(track);
    card.appendChild(detail);
    document.body.appendChild(card);
    return card;
  }

  function render() {
    var card = ensureCard();
    var total = state.total || 0;
    var done = state.index || 0;
    var percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;

    var count = document.getElementById(ID + "-count");
    if (count) count.textContent = done + "/" + (total || "?");

    var bar = document.getElementById(ID + "-bar");
    if (bar) bar.style.width = percent + "%";

    var who = accountLabels[state.accountId] || (state.accountId ? "账号 #" + state.accountId : "");
    var parts = [];
    if (who) parts.push(who);
    if (state.task) parts.push("刚完成 " + state.task);
    if (state.status) parts.push(state.status === "success" ? "成功" : state.status === "failed" ? "失败" : "跳过");
    var detail = document.getElementById(ID + "-detail");
    if (detail) detail.textContent = parts.join(" · ") || "等待任务开始…";

    card.style.display = "block";
  }

  function hide() {
    var card = document.getElementById(ID);
    if (card) card.style.display = "none";
  }

  // 手机号脱敏，和面板一致：前 3 后 4
  function mask(phone) {
    var s = String(phone || "");
    if (s.length < 7) return s;
    return s.slice(0, 3) + "****" + s.slice(-4);
  }

  function loadAccounts() {
    try {
      fetch("/api/v1/accounts?page=1&page_size=200", { credentials: "same-origin" })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) {
          var list = (j && j.data && (j.data.accounts || j.data.items)) || [];
          for (var i = 0; i < list.length; i++) {
            if (list[i] && list[i].id) accountLabels[list[i].id] = mask(list[i].phone);
          }
          if (state.total) render();
        })
        .catch(function () { /* 拿不到就只显示账号编号 */ });
    } catch (e) { /* ignore */ }
  }

  function connect() {
    if (es || typeof EventSource === "undefined") return;
    es = new EventSource("/events");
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
    es.onerror = function () {
      // 浏览器会自动重连；这里不主动关闭，避免和 SPA 的连接打架
    };
  }

  setInterval(function () {
    if (lastAt && Date.now() - lastAt > IDLE_HIDE_MS) {
      hide();
      lastAt = 0;
    }
  }, 15000);

  var booted = false;

  function boot() {
    if (booted) return;
    // 脚本是 defer 加载的，执行时 Vue 还没把侧边栏渲染出来；
    // 单独跑一次判断会直接放弃，所以轮询等待面板骨架出现。
    if (!document.querySelector("aside.sidebar")) return false;
    booted = true;
    loadAccounts();
    connect();
    return true;
  }

  function waitForShell(n) {
    if (boot()) return;
    if (n <= 0) return; // 登录页，放弃
    setTimeout(function () { waitForShell(n - 1); }, 500);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { waitForShell(120); });
  } else {
    waitForShell(120);
  }
})();
