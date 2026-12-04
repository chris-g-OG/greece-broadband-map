<div align="center">

<img src="og.jpg" alt="Greece Broadband Map" width="100%">

Fiber, copper and mobile broadband coverage in Greece, based on official EETT data.

[Live map](https://rpi.tailc298e5.ts.net/) · [Self-hosting](#self-hosting) · [License](#license)

</div>

<img src="docs/screenshot.png" alt="Coverage layers over central Athens" width="100%">

## Features

- **Fiber (FTTH/B):** buildings passed by fiber, and whether they are connected.
- **Copper / VDSL:** maximum speed per street cabinet (KV), searchable by cabinet ID.
- **Mobile:** 3G/4G/5G maximum download speed on a 1 km to 100 m grid.
- **Address report:** available technologies, operators and speeds for a chosen point.
- **Speed tests:** in-browser test results compared with the advertised speed.
- **Areas:** per-municipality fiber statistics and their change over time.
- **Saved places:** stored addresses that are re-checked for coverage changes.

## Quick start

```sh
git clone https://github.com/chris-g-OG/greece-broadband-map
cd greece-broadband-map
python3 serve.py
```

Then open <http://localhost:8765>. Requires Python 3.10 or later; no other dependencies.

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

Example systemd user unit. The code is mounted read-only and only `data/` is writable.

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

`serve.py` listens on `127.0.0.1`. A tunnel provides HTTPS without opening router ports.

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

Milestone notifications (100, 250, 500, 1,000 … visitors, and busy days) are sent through
[ntfy](https://ntfy.sh). The topic is printed at startup and shown on the stats page.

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

Please report vulnerabilities through a private
[security advisory](https://github.com/chris-g-OG/greece-broadband-map/security/advisories/new).

## Data

Coverage comes from [broadband-assist.gov.gr](https://www.broadband-assist.gov.gr/) (EETT),
loaded live. Coverage is indicative and should be confirmed with the provider. Basemap by
[OpenFreeMap](https://openfreemap.org) / © OpenStreetMap contributors, imagery © Esri,
speed tests via Cloudflare.

## License

[AGPL-3.0](LICENSE). Modified versions run as a network service must make their source available.
