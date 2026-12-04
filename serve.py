#!/usr/bin/env python3
"""Serve the broadband map and proxy its operator-detail lookups.

The upstream API (broadband-assist.gov.gr/api) returns a duplicated
Access-Control-Allow-Origin header, so browsers block direct calls from any
other origin. This tiny server serves index.html and forwards /api/<table>?...
to the upstream for a fixed allow-list of tables. Standard library only.

It also stores speed-test results that users submit (data/speedtests.json):
  GET  /speedtests   -> list of results
  POST /speedtests   -> add one {lat, lng, down, up, ping, conn, op, claimed}
Locations are snapped to ~100 m before saving.

Only the files in PUBLIC are served; everything else is 404. Page views are
logged (salted IP hash, never the raw IP) to data/visits.jsonl; open
/stats?key=<data/.stats_key> to see visitor counts.

Visitor milestones (100, 250, 500 ... people, and busy days) are pushed to your
phone through ntfy.sh: install the ntfy app and subscribe to the topic stored in
data/.ntfy_topic (printed at startup). Set BBMAP_NOTIFY=off to disable, or
NTFY_URL to use your own ntfy server.

Usage:  python3 serve.py [--port 8765] [--host 127.0.0.1] [--test-notify]
"""
import argparse
import email.utils
import gzip
import hashlib
import html
import secrets
import urllib.parse
from collections import Counter, defaultdict
import datetime as dt
import http.server
import json
import os
import re
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

import usage_stats

UPSTREAM = "https://www.broadband-assist.gov.gr/api/"
ALLOWED = {"a3b_coverpointftthcoax", "a4a_wiredservice_distinct", "a4b_wirelessservicegrid"}
ROOT = Path(__file__).resolve().parent
CACHE: dict[str, tuple[float, int, bytes]] = {}
TTL = 6 * 3600
TESTS = ROOT / "data" / "speedtests.json"
TESTS_LOCK = threading.Lock()
RATE: dict[str, list[float]] = {}
CONN = {"fiber", "copper", "mobile", "other"}

# Files the browser is allowed to fetch; everything else is 404.
PUBLIC = {"/": "index.html", "/index.html": "index.html", "/features.js": "features.js", "/og.jpg": "og.jpg", "/usage.js": "usage.js",
          "/greece.json": "greece.json", "/neighbours.json": "neighbours.json",
          "/data/municipalities.geojson": "data/municipalities.geojson",
          "/data/cabinets.json": "data/cabinets.json", "/data/history.json": "data/history.json",
          "/data/fiber_quarters.json": "data/fiber_quarters.json"}

# Compressed copies of the public files, rebuilt only when a file changes: name -> (version, raw, gzipped)
STATIC: dict[str, tuple[str, bytes, bytes]] = {}
COMPRESSIBLE = (".html", ".js", ".json", ".geojson")
CACHE_LOCK = threading.Lock()
CACHE_MAX_BYTES = 40 * 1024 * 1024   # keep the API cache small enough for a Raspberry Pi
cache_bytes = 0

MAX_CONNECTIONS = 64                       # beyond this, new connections are dropped (slow-client floods)
UPSTREAM_SLOTS = threading.BoundedSemaphore(6)   # parallel requests to the government API
UPSTREAM_RATE: dict[str, list[float]] = {}       # per-visitor uncached API calls
UPSTREAM_PER_HOUR = 600

CDN = "https://unpkg.com"
CSP_MAP = "; ".join([
    "default-src 'self'",
    f"script-src 'self' 'unsafe-inline' {CDN}",
    f"style-src 'self' 'unsafe-inline' {CDN} https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "img-src 'self' data: blob: https:",
    "worker-src 'self' blob:",
    "child-src blob:",
    "connect-src 'self' https://www.broadband-assist.gov.gr https://tiles.openfreemap.org https://server.arcgisonline.com "
    "https://nominatim.openstreetmap.org https://photon.komoot.io https://speed.cloudflare.com",
    "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
])
CSP_STATS = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"


