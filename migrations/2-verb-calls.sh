#!/bin/sh
set -eu

data=${1:?usage: migrations/2-verb-calls.sh <data-dir>}
backup=.bak-2-verb-calls

defs='
def verbs: ["start", "answer", "stop", "cancel", "restart", "resume"];
def request:
  (capture("^:(?<command>\\S+)") // {}) as $m
  | (if $m.command then .[($m.command | length) + 1:] else . end | sub("^[\\s,:]+"; "") | sub("\\s+$"; "")) as $text
  | (if $m.command then {command: $m.command} else {} end) + {text: $text};
def call($r):
  (if $r.command then $r.command | split(":") else [] end) as $words
  | (if ($words | length) > 0 and ($words[0] | IN(verbs[]) | not) then $words[0] else null end) as $workflow
  | (if $workflow then $words[1:] else $words end) as $rest
  | ($rest[0] // "answer") as $verb
  | {verb: $verb}
  + (if $workflow then {workflow: $workflow} else {} end)
  + {input: (
      (if $rest[1] then {step: $rest[1]} else {} end)
      + (if $verb == "answer" or $verb == "start" then {text: $r.text} elif $verb == "stop" and $r.text != "" then {why: $r.text} else {} end)
    )};
def tell: if type == "object" and .kind == "tell" and has("text") then {kind, issue} + call(.text | request) else . end;
def line:
  if has("event") and (.event.source == "cli" or .event.source == "run") then
    .event as $e
    | del(.event)
    | .call = {id: $e.id, at: $e.at, issue: $e.issue, source: {origin: $e.source, actor: $e.actor, trusted: $e.trusted}}
      + call($e.comment.agentRequest // {text: ($e.comment.body // "")})
  elif has("event") then del(.meta) | del(.event.comment.agentRequest)
  else walk(tell) end;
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
