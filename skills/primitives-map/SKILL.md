---
name: primitives-map
description: Keep a map of a repo's primitives, the named pieces its code is built from, as small primitives.yaml sidecar files next to the code. Generates primitives/primitives.json with line counts, import links and test size, fails when the map is broken or outdated, and shows it in a viewer. Use when someone wants to map, list or visualize a repo's building blocks, or after adding, moving or deleting source files in a repo that has primitives.yaml files.
license: MIT
compatibility: Needs Node 24 or later and the yaml package. The viewer also needs vite, react, @xyflow/react and d3-force.
---

# Map a repo's primitives

A primitive is a named piece of the repo with one sentence on what it does. Each folder lists its primitives in a
`primitives.yaml` sidecar. A script reads the sidecars, adds what it can count, and writes
`primitives/primitives.json` in the repo being mapped. The same script checks the map.

## Sidecar

A list, in the folder whose files it names:

```yaml
- name: engine
  what: The long running process that drives runs and talks to plugins.
  files: [main.ts, engine.ts]
  relies: [plugin system]
- name: plugin host
  what: Starts a plugin as its own process.
  under: plugin system
  files: [host.ts]
```

- `name` and `what` are required and `name` is unique across the repo.
- `files` are globs relative to the sidecar's folder. Directories and paths outside the folder are errors.
- `under` names the parent primitive. A primitive may have no files and be a pure concept.
- `relies` names primitives this one needs without importing their files, such as a plugin contract.
- `labels` are free tags for the viewer.

Hand-written: all of the above. Computed: lines (a parent counts its subtree), test lines (tests importing its
files), docs that cite its files, and the `imports` links.

An `imports` link is found from relative imports between files of two primitives, counted per import. A `relies`
link is only what a sidecar says. The viewer shows both and can hide the import links.

## Commands

Run from the root of the repo to map, or pass the root as the first argument.

```
node <skill>/primitives.ts [root]            write primitives/primitives.json
node <skill>/primitives.ts [root] --check    fail on problems or an outdated json, write nothing
node <skill>/primitives.ts [root] --pairs    list top-level pairs that import each other both ways, with counts
npx vite <skill>/viewer                      open the viewer on primitives/primitives.json, port 5199
```

The check prints one problem per line: a file in no primitive, a file in several, a glob that matches nothing,
an unknown `relies` or `under`, a duplicate name, an `under` cycle, a missing `name` or
`what`, an unknown key, a bad `files` entry, a yaml error, and each primitive that differs from the committed json.

A code file (`.ts`, `.tsx`) counts as unowned when it sits below a folder that has a `primitives.yaml`. If the repo has
`bin/refs.mjs`, the script also joins docs to primitives through `bin/refs.mjs --pairs`; without it the docs
columns stay empty.

## Workflow

After you add, move or delete source files:

1. Edit the `primitives.yaml` of that folder: add the file to a primitive, or add a primitive with a `what`.
2. Regenerate the json and commit it with the change.
3. Run the check and fix every line it prints.

Never edit `primitives.json` by hand.
