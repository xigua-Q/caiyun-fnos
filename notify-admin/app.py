#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""云盘助手 · 通知设置面板（sidecar）

为什么是独立 sidecar
-------------------
后端的 Go 二进制和前端 SPA 都是上游的预编译产物，改不了。为了不 fork，
这里用一个自带的小服务承载「通知设置」页面，再由 nginx 以 /notify/ 反代进
同一个站点，用户看到的仍然是同一个面板地址（http://NAS:8790/notify/）。

鉴权
----
不引入新密码：直接拿面板的管理员账号去问后端 /api/v1/auth/login，
成功后发一个 HMAC 签名的会话 cookie。这样"能登面板 = 能改通知设置"。

配置
----
只读写挂载进来的 /data/notify.json；cron 里的脚本读同一个文件，
所以面板一保存，下一轮任务就按新配置跑，不需要重启任何东西。
"""
import base64
import hmac
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

VAR_DIR = os.environ.get("CAIYUN_VAR_DIR", "/data")
BACKEND = os.environ.get("BACKEND_URL", "http://backend-api:8080")
PORT = int(os.environ.get("PORT", "8089"))
APP_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(APP_DIR, "static")

import importlib.util

_spec = importlib.util.spec_from_file_location(
    "notify_config", os.path.join(APP_DIR, "notify-config.py")
)
nc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(nc)

SESSION_COOKIE = "caiyun_notify_session"
# 面板的登录态是 HttpOnly cookie，JS 读不到，但浏览器会自动带上。
# 这里把它转发给后端 /api/v1/auth/me 校验，通过就直接发我们自己的会话，
# 用户在面板里点了「通知设置」就不用再输一次密码。
SESSION_TTL = 7 * 24 * 3600


# ---------------- 会话 ----------------
def _sign(payload: bytes, secret: str) -> str:
    return hmac.new(secret.encode(), payload, sha256).hexdigest()


def make_session(user: str, secret: str) -> str:
    payload = json.dumps({"u": user, "exp": int(time.time()) + SESSION_TTL}).encode()
    b = base64.urlsafe_b64encode(payload).decode().rstrip("=")
    return b + "." + _sign(payload, secret)


def read_session(value: str, secret: str):
    try:
        b, sig = value.split(".", 1)
        payload = base64.urlsafe_b64decode(b + "=" * (-len(b) % 4))
        if not hmac.compare_digest(sig, _sign(payload, secret)):
            return None
        d = json.loads(payload)
        if d.get("exp", 0) < time.time():
            return None
        return d
    except Exception:
        return None


def backend_user_from_cookie(cookie_header: str):
    """拿浏览器带的面板 cookie 去问后端是谁，返回用户名或 None。"""
    if not cookie_header:
        return None
    try:
        req = urllib.request.Request(
            BACKEND + "/api/v1/auth/me", headers={"Cookie": cookie_header}
        )
        with urllib.request.urlopen(req, timeout=5) as r:
            data = json.loads(r.read().decode("utf-8", "replace"))
        return (data.get("data") or {}).get("username")
    except Exception:
        return None


def backend_login(username: str, password: str) -> bool:
    try:
        req = urllib.request.Request(
            BACKEND + "/api/v1/auth/login",
            data=json.dumps({"username": username, "password": password}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status == 200
    except urllib.error.HTTPError:
        return False
    except Exception:
        return False


# ---------------- 配置校验 ----------------
def _as_bool(v, default=False):
    if isinstance(v, bool):
        return v
    if isinstance(v, str):
        return v.strip().lower() in ("1", "true", "yes", "on")
    return default


def _as_int(v, lo, hi, default):
    try:
        n = int(v)
    except Exception:
        return default
    return max(lo, min(hi, n))


def sanitize(incoming, current):
    out = json.loads(json.dumps(current))
    incoming = incoming or {}

    out["enabled"] = _as_bool(incoming.get("enabled"), out["enabled"])

    ch_in = incoming.get("channel") or {}
    ch = out["channel"]
    ctype = str(ch_in.get("type") or ch.get("type") or "wxpusher").lower()
    ch["type"] = ctype if ctype in ("wxpusher", "webhook", "none") else "wxpusher"
    # 表单里 token 脱敏显示，留空表示"不修改"，避免手滑把凭据清空
    tok = (ch_in.get("appToken") or "").strip()
    if tok:
        ch["appToken"] = tok
    uids = ch_in.get("uids")
    if isinstance(uids, str):
        uids = uids.replace("，", ",").split(",")
    if isinstance(uids, list):
        ch["uids"] = [str(u).strip() for u in uids if str(u).strip()]
    if "webhookUrl" in ch_in:
        ch["webhookUrl"] = (ch_in.get("webhookUrl") or "").strip()

    ev_in = incoming.get("events") or {}
    for k in ("batch_summary", "autotune", "anomaly"):
        if k in ev_in:
            out["events"][k] = _as_bool(ev_in[k], out["events"][k])

    bat_in = incoming.get("batch") or {}
    if "idle_seconds" in bat_in:
        out["batch"]["idle_seconds"] = _as_int(
            bat_in["idle_seconds"], 30, 3600, out["batch"]["idle_seconds"]
        )
    if "lookback_hours" in bat_in:
        out["batch"]["lookback_hours"] = _as_int(
            bat_in["lookback_hours"], 1, 72, out["batch"]["lookback_hours"]
        )
    if "skip_task_types" in bat_in:
        v = bat_in["skip_task_types"]
        if isinstance(v, str):
            v = v.replace("，", ",").split(",")
        out["batch"]["skip_task_types"] = [str(x).strip() for x in v if str(x).strip()]

    at_in = incoming.get("autotune") or {}
    if "enabled" in at_in:
        out["autotune"]["enabled"] = _as_bool(at_in["enabled"], out["autotune"]["enabled"])
    if "consecutive_days" in at_in:
        out["autotune"]["consecutive_days"] = _as_int(
            at_in["consecutive_days"], 1, 14, out["autotune"]["consecutive_days"]
        )

    out["secret"] = current.get("secret") or out.get("secret") or ""
    return out


def warnings_for(cfg):
    w = []
    if not cfg.get("enabled"):
        return w
    ch = cfg["channel"]
    if ch.get("type") == "wxpusher":
        if not ch.get("appToken"):
            w.append("已经开启推送，但还没填 WxPusher appToken")
        if not ch.get("uids"):
            w.append("已经开启推送，但还没有接收人 UID")
    elif ch.get("type") == "webhook":
        if not ch.get("webhookUrl"):
            w.append("已经开启推送，但还没填 Webhook 地址")
    return w


def recent_log(n=40):
    p = os.path.join(VAR_DIR, "scripts.log")
    try:
        with open(p, encoding="utf-8", errors="replace") as f:
            return [l.rstrip("\n") for l in f.readlines()[-n:]][::-1]
    except Exception:
        return []


def undelivered_count():
    p = os.path.join(VAR_DIR, "state", "undelivered.log")
    try:
        if not os.path.getsize(p):
            return 0
        with open(p, encoding="utf-8", errors="replace") as f:
            return sum(1 for l in f if l.startswith("["))
    except Exception:
        return 0


# ---------------- HTTP ----------------
class Handler(BaseHTTPRequestHandler):
    server_version = "caiyun-notify/1.0"

    def log_message(self, fmt, *args):
        pass

    _minted = None

    def _send(self, code, body, ctype="application/json; charset=utf-8", extra=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False)
        data = body.encode("utf-8") if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        if self._minted and not any(k.lower() == "set-cookie" for k in (extra or {})):
            self.send_header(
                "Set-Cookie",
                "%s=%s; Path=/; HttpOnly; SameSite=Lax; Max-Age=%d"
                % (SESSION_COOKIE, self._minted, SESSION_TTL),
            )
        self.end_headers()
        if self.command == "HEAD":
            return
        try:
            self.wfile.write(data)
        except BrokenPipeError:
            pass

    def _json_body(self):
        try:
            n = int(self.headers.get("Content-Length") or 0)
            if n <= 0 or n > 200000:
                return {}
            return json.loads(self.rfile.read(n).decode("utf-8") or "{}")
        except Exception:
            return {}

    def _session(self):
        raw = self.headers.get("Cookie") or ""
        for part in raw.split(";"):
            if "=" in part:
                k, v = part.strip().split("=", 1)
                if k == SESSION_COOKIE:
                    s = read_session(v, nc.load()["secret"])
                    if s:
                        return s
        # 没有自己的会话：用面板的登录态兜底，免二次登录
        user = backend_user_from_cookie(raw)
        if user:
            self._minted = make_session(user, nc.load()["secret"])
            return {"u": user}
        return None

    def _need_auth(self):
        if not self._session():
            self._send(401, {"ok": False, "error": "未登录或会话已过期"})
            return True
        return False

    def _static(self, name, ctype):
        p = os.path.join(STATIC, name)
        try:
            with open(p, "rb") as f:
                data = f.read()
        except Exception:
            return self._send(404, "not found", "text/plain; charset=utf-8")
        # 这里不做强缓存：页面和注入脚本都还在迭代，走缓存会让用户看到旧版本
        self._send(200, data, ctype, extra={"Cache-Control": "no-cache"})

    def do_GET(self):
        path = urlparse(self.path).path
        if path in ("/", "/index.html"):
            return self._static("index.html", "text/html; charset=utf-8")
        if path == "/app.js":
            return self._static("app.js", "application/javascript; charset=utf-8")
        if path == "/style.css":
            return self._static("style.css", "text/css; charset=utf-8")
        if path == "/progress-widget.js":
            return self._static("progress-widget.js", "application/javascript; charset=utf-8")
        if path == "/nav-inject.js":
            # 被 nginx 注入到面板 index.html 里，用来往侧边栏加「通知设置」入口
            return self._static("nav-inject.js", "application/javascript; charset=utf-8")
        if path == "/api/health":
            return self._send(200, {"ok": True})
        if path == "/api/config":
            if self._need_auth():
                return
            cfg = nc.load()
            safe = json.loads(json.dumps(cfg))
            tok = safe["channel"].get("appToken") or ""
            safe["channel"]["appTokenMasked"] = (
                ("*" * max(0, len(tok) - 4) + tok[-4:]) if tok else ""
            )
            safe["channel"]["appToken"] = ""
            safe.pop("secret", None)
            return self._send(
                200,
                {
                    "ok": True,
                    "config": safe,
                    "warnings": warnings_for(cfg),
                    "logged_in_as": (self._session() or {}).get("u"),
                    "recent": recent_log(),
                    "undelivered": undelivered_count(),
                },
            )
        return self._send(404, {"ok": False, "error": "not found"})

    def do_HEAD(self):
        # HEAD 走同一套路由，只是不回包体（监控/反代常用）
        self.do_GET()

    def do_POST(self):
        path = urlparse(self.path).path

        if path == "/api/login":
            body = self._json_body()
            user = str(body.get("username") or "admin").strip()
            pwd = str(body.get("password") or "")
            if not pwd:
                return self._send(400, {"ok": False, "error": "请输入密码"})
            if not backend_login(user, pwd):
                return self._send(
                    401, {"ok": False, "error": "登录失败：请用面板的管理员账号和密码"}
                )
            cookie = make_session(user, nc.load()["secret"])
            return self._send(
                200,
                {"ok": True},
                extra={
                    "Set-Cookie": "%s=%s; Path=/; HttpOnly; SameSite=Lax; Max-Age=%d"
                    % (SESSION_COOKIE, cookie, SESSION_TTL)
                },
            )

        if path == "/api/logout":
            return self._send(
                200,
                {"ok": True},
                extra={"Set-Cookie": "%s=; Path=/; Max-Age=0" % SESSION_COOKIE},
            )

        if self._need_auth():
            return

        if path == "/api/config":
            body = self._json_body()
            cur = nc.load()
            new = sanitize(body, cur)
            nc.save(new)
            return self._send(200, {"ok": True, "warnings": warnings_for(new)})

        if path == "/api/test":
            body = self._json_body()
            title = "【云盘助手】推送通道测试"
            text = (body.get("text") or "这条消息来自通知设置面板。").strip()
            try:
                r = subprocess.run(
                    [sys.executable, os.path.join(APP_DIR, "notify_push.py"), title, text],
                    capture_output=True,
                    text=True,
                    timeout=30,
                    env={**os.environ, "CAIYUN_VAR_DIR": VAR_DIR},
                )
            except Exception as e:  # noqa: BLE001
                return self._send(500, {"ok": False, "error": "调用失败: %s" % e})
            if r.returncode == 0:
                return self._send(200, {"ok": True, "message": "已发送，请查看手机"})
            if r.returncode == 2:
                return self._send(
                    400, {"ok": False, "error": "通知未启用或渠道未配置（先保存配置再试）"}
                )
            return self._send(
                500, {"ok": False, "error": (r.stderr or "发送失败").strip()[:300]}
            )

        return self._send(404, {"ok": False, "error": "not found"})


def main():
    os.makedirs(VAR_DIR, exist_ok=True)
    nc.ensure()
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print("notify-admin on :%d var=%s backend=%s" % (PORT, VAR_DIR, BACKEND), flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
