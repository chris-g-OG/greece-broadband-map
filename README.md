<div align="center">

<img src="og.jpg" alt="Greece Broadband Map" width="100%">

Fiber, copper and mobile broadband coverage in Greece, based on official EETT data.

[Live map](https://rpi.tailc298e5.ts.net/) · [License](#license)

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

## Data

Coverage comes from [broadband-assist.gov.gr](https://www.broadband-assist.gov.gr/) (EETT),
loaded live. Coverage is indicative and should be confirmed with the provider. Basemap by
[OpenFreeMap](https://openfreemap.org) / © OpenStreetMap contributors, imagery © Esri,
speed tests via Cloudflare.

## License

[AGPL-3.0](LICENSE). Modified versions run as a network service must make their source available.

Security issues can be reported privately via [GitHub advisories](https://github.com/chris-g-OG/greece-broadband-map/security/advisories/new).
