#!/usr/bin/env bash
# Health, stats and update check for the broadband map.
#
#   tools/status.sh            full report
#   tools/status.sh --notify   also push an ntfy alert if a check fails (for cron)
#
# Exit code: 0 if every check passed, 1 if anything failed.

set -u
DIR="$(cd "$(dirname "$0")/.." && pwd)"      # project folder (this script lives in tools/)
DATA="$DIR/data"
PORT="${BBMAP_PORT:-8765}"
SERVICE="broadband-map"
# Public address: taken from the og:url tag in index.html unless BBMAP_URL is set.
URL="${BBMAP_URL:-$(grep -o 'og:url" content="[^"]*' "$DIR/index.html" | cut -d'"' -f3)}"
URL="${URL%/}"
HOST="${URL#https://}"

# ---------- output helpers ----------
if [ -t 1 ]; then G=$'\e[32m'; R=$'\e[31m'; Y=$'\e[33m'; D=$'\e[2m'; B=$'\e[1m'; N=$'\e[0m'; else G= R= Y= D= B= N=; fi
FAILED=()
ok()   { printf "  ${G}✓${N} %-18s %s\n" "$1" "$2"; }
warn() { printf "  ${Y}!${N} %-18s %s\n" "$1" "$2"; }
bad()  { printf "  ${R}✗${N} %-18s %s\n" "$1" "$2"; FAILED+=("$1: $2"); }
info() { printf "    %-18s %s\n" "$1" "$2"; }
head_() { printf "\n${B}%s${N}\n" "$1"; }

# ---------- 1. the service (systemd keeps serve.py running) ----------
head_ "Service"
if systemctl --user is-active --quiet "$SERVICE"; then
  since=$(systemctl --user show "$SERVICE" -p ActiveEnterTimestamp --value)
  restarts=$(systemctl --user show "$SERVICE" -p NRestarts --value)
  pid=$(systemctl --user show "$SERVICE" -p MainPID --value)
  mem=$(( $(awk '/VmRSS/ {print $2}' "/proc/$pid/status" 2>/dev/null || echo 0) * 1024 ))
  ok "serve.py" "running since $since"
  [ "${restarts:-0}" -gt 0 ] && warn "restarts" "$restarts (it crashed and systemd restarted it)" || info "restarts" "0"
  [[ "$mem" =~ ^[0-9]+$ ]] && info "memory" "$((mem / 1024 / 1024)) MB"
else
  bad "serve.py" "not running. Start it: systemctl --user start $SERVICE"
fi

# ---------- 2. can people reach it? ----------
head_ "Web"
# check NAME URL: fetch a URL and report HTTP status and response time
check() {
  local out code t
  out=$(curl -s -o /dev/null -w '%{http_code} %{time_total}' --max-time 20 "$2") || out="000 0"
  read -r code t <<<"$out"
  if [ "$code" = 200 ]; then ok "$1" "HTTP $code in $(awk -v t="$t" 'BEGIN { printf "%d", t * 1000 }') ms"
  else bad "$1" "HTTP $code ($2)"; fi
}
check "local" "http://127.0.0.1:$PORT/"
check "public (HTTPS)" "$URL/"
# a tiny real query: goes Pi -> broadband-assist.gov.gr and back (may be served from cache)
check "gov.gr data" "http://127.0.0.1:$PORT/api/a4a_wiredservice_distinct?limit=1"

# the HTTPS certificate (Tailscale renews it automatically, this just confirms it)
end=$(echo | timeout 10 openssl s_client -connect "$HOST:443" -servername "$HOST" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)
if [ -n "$end" ]; then
  days=$(( ($(date -d "$end" +%s) - $(date +%s)) / 86400 ))
  [ "$days" -gt 7 ] && ok "certificate" "valid for $days more days" || bad "certificate" "expires in $days days"
else
  bad "certificate" "could not read it from $HOST"
fi

if tailscale funnel status 2>/dev/null | grep -q "Funnel on"; then ok "funnel" "on → $URL"
else bad "funnel" "off. Turn it on: tailscale funnel --bg $PORT"; fi

