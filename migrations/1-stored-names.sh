#!/bin/sh
set -eu

data=${1:?usage: migrations/1-stored-names.sh <data-dir>}
backup=.bak-1-stored-names

defs='
def rename($from; $to): if has($from) then .[$to] = .[$from] | del(.[$from]) else . end;
def names: {said: "replyTo", seen: "eventCursor", base: "stackBase", by: "parent", owed: "pendingChecks", unshown: "statusUnsynced"};
def session: if type == "object" then map_values(rename("seen"; "newsCursor")) else . end;
def run:
  reduce (names | to_entries[]) as $n (.; rename($n.key; $n.value))
  | if .answers then .answers |= map(rename("asked"; "question") | rename("said"; "answer")) else . end
  | if .sessions then .sessions |= session else . end
  | if .judges then .judges |= session else . end;
def request:
  (capture("^:(?<command>\\S+)") // {}) as $m
  | (if $m.command then .[($m.command | length) + 1:] else . end | sub("^[\\s,:]+"; "") | sub("\\s+$"; "")) as $text
  | (if $m.command then {command: $m.command} else {} end) + {text: $text};
def tell($issue):
  .at as $at
  | .told as $t
  | if $issue == null then error("a told line in a run without an issue") else . end
  | del(.told)
  | .event = {
      id: "tell-\($at)", issue: $issue, kind: "comment", actor: $t.by, bot: false, trusted: true, at: $at, source: "run",
      comment: {id: "", author: $t.by, body: $t.text, agentRequest: ($t.text | request), at: $at}
    };
def line($issue):
  (if (.event | type) == "object" and (.event | has("type")) then rename("event"; "sessionEvent") else . end)
  | rename("spoken"; "event")
  | (if has("told") then tell($issue) else . end)
  | (if has("heard") then rename("heard"; "hook") | .hook |= rename("does"; "move") else . end)
  | (if has("saved") then .saved |= run else . end)
  | (if has("cleared") then .cleared |= map(names[.] // .) else . end);
'

unpack() { node -e 'process.stdout.write(require("node:zlib").zstdDecompressSync(require("node:fs").readFileSync(process.argv[1])))' "$1"; }
pack() { node -e 'process.stdout.write(require("node:zlib").zstdCompressSync(require("node:fs").readFileSync(0)))'; }

replace() {
  [ -e "$1$backup" ] || cp -p "$1" "$1$backup"
  mv "$2" "$1"
}

migrate_trace() {
  issue=$1 plain=$2 out=$3
  changed=$(jq -nR --argjson issue "$issue" "$defs"' [inputs | fromjson? | select(line($issue) != .)] | length' "$plain")
  [ "$changed" -gt 0 ] || return 1
  jq -R -r --argjson issue "$issue" "$defs"' . as $raw | (fromjson? | . as $old | line($issue) | if . == $old then $raw else tojson end) // $raw' "$plain" >"$out"
}

for dir in "$data"/*/; do
  dir=${dir%/}
  issue=null
  if [ -f "$dir/run.json" ]; then
    issue=$(jq '.issue // null' "$dir/run.json")
    if [ "$(jq "$defs"'run != .' "$dir/run.json")" = true ]; then
      jq "$defs"'run' "$dir/run.json" >"$dir/run.json.tmp"
      replace "$dir/run.json" "$dir/run.json.tmp"
    fi
  fi
  if [ -f "$dir/trace.jsonl" ] && migrate_trace "$issue" "$dir/trace.jsonl" "$dir/trace.jsonl.tmp"; then
    replace "$dir/trace.jsonl" "$dir/trace.jsonl.tmp"
  fi
  if [ -f "$dir/trace.jsonl.zst" ]; then
    unpack "$dir/trace.jsonl.zst" >"$dir/trace.jsonl.plain"
    if migrate_trace "$issue" "$dir/trace.jsonl.plain" "$dir/trace.jsonl.new"; then
      pack <"$dir/trace.jsonl.new" >"$dir/trace.jsonl.zst.tmp"
      replace "$dir/trace.jsonl.zst" "$dir/trace.jsonl.zst.tmp"
    fi
    rm -f "$dir/trace.jsonl.plain" "$dir/trace.jsonl.new"
  fi
done
