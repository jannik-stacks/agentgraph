# Plugins

Plugins supply tools, hooks, a comment syntax, triggers, trackers, runners, auth and data pages. Each one is a value in the `plugins` list of `agentgraph.config.ts`. Effect Schema validates tool inputs; `tool` delegates to the AI SDK.
<!-- code: src/plugin.ts#makePlugin src/plugin.ts#readPlugins src/plugin.ts#tool src/harnesses.ts#readConfigFile -->

```ts
import { makePlugin, tool } from '@jannik-stacks/agi/plugins';
import { Schema } from 'effect';

export default makePlugin({
  name: 'issues',
  tools: {
    issues: tool({
      description: 'Search issues in this repository by keywords',
      inputSchema: Schema.Struct({ query: Schema.String }),
      execute: async ({ query }, ctx) =>
        (await ctx.tracker.searchIssues(query, { limit: 10 })).map(({ number, title, url, body }) => ({
          number,
          title,
          url,
          body: body.slice(0, 500),
        })),
    }),
  },
});
```

Tools run in a [plugin service](#plugin-service). Print the manifest with `node src/plugin-service.ts issues.ts --manifest > issues.json` and add `makeRemotePlugin({ manifest, spawn: new URL('./issues.ts', import.meta.url) })` to `plugins` in `agentgraph.config.ts`. To keep your own config apart, write a file that spreads the clone's config and set `AGENTGRAPH_CONFIG` to it, like the [examples config](../examples/plugins/agentgraph.config.ts). The engine, `agi check` and the studio all read plugins from that one config. Without `AGENTGRAPH_CONFIG`, they use the clone's config, which lists every shipped plugin. An empty list means no plugins.
<!-- code: src/harnesses.ts#readConfigFile src/services.ts#readConfiguredPlugins examples/plugins/agentgraph.config.ts -->

Select it in `agents/triager.md`:

```yaml
tools: [read, grep, glob, issues]
```

`execute` receives input, an abort signal, the plugin context and tracker search. Unknown tools or settings and duplicate names fail validation.
<!-- code: src/plugin.ts#ToolContext src/folder.ts#loadGraph src/plugin.ts#makePlugin src/folder.ts#GraphSettings src/plugin.ts#readPlugins -->

## Settings

Every member gets the same context: `settings`, `env`, `files` and `log`.

- `settings` is `plugins.<name>` in the graph's `settings.yaml`, decoded by `settingsSchema`, or by its own key when it has one. A plugin with neither takes only `{}`. A key with no listed plugin fails the load. Every graph decodes every listed plugin, so give required settings a default.
- `env` holds the variables the plugin lists in `env`, redacted. Two plugins may list the same name. `NAME_FILE` supplies `NAME` from a file.
- `files` reads and writes plain relative paths under `<data>/plugins/<name>`, at most 1 MiB per file.
- `log` writes a line prefixed with the plugin name.
<!-- code: src/plugin.ts#PluginContext src/plugin.ts#readPluginEnv src/plugin.ts#makePluginFiles src/plugin.ts#readPlugins -->

Values that belong to the host, such as listen addresses, URLs, paths and keys, are arguments to the plugin function in the config, like `github({ listen: { port: 5188 } })`. A graph cannot change them.
<!-- code: src/plugins/github.ts#github src/harnesses.ts#readConfiguredGraph -->

Plugin names are lowercase letters, digits, `-` and `_`, starting with a letter; `engine` is reserved. A name listed twice fails the load. To drop a shipped plugin, leave it out of the list.
<!-- code: src/plugin.ts#readPlugins -->

Review plugins before use. They can access host files, environment and network during validation and execution. The engine supplies Effect, the AI SDK and the public plugin, tracker and runner entries. Other dependencies resolve from the plugin's own folder. Declarations reload on each sync; runner or imported-helper changes need a restart.
<!-- code: src/plugin.ts#readPlugins bin/run.ts#serve studio/plugins.ts#makeStudioPagesPlugin -->

Each session gets an authenticated MCP endpoint for its selected tools. Calls and redacted results enter traces. See [transport and credentials](sandbox.md#secrets-on-the-host).
<!-- code: src/tools.ts#startTools -->

Save a PNG or JPEG in sandbox `/tmp`, run `agi file put <path>`, and pass the returned handle to a tool. `ctx.readFile(ref)` consumes it once. Unknown, consumed or cross-session handles fail. Each upload is limited to 10 MiB. A session allows 32 unread handles, 64 MiB held and 256 MiB total. Bytes persist by hash in `data/files/`; unread handles expire at session close. The `box` runner refuses host tools.
<!-- code: src/tools.ts#makeFiles src/store.ts#fileStore src/tools.ts#startTools src/plugins/runners/remote.ts#whyBoxRefused -->

## Run hooks

`on.delivery`, `on.status`, `on.end` and `on.session` see a run from the outside. Each gets the run's `id` as `run`:

| Hook       | Called                                                                                                   | Input                         |
| ---------- | -------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `delivery` | when a run takes events: the one that starts it, the ones that wake it, queued ones taken during a drive | `issue`, `events`             |
| `status`   | after the issue's shown status changes                                                                   | `issue`, `repo`, `from`, `to` |
| `end`      | once, when the run reaches `done` or `stopped`                                                           | `issue`, `status`             |
| `session`  | before each session, after a session or command times out, and when events reach a run it made wait    | see below                     |

The context supplies settings, tracker search, `meta.read()`, which returns the plugin's own [`meta`](runs.md#metadata) entry, and `write(issue, proposal)`, which applies a `comment`, `label`, `react` or `field` proposal and adds an `applied` line to the trace. A `field` proposal `{ project, field, value }` sets a board field; `null` clears it, and on GitHub it needs `project` scope. A hook may return `{ meta }`, which replaces the plugin's `meta` entry.

Hooks run one at a time, in the order of the `plugins` list. Each hook has 30 seconds. A throw, a timeout or an invalid result is logged and the run goes on, except for `on.session`.

`on.session` gets the run (`id`, `workflow`, `step`, `status`, `tries`, `rounds`, `waiting`), the `issue` with its `labels` and `events` when the tracker answered, the run's `spend`, `limits.minutes` as `minutes`, and `stop: 'timeout'` after a timeout. It may return `{ meta, minutes, costNote, call }`. `minutes` is the timeout for the run's next sessions and commands; the lowest value wins. `costNote` follows the cost in the status header. `call: { verb: 'wait', input: { why } }` makes the run wait with `waiting: { on: <plugin>, why }`; the last plugin that calls wins. When trusted events reach a run that waits on a plugin, the session hooks run again; when none calls `wait`, the run goes on. A throw or a timeout makes the run wait on that plugin. People cannot call `wait`. `call.verb` may also be `stop` or `cancel`.

A session hook may return `watch: { measures, pass }` instead of a call. `measures` fold trace lines into a stored total (`sum`, `count`, `max`, `min` or `last` of the first path in `of` that has a value, on lines that match `where`). `pass` is a result type the total must meet. While a session runs, the engine folds each new line in its own process and calls the session hooks again only when the total starts or stops meeting `pass`. A call returned then ends the session. To start a workflow instead, a served plugin delivers a trigger event from that hook through its own watch, the path every trigger takes; the session goes on. The `limits` plugin watches `usd` with `maximum` set to its limit, and uses the same `pass` between attempts. <!-- code: src/result.ts#Watch src/result.ts#makeNextValue src/run/totals.ts#readTotal src/run/live.ts#startSessionWatch -->

<!-- code: src/plugin.ts#SessionHook src/run/events.ts#runSessionHooks src/run/events.ts#readHookMoves src/verbs.ts#verbTable -->

The shipped `limits` plugin holds `usd-per-run`, `minutes` and the [limit labels](workflows.md#limits-on-an-issue). Its ceiling is the `max` factory argument. It keeps the values in force, who set them, and the timeout in `meta.limits`.

## Keys and item data

A plugin with a `key` schema owns `plugins.<name>` in settings, a workflow and a step. `claims: [{ at, key, schema }]` adds a bare key where the engine reads: `settings`, `workflow`, `step`, `agent`, `check` or `on`. An `on` claim works like a trigger key with no `match`: the plugin starts the workflow itself with a [trigger event](#watch). Both come from the plugin's manifest as JSON Schema, and the engine checks every key from that alone when the graph loads. A key no listed plugin claims, a claim on an engine key and two plugins on the same key are graph problems. A filter or a decoding default that JSON Schema cannot hold stops the manifest from printing, with the plugin and key named; restate it in plain fields. Hooks and tools get `key`, the nearest of step, workflow and settings; `claim(at, name, key, step?)` reads any key the plugin claims.

`data: { schema, reads }` gives the plugin one entry on each tracker item. `data.read()` returns its own entry, `data.read(owner)` another plugin's entry when `reads` lists it, and `data.write(value)` replaces its own. The folder tracker keeps entries in `data.json` beside the issue and the GitHub tracker in a hidden section at the end of the body; each shows its labels as its own entry.

<!-- code: src/keys.ts#compileKeys src/keys.ts#readKey src/run/item.ts#makeItemData src/plugins/folder.ts#readItemData src/plugins/github.ts#readBodyData src/plugin-service.ts#findLoss -->

The shipped `eyes` plugin puts 👀 on each comment, label or column event a run takes and keeps the latest ones in `meta.eyes.reactions`. Leave `eyes()` out of the list to turn it off. The shipped `board` plugin moves issues on a project board:

```yaml
plugins:
  board:
    project: acme/3
    fields:
      Status: { working: In progress, needs-review: In review, done: Done }
```

<!-- code: src/plugin.ts#makePlugin src/plugin.ts#StatusChange src/plugin.ts#HookContext src/plugin.ts#Patch src/run/events.ts#runHooks src/plugin.ts#readPlugins src/proposal.ts#Proposal src/plugins/eyes.ts#eyes src/plugins/board.ts#board src/plugins/limits.ts#limits -->

## Event hooks

`on.event` decides in code what a trusted `comment`, `approved`, `changes_requested` or `merged` event does to a live run. It runs after the workflow's [`on` map](workflows.md#what-a-live-run-hears), in the hook order above, with the same context.

```ts
on: {
  event: ({ event, issue, run, move }, { settings, signal, priceUsd }) =>
    event.kind === 'comment' && issue.labels.includes(settings.quiet) ? 'none' : undefined,
}
```

The hook gets the event, the issue's `number`, `labels` and `author`, the run's `id`, `workflow`, `step` and `status`, and `move`, the outcome so far. It returns `answer`, `back`, `pass`, `stop` or `none`, or `{ move, why, usd }` with `usd` at 0 or more, or nothing for no opinion. The last hook that returns a value wins, except that a `stop` from any hook stands. `pass` and `back` apply only at a human wait; elsewhere the earlier outcome stays. Hooks never see commands, bot or untrusted events, comments a router takes, or events of a run that waits on a plugin. <!-- code: src/plugin.ts#EventHook src/run/events.ts#readHookMoves src/verbs.ts#pickEventMove -->

The context adds an abort `signal` and `priceUsd(model, tokens)`, which prices a model call with the instance's list prices (`AGENTGRAPH_PRICES`, the bundled table by default). Each hook has 30 seconds. A throw, a timeout or an unknown result leaves the event untaken: the run keeps waiting and the next pass asks again. Later events of that run wait behind it; a stop still applies. <!-- code: src/run/events.ts#readHookMoves src/prices.ts#getListPriceUsd -->

The trace keeps one [`hook`](runs.md#the-trace) line per hook and event, so a pass after a failure asks only the hooks that have no line yet. Its `usd` counts toward `usd-per-run`. See the [mention example](../tests/fixtures/triggers/mention.ts). <!-- code: src/types.ts#Trace src/run/events.ts#readRunSpend tests/fixtures/triggers/mention.ts#settings -->

## Triggers

`triggers` registers `on` keys. Each key holds a `settingsSchema` that decodes `on.<key>`, an optional `columns(settings)` that names the board projects the tracker read needs, an optional `match(event, settings)` that returns `{ verb, workflow?, input }` or nothing, and an optional `move(event, settings)` that returns the move for a trusted event of the kind named like the key on a live run (`answer`, `back`, `pass`, `stop` or `none`). Without a move from a hook or a key, the engine keeps the usual outcome. The engine stamps the call's source: the origin is the plugin, actor and trust come from the event, and only trusted events start runs. Two plugins may claim one key only with the same trigger object, as the trackers share the review keys. A key that no listed plugin claims fails the graph load, and the error names the shipped plugin to list. The shipped `defaults` and `comments` plugins register the keys in [Workflows](reference.md#workflows).

```ts
triggers: {
  starred: {
    settingsSchema: Schema.Struct({ label: Schema.String }),
    match: (event, { label }) => (event.kind === 'label' && event.label === label ? { verb: 'start', input: {} } : undefined),
  },
}
```

<!-- code: src/plugin.ts#Trigger src/verbs.ts#findTriggerCalls src/folder.ts#compileTriggers src/plugins/defaults.ts#defaults src/run/events.ts#findTriggerColumns -->

## Comment syntax

`syntax` turns a trusted tracker event into a verb call and back. `match(event, { workflows })` returns `{ verb, workflow, input }` or nothing; `format(call)` writes a call as comment text, and the optional `refuse(why)` rewords the reply to a command the engine cannot follow, or returns nothing to post no reply; without it, the reply is the plain reason. The first plugin in the list whose `match` returns a call wins. The shipped `comments` plugin reads [`/agent` comments](workflows.md#commands); without a syntax plugin, comments are plain text and only the CLI, tells and labels steer runs.

```ts
syntax: {
  match: event => (event.comment?.body === '!stop' ? { verb: 'stop', input: { why: 'bang' } } : undefined),
  format: ({ verb }) => `!${verb}`,
}
```

<!-- code: src/plugin.ts#Syntax src/plugins/comments.ts#comments src/verbs.ts#makeEventWithCall src/verbs.ts#formatRefusal -->

## Trackers

`tracker({ repo, studio, dir, ...context })` returns `layer(trust)`, which provides `Tracker`, plus the git remote `origin`. A tracker that keeps its repo on the host sets `origin.mirror` and adds the operations the CLI and Studio call on it: `writeAs`, `writePullEvent`, `merge`, `close`, `export`, `readPull` and `ensureBase`. Without them those commands point at the tracker. Optional `status(n, to, names)` displays status names. `searchIssues` searches only the repository and applies text trust rules.
<!-- code: src/tracker.ts#Tracker src/tracker.ts#TrackerSetup src/tracker.ts#parseIssueSearch src/plugins/folder.ts#folderTracker src/plugins/github.ts#githubTracker -->

Select a tracker by plugin name or by folder path with `--tracker` or [instance and environment settings](local.md#named-instances-and-settings). Without a selection, a tracker plugin whose listed env is set becomes the default. Unknown or incompatible selections fail `agi check`.
<!-- code: src/plugin.ts#TrackerHost src/services.ts#readAllSettings src/services.ts#pickTracker src/plugins/folder.ts#folder src/plugins/github.ts#github src/run/settle.ts#writeStatus -->

### Your own tracker

Wrap `folder()` or `github()` from `@jannik-stacks/agi/trackers`; see the [example](../examples/plugins/trackers/my-folder.ts). Preserve the instance's supplied `origin.git` for merge and export. Local CLI writes go directly to the folder. `status: false` disables status display.
<!-- code: src/plugin.ts#TrackerHost src/services.ts#pickTracker src/services.ts#makeTrackerSetup src/plugins/folder.ts#folder src/plugins/folder.ts#folderTracker src/trackers.ts examples/plugins/trackers/my-folder.ts -->

### Watch

`watch(context)` runs once per loop process for every listed plugin that has one, except trackers other than the instance's own, and returns a stop function. A served plugin's watch runs in its service; `readInstances` and `deliver` cross as asks, its `readEvents` refuses, and the engine never runs its timers. Its settings and `files` come from the first instance. `await context.readInstances()` lists the instances it serves, each with `name`, `every`, the tracker `dir`, `on` (each workflow's `on` keys), `files` (a folder under the instance data for cursors; plain relative paths only, no symlinks, at most 1 MiB per file) and `readEvents(since)`. `context.deliver({ instance, events, sweep })` appends events to the instance inbox and answers `{ added, dropped }`. The engine stamps each event's `plugin` with the delivering plugin. Only the instance's tracker delivers tracker events, and any plugin delivers only trigger events for `on` keys it claims; any other delivery is refused whole with `{ why }` naming the plugin. It drops events with a CLI or run source, a call, a missing field, a bad date or a date more than 5 minutes ahead, and adds an event already delivered only once. `sweep: true` wakes a sleeping loop.

A trigger event starts a workflow: `kind: 'trigger'` with `trigger: { workflow, key }`. The engine marks it trusted and starts the run only when that workflow has the key and the plugin claims it under `on`. The item is the event's `issue`; a done run of the same workflow does not block the next start. The shipped `schedule` plugin claims `on.schedule: { every: '30m' | cron: '0 3 * * *', issue }` and delivers one event per slot after its watch starts; missed slots while the loop is down are skipped. <!-- code: src/verbs.ts#findTriggerCalls src/plugins/schedule.ts -->

`pollEvery(context, read)` from `@jannik-stacks/agi/trackers` returns `{ poke, stop }`. It reads each instance every `every` minutes, and once more a minute after `poke(instance)`, from its stored cursor minus 5 minutes, and delivers the events sorted in chunks of 500. The cursor never passes the time the read started. The shipped `github` plugin polls this way; `folder` watches its folder and asks for a sweep on an edit.
<!-- code: src/plugin.ts#WatchMember src/plugin.ts#WatchContext src/run/watch.ts#makeWatchHost src/run/inbox.ts#appendInboxEvents src/plugins/poll.ts#pollEvery src/read.ts#findPathUnder -->

## Runners

`runner` receives the plugin context and `RunnerHost` (`{ data, image, cache, direct }`), then returns a `Runner` layer. `open` starts a box for a checkout; `whyRefused` explains unsupported settings. `@jannik-stacks/agi/runners` exports `makeBoxRunner({ op, run })`: `op` handles box operations and `run` executes commands. Preserve read-only access and network restrictions. See [runner selection and validation](sandbox.md#runners) and [Modal](../examples/plugins/modal/modal.ts).
<!-- code: src/plugin.ts#makePlugin src/plugin.ts#RunnerHost src/sandbox.ts#Runner src/services.ts#pickRunner src/plugins/runners.ts#local src/plugins/runners.ts#box src/plugins/runners/remote.ts#makeBoxRunner src/services.ts#whyRunnerRefuses examples/plugins/modal/modal.ts#makeModalRunner -->

## Auth

`auth` receives the plugin context, then checks each request's URL, headers and login form. It returns `{ kind: 'user', user }`, `{ kind: 'login', url }` or `{ kind: 'refuse', why }`. Every studio page, API, action and live connection passes this gate.
<!-- code: src/plugin.ts#AuthMember src/plugin.ts#AuthRequest src/plugin.ts#AuthResult -->

Auth selection uses the first value: `npm run dev -- --auth <name>`, instance env `AGENTGRAPH_AUTH`, shell `AGENTGRAPH_AUTH`, then `token`. One studio server has one auth.
<!-- code: src/services.ts#pickAuth -->

`token` generates a random token and prints a login URL. `AGENTGRAPH_STUDIO_TOKEN` sets a fixed token. `password` uses `AGENTGRAPH_STUDIO_PASSWORD`; explicitly selected `none` skips login. The [Cloudflare Access example](../examples/plugins/cloudflare-access.ts) checks signed headers and allowed email domains.
<!-- code: src/plugins/auths.ts#token src/plugins/auths.ts#password src/plugins/auths.ts#none examples/plugins/cloudflare-access.ts#cloudflareAccess -->

`AGENTGRAPH_STUDIO_KEY` sets a signing secret of at least 32 characters. `AGENTGRAPH_STUDIO_API_TOKEN` allows bearer access when the plugin requests login. Instance env overrides the shell. Signed cookies apply to the host and port, last one hour and renew for up to twelve hours. Changed signing inputs invalidate them. `POST /auth/logout` ends a session. Cross-site writes and live connections are rejected. `AGI_HOST` sets the listen address; `AGI_ALLOWED_HOSTS` lists allowed hostnames.
<!-- code: studio/auth.ts#readStudioAuth studio/auth.ts#makeStudioAuthPlugin src/hash.ts#isSameSecret studio/vite.config.ts#server -->

## Studio pages

A served plugin declares a page with `page: { title, schema, read }`. The manifest carries the title and the JSON Schema of the data. The studio calls `read` in the plugin service, checks the reply against `PageData` and renders it with views the studio owns. The studio never imports plugin code. `read` gets the plugin context plus `readRuns()`, `readRun(id)` for checks and trace, and `readEvents(since)` for tracker events. Each one is an ask the studio answers from that instance's host.
<!-- code: src/page.ts#PageData src/plugin.ts#makePlugin src/plugin.ts#readPlugins src/plugin-service.ts#readPage studio/plugins.ts#makePageHost studio/src/DataPage.tsx#DataPage -->

| View | Shows |
|---|---|
| `text` | A line of text; `tone` is `muted` or `warn` |
| `days` | Day rows per series as a `counter`, `bar`, `line` or `table` chart, with series totals, optional USD values, series tones and a skipped count with a reason |
| `action` | A button that runs the `say` or `label` action with `input` |

A page that needs more stays a studio page in `studio/src`. Each served instance gets the pages of its listed plugins, with its own settings and only its own host. Pages live at `/<instance>/plugins/<name>`.
<!-- code: studio/plugins.ts#readStudioPages studio/plugins.ts#readDataPages studio/src/App.tsx#official studio/src/App.tsx#custom -->

Browser users may read, post comments and set labels through typed RPC; an `action` view uses the same RPC and the same checks. Other actions require the CLI. Stores opened through `?data=` are read-only.
<!-- code: src/actions.ts#Actions src/engine.ts#makeActionWebHandler src/engine.ts#runLocalActions studio/fixtures.ts#makeStudioDevApiPlugin studio/src/state.ts#runAction -->

`/api/plugins/<name>/data` serves snapshots capped at 16 MiB. Changes in the instance's data folder refresh the page. `page: { watch: ['notes'] }` names more folders that refresh it. Each one is a plain relative path inside the plugin's own files folder, the folder `files.read` reads; any other path fails the studio start. A failed refresh keeps the previous snapshot and shows an error. Readers and settings stay server-side. See [reload rules](#plugins).
<!-- code: studio/plugins.ts#makeStudioPagesPlugin studio/plugins.ts#readStudioPages studio/plugins.ts#readWatchRoots -->

See [dashboard widgets](../examples/dashboard/README.md). [Results](checks.md#the-results-tab) at `/results` and [Bench](bench.md#cost-against-quality) at `/plugins/bench` are studio pages; Results shows even when the graph fails to load.
<!-- code: examples/plugins/dashboard/dashboard.ts examples/plugins/dashboard/data.ts#DashboardSettings examples/plugins/dashboard/data.ts#sources examples/plugins/dashboard/read.ts#readDashboard studio/plugins.ts#readResultsPage studio/plugins.ts#readBenchPages studio/src/results/data.ts#ResultsData studio/src/bench/BenchPage.tsx#BenchPage -->

## Plugin service

Tools, hooks and pages run in a plugin service, a separate process. The engine never imports them. `agentgraph.config.ts` lists the service with `makeRemotePlugin({ manifest, spawn, args })` or `makeRemotePlugin({ manifest, url, secret })`. The manifest is data: name, env names, settings and claim schemas as JSON Schema, tool schemas, hook kinds, whether it watches and its page. `node src/plugin-service.ts <module> --manifest` prints it. A module's default export is the plugin or a factory; `args` go to the factory. Trackers, runners, auth, syntax and triggers load in the engine. A module that mixes both kinds fails.

The engine starts the service with only the plugin's declared env, and its folder as the working directory. The service reads its own setup from env:

| Variable | Meaning |
|---|---|
| `AGENTGRAPH_PLUGIN_SETTINGS` | The plugin's settings as JSON |
| `AGENTGRAPH_PLUGIN_ARGS` | The factory arguments from the entry as JSON |
| `AGENTGRAPH_PLUGIN_SECRET` | Bearer token every request must carry |
| `AGENTGRAPH_PLUGIN_PORT` | Listen on this port on all interfaces; unset, it listens on a free local port and exits when stdin closes |

A call streams JSON lines back. Tracker search, file reads, writes and page reads go back to the engine or studio as asks. The engine allows writes only to the issues named in that call. `examples/deploy/plugin/compose.yaml` runs a service in its own container.
<!-- code: src/remote-plugin.ts#PluginManifest src/plugin.ts#makeRemotePlugin src/remote-plugin.ts#makeService src/plugin-service.ts -->

## Engine access

`makeEngineHost(configs)` in `bench/runs.ts` lists allowed stores, reads runs with labels and latest checks, and submits started or imported runs. Submission validates labels and records `bench` as the origin plugin.
<!-- code: bench/runs.ts#EngineHost bench/runs.ts#Submission bench/runs.ts#makeEngineHost -->

The clone's `bin/bench.ts` creates a submitting host. The example Bench studio plugin creates a read-only host from the instance it receives. <!-- code: bench/runs.ts#EngineHost bench/runs.ts#Submission bench/runs.ts#makeEngineHost bench/runs.ts#makeSetHost -->
