<div align="center">

<img src="og.jpg" alt="Greece Broadband Map" width="100%">

<br>

**Is fiber at your building yet?** Fiber, copper and mobile coverage for every address in Greece,<br>
with real speed tests from people near you.

[**Open the map →**](https://rpi.tailc298e5.ts.net/)

<br>

![Python](https://img.shields.io/badge/python-3.10+-0e1524?style=flat-square&logo=python&logoColor=38bdf8)
![Dependencies](https://img.shields.io/badge/dependencies-0-0e1524?style=flat-square)
![MapLibre](https://img.shields.io/badge/maplibre-gl-0e1524?style=flat-square&logo=maplibre&logoColor=38bdf8)
![License](https://img.shields.io/badge/license-AGPL--3.0-0e1524?style=flat-square)

</div>

<br>

<img src="docs/screenshot.png" alt="Fiber, copper and mobile coverage over central Athens" width="100%">

## Features

- **Fiber, building by building.** Every FTTH/B point, marked connected or only passed.
- **Copper / VDSL.** Max speed per street cabinet (KV), searchable by cabinet ID.
- **Mobile.** 3G/4G/5G max download on a 1 km to 100 m grid.
- **Address report.** One click: what you can get, from whom, and how fast.
- **Speed tests.** Run one in the browser, compare with what your plan claims, see results near you.
- **Areas.** Rank every municipality by fiber rollout and watch it spread over time.
- **Saved places.** Pin addresses and get flagged when their coverage changes.

## Quick start

```sh
git clone https://github.com/chris-g-OG/greece-broadband-map
cd greece-broadband-map
python3 serve.py
```

Open <http://localhost:8765>. Standard library only, nothing to install.

## How it works

```
browser ──► serve.py ──► broadband-assist.gov.gr/api
              │
              ├─ static files (allow-list only)
              ├─ API proxy, cached 6 h
              ├─ speed-test results
              └─ private /stats page
```

The government API sends a broken CORS header, so browsers can't call it directly.
`serve.py` forwards a fixed allow-list of tables and caches the answers.

## Self-hosting

<details>
<summary><b>Run as a service</b></summary>

<br>

A sandboxed systemd user unit: read-only code, write access only to `data/`, no privileges.

```ini
# ~/.config/systemd/user/broadband-map.service
[Unit]
Description=Broadband map
After=network-online.target

[Service]
WorkingDirectory=%h/greece-broadband-map
ExecStart=/usr/bin/python3 %h/greece-broadband-map/serve.py --port 8765
Restart=always
ProtectHome=tmpfs
BindReadOnlyPaths=%h/greece-broadband-map
BindPaths=%h/greece-broadband-map/data
ProtectSystem=strict
PrivateTmp=yes
PrivateDevices=yes
NoNewPrivileges=yes
CapabilityBoundingSet=
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
SystemCallFilter=@system-service
UMask=0077

[Install]
WantedBy=default.target
```

```sh
systemctl --user enable --now broadband-map
loginctl enable-linger $USER   # keep running after logout
```

</details>

<details>
<summary><b>Put it online over HTTPS</b></summary>

<br>

Keep `serve.py` on `127.0.0.1` and let a tunnel handle TLS, so no ports open on your router.

```sh
tailscale funnel --bg 8765                                     # Tailscale
cloudflared tunnel --url http://localhost:8765                 # or Cloudflare
```

</details>

<details>
<summary><b>Visitor stats and phone alerts</b></summary>

<br>

On first run the server prints a private stats link (`/stats?key=…`). Visitors are counted
by a salted hash of their IP; raw IPs are never stored.

Install the [ntfy](https://ntfy.sh) app and subscribe to the topic printed at startup
(also shown on the stats page). You'll get a push at 100, 250, 500, 1,000 … visitors, and
on busy days.

```sh
python3 serve.py --test-notify      # check it works
BBMAP_NOTIFY=off python3 serve.py   # turn alerts off
NTFY_URL=https://ntfy.example.com   # use your own ntfy server
```

</details>

## Security

- Only allow-listed files are served. Code, secrets and logs return 404.
- Strict Content-Security-Policy, HSTS, `nosniff`, no framing, no referrer leaks from `/stats`.
- Rate limits on speed tests, usage events and uncached API calls. Capped connections and upstream concurrency.
- Request bodies are size-limited and validated. Speed-test locations are snapped to ~100 m.
- Usage tracking sends no search text or locations, and is skipped under Do Not Track / GPC.

Found a vulnerability? Please open a private
[security advisory](https://github.com/chris-g-OG/greece-broadband-map/security/advisories/new)
rather than a public issue.

## Data

Coverage comes from [broadband-assist.gov.gr](https://www.broadband-assist.gov.gr/) (EETT),
loaded live. It's indicative: confirm with your provider. Basemap by
[OpenFreeMap](https://openfreemap.org) / © OpenStreetMap contributors, imagery © Esri,
speed tests via Cloudflare.

## License

[AGPL-3.0](LICENSE). Use, change and share it freely. If you run a modified version
as a public website, you must publish your source too.