def load_static(name: str) -> tuple[str, bytes, bytes, float]:
    path = ROOT / name
    st = path.stat()
    version = f'{st.st_mtime_ns:x}-{st.st_size:x}'
    hit = STATIC.get(name)
    if not hit or hit[0] != version:
        raw = path.read_bytes()
        packed = gzip.compress(raw, 6) if name.endswith(COMPRESSIBLE) else b""
        hit = STATIC[name] = (version, raw, packed)
    return (*hit, st.st_mtime)


def cache_put(key: str, status: int, body: bytes):
    global cache_bytes
    with CACHE_LOCK:
        old = CACHE.pop(key, None)
        if old:
            cache_bytes -= len(old[2])
        CACHE[key] = (time.time(), status, body)
        cache_bytes += len(body)
        while CACHE and (len(CACHE) > 5000 or cache_bytes > CACHE_MAX_BYTES):
            cache_bytes -= len(CACHE.pop(next(iter(CACHE)))[2])


VISITS = ROOT / "data" / "visits.jsonl"
VISITS_LOCK = threading.Lock()
USAGE = ROOT / "data" / "usage.jsonl"   # what people do on the map (see usage_stats.py)
USAGE_LOCK = threading.Lock()
USAGE_RATE: dict[str, list[float]] = {}
KEY_FILE = ROOT / "data" / ".stats_key"
SALT_FILE = ROOT / "data" / ".ip_salt"
LAST_SEEN: dict[str, float] = {}   # visitor hash -> last request time (for "online now")


def prune_trackers():
    """Drop visitors and rate-limit entries older than an hour, so these dicts can't grow forever."""
    cutoff = time.time() - 3600
    for k in [k for k, t in list(LAST_SEEN.items()) if t < cutoff]:
        LAST_SEEN.pop(k, None)
    for d in (RATE, USAGE_RATE, UPSTREAM_RATE):
        for k in [k for k, ts in list(d.items()) if not ts or ts[-1] < cutoff]:
            d.pop(k, None)


def _secret(path: Path, n: int) -> str:
    if not path.exists():
        path.parent.mkdir(exist_ok=True)
        path.write_text(secrets.token_urlsafe(n))
        path.chmod(0o600)
    return path.read_text().strip()


STATS_KEY = _secret(KEY_FILE, 16)
SALT = _secret(SALT_FILE, 24)


# ---------- visitor milestone notifications (ntfy.sh) ----------
NOTIFY_ON = os.environ.get("BBMAP_NOTIFY", "on").lower() not in ("off", "0", "no", "false")
NTFY_URL = os.environ.get("NTFY_URL", "https://ntfy.sh").rstrip("/")
NTFY_TOPIC = _secret(ROOT / "data" / ".ntfy_topic", 12).replace("_", "-") if NOTIFY_ON else ""
MILESTONES_FILE = ROOT / "data" / ".milestones.json"
TOTAL_STEPS = [int(m * 10 ** k) for k in range(2, 8) for m in (1, 2.5, 5)]   # 100, 250, 500, 1000 ... people
DAY_STEPS = [int(m * 10 ** k) for k in range(1, 6) for m in (2.5, 5, 10)]   # 25, 50, 100, 250 ... people in one day


def notify(title: str, message: str, tags: str = "tada"):
    """Push a phone notification in the background; never blocks or breaks a request."""
    if not NOTIFY_ON:
        return
    def send():
        try:
            req = urllib.request.Request(f"{NTFY_URL}/bbmap-{NTFY_TOPIC}", data=message.encode(), method="POST",
                                         headers={"Title": title, "Tags": tags, "User-Agent": "broadband-map/1.0"})
            urllib.request.urlopen(req, timeout=10).close()
        except Exception as e:
            print(f"notify failed: {type(e).__name__}", flush=True)
    threading.Thread(target=send, daemon=True).start()


