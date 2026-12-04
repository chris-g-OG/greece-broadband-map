"""Usage analytics for the broadband map: validate what usage.js sends, and render it for /stats.

Records (one JSON line each in data/usage.jsonl):
  {"t": unix time, "v": salted visitor hash, "s": per-tab session id,
   "dev": mobile|tablet|desktop, "os": ..., "br": ..., "m": {screen/arrival info}?, "e": [[event, value, secs], ...]}
Nothing here stores IPs, search text or map positions.
"""
import datetime as dt
import html
import json
import re
import statistics
from collections import Counter, defaultdict

EVENT_RE = re.compile(r"^[a-z_]{1,24}$")
SID_RE = re.compile(r"^[a-z0-9]{4,16}$")
CTRL = re.compile(r"[\x00-\x1f\x7f]")
META_TYPES = {"sw": int, "sh": int, "vw": int, "vh": int, "dpr": float, "touch": bool, "pwa": bool, "lang": str,
              "net": str, "dark": bool, "ref": str, "link": bool, "view": bool, "ret": bool}

# Events that only describe the page, not something the person did
PASSIVE = {"view", "load_ms", "map_ready", "end", "js_error", "api_fail"}

LABELS = {
    "map_tap": "Tapped / clicked the map", "report": "Checked a spot (report opened)", "tab": "Switched panel tab",
    "search_type": "Typed in search", "search_pick": "Picked a search suggestion", "search_enter": "Pressed Enter to search",
    "locate": "Used “My location”", "check_center": "Used “Check map center”", "layer": "Toggled a map layer",
    "opacity": "Moved an opacity slider", "min_speed": "Moved a min-speed slider", "fiber_filter": "Used fiber filter",
    "basemap": "Changed basemap", "theme": "Toggled dark mode", "area_open": "Opened area (municipality) stats",
    "area_sort": "Re-sorted area ranking", "area_show_all": "Expanded area ranking", "areas_layer": "Toggled areas layer",
    "timeline_play": "Played fiber timeline", "speedtest_start": "Started a speed test", "speedtest_done": "Finished a speed test",
    "speedtest_conn": "Picked connection type for test", "speedtest_rejected": "Speed test rejected by server",
    "save_place": "Saved a place", "saved_open": "Opened a saved place", "saved_delete": "Deleted a saved place",
    "saved_check_all": "Re-checked all saved places", "notif_enable": "Enabled notifications", "copy_link": "Copied share link",
    "cabinet": "Looked at street cabinet / exchange", "panel_open": "Opened the side panel", "panel_close": "Closed the side panel",
    "pin_clear": "Cleared the pin", "hud_area": "Tapped the area stats bar",
}


# ---------------------------------------------------------------- user agent
def ua_info(ua: str) -> tuple[str, str]:
    u = ua or ""
    if re.search(r"iPhone|iPod", u): os_ = "iOS"
    elif "iPad" in u: os_ = "iPadOS"
    elif "Android" in u: os_ = "Android"
    elif "CrOS" in u: os_ = "ChromeOS"
    elif "Windows" in u: os_ = "Windows"
    elif "Macintosh" in u: os_ = "macOS"
    elif "Linux" in u: os_ = "Linux"
    else: os_ = "Other"
    checks = [  # in-app browsers first: they tell you where the link was shared
        (r"FBAN/Messenger|FB_IAB/MESSENGER|MessengerForiOS", "Messenger (in-app)"),
        (r"Instagram", "Instagram (in-app)"), (r"FBAN|FBAV|FB_IAB", "Facebook (in-app)"),
        (r"Viber", "Viber (in-app)"), (r"musical_ly|TikTok|BytedanceWebview", "TikTok (in-app)"),
        (r"LinkedInApp", "LinkedIn (in-app)"), (r"Snapchat", "Snapchat (in-app)"), (r"Twitter|XApp", "X/Twitter (in-app)"),
        (r"Telegram", "Telegram (in-app)"), (r"WhatsApp", "WhatsApp (in-app)"), (r"GSA/", "Google app"),
        (r"EdgA?/|EdgiOS", "Edge"), (r"SamsungBrowser", "Samsung Internet"), (r"OPR/|Opera|OPiOS", "Opera"),
        (r"Firefox|FxiOS", "Firefox"), (r"CriOS", "Chrome"), (r"; wv\)", "Android WebView (in-app)"),
        (r"Chrome/", "Chrome"), (r"Safari/", "Safari"),
    ]
    br = next((name for pat, name in checks if re.search(pat, u)), "Other")
    return os_, br


