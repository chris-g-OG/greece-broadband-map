# Greece Broadband Map

Check if fiber has reached your building, see real speeds near you, and compare
copper and mobile coverage across Greece.

Coverage data comes from the public
[broadband-assist.gov.gr](https://www.broadband-assist.gov.gr/) portal. Speed tests
run against Cloudflare's speed-test endpoints.

## Run it

Needs Python 3.10+ and nothing else (standard library only).

```sh
python3 serve.py            # http://localhost:8765
python3 serve.py --host 0.0.0.0 --port 8765
```

`serve.py` serves the page and proxies the broadband-assist API, whose duplicated
CORS header blocks direct browser calls. On first run it creates `data/.stats_key`;
open `/stats?key=<that key>` for visitor counts.

## Layout

| File | What it is |
| --- | --- |
| `index.html` | The map: layers, basemaps, report tab |
| `features.js` | Areas, cabinets, saved addresses, speed tests |
| `usage.js`, `usage_stats.py` | Anonymous usage tracking and the stats page |
| `serve.py` | Static server, API proxy, speed-test storage |
| `data/` | Municipalities, cabinets, fiber history |