# ---------- 3. visitors (read from the log files serve.py writes) ----------
head_ "Visitors"
if [ -f "$DATA/visits.jsonl" ]; then
  midnight=$(date -d "today 00:00" +%s); week=$(( $(date +%s) - 7 * 86400 ))
  # each line is one page view: {"t": time, "v": visitor hash, "dev": device, "ref": referrer}
  jq -rs --argjson m "$midnight" --argjson w "$week" '
    map(select(.dev != "bot")) as $h
    | [ ($h | map(select(.t >= $m)) | map(.v) | unique | length),
        ($h | map(select(.t >= $w)) | map(.v) | unique | length),
        ($h | map(.v) | unique | length),
        ($h | length) ] | @tsv' "$DATA/visits.jsonl" |
  while IFS=$'\t' read -r today wk all views; do
    info "today" "$today people"
    info "last 7 days" "$wk people"
    info "all time" "$all people, $views page views"
  done
  top=$(jq -rs 'map(select(.dev != "bot") | if .ref == "" then "direct / shared link" else .ref end)
        | group_by(.) | map("\(length) \(.[0])") | sort_by(-(split(" ")[0] | tonumber)) | .[:3] | join(", ")' "$DATA/visits.jsonl")
  info "came from" "$top"
else
  warn "visits" "no visits logged yet"
fi
[ -f "$DATA/speedtests.json" ] && info "speed tests" "$(jq length "$DATA/speedtests.json") submitted"
if [ -f "$DATA/.milestones.json" ]; then
  reached=$(jq .total "$DATA/.milestones.json")
  info "last milestone" "$reached people (alerts via ntfy topic bbmap-$(tr _ - <"$DATA/.ntfy_topic" 2>/dev/null))"
fi

# ---------- 4. the Raspberry Pi itself ----------
head_ "Raspberry Pi"
info "uptime" "$(uptime -p | sed 's/^up //')  (booted $(uptime -s))"
read -r l1 l5 l15 _ </proc/loadavg; cores=$(nproc)
info "load" "$l1 / $l5 / $l15  (1/5/15 min, $cores cores)"
temp=$(($(cat /sys/class/thermal/thermal_zone0/temp) / 1000))
[ "$temp" -lt 75 ] && ok "temperature" "${temp}°C" || bad "temperature" "${temp}°C (throttles at 80°C, check cooling)"
if command -v vcgencmd >/dev/null; then
  th=$(vcgencmd get_throttled 2>/dev/null | cut -d= -f2)
  case "$th" in
    0x0) ok "power" "no under-voltage or throttling" ;;
    "")  ;;
    *)   warn "power" "throttled=$th (weak power supply or overheating, now or since boot)" ;;
  esac
fi
info "memory" "$(free -m | awk '/Mem:/ {printf "%d of %d MB used", $3, $2}')"
disk=$(df -P "$DIR" | awk 'NR==2 {print $5+0}')
[ "$disk" -lt 90 ] && ok "disk" "$disk% used" || bad "disk" "$disk% used"
info "data folder" "$(du -sh "$DATA" | cut -f1)"

# ---------- 5. updates ----------
head_ "Updates"
# apt's package lists are refreshed by the system daily; this reads them without sudo
n=$(apt list --upgradable 2>/dev/null | grep -c /)
stamp=$(stat -c %Y /var/lib/apt/lists/partial 2>/dev/null || echo 0)
age=$(( ($(date +%s) - stamp) / 86400 ))
if [ "$n" -eq 0 ]; then ok "system packages" "up to date (lists checked $age days ago)"
else warn "system packages" "$n upgradable. Run: sudo apt update && sudo apt full-upgrade"; fi
[ -f /var/run/reboot-required ] && warn "reboot" "needed to finish updates: sudo reboot" || ok "reboot" "not needed"

cd "$DIR"
if git rev-parse --git-dir >/dev/null 2>&1; then
  git fetch -q origin 2>/dev/null
  dirty=$(git status --porcelain | wc -l)
  ahead=$(git rev-list --count '@{u}..HEAD' 2>/dev/null || echo "?")
  behind=$(git rev-list --count 'HEAD..@{u}' 2>/dev/null || echo "?")
  info "code" "$(git log -1 --format='%h %s (%cr)')"
  [ "$dirty" -gt 0 ] && warn "local changes" "$dirty uncommitted file(s)"
  [ "$ahead" != 0 ] && warn "not pushed" "$ahead commit(s). Run: git push"
  [ "$behind" != 0 ] && warn "behind GitHub" "$behind commit(s). Run: git pull && systemctl --user restart $SERVICE"
  [ "$dirty" -eq 0 ] && [ "$ahead" = 0 ] && [ "$behind" = 0 ] && ok "github" "in sync"
fi

# ---------- result ----------
echo
if [ ${#FAILED[@]} -eq 0 ]; then
  printf "${G}All checks passed.${N}\n"
  exit 0
fi
printf "${R}%d check(s) failed.${N}\n" ${#FAILED[@]}
if [ "${1:-}" = "--notify" ] && [ -f "$DATA/.ntfy_topic" ]; then
  curl -s -o /dev/null --max-time 10 -H "Title: Broadband map: ${#FAILED[@]} check(s) failed" -H "Tags: warning" \
    -d "$(printf '%s\n' "${FAILED[@]}")" "${NTFY_URL:-https://ntfy.sh}/bbmap-$(tr _ - <"$DATA/.ntfy_topic")"
fi
exit 1
