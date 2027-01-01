#!/bin/sh
# AtlasForge Martin supervisor: hot-reload equivalent for pinned
# Martin v0.15.0, which does not watch tile directories itself
# (MBTiles watching landed in Martin 1.8.0, PMTiles in 1.11.0).
#
# Behaviour:
# - Runs `martin --config $MARTIN_CONFIG` as a child process.
# - Every $MARTIN_WATCH_INTERVAL_SECONDS (default 2) fingerprints
#   *.pmtiles / *.mbtiles (name + size + mtime) in $MARTIN_WATCH_DIRS
#   (colon-separated, default the three dirs in deploy/martin.yaml).
# - When the fingerprint changes and then stays stable for one more
#   interval (publish finished; publishers rename atomically from a
#   temp name that does not match *.pmtiles/*.mbtiles), it SIGTERMs
#   the child and starts a fresh Martin in the SAME container. The
#   container, its network namespace and bind mounts never restart;
#   tile serving pauses only for Martin's own startup (sub-second to
#   a few seconds). Previously published packages are never deleted
#   by this script, so rollback = point the style/registry back at
#   the old package id (still served), or remove the bad file and let
#   the watcher reload again.
# - If Martin exits on its own (e.g. a corrupt new package), it is
#   restarted after a short backoff and the failure stays visible in
#   the container log + healthcheck; removing/fixing the bad file
#   triggers another reload. It never silently serves a stale catalog
#   while claiming success: every reload is logged with its reason.
set -u

MARTIN_BIN="${MARTIN_BIN:-martin}"
MARTIN_CONFIG="${MARTIN_CONFIG:-/etc/atlasforge/martin.yaml}"
WATCH_DIRS="${MARTIN_WATCH_DIRS:-/data/pmtiles:/data/mbtiles:/data/textures}"
INTERVAL="${MARTIN_WATCH_INTERVAL_SECONDS:-2}"

case "$INTERVAL" in
  ''|*[!0-9]*)
    echo "[atlas-martin] invalid MARTIN_WATCH_INTERVAL_SECONDS='$INTERVAL', using 2" >&2
    INTERVAL=2
    ;;
esac
if [ "$INTERVAL" -lt 1 ]; then INTERVAL=1; fi

if ! command -v "$MARTIN_BIN" >/dev/null 2>&1; then
  if [ -x /usr/local/bin/martin ]; then
    MARTIN_BIN=/usr/local/bin/martin
  else
    echo "[atlas-martin] martin binary not found (MARTIN_BIN=$MARTIN_BIN)" >&2
    exit 127
  fi
fi

fingerprint() {
  # name|size|mtime per package file, sorted; missing dirs are empty.
  old_ifs=$IFS
  IFS=:
  # shellcheck disable=SC2086
  set -- $WATCH_DIRS
  IFS=$old_ifs
  for dir in "$@"; do
    [ -d "$dir" ] || continue
    find "$dir" -maxdepth 1 -type f \
      \( -name '*.pmtiles' -o -name '*.mbtiles' \) -print 2>/dev/null
  done | sort | while IFS= read -r file; do
    # GNU stat (Debian-based Martin image); fall back to ls -l so a
    # different userland degrades to coarser change detection, loudly.
    stat -c '%n|%s|%Y' "$file" 2>/dev/null || ls -l "$file"
  done
}

child_pid=""
reload_count=0

start_martin() {
  echo "[atlas-martin] starting: $MARTIN_BIN --config $MARTIN_CONFIG (reload #$reload_count)"
  "$MARTIN_BIN" --config "$MARTIN_CONFIG" &
  child_pid=$!
}

stop_martin() {
  if [ -n "$child_pid" ] && kill -0 "$child_pid" 2>/dev/null; then
    kill -TERM "$child_pid" 2>/dev/null || true
    # Bounded wait, then SIGKILL: a wedged tile process must not block
    # a publish reload forever.
    waited=0
    while kill -0 "$child_pid" 2>/dev/null && [ "$waited" -lt 10 ]; do
      sleep 1
      waited=$((waited + 1))
    done
    if kill -0 "$child_pid" 2>/dev/null; then
      echo "[atlas-martin] martin did not exit on SIGTERM, sending SIGKILL" >&2
      kill -KILL "$child_pid" 2>/dev/null || true
    fi
  fi
  if [ -n "$child_pid" ]; then
    wait "$child_pid" 2>/dev/null || true
    child_pid=""
  fi
}

shutdown() {
  echo "[atlas-martin] shutdown signal received, stopping martin"
  stop_martin
  exit 0
}
trap shutdown TERM INT

current_fp="$(fingerprint)"
echo "[atlas-martin] watching $WATCH_DIRS every ${INTERVAL}s; initial packages:"
printf '%s\n' "$current_fp" | sed 's/^/[atlas-martin]   /'
start_martin

while true; do
  sleep "$INTERVAL"

  if ! kill -0 "$child_pid" 2>/dev/null; then
    wait "$child_pid" 2>/dev/null
    status=$?
    echo "[atlas-martin] martin exited unexpectedly (status $status); " \
      "restarting in ${INTERVAL}s (check for a corrupt package above)" >&2
    sleep "$INTERVAL"
    current_fp="$(fingerprint)"
    reload_count=$((reload_count + 1))
    start_martin
    continue
  fi

  new_fp="$(fingerprint)"
  if [ "$new_fp" != "$current_fp" ]; then
    # Debounce: only reload once the directory is stable for a full
    # interval, so a multi-file publish reloads once, not per file.
    echo "[atlas-martin] tile package change detected, waiting for publish to settle"
    while true; do
      sleep "$INTERVAL"
      settled_fp="$(fingerprint)"
      if [ "$settled_fp" = "$new_fp" ]; then
        break
      fi
      new_fp="$settled_fp"
    done
    echo "[atlas-martin] reloading martin in-place (container not restarted); packages now:"
    printf '%s\n' "$new_fp" | sed 's/^/[atlas-martin]   /'
    stop_martin
    current_fp="$new_fp"
    reload_count=$((reload_count + 1))
    start_martin
  fi
done