class Milestones:
    """Counts unique human visitors and fires a notification when a milestone is crossed."""
    def __init__(self):
        self.lock = threading.Lock()
        self.all: set[str] = set()
        self.today: set[str] = set()
        self.day = dt.date.today()
        if VISITS.exists():
            for line in VISITS.read_text().splitlines():
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if r.get("dev") == "bot":
                    continue
                self.all.add(r["v"])
                if dt.date.fromtimestamp(r["t"]) == self.day:
                    self.today.add(r["v"])
        try:
            st = json.loads(MILESTONES_FILE.read_text())
        except (OSError, ValueError):   # first run: start from where we are, don't replay old milestones
            st = {"total": self.passed(TOTAL_STEPS, len(self.all)), "day": str(self.day),
                  "day_level": self.passed(DAY_STEPS, len(self.today))}
        self.state = st
        self.save()

    @staticmethod
    def passed(steps, n):
        return max([s for s in steps if s <= n], default=0)

    def save(self):
        tmp = MILESTONES_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.state))
        tmp.replace(MILESTONES_FILE)

    def seen(self, vid: str):
        with self.lock:
            d = dt.date.today()
            if d != self.day:
                self.day, self.today = d, set()
            if vid in self.today:
                return
            self.today.add(vid)
            self.all.add(vid)
            if self.state.get("day") != str(d):
                self.state.update(day=str(d), day_level=0)
            total, today = self.passed(TOTAL_STEPS, len(self.all)), self.passed(DAY_STEPS, len(self.today))
            fired = []
            if total > self.state.get("total", 0):
                self.state["total"] = total
                fired.append((f"{total:,} people have visited your map", f"Broadband map just passed {total:,} unique visitors.", "tada"))
            if today > self.state.get("day_level", 0):
                self.state["day_level"] = today
                fired.append((f"Busy day: {today:,} visitors today", f"{len(self.today):,} people have opened the map today.", "chart_with_upwards_trend"))
            if fired:
                self.save()
        for f in fired:
            notify(*f)


def device(ua: str) -> str:
    u = ua.lower()
    if any(b in u for b in ("bot", "crawl", "spider", "preview", "curl", "python", "wget")):
        return "bot"
    if "ipad" in u or "tablet" in u:
        return "tablet"
    if "mobi" in u or "android" in u or "iphone" in u:
        return "mobile"
    return "desktop"