# ---------------------------------------------------------------- input validation
def clean(d) -> dict | None:
    """Validate a batch from usage.js. Returns {"s","m"?,"e"} or None if it's junk."""
    if not isinstance(d, dict) or not isinstance(d.get("s"), str) or not SID_RE.match(d["s"]):
        return None
    out = {"s": d["s"], "e": []}
    m = d.get("m")
    if isinstance(m, dict):
        mm = {}
        for k, typ in META_TYPES.items():
            v = m.get(k)
            if v is None:
                continue
            try:
                if typ is bool: mm[k] = bool(v)
                elif typ is int: mm[k] = max(0, min(int(v), 20000))
                elif typ is float: mm[k] = max(0.0, min(round(float(v), 1), 10.0))
                else: mm[k] = CTRL.sub("", str(v))[:60]
            except (TypeError, ValueError):
                pass
        out["m"] = mm
    for item in (d.get("e") or [])[:60]:
        if not (isinstance(item, list) and len(item) == 3 and isinstance(item[0], str) and EVENT_RE.match(item[0])):
            continue
        v = item[1]
        v = None if v is None else CTRL.sub("", str(v))[:80]
        try:
            secs = max(0, min(int(item[2]), 86400))
        except (TypeError, ValueError):
            secs = 0
        out["e"].append([item[0], v, secs])
    return out if out["e"] or out.get("m") else None


# ---------------------------------------------------------------- aggregation
class Session:
    __slots__ = ("key", "v", "dev", "os", "br", "t0", "t1", "meta", "events", "_loads")

    def __init__(self, key, rec):
        self.key, self.v, self.dev, self.os, self.br = key, rec["v"], rec["dev"], rec["os"], rec["br"]
        self.t0 = self.t1 = rec["t"]
        self.meta, self.events, self._loads = {}, [], [0]

    def add(self, rec):
        self.t1 = max(self.t1, rec["t"])
        self.t0 = min(self.t0, rec["t"])
        if rec.get("m") and not self.meta:   # the first report of a page load describes the device
            self.meta = rec["m"]
            self.dev, self.os, self.br = rec["dev"], rec["os"], rec["br"]
        for name, val, _ in rec["e"]:
            if name == "view" and self.events:
                self._loads.append(0)
            if name == "end" and val:
                try:
                    self._loads[-1] = max(self._loads[-1], int(val.split("|")[0]))
                except ValueError:
                    pass
            self.events.append((name, val))

    @property
    def active(self) -> int:
        """Seconds the page was actually on screen (falls back to first→last report)."""
        a = sum(self._loads)
        return a if a else max(0, self.t1 - self.t0)

    @property
    def actions(self) -> list:
        return [(n, v) for n, v in self.events if n not in PASSIVE and not (n == "report" and v == "link")]

    def used(self, name) -> bool:
        return any(n == name for n, _ in self.events)


def load(path, since: float) -> list[Session]:
    sessions: dict[str, Session] = {}
    if not path.exists():
        return []
    with path.open() as f:
        for line in f:
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if r.get("t", 0) < since or r.get("dev") == "bot":
                continue
            key = r["v"] + r["s"]
            if key in sessions:
                sessions[key].add(r)
            else:
                sessions[key] = s = Session(key, r)
                s.add(r)
    return sorted(sessions.values(), key=lambda s: s.t0)


# ---------------------------------------------------------------- rendering helpers
e = html.escape


