#!/bin/sh
set -eu

data=${1:?usage: migrations/5-run-limits.sh <data-dir>}
backup=.bak-5-run-limits

defs='
def run:
  if has("limits") then
    .minutes = .limits.minutes.value | .costNote = "of $\(.limits.usdPerRun.value)" | .meta.limits = .limits | del(.limits)
  else . end;
def line:
  (if (.saved | type) == "object" and (.saved | has("limits")) then
    .saved |= (.minutes = .limits.minutes.value | .costNote = "of $\(.limits.usdPerRun.value)" | del(.limits))
  else . end)
  | (if (.cleared | type) == "array" and (.cleared | index("limits")) then
    .cleared |= (map(select(. != "limits")) + ["minutes", "costNote"])
  else . end);
'

unpack() { node -e 'process.stdout.write(require("node:zlib").zstdDecompressSync(require("node:fs").readFileSync(process.argv[1])))' "$1"; }
pack() { node -e 'process.stdout.write(require("node:zlib").zstdCompressSync(require("node:fs").readFileSync(0)))'; }

replace() {
  [ -e "$1$backup" ] || cp -p "$1" "$1$backup"
  mv "$2" "$1"
}

migrate_trace() {
  plain=$1 out=$2
  changed=$(jq -nR "$defs"' [inputs | fromjson? | select(line != .)] | length' "$plain")
  [ "$changed" -gt 0 ] || return 1
  jq -R -r "$defs"' . as $raw | (fromjson? | . as $old | line | if . == $old then $raw else tojson end) // $raw' "$plain" >"$out"
}

for dir in "$data"/*/; do
  dir=${dir%/}
  if [ -f "$dir/run.json" ] && [ "$(jq "$defs"'run != .' "$dir/run.json")" = true ]; then
    jq "$defs"'run' "$dir/run.json" >"$dir/run.json.tmp"
    replace "$dir/run.json" "$dir/run.json.tmp"
  fi
  if [ -f "$dir/trace.jsonl" ] && migrate_trace "$dir/trace.jsonl" "$dir/trace.jsonl.tmp"; then
    replace "$dir/trace.jsonl" "$dir/trace.jsonl.tmp"
  fi
  if [ -f "$dir/trace.jsonl.zst" ]; then
    unpack "$dir/trace.jsonl.zst" >"$dir/trace.jsonl.plain"
    if migrate_trace "$dir/trace.jsonl.plain" "$dir/trace.jsonl.new"; then
      pack <"$dir/trace.jsonl.new" >"$dir/trace.jsonl.zst.tmp"
      replace "$dir/trace.jsonl.zst" "$dir/trace.jsonl.zst.tmp"
    fi
    rm -f "$dir/trace.jsonl.plain" "$dir/trace.jsonl.new"
  fi
done
