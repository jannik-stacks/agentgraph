# Plugins

TypeScript files in the graph's `plugins/` folder supply tools, hooks, a comment syntax, trackers, runners, auth or pages. Effect Schema validates tool inputs; `tool` delegates to the AI SDK.
<!-- code: src/plugin.ts#makePlugin src/plugin.ts#readPlugins src/plugin.ts#tool -->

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

Select it in `agents/triager.md`:

```yaml
tools: [read, grep, glob, issues]
```

`execute` receives input, an abort signal, the plugin context and tracker search. Unknown tools or settings, duplicate names and symlinks fail validation.
<!-- code: src/plugin.ts#ToolContext src/folder.ts#loadGraph src/plugin.ts#makePlugin src/folder.ts#GraphSettings src/plugin.ts#readPlugins -->

## Settings

Every member gets the same context: `settings`, `env`, `files` and `log`. `settings` is `plugins.<name>` decoded by `settingsSchema`. `env` holds the variables the plugin lists in `env`, redacted; each name has one owner, a second plugin listing it fails the load, and `NAME_FILE` supplies `NAME` from a file. Only shipped plugins and plugins from a host graph get env; a plugin from the committed graph or any repo graph gets none. `files` reads and writes plain relative paths under `<data>/plugins/<name>`, at most 1 MiB per file. `log` writes a line prefixed with the plugin name.
<!-- code: src/plugin.ts#PluginContext src/plugin.ts#readPluginEnv src/plugin.ts#makePluginFiles src/plugin.ts#readPlugins -->

Settings come in two layers. The host layer is `plugins` in a host graph's `settings.yaml` with `instance.yaml` `plugins` merged over it per key; the repo layer is `plugins` in the committed graph or a graph read from the repo. The host wins per key. The repo layer is checked by `repoSettingsSchema`, so a plugin without one takes no repo settings; a repo plugin's own settings use `settingsSchema`. Keep trust, listen addresses, URLs and paths out of `repoSettingsSchema`. `false` in the host layer removes a plugin; the repo layer cannot remove one. A plugin without `settingsSchema` takes only `{}`.
<!-- code: src/plugin.ts#readPlugins src/services.ts#readHostPlugins src/services.ts#hostSettings src/harnesses.ts#readConfiguredGraph -->

Plugin names are lowercase letters, digits, `-` and `_`, starting with a letter; `engine` is reserved. A plugin from a host graph replaces a shipped plugin of the same name; any other duplicate, including one from the committed graph, fails the load. The engine still picks a tracker or runner from the committed graph by its own name.
<!-- code: src/plugin.ts#readPlugins -->

Review plugins before use. They can access host files, environment and network during validation and execution. The engine supplies Effect, AI SDK and public plugin, tracker and runner entries. Other dependencies resolve from the graph. Helpers in subfolders affect the graph hash. Declarations reload on each sync; runner or imported-helper changes need a restart.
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

Hooks run one at a time. Repo plugins go first, then host plugins, then shipped ones; within each, the order of the `plugins` keys in `settings.yaml`, then filename order. Each hook has 30 seconds. A throw, a timeout or an invalid result is logged and the run goes on, except for `on.session`.

`on.session` gets the run (`id`, `workflow`, `step`, `status`, `tries`, `rounds`, `waiting`), the `issue` with its `labels` and `events` when the tracker answered, the run's `spend`, `limits.minutes` as `minutes`, and `stop: 'timeout'` after a timeout. It may return `{ meta, minutes, costNote, call }`. `minutes` is the timeout for the run's next sessions and commands; the lowest value wins. `costNote` follows the cost in the status header. `call: { verb: 'wait', input: { why } }` makes the run wait with `waiting: { on: <plugin>, why }`; the last plugin that calls wins. When trusted events reach a run that waits on a plugin, the session hooks run again; when none calls `wait`, the run goes on. A throw or a timeout makes the run wait on that plugin. People cannot call `wait`. <!-- code: src/plugin.ts#SessionHook src/run/events.ts#runSessionHooks src/run/events.ts#readHookMoves src/verbs.ts#verbTable -->