def fmt_secs(s) -> str:
    s = int(s)
    return f"{s}s" if s < 60 else f"{s // 60}m {s % 60:02d}s" if s < 3600 else f"{s // 3600}h {s % 3600 // 60:02d}m"


def pct(a, b) -> str:
    return f"{round(100 * a / b)}%" if b else "—"


def bar(a, b) -> str:
    w = round(100 * a / b) if b else 0
    return f'<div class=bar><i style="width:{w}%"></i><span>{pct(a, b)}</span></div>'


def table(head, rows, empty="No data yet") -> str:
    th = "".join(f"<th>{e(h)}</th>" for h in head)
    body = "".join("<tr>" + "".join(f"<td>{c}</td>" for c in r) + "</tr>" for r in rows)
    return f"<table><tr>{th}</tr>{body or f'<tr><td colspan={len(head)}>{e(empty)}</td></tr>'}</table>"


def count_table(title, counter: Counter, total, head="", limit=12) -> str:
    rows = [[e(str(k)), str(n), bar(n, total)] for k, n in counter.most_common(limit)]
    return f"<h3>{e(title)}</h3>" + table([head or title, "Sessions", "Share"], rows)


def median(xs):
    xs = [x for x in xs if x is not None]
    return statistics.median(xs) if xs else None


def width_bucket(w):
    if not w: return "unknown"
    for lim, name in ((360, "< 360 px (small phone)"), (400, "360–399 px (phone)"), (480, "400–479 px (large phone)"),
                      (768, "480–767 px (phablet / small tablet)"), (1024, "768–1023 px (tablet)"),
                      (1440, "1024–1439 px (laptop)")):
        if w < lim:
            return name
    return "≥ 1440 px (desktop)"


def flow(s: Session, limit=14) -> str:
    """Compact click path, e.g. 'map tap ×3 → report: map → tab: areas'."""
    steps = []
    for n, v in s.actions:
        label = n.replace("_", " ") + (f": {v}" if v else "")
        if steps and steps[-1][0] == label:
            steps[-1][1] += 1
        else:
            steps.append([label, 1])
    parts = [e(l) + (f" ×{c}" if c > 1 else "") for l, c in steps[:limit]]
    if len(steps) > limit:
        parts.append(f"… +{len(steps) - limit}")
    return " → ".join(parts) or '<span class=l>looked only (no taps)</span>'


