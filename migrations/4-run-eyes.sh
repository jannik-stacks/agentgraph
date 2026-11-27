#!/bin/sh
set -eu

data=${1:?usage: migrations/4-run-eyes.sh <data-dir>}
backup=.bak-4-run-eyes

defs='
def reaction: {issue: .issue} + (.undo | {comment, review} | with_entries(select(.value != null)));
def run:
  if has("eyes") then .meta.defaults.reactions = [.eyes | reaction] | del(.eyes) else . end;
def line:
  (if (.saved | type) == "object" then .saved |= del(.eyes) else . end)
  | (if (.cleared | type) == "array" then .cleared |= map(select(. != "eyes")) | if .cleared == [] then del(.cleared) else . end else . end);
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