The shipped `limits` plugin holds `usd-per-run`, `max` and the [limit labels](workflows.md#limits-on-an-issue). It keeps the values in force, who set them, and the timeout in `meta.limits`.

The shipped `eyes` plugin puts 👀 on each comment, label or column event a run takes and keeps the latest ones in `meta.eyes.reactions`; `plugins: { eyes: false }` in host settings turns it off. The shipped `board` plugin moves issues on a project board:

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

The trace keeps one [`hook`](runs.md#the-trace) line per hook and event, so a pass after a failure asks only the hooks that have no line yet. Its `usd` counts toward `usd-per-run`. See the [mention example](../tests/fixtures/triggers/plugins/mention.ts). <!-- code: src/types.ts#Trace src/trace.ts#getRunSpend tests/fixtures/triggers/plugins/mention.ts#settings -->

## Triggers

`triggers` registers `on` keys. Each key holds a `settingsSchema` that decodes `on.<key>`, an optional `columns(settings)` that names the board projects the tracker read needs, and an optional `match(event, settings)` that returns `{ verb, workflow?, input }` or nothing. The engine stamps the call's source: the origin is the plugin, actor and trust come from the event, and only trusted events start runs. A key that no loaded plugin registers fails the graph load. The shipped `defaults` and `comments` plugins register the keys in [Workflows](reference.md#workflows).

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

`syntax` turns a trusted tracker event into a verb call and back. `match(event, { workflows })` returns `{ verb, workflow, input }` or nothing; `format(call)` writes a call as comment text, and the optional `refuse(why)` rewords the reply to a command the engine cannot follow, or returns nothing to post no reply; without it, the reply is the plain reason. The first plugin whose `match` returns a call wins. The shipped `comments` plugin reads [`/agent` comments](workflows.md#commands); without a syntax plugin, comments are plain text and only the CLI, tells and labels steer runs.

```ts
syntax: {
  match: event => (event.comment?.body === '!stop' ? { verb: 'stop', input: { why: 'bang' } } : undefined),
  format: ({ verb }) => `!${verb}`,
}
```

<!-- code: src/plugin.ts#Syntax src/plugins/comments.ts#comments src/verbs.ts#makeEventWithCall src/verbs.ts#formatRefusal -->

## Trackers

`tracker({ repo, studio, dir, ...context })` returns `layer(trust)`, which provides `Tracker`, plus the git remote `origin`. A shipped tracker whose listed variables are set becomes the default. A tracker that keeps its repo on the host sets `origin.mirror` and adds the operations the CLI and Studio call on it: `writeAs`, `writePullEvent`, `merge`, `close`, `export`, `readPull` and `ensureBase`. Without them those commands point at the tracker. Optional `status(n, to, names)` displays status names. `searchIssues` searches only the repository and applies text trust rules.
<!-- code: src/tracker.ts#Tracker src/tracker.ts#TrackerSetup src/tracker.ts#parseIssueSearch src/plugins/folder.ts#folderTracker src/plugins/github.ts#githubTracker -->

Select a plugin name or built-in tracker folder with `--tracker` or [instance and environment settings](local.md#named-instances-and-settings). A tracker plugin comes from a host graph or the committed graph; one from the committed graph gets no env. A graph read from the repo, such as a relative `--dir`, cannot supply a tracker, runner or auth plugin. Unknown or incompatible selections fail `agi check`.
<!-- code: src/plugin.ts#TrackerHost src/services.ts#readHostSettings src/services.ts#pickTracker src/plugins/folder.ts#folder src/plugins/github.ts#github src/run/settle.ts#writeStatus -->

### Your own tracker

Wrap `folder` or `github` from `@jannik-stacks/agi/trackers`; see the [example](../examples/plugins/trackers/my-folder.ts). Preserve the instance's supplied `origin.git` for merge and export. Local CLI writes go directly to the folder. `status: false` disables status display.
<!-- code: src/plugin.ts#TrackerHost src/services.ts#pickTracker src/services.ts#makeTrackerSetup src/plugins/folder.ts#folder src/plugins/folder.ts#folderTracker src/trackers.ts examples/plugins/trackers/my-folder.ts -->

### Watch

`watch(context)` runs once per loop process, from the first instance that uses the plugin's tracker, and returns a stop function. Its settings and `files` come from that instance. `context.readInstances()` lists the instances it serves, each with `name`, `every`, the tracker `dir`, `files` (a folder under the instance data for cursors; plain relative paths only, no symlinks, at most 1 MiB per file) and `readEvents(since)`. `context.deliver({ instance, events, sweep })` appends events to the instance inbox and answers `{ added, dropped }`. It drops events with a CLI or run source, a call, a missing field, a bad date or a date more than 5 minutes ahead, and adds an event already delivered only once. `sweep: true` wakes a sleeping loop. A repo plugin cannot have `watch`.

`pollEvery(context, read)` from `@jannik-stacks/agi/trackers` returns `{ poke, stop }`. It reads each instance every `every` minutes, and once more a minute after `poke(instance)`, from its stored cursor minus 5 minutes, and delivers the events sorted in chunks of 500. The cursor never passes the time the read started. The shipped `github` plugin polls this way; `folder` watches its folder and asks for a sweep on an edit.
<!-- code: src/plugin.ts#WatchMember src/plugin.ts#WatchContext src/run/watch.ts#makeWatchHost src/run/inbox.ts#appendInboxEvents src/plugins/poll.ts#pollEvery src/read.ts#findPathUnder -->

## Runners

`runner` receives the plugin context and `RunnerHost` (`{ data, image, cache, direct }`), then returns a `Runner` layer. `open` starts a box for a checkout; `whyRefused` explains unsupported settings. `@jannik-stacks/agi/runners` exports `makeBoxRunner({ op, run })`: `op` handles box operations and `run` executes commands. Preserve read-only access and network restrictions. See [runner selection and validation](sandbox.md#runners) and [Modal](../examples/plugins/modal/modal.ts).
<!-- code: src/plugin.ts#makePlugin src/plugin.ts#RunnerHost src/sandbox.ts#Runner src/services.ts#pickRunner src/plugins/runners.ts#local src/plugins/runners.ts#box src/plugins/runners/remote.ts#makeBoxRunner src/services.ts#whyRunnerRefuses examples/plugins/modal/modal.ts#makeModalRunner -->

## Auth

`auth` receives the plugin context, then checks each request's URL, headers and login form. It returns `{ kind: 'user', user }`, `{ kind: 'login', url }` or `{ kind: 'refuse', why }`. Every studio page, API, action and live connection passes this gate.
<!-- code: src/plugin.ts#AuthMember src/plugin.ts#AuthRequest src/plugin.ts#AuthResult -->

Auth selection uses the first value: `npm run dev -- --auth <name>`, instance env, the one auth plugin listed under the host graph's `plugins`, shell `AGENTGRAPH_AUTH`, then `token`. Repository graphs cannot select auth. Served instances must agree on auth and settings.
<!-- code: src/services.ts#pickAuth -->

`token` generates a random token and prints a login URL. `AGENTGRAPH_STUDIO_TOKEN` sets a fixed token. `password` uses `AGENTGRAPH_STUDIO_PASSWORD`; explicitly selected `none` skips login. The [Cloudflare Access example](../examples/plugins/cloudflare-access.ts) checks signed headers and allowed email domains.
<!-- code: src/plugins/auths.ts#token src/plugins/auths.ts#password src/plugins/auths.ts#none examples/plugins/cloudflare-access.ts#settings -->

`AGENTGRAPH_STUDIO_KEY` sets a signing secret of at least 32 characters. `AGENTGRAPH_STUDIO_API_TOKEN` allows bearer access when the plugin requests login. Instance env overrides the shell. Signed cookies apply to the host and port, last one hour and renew for up to twelve hours. Changed signing inputs invalidate them. `POST /auth/logout` ends a session. Cross-site writes and live connections are rejected. `AGI_HOST` sets the listen address; `AGI_ALLOWED_HOSTS` lists allowed hostnames.
<!-- code: studio/auth.ts#readStudioAuth studio/auth.ts#makeStudioAuthPlugin src/hash.ts#isSameSecret studio/vite.config.ts#server -->

## Studio pages

`studio` declares a title, local TSX page URL, data schema and `read(settings, hosts)` effect. Optional `watch(settings, hosts)` returns folders to watch. `InstanceHosts` maps instance names to hosts that read runs, checks and tracker data, or `{ why }` for failures. Default-export a React component and set `page: new URL('./Page.tsx', import.meta.url)`. Call `usePluginData` from `@jannik-stacks/agi/studio` with the plugin name and shared browser-safe schema.
<!-- code: src/plugin.ts#makePlugin src/plugin.ts#readPlugins src/types.ts#InstanceHosts src/types.ts#InstanceHost src/engine.ts#makeInstanceHost studio/src/plugins.ts#usePluginData -->

Graph plugins receive only their instance; pages live at `/<instance>/plugins/<name>`. `agi studio --plugins <dir>` or `AGENTGRAPH_STUDIO_PLUGINS` selects a folder containing `plugins/` and `settings.yaml`. Its pages receive all served instances and live at `/plugins/<name>`, with a link to Runs.
<!-- code: studio/plugins.ts#readFolderPages studio/plugins.ts#readHosts studio/dev.ts studio/src/App.tsx#official studio/src/App.tsx#custom -->

Review pages as trusted code: they share the studio's origin and API authority. Browser users may read, post comments and set labels through typed RPC. Other actions require the CLI. Stores opened through `?data=` are read-only.
<!-- code: src/actions.ts#Actions src/engine.ts#makeActionWebHandler src/engine.ts#runLocalActions studio/fixtures.ts#makeStudioDevApiPlugin studio/src/state.ts#runAction -->

`/api/plugins/<name>/data` serves snapshots capped at 16 MiB. Watched changes refresh the page. A failed refresh keeps the previous snapshot and shows an error. Readers and settings stay server-side. See [reload rules](#plugins).
<!-- code: studio/plugins.ts#makeStudioPagesPlugin studio/plugins.ts#readStudioPages studio/plugins.ts#readWatchRoots -->

See [dashboard widgets](../examples/dashboard/README.md). [Results](checks.md#the-results-tab) uses the same descriptor and data hook at `/results`, even when the graph fails to load.
<!-- code: examples/dashboard/plugins/dashboard.ts examples/dashboard/plugins/dashboard/data.ts#DashboardSettings examples/dashboard/plugins/dashboard/data.ts#sources examples/dashboard/plugins/dashboard/read.ts#readDashboard -->

[Bench](../examples/plugins/bench/README.md) is an example plugin loaded with `--plugins`.
<!-- code: studio/plugins.ts#makeResultsPlugin studio/src/results/data.ts#ResultsData studio/src/results/ResultsPage.tsx#ResultsPage examples/plugins/bench/plugins/bench.ts -->

## Engine access

`makeEngineHost(configs)` in `bench/runs.ts` lists allowed stores, reads runs with labels and latest checks, and submits started or imported runs. Submission validates labels and records `bench` as the origin plugin.
<!-- code: bench/runs.ts#EngineHost bench/runs.ts#Submission bench/runs.ts#makeEngineHost -->

The clone's `bin/bench.ts` creates a submitting host. The example Bench studio plugin creates a read-only host from the instances it receives. <!-- code: bench/runs.ts#EngineHost bench/runs.ts#Submission bench/runs.ts#makeEngineHost bench/runs.ts#makeSetHost -->