# ---------------------------------------------------------------- the stats section
def render(sessions: list[Session], tz_offset_h: int = 0) -> str:
    if not sessions:
        return "<h2>How people use it</h2><p class=l>No usage data yet. It starts collecting as soon as someone opens the new version of the map.</p>"
    N = len(sessions)
    by_dev = defaultdict(list)
    for s in sessions:
        by_dev[s.dev].append(s)
    out = []

    # --- headline cards
    interacted = [s for s in sessions if s.actions]
    mobile = len(by_dev.get("mobile", [])) + len(by_dev.get("tablet", []))
    cards = [("Sessions", N), ("Phones & tablets", pct(mobile, N)), ("Median time on map", fmt_secs(median([s.active for s in sessions]) or 0)),
             ("Actually used it", pct(len(interacted), N)), ("Checked a spot", pct(sum(s.used("report") for s in sessions), N)),
             ("Came back again", pct(sum(1 for s in sessions if s.meta.get("ret")), N))]
    out.append("<h2>How people use it</h2><div class=g>" + "".join(
        f'<div class=c><div class=n>{e(str(n))}</div><div class=l>{e(l)}</div></div>' for l, n in cards) + "</div>")

    # --- phone vs desktop comparison
    rows = []
    for dev in ("mobile", "tablet", "desktop"):
        ss = by_dev.get(dev, [])
        if not ss:
            continue
        n = len(ss)
        rows.append([f"<b>{e(dev)}</b>", str(n), fmt_secs(median([s.active for s in ss]) or 0),
                     f"{statistics.mean(len(s.actions) for s in ss):.1f}",
                     pct(sum(1 for s in ss if s.actions), n), pct(sum(s.used("report") for s in ss), n),
                     pct(sum(s.used("search_type") for s in ss), n), pct(sum(s.used("locate") for s in ss), n),
                     pct(sum(s.used("speedtest_start") for s in ss), n)])
    out.append("<h3>Phones vs computers</h3>" + table(
        ["Device", "Sessions", "Median time", "Avg actions", "Used it", "Checked spot", "Searched", "My location", "Speed test"], rows))

    # --- funnel
    steps = [("Opened the map", N), ("Did anything (tap, search, toggle…)", len(interacted)),
             ("Checked a spot", sum(s.used("report") for s in sessions)),
             ("Started a speed test", sum(s.used("speedtest_start") for s in sessions)),
             ("Finished a speed test", sum(s.used("speedtest_done") for s in sessions)),
             ("Saved a place or copied the link", sum(s.used("save_place") or s.used("copy_link") for s in sessions))]
    out.append("<h3>Funnel</h3>" + table(["Step", "Sessions", "Of all"], [[e(l), str(n), bar(n, N)] for l, n in steps]))

    # --- features
    usage, total_uses = Counter(), Counter()
    mob_use, desk_use = Counter(), Counter()
    for s in sessions:
        names = {n for n, _ in s.actions}
        usage.update(names)
        (mob_use if s.dev != "desktop" else desk_use).update(names)
        total_uses.update(n for n, _ in s.actions)
    nm, nd = mobile, N - mobile
    rows = [[e(LABELS.get(k, k)), str(total_uses[k]), bar(n, N), pct(mob_use[k], nm), pct(desk_use[k], nd)]
            for k, n in usage.most_common()]
    out.append("<h3>Which features get used</h3>" + table(["Feature", "Times", "Sessions using it", "On phones", "On computers"], rows)
               + '<p class=l>Features nobody used don’t appear. “On phones” includes tablets.</p>')

    # --- detail counters
    def values(name):
        c = Counter()
        for s in sessions:
            c.update({v for n, v in s.events if n == name and v})
        return c
    src = Counter()
    for s in sessions:
        src.update(v or "other" for n, v in s.events if n == "report")
    src_names = {"map": "Tapped the map", "search": "Searched an address", "locate": "My location", "center": "Map center button",
                 "link": "Opened a shared link with a pin", "saved": "Saved places", "cabinet": "Cabinet / exchange", "other": "Other"}
    src = Counter({src_names.get(k, k): n for k, n in src.items()})
    out.append("<div class=two>" +
               "<div><h3>How they pick a spot (all reports)</h3>" + table(["Source", "Reports"], [[e(k), str(n)] for k, n in src.most_common()]) + "</div>" +
               "<div>" + count_table("Panel tabs opened", values("tab"), N, "Tab") + "</div></div>")
    out.append("<div class=two><div>" + count_table("Layers switched", values("layer"), N, "Layer") + "</div><div>" +
               count_table("Speed test results (type : Mbps)", values("speedtest_done"), N, "Result") + "</div></div>")

    # --- who / what device
    os_br = Counter(f"{s.os} · {s.br}" for s in sessions)
    widths = Counter(width_bucket(s.meta.get("vw")) for s in sessions)
    out.append("<h2>Devices & browsers</h2><div class=two><div>" + count_table("System · browser", os_br, N, "System · browser") +
               "</div><div>" + count_table("Screen width (viewport)", widths, N, "Width") + "</div></div>")
    langs = Counter((s.meta.get("lang") or "?").split("-")[0] for s in sessions)
    nets = Counter(s.meta.get("net") or "unknown" for s in sessions)
    out.append("<div class=two><div>" + count_table("Language", langs, N, "Language") + "</div><div>" +
               count_table("Network (as the browser reports it)", nets, N, "Network") + "</div></div>")
    inapp = sum(1 for s in sessions if "in-app" in s.br)
    flags = [("Opened inside an app (Facebook, Viber, …)", inapp), ("Arrived on a shared link with a pin", sum(1 for s in sessions if s.meta.get("link"))),
             ("Dark mode device", sum(1 for s in sessions if s.meta.get("dark"))), ("Installed as an app (home screen)", sum(1 for s in sessions if s.meta.get("pwa"))),
             ("Touch screen", sum(1 for s in sessions if s.meta.get("touch")))]
    out.append("<h3>Other</h3>" + table(["", "Sessions", "Share"], [[e(l), str(n), bar(n, N)] for l, n in flags]))

    # --- when
    hours = Counter(dt.datetime.fromtimestamp(s.t0).hour for s in sessions)
    peak = max(hours.values())
    cells = "".join(f'<div title="{h}:00 — {hours[h]} sessions"><i style="height:{round(100 * hours[h] / peak)}%"></i><span>{h}</span></div>' for h in range(24))
    wd = Counter(dt.datetime.fromtimestamp(s.t0).strftime("%a") for s in sessions)
    out.append(f"<h2>When</h2><h3>Sessions by hour of day (Pi’s local time)</h3><div class=hours>{cells}</div>"
               f"<p class=l>{e(', '.join(f'{d}: {wd[d]}' for d in ('Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun')))}</p>")

    # --- speed & errors
    rows = []
    for dev in ("mobile", "tablet", "desktop"):
        ss = by_dev.get(dev, [])
        if not ss:
            continue
        lm = median([int(v) for s in ss for n, v in s.events if n == "load_ms" and v and v.isdigit()])
        mr = median([int(v) for s in ss for n, v in s.events if n == "map_ready" and v and v.isdigit()])
        rows.append([e(dev), f"{lm / 1000:.1f}s" if lm else "—", f"{mr / 1000:.1f}s" if mr else "—"])
    errs = Counter(v for s in sessions for n, v in s.events if n == "js_error")
    api = Counter(v for s in sessions for n, v in s.events if n == "api_fail")
    out.append("<h2>Speed & problems</h2><div class=two><div><h3>Median load time</h3>" + table(["Device", "Page loaded", "Map ready"], rows) +
               "</div><div><h3>Errors people hit</h3>" + table(["Error", "Count"], [[e(k), str(n)] for k, n in (errs + Counter({f'Official API answered {k}': n for k, n in api.items()})).most_common(10)], "No errors 🎉") + "</div></div>")

    # --- recent sessions
    rows = []
    for s in sorted(sessions, key=lambda s: s.t0, reverse=True)[:40]:
        w = s.meta.get("vw")
        rows.append([dt.datetime.fromtimestamp(s.t0).strftime("%d %b %H:%M"),
                     f"{e(s.dev)}<div class=l>{e(s.os)} · {e(s.br)}{f' · {w}px' if w else ''}{' · returning' if s.meta.get('ret') else ''}{' · shared link' if s.meta.get('link') else ''}</div>",
                     fmt_secs(s.active), f'<div class=flow>{flow(s)}</div>'])
    out.append("<h2>Recent sessions</h2>" + table(["When", "Device", "Time", "What they did"], rows))
    return "\n".join(out)


CSS = """
h3{font-size:14px;margin:18px 0 0;opacity:.85}
.two{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:0 16px;max-width:900px}
.bar{position:relative;min-width:90px;height:18px;background:#8882;border-radius:4px;overflow:hidden}
.bar i{position:absolute;inset:0 auto 0 0;background:#3b82f6aa}.bar span{position:relative;padding-left:6px;font-size:12px;line-height:18px}
.hours{display:flex;gap:3px;align-items:flex-end;height:90px;max-width:900px;margin-top:8px}
.hours div{flex:1;height:100%;display:flex;flex-direction:column;justify-content:flex-end;align-items:center}
.hours i{display:block;width:100%;background:#3b82f6aa;border-radius:3px 3px 0 0;min-height:1px}.hours span{font-size:10px;opacity:.6}
.flow{font-size:12.5px;line-height:1.5}.periods a{margin-right:10px}.periods a.on{font-weight:700;text-decoration:none}
"""
