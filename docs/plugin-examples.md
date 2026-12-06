# Plugin examples

Each example is one file in [examples/plugins](../examples/plugins) and shows one part of the [plugin](plugins.md) layer. Its test loads it the way the engine does and drives it through the engine's own dispatch.

A plugin is registered in one of two places. A module key under `plugins` in the graph's `settings.yaml` loads it with the graph, takes its settings from the value and names the plugin after the file:

```yaml
plugins:
  ./plugins/notify.ts: { file: /var/log/agentgraph/runs.log }
```

The host config, `agentgraph.config.ts` or the file `AGENTGRAPH_CONFIG` names, lists the plugins the engine needs before it loads a graph: the tracker, the runner and CLI verbs. Such a plugin must be in that list, as the [folder tracker config](../examples/plugins/trackers/agentgraph.config.ts) does it:

```ts
import config from './agentgraph.config.ts';
import dryRun from './plugins/dry-run.ts';

export default { ...config, plugins: [...config.plugins, dryRun] };
```

## Notify

[notify](../examples/plugins/notify.ts) appends one line per run status change to `file`, or posts it as JSON `{ text }` to `url`. It uses only the `status` hook: a run that starts reports `working`, a run parked on a question reports `needs-answer`, and a run that ends reports `done` or `stopped`. A webhook that answers with an error status fails the hook, and the engine logs a warning. Register it with a settings key. <!-- code: examples/plugins/notify.ts tests/example-notify.test.ts -->

## Heartbeat

[heartbeat](../examples/plugins/heartbeat.ts) starts runs on a fixed interval. A workflow lists `on: { heartbeat: { minutes: 5, issue: 1 } }`, and the plugin starts that workflow on that issue every five minutes. Each beat is due one interval after the last due time, so a late wake does not shift the next beat. A beat the engine refuses is tried again on the next wake. It claims the `heartbeat` key under `on`, gets the instances' workflow maps in its `instances.changed` hook and calls `startRun` from a `repeatPass` loop. Register it with a settings key. The shipped `schedule` plugin adds cron expressions on the same seam. <!-- code: examples/plugins/heartbeat.ts tests/example-heartbeat.test.ts src/plugins/schedule.ts -->

## Spend cap

[spend-cap](../examples/plugins/spend-cap.ts) stops a run once its cost or token count passes a cap. Its `spend-cap` key sets `usd`, `input` and `output` caps in settings, a workflow or a step. The engine calls `session.checked` before and between attempts, at session start, when a watched total crosses its bound, after a timeout and on a trusted event while the run waits on a plugin. The hook reads `spend.usd`, `spend.input` and `spend.output`. It returns a `stop` call with a reason when one of them is over its cap, and otherwise a `watch` on the capped totals, so the engine asks again when a live total crosses its cap. Register it with a settings key. The shipped `limits` plugin is the full version, with labels and a time limit. <!-- code: examples/plugins/spend-cap.ts tests/example-spend-cap.test.ts src/plugins/limits.ts -->

## Dry run

[dry-run](../examples/plugins/dry-run.ts) is a runner that runs nothing. `definePlugin` declares its runner as an Effect returning a plain object with `open`. The engine connects it to `command.run`. Each command answers with one line that echoes the argv and an exit with code 0 and no usage. List it in the host config and select it with `AGENTGRAPH_RUNNER=dry-run`, since the engine picks the runner before it loads a graph. <!-- code: examples/plugins/dry-run.ts tests/example-dry-run.test.ts src/services.ts#makeRunner -->

## JSON files

[json-files](../examples/plugins/json-files.ts) is a read-only tracker. It keeps one `<n>.json` per issue in the tracker folder, with the title, body, labels, author, state and an optional list of events. It builds its handlers with `makeSubjectHandlers` and answers `subject.read`, `subjects.find`, `subjects.events`, `tracker.read` and `checkout.base`. `subjects.find` keeps the issues whose title or body contains the query. It handles no writes and gives no run checkpoints back, so the engine cannot rebuild a lost data folder from it. The [folder tracker](plugins.md#the-folder-tracker) is the full version, with writes and run checkpoints. List it in the host config, since the engine picks the tracker from that list. <!-- code: examples/plugins/json-files.ts tests/example-json-files.test.ts src/services.ts#pickTracker -->

## Run count

[run-count](../examples/plugins/run-count.ts) adds one page to Studio. Its `read` calls `readRuns()`, groups the runs by status and returns one `text` view with a line per status. Register it with a settings key. <!-- code: examples/plugins/run-count.ts tests/example-run-count.test.ts -->

## Open list

[open-list](../examples/plugins/open-list.ts) adds the CLI verb `open-list`, which prints the open issues of the instance's tracker as `#<n> <title>` lines. The plugin has only a name and a `cli` map, and the verb reads issues with `findSubjects` through the layer `host.layer()` returns, so it works with any tracker. List it in the host config, since the CLI reads its verbs from that list. <!-- code: examples/plugins/open-list.ts tests/example-open-list.test.ts -->

## Comments

[comments](../examples/plugins/comments.ts) turns `/agent` and `@agent` commands in a comment into engine calls. The engine reads no commands from comments. The plugin handles one request:

```ts
call(ReadComment, { instance, subject, body, actor?, comment?, under?, at?, branch? }) // { command?, refused? }
```

- `command` is the word it ran. `refused` is the reason it ran nothing, for the caller to post once. Neither means the comment holds no command.
- The command settings and the router come from `engine.readInstances`, so the caller passes only what the comment says.
- Runs come from `branch` when a run owns it, else from `subject`, and only runs started before `at` count.
- Each call carries `actor`, `at` and the key `<subject>:<comment>`, plus the edit time for an edited comment, so the engine checks the actor, takes a repeated comment once and takes an edit again.
- A busy run is a `Refused` with `busy`, so the caller tries again later.

It skips quoted lines and fenced code. The [folder tracker](../examples/plugins/trackers/folder.ts) asks it for each trusted comment and posts the refusal on the issue. It is an example, not a default; a real setup controls runs with [labels](workflows.md#commands-and-gestures).

| Comment                                     | Call                                                                          |
| ------------------------------------------- | ----------------------------------------------------------------------------- |
| `/agent [text]`                             | `tellRun` with the text, or `startRun` with the comment when no run hears it. |
| `/agent:stop [why]`                         | `stopRun`.                                                                    |
| `/agent:cancel [why]`                       | `endSession`.                                                                 |
| `/agent:restart[:<step>]`                   | `restartRun`, a new run from the step.                                        |
| `/agent[:<workflow>]:resume[:<run>] [text]` | `resumeRun` on a parked run of the workflow, or `tellRun` with the text.      |
| `/agent:move pass\|back [why]`              | `moveRun`.                                                                    |
| `/agent:<workflow> [text]`                  | `startRun` for the named workflow.                                            |

<!-- code: examples/plugins/comments.ts#comments examples/plugins/trackers/folder.ts examples/plugins/trackers/agentgraph.config.ts tests/example-comments.test.ts tests/sync-remarks.test.ts -->
