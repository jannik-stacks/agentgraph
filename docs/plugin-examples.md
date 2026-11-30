# Plugin examples

Each example is one file in [examples/plugins](../examples/plugins) and shows one part of the [plugin](plugins.md) layer. A module key loads it by path, and the key names the plugin:

```yaml
plugins:
  ./plugins/notify.ts: { file: /var/log/agentgraph/runs.log }
```

Each test loads its example through this same path and runs it against the engine.

## Notify

[notify](../examples/plugins/notify.ts) appends one line per run status change to `file`, or posts it as JSON `{ text }` to `url`. It uses only the `status` hook: a run that starts reports `working`, a run parked on a question reports `needs-answer`, and a run that ends reports `done` or `stopped`. <!-- code: examples/plugins/notify.ts tests/example-notify.test.ts -->

## Heartbeat

[heartbeat](../examples/plugins/heartbeat.ts) starts runs on a fixed interval. A workflow lists `on: { heartbeat: { minutes: 5, issue: 1 } }`, and the plugin delivers a trigger event for that workflow and issue every five minutes. It claims the `heartbeat` key under `on`, reads the instances' workflow maps with `readInstances` and yields `{ instance, event }` items from its `events` hook. The shipped `schedule` plugin adds cron expressions on the same seam. <!-- code: examples/plugins/heartbeat.ts tests/example-heartbeat.test.ts src/plugins/schedule.ts -->

## Spend cap

[spend-cap](../examples/plugins/spend-cap.ts) stops a run once its cost passes a cap. Its `spend-cap` key sets `usd` in settings, a workflow or a step. On each `session.checked` it returns a `stop` call with a reason when the spend is over the cap, and otherwise a `watch` on the USD total, so the engine asks it again only when the live total crosses the cap. The shipped `limits` plugin is the full version, with labels and a time limit. <!-- code: examples/plugins/spend-cap.ts tests/example-spend-cap.test.ts src/plugins/limits.ts -->

## Dry run

[dry-run](../examples/plugins/dry-run.ts) is a runner that runs nothing. It handles `command.run` with one `line` frame that echoes the argv and an `exit` frame with code 0 and no usage. With `AGENTGRAPH_RUNNER=dry-run`, every agent, check and script command gets this answer. <!-- code: examples/plugins/dry-run.ts tests/example-dry-run.test.ts -->

## JSON files

[json-files](../examples/plugins/json-files.ts) is a read-only tracker. It keeps one `<n>.json` per issue in the tracker folder, with the title, body, labels, author, state and an optional list of events. It builds its handlers with `makeSubjectHandlers` and answers `subject.read`, `subjects.find`, `subjects.events`, `tracker.read` and `checkout.base`, which is enough for the engine to pick it as the tracker. It handles no writes. <!-- code: examples/plugins/json-files.ts tests/example-json-files.test.ts -->

## Run count

[run-count](../examples/plugins/run-count.ts) adds one page to Studio. Its `read` calls `readRuns()`, groups the runs by status and returns one `text` view with a line per status. <!-- code: examples/plugins/run-count.ts tests/example-run-count.test.ts -->

## Open list

[open-list](../examples/plugins/open-list.ts) adds the CLI verb `open-list`, which prints the open issues of the instance's tracker as `#<n> <title>` lines. The plugin has only a name and a `cli` map, and the verb reads issues through the layer `host.layer()` returns, so it works with any tracker. <!-- code: examples/plugins/open-list.ts tests/example-open-list.test.ts -->
