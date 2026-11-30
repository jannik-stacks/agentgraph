# Dashboard experiment

This clone-only example adds configurable studio widgets through a served plugin page. The plugin reads runs and tracker events through its page asks and returns `days` views; the studio draws them.

The plugin lives in [`examples/plugins/dashboard`](../plugins/dashboard) and is listed in the [examples config](../plugins/agentgraph.config.ts). This folder is a graph that holds its `plugins.dashboard` settings. From `studio/`, preview it with:

```sh
AGENTGRAPH_CONFIG=../examples/plugins/agentgraph.config.ts npm run dev -- --instance <name> --dir ../examples/dashboard
```

The page lives at `/<instance>/plugins/dashboard`. For a standalone run store, use `--dir ../examples/dashboard --data /path/to/data`; issues widgets need an instance tracker. Restart after code changes; settings reload through the studio and start a new plugin service.

Each widget requires `title`, `type`, `source` and `days`:

| Setting | Values |
| --- | --- |
| `type` | `counter`, `line`, `bar`, `table` |
| `source` | `runs`, `checks`, `tokens`, `cost`, `issues`, `humans`, `waiting` |
| `days` | 1 to 90 UTC days, including today |
| `workflow`, `step` | Optional filters, except for issues |

At most 24 widgets are allowed; unknown settings fail validation. An issues widget with `workflow` or `step` shows a warning on the page that names the widget and the field. Runs show current states by start day; checks count all attempts by check day. Tokens include cached input; cost includes reported usage only. Humans and waiting count what people did and the minutes runs waited on them, by run start day, from runs recorded from their start. Missing prices or trackers show counted skips with reasons.

Run-data changes refresh the page; tracker events alone do not. Tracker reads cache for a minute. The reader scans the store on refresh, so use modest stores.