class Handler(http.server.SimpleHTTPRequestHandler):
    timeout = 30   # drop clients that open a connection and then stall
    server_version = "bbmap"   # don't advertise the Python version
    sys_version = ""

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def visitor_ip(self) -> str:
        # Tailscale Funnel/serve proxies from localhost and passes the real client in X-Forwarded-For
        fwd = self.headers.get("X-Forwarded-For")
        if fwd and self.client_address[0] in ("127.0.0.1", "::1"):
            return fwd.split(",")[0].strip()
        return self.client_address[0]

    def body_length(self, limit: int) -> int | None:
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return None
        return n if 0 < n <= limit else None

    def visitor_id(self) -> str:
        return hashlib.sha256((SALT + self.visitor_ip()).encode()).hexdigest()[:12]

    def accepts_gzip(self) -> bool:
        return "gzip" in self.headers.get("Accept-Encoding", "")

    def static(self, name: str, head: bool = False):
        try:
            version, raw, packed, mtime = load_static(name)
        except OSError:
            return self.send_error(404)
        use_gzip = bool(packed) and self.accepts_gzip()
        etag = f'"{version}{"-gz" if use_gzip else ""}"'
        fresh = etag in self.headers.get("If-None-Match", "")
        body = packed if use_gzip else raw
        self.send_response(304 if fresh else 200)
        self.send_header("ETag", etag)
        self.send_header("Vary", "Accept-Encoding")
        if not fresh:
            self.send_header("Content-Type", self.guess_type(name))
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Last-Modified", email.utils.formatdate(mtime, usegmt=True))
            if use_gzip:
                self.send_header("Content-Encoding", "gzip")
        self.end_headers()
        if not (fresh or head):
            self.wfile.write(body)

    def do_HEAD(self):
        # same allow-list as GET (the inherited handler would answer for any file in the folder)
        path = self.path.split("?")[0]
        if path not in PUBLIC:
            return self.send_error(404)
        return self.static(PUBLIC[path], head=True)

    def do_GET(self):
        vid = self.visitor_id()
        LAST_SEEN[vid] = time.time()
        if len(LAST_SEEN) > 2000 or len(RATE) > 2000 or len(USAGE_RATE) > 2000 or len(UPSTREAM_RATE) > 2000:
            prune_trackers()
        path = self.path.split("?")[0]
        if path == "/stats":
            return self.stats()
        m = re.match(r"^/api/([a-z0-9_]+)(\?.*)?$", self.path)
        if m:
            return self.proxy(m.group(1), m.group(2) or "")
        if self.path.startswith("/api/"):
            return self.send_error(404)
        if self.path.split("?")[0] == "/speedtests":
            with TESTS_LOCK:
                body = TESTS.read_bytes() if TESTS.exists() else b"[]"
            return self.reply(200, body, "NONE")
        if path not in PUBLIC:
            return self.send_error(404)
        if PUBLIC[path] == "index.html":
            self.log_visit(vid)
        return self.static(PUBLIC[path])

    def log_visit(self, vid):
        ua = self.headers.get("User-Agent", "")
        ref = urllib.parse.urlsplit(self.headers.get("Referer", "")).netloc
        rec = {"t": int(time.time()), "v": vid, "dev": device(ua), "ref": ref[:60]}
        with VISITS_LOCK:
            with VISITS.open("a") as f:
                f.write(json.dumps(rec) + "\n")
        if rec["dev"] != "bot":
            MILESTONES.seen(vid)

    def stats(self):
        q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
        if not secrets.compare_digest(q.get("key", [""])[0], STATS_KEY):
            return self.send_error(404)
        period = q.get("days", ["30"])[0]
        period = period if period in ("1", "7", "30", "all") else "30"
        since = 0 if period == "all" else time.time() - int(period) * 86400
        with USAGE_LOCK:
            usage_html = usage_stats.render(usage_stats.load(USAGE, since))
        key = urllib.parse.quote(STATS_KEY)
        periods = "".join(f'<a href="?key={key}&days={p}" class="{"on" if p == period else ""}">{l}</a>'
                          for p, l in (("1", "Last 24 h"), ("7", "7 days"), ("30", "30 days"), ("all", "All time")))
        with VISITS_LOCK:
            rows = [json.loads(l) for l in VISITS.read_text().splitlines() if l.strip()] if VISITS.exists() else []
        humans = [r for r in rows if r["dev"] != "bot"]
        now = time.time()
        today = dt.date.today()
        days = defaultdict(lambda: [0, set()])
        for r in humans:
            d = dt.date.fromtimestamp(r["t"])
            days[d][0] += 1
            days[d][1].add(r["v"])
        def uniq(since):
            return len({r["v"] for r in humans if r["t"] >= since})
        online = sum(1 for t in LAST_SEEN.values() if now - t < 300)
        devs = Counter(r["dev"] for r in humans)
        refs = Counter(r["ref"] or "(direct / shared link)" for r in humans).most_common(10)
        with TESTS_LOCK:
            ntests = len(json.loads(TESTS.read_text())) if TESTS.exists() else 0
        cards = [("Online now", online), ("Visitors today", len(days[today][1]) if today in days else 0),
                 ("Visitors 7 days", uniq(now - 7 * 86400)), ("Visitors all time", uniq(0)),
                 ("Page views all time", len(humans)), ("Speed tests", ntests)]
        e = html.escape
        trs = "".join(f"<tr><td>{d}</td><td>{len(v[1])}</td><td>{v[0]}</td></tr>"
                      for d, v in sorted(days.items(), reverse=True)[:60])
        page = f"""<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<meta http-equiv=refresh content=120><title>Map visitors</title><style>
body{{font:15px system-ui,sans-serif;margin:0;padding:16px;background:#f6f7f9;color:#1b1f24}}
@media(prefers-color-scheme:dark){{body{{background:#14161a;color:#e6e8eb}}.c,table{{background:#1e2127!important}}}}
.g{{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;max-width:900px}}
.c{{background:#fff;border-radius:10px;padding:14px}}.n{{font-size:28px;font-weight:600}}.l{{opacity:.7;font-size:13px}}
table{{background:#fff;border-radius:10px;border-collapse:collapse;margin-top:16px;max-width:900px;width:100%}}
td,th{{padding:7px 12px;text-align:left;border-bottom:1px solid #8883}}h2{{font-size:16px;margin:22px 0 0}}{usage_stats.CSS}</style>
<h1 style="font-size:20px">Broadband map — visitors</h1>
<div class=g>{"".join(f'<div class=c><div class=n>{n}</div><div class=l>{e(l)}</div></div>' for l, n in cards)}</div>
<h2>Devices</h2><p>{e(", ".join(f"{k}: {v}" for k, v in devs.most_common())) or "—"}</p>
<h2>Where they came from</h2><table>{"".join(f"<tr><td>{e(r)}</td><td>{n}</td></tr>" for r, n in refs) or "<tr><td>—</td></tr>"}</table>
<h2>Per day</h2><table><tr><th>Day</th><th>Visitors</th><th>Page views</th></tr>{trs or "<tr><td colspan=3>No visits yet</td></tr>"}</table>
<hr style="margin:28px 0 8px;border:0;border-top:1px solid #8884;max-width:900px"><p class=periods>Usage period: {periods}</p>
{usage_html}
<p class=l>{f"Phone alerts: subscribe to <b>bbmap-{e(NTFY_TOPIC)}</b> in the ntfy app to get notified at 100, 250, 500, 1,000 … visitors and on busy days. Next milestone: {next((x for x in TOTAL_STEPS if x > MILESTONES.state.get('total', 0)), 0):,} visitors." if NOTIFY_ON else "Phone alerts are off (BBMAP_NOTIFY=off)."}</p>
<p class=l>Bots and link previews are excluded. Visitors are counted by a salted hash of their IP; refreshes every 2 minutes. Usage data never includes search text or map locations, and skips browsers with Do Not Track / Global Privacy Control.</p>"""
        body = page.encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Robots-Tag", "noindex")
        self.send_header("Content-Security-Policy", CSP_STATS)
        self.send_header("Referrer-Policy", "no-referrer")   # keep the key out of Referer headers
        self.end_headers()
        self.wfile.write(body)

    def end_headers(self):
        # always revalidate the app files so updates show up without a hard refresh
        if not self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache")
        path = self.path.split("?")[0]
        if PUBLIC.get(path) == "index.html":
            self.send_header("Content-Security-Policy", CSP_MAP)
        if path != "/stats":
            self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
        self.send_header("Strict-Transport-Security", "max-age=31536000")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Permissions-Policy", "geolocation=(self), camera=(), microphone=(), payment=(), usb=()")
        super().end_headers()

    def do_POST(self):
        if self.path == "/usage":
            return self.usage_post()
        if self.path != "/speedtests":
            return self.send_error(404)
        n = self.body_length(2048)
        if n is None:
            return self.send_error(413)
        ip = self.visitor_ip()
        now = time.time()
        hits = [t for t in RATE.get(ip, []) if now - t < 3600]
        if len(hits) >= 30:
            return self.send_error(429, "Too many tests, try later")
        try:
            d = json.loads(self.rfile.read(n))
            lat, lng = float(d["lat"]), float(d["lng"])
            down, up, ping = float(d["down"]), float(d.get("up") or 0), float(d.get("ping") or 0)
            if not (34 <= lat <= 42 and 19 <= lng <= 30 and 0 < down < 20000 and 0 <= up < 20000 and 0 <= ping < 10000):
                raise ValueError("out of range")
            conn = d.get("conn") if d.get("conn") in CONN else "other"
            rec = {"lat": round(lat, 3), "lng": round(lng, 3), "down": round(down, 1), "up": round(up, 1), "ping": round(ping),
                   "conn": conn, "op": str(d.get("op") or "")[:40], "claimed": int(d.get("claimed") or 0) % 10,
                   "date": dt.date.today().isoformat()}
        except Exception as e:
            return self.send_error(400, f"Bad result: {e}")
        RATE[ip] = hits + [now]
        with TESTS_LOCK:
            data = json.loads(TESTS.read_text()) if TESTS.exists() else []
            data = (data + [rec])[-50000:]
            TESTS.parent.mkdir(exist_ok=True)
            tmp = TESTS.with_suffix(".tmp")
            tmp.write_text(json.dumps(data, separators=(",", ":")))
            tmp.replace(TESTS)
        self.reply(201, json.dumps(rec).encode(), "NONE")

    def usage_post(self):
        n = self.body_length(8192)
        if n is None:
            return self.send_error(413)
        ip, now = self.visitor_ip(), time.time()
        hits = [t for t in USAGE_RATE.get(ip, []) if now - t < 3600]
        if len(hits) >= 300:
            return self.send_error(429)
        USAGE_RATE[ip] = hits + [now]
        try:
            rec = usage_stats.clean(json.loads(self.rfile.read(n)))
        except ValueError:
            rec = None
        if not rec:
            return self.send_error(400)
        ua = self.headers.get("User-Agent", "")
        os_, br = usage_stats.ua_info(ua)
        rec = {"t": int(now), "v": self.visitor_id(), "dev": device(ua), "os": os_, "br": br, **rec}
        with USAGE_LOCK:
            with USAGE.open("a") as f:
                f.write(json.dumps(rec, ensure_ascii=False, separators=(",", ":")) + "\n")
        self.send_response(204)
        self.end_headers()

    def proxy(self, table, query):
        if table not in ALLOWED or len(query) > 2500:  # address search sends long regexes
            return self.send_error(403, "Table not allowed")
        key = table + query
        hit = CACHE.get(key)
        if hit and time.time() - hit[0] < TTL:
            return self.reply(hit[1], hit[2], "HIT")
        # uncached: limit how hard one visitor can make us hit the government server
        ip, now = self.visitor_ip(), time.time()
        hits = [t for t in UPSTREAM_RATE.get(ip, []) if now - t < 3600]
        if len(hits) >= UPSTREAM_PER_HOUR:
            return self.reply(429, b'{"error":"too many requests, try again later"}', "LIMIT")
        UPSTREAM_RATE[ip] = hits + [now]
        if not UPSTREAM_SLOTS.acquire(timeout=20):
            return self.reply(503, b'{"error":"busy, try again"}', "BUSY")
        try:
            req = urllib.request.Request(UPSTREAM + key, headers={"User-Agent": "broadband-map-proxy/1.0", "Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=15) as r:
                status, body = r.status, r.read(20 * 1024 * 1024)
        except urllib.error.HTTPError as e:
            status, body = e.code, e.read(1024 * 1024)
        except Exception as e:  # network error / timeout
            return self.reply(502, f'{{"error":"upstream unavailable: {type(e).__name__}"}}'.encode(), "ERR")
        finally:
            UPSTREAM_SLOTS.release()
        if status == 200:
            cache_put(key, status, body)
        self.reply(status, body, "MISS")

    def reply(self, status, body, cache):
        use_gzip = len(body) > 1024 and self.accepts_gzip()
        if use_gzip:
            body = gzip.compress(body, 5)
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Vary", "Accept-Encoding")
        if use_gzip:
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Cache", cache)
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        if args and any(p in str(args[0]) for p in ("/api/", "/speedtests", "/usage", "/stats")):
            return
        super().log_message(fmt, *args)


class Server(http.server.ThreadingHTTPServer):
    """Thread per connection, but with a ceiling so a flood of idle connections can't exhaust the Pi."""
    daemon_threads = True
    request_queue_size = 64

    def __init__(self, *a, **kw):
        super().__init__(*a, **kw)
        self.active = threading.BoundedSemaphore(MAX_CONNECTIONS)

    def process_request(self, request, client_address):
        if not self.active.acquire(blocking=False):
            return self.shutdown_request(request)
        super().process_request(request, client_address)

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.active.release()


MILESTONES = Milestones()

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--host", default="127.0.0.1", help="use 0.0.0.0 to open it to your LAN")
    ap.add_argument("--test-notify", action="store_true", help="send a test notification and exit")
    a = ap.parse_args()
    if a.test_notify:
        if not NOTIFY_ON:
            raise SystemExit("Notifications are off (BBMAP_NOTIFY=off).")
        notify("Broadband map test", f"Notifications work. {len(MILESTONES.all):,} people have visited so far.", "white_check_mark")
        time.sleep(5)
        raise SystemExit(0)
    srv = Server((a.host, a.port), Handler)
    print(f"Broadband map: http://{'localhost' if a.host in ('127.0.0.1', '0.0.0.0') else a.host}:{a.port}/")
    print(f"Visitor stats: http://localhost:{a.port}/stats?key={STATS_KEY}", flush=True)
    if NOTIFY_ON:
        print(f"Milestone alerts: subscribe to topic  bbmap-{NTFY_TOPIC}  in the ntfy app ({NTFY_URL})", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
