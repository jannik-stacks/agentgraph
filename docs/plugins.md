# Plugins

```ts
import { FindSubjects, makePlugin, tool } from '@jannik-stacks/agi/plugins';
import { Schema } from 'effect';

export default makePlugin({
  name: 'issues',
  needs: { find: FindSubjects },
  tools: {
    issues: tool({
      description: 'Search issues in this repository by keywords',
      inputSchema: Schema.Struct({ query: Schema.String }),
      execute: async ({ query }, ctx) => ctx.need('subjects.find', { query, limit: 10 }),
    }),
  },
});
```

This module defines the `issues` tool. An agent selects it with `tools: [issues]`. The engine checks the input schema before it calls `execute`. The engine gives the session an authenticated MCP endpoint and records tool calls and redacted results in the trace. Tool names must be unique across the listed plugins and the harness's built-in tools. <!-- code: tests/fixtures/docs/plugins.ts src/plugin.ts#tool src/plugin.ts#readPlugins src/tools.ts#startTools -->

In the sandbox, `agi file put /tmp/screenshot.png` returns a handle for a PNG or JPEG. A tool can consume it once with `ctx.readFile(ref)`. Each upload allows 10 MiB. A session allows 32 unread handles, 64 MiB held and 256 MiB received. Unread handles expire when the session closes. The store keeps the bytes by hash. <!-- code: src/tools.ts#makeFiles src/store.ts#fileStore infra/local/sandbox/file.ts#runFile -->

## Containers

```yaml
plugins:
  schedule:
    container: true
  ./plugins/notes.ts:
    container: { network_mode: bridge, mem_limit: 256m, environment: [NOTES_TOKEN], volumes: ['/srv/notes:/srv/notes:ro'] }
  ./plugins/links.ts:
    group: web
    container: &web { network_mode: bridge }
  ./plugins/feeds.ts:
    group: web
    container: *web
  limits:
    group: local
  board:
    group: local
  npm:agi-plugin-alerts: {}
```

A key under `plugins` names a listed plugin, a `./path` next to `settings.yaml` or an `npm:` package. A module key lists the module's default export, served from a plugin process; the engine does not import it. A module key must match the plugin name: `./plugins/notes.ts` serves `notes`. A plugin whose entry sets neither `group` nor `container` runs in the group `shared`, one node process next to the engine. This holds for a module key and for a listed plugin that ships with the engine and has only the parts a process serves: `needs`, handled requests, the `status.changed`, `session.checked` and `events` hooks, its own `watch`, a `page`, keys, declared `env`, and triggers made of a `settingsSchema` with optional `match` and `columns` data. Today these are `board`, `defaults`, `limits` and `schedule`. The engine checks their settings with their own schema at load, so a bad `board.project` fails the load. A listed plugin runs in a process only as it ships: a changed copy, such as one that spreads `limits()` and replaces a hook, runs in the engine, and giving it `group` or `container` fails the load, as does a grouped plugin that is not listed. The `board()`, `defaults()`, `limits()` and `schedule()` factories return frozen plugins, so changing one in place throws. Two module keys that serve the same plugin name fail the load before any group starts. A listed plugin with `tools`, `syntax`, trigger functions, `cli`, `runner`, `data` or other hooks still runs in the engine process, and a module key that defines one of them fails the load and names it. The engine builds the watch of an `events` hook itself. A plugin that defines its own `watch` beside an `events` hook fails the load. Plugins keep the order of the list, then of the module keys under `plugins`, whatever their group. Plugins with the same `group` share one process. A plugin with `container` and no `group` is a group of its own and never shares a process with an explicit group of the same name. An explicit group `shared` may set `container` like any group; the listed plugins then stay in the engine. A group without `container` runs as a node process on the engine host. A group with `container` runs in one container, which the engine starts with `docker run` read only, without network unless `network_mode` says otherwise, as the host user and with only the environment variables named in `environment`. Every plugin of a group sets the same `container`, or none; a YAML anchor saves repeating it, and a difference fails the load. Each plugin keeps its own files folder `<data>/plugins/<name>`, settings and keys. A group is one trust boundary: its plugins share a process and can read each other's files folders, so give a plugin its own `container` to isolate it. A group of one runs in its files folder; a larger group runs in `<data>/plugins`. `volumes` lists more `docker run --volume` mounts in compose style, such as `/srv/notes:/srv/notes:ro`. A tracker in a container that writes with the run's checkout needs the instance data folder at the same path, since it holds the worktrees in `cache/work`, their indexes in `cache/index` and the mirror in `mirror.git`. A folder tracker also needs its origin and issue folder. A tracker that gets a checkout it cannot see fails the write with an error that names this folder. <!-- code: src/plugin.ts#readPlugins src/plugins/describe.ts#whyUnserved src/plugins/describe.ts#defineShipped src/serve.ts#ContainerSettings src/serve.ts#makeDockerArgs src/serve.ts#startGroup -->

The engine starts a group when it loads the plugins and reuses it for every registry with the same modules and container, whatever their settings, so one run shares one process per group. A graph whose module keys join `shared` changes its modules, so its registry gets a process of its own beside the one for the listed plugins. A group of listed plugins only starts on the first call to one of them, since the engine reads their descriptions from the listed definitions; a group with a module key starts at load to read them. A verb that calls no plugin starts no process. A group without `container` that has not described its plugins after 30 seconds fails the load at once and is killed with `SIGKILL`, even when a process it started still holds its output; a container start has no such bound, since it may pull an image. When the group process exits, the next call to one of its plugins starts it again. When the engine exits on its own, it closes each group's stdin, kills a group that has not exited after 3 seconds and removes its sockets. On `process.exit` it removes the sockets, and the group exits when its stdin closes. A module that serves another plugin name than its key stops the group. When a group describes other plugins than the engine loaded, on its first start or a later one, the call fails and the next load starts the group anew. A group that fails to start reports its name, exit status and the last 4 KiB of its stderr, and leaves no process or socket behind. Each stderr line of a group is printed with the group name in brackets, and a plugin's `log` lines also carry the plugin name. <!-- code: src/serve.ts#openGroup src/serve.ts#startGroup tests/serve.test.ts -->

A group serves the handled requests and hooks of all its plugins with Effect RPC over HTTP on one unix socket, addressed by plugin and request, and the engine serves the plugins' `needs` on a second socket. Both carry a bearer secret that the engine generates per start. The engine passes it in `AGENTGRAPH_PLUGIN_SECRET`, the socket folder in `AGENTGRAPH_PLUGIN_SOCKETS` and the files folder of each plugin as the first line on stdin, so they stay out of `docker inspect`; each call carries the plugin's settings, which the group checks with the plugin's own schema, and the values of its declared `env`; the group refuses to start without the secret. At connect the engine reads each plugin's name, settings and key schemas, and the digests of the requests it handles and needs. A digest that differs from the engine's or from another plugin's fails the load. A stream delivers items while the handler runs, and an aborted call interrupts the handler in the group. A handler that fails fails only its call. <!-- code: src/plugins/host.ts#serveGroup src/plugins/describe.ts#makeDescription src/serve.ts#makeWireHandler src/serve.ts#makeWireClient tests/serve.test.ts -->

Each call carries its caller, subject, operation, the requests it may call and its key, set by the engine. A need the plugin calls back runs with the engine's binding for that call, so the plugin cannot pick another caller or a request the engine did not grant. A hook can write a `comment`, `label`, `react` or `field` proposal only on the run's issue and the issues the engine delivered to it. <!-- code: src/serve.ts#CallContext src/dispatch.ts#makeDispatch src/run/events.ts#readHooks -->

A plugin lists the requests it handles in `handles` and the requests it calls in `needs`, and it can call only those; the engine itself may call any handled request. Only the engine sends `command.run`, `subject.readData` and `subject.writeData`; a plugin reaches its item data through `data`, which checks `data.reads`, the owner and the schema. A request that streams, such as `events` or `command.run`, takes an `async function*` hook, and a request that answers once takes a plain hook. A request listed twice, a handled request without a hook, or a schema check the digest cannot represent fails `definePlugin`. The engine builds one handler table at load. A request with two handlers, a required need without a handler, or a need whose schemas differ from the handler's is a load error. A call checks the payload, result and error against the request schemas. The handler runs with its own keys, files and environment. The engine sets the caller, the subject and an operation ID, and a payload cannot change them. The subject is the run's item as `{ plugin, id }`: the tracker plugin that owns it and its ID there, such as `{ plugin: 'github', id: '178' }`. Hook inputs carry no issue number; a hook reads `subject` from its context. A declared error is encoded with the request's error schema where the handler throws it and decoded once at the caller, so a `Refused` or a plain string error crosses a container socket unchanged. GitHub handles `board.setField`. The engine handles `instances.read` itself and answers a watch with the instances it serves. <!-- code: src/dispatch.ts#makeHandlers src/dispatch.ts#makeDispatch src/requests.ts#runRequest src/define.ts#definePlugin src/plugins/github.ts#github -->

## Settings

```yaml
limits-max: { usd-per-run: 20 }
plugins:
  limits: { usd-per-run: 6 }
```

```yaml
on: issues
plugins: { limits: { usd-per-run: 4 } }
steps:
  x: { agent: a, plugins: { limits: { usd-per-run: 2 } } }
  y: { agent: a }
```

The first block is in `settings.yaml`. The second is frontmatter for a workflow with agent `a`. A plugin's `key` declares the schema for `plugins.<name>` at all three levels. Hooks and tools get the closest whole block as `key`. Step `x` gets 2, step `y` gets 4, and a workflow without an override gets 6. A claim of a key other than the plugin name sits at the top level, as `limits-max` does in `settings.yaml`. A plugin can separately declare `settingsSchema` for graph settings available as `context.settings`. A plugin with neither schema accepts only empty settings. <!-- code: tests/keys.test.ts src/plugin.ts#readPlugins src/keys.ts#readKey src/run/events.ts#readHooks src/run/execute.ts#openSession -->

```ts
claims: [{ at: 'on', key: 'schedule', schema: Schedule }],
```

Each claim names a place, a key and a schema. The engine registers each listed plugin's `key` and `claims`. An explicit claim adds a field in `settings`, `workflow`, `step`, `agent` or `check`. A claim at `on` registers a trigger. A hook can read its own graph claims with `await claim(at, name, key, step?)`. The loader reports unclaimed fields, invalid values, duplicate claims at one place and claims on engine fields. The wrapped plugin name can match a core field. For example, core `limits` and `plugins.limits` have separate schemas. <!-- code: src/plugins/schedule.ts src/define.ts#definePlugin src/keys.ts#makeKeyClaims src/keys.ts#compileKeys src/folder.ts#compileTriggers -->

At workflow and step level the loader silently ignores a `plugins` value that is not a map. <!-- code: src/keys.ts#splitWorkflowKeys src/keys.ts#compileKeys -->

A grouped plugin sends its settings and key schemas to the engine as JSON Schema. Its description rejects filters without a JSON Schema representation and value transforms, except a decoding default on an object value such as board's `fields`. Board in a group describes `project` as a string to the engine and still checks the `owner/number` format itself. <!-- code: src/plugins/describe.ts#findLoss src/plugins/describe.ts#makeDescription src/plugins/board.ts#Settings -->

Host values such as `github({ listen: { port: 5188 } })` are config arguments. To disable a plugin, omit it from the list. Each name must be unique and match `^[a-z][a-z0-9_-]*$`. The engine reserves `engine` and `run`. Each plugin context supplies `log`, declared `env` values (also read from `NAME_FILE`) and `files` for relative text files up to 1 MiB each. <!-- code: src/plugin.ts#PluginFile src/plugin.ts#readPluginEnv src/meta.ts#ownerPattern src/read.ts#readFileUnder src/plugins/github.ts#github -->

## Run hooks

| Hook       | When it runs                                                                                                                                | Reply                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `delivery` | A run takes events                                                                                                                          | Optional `meta`. The `eyes` plugin reacts to comments, labels and board moves. |
| `status`   | The displayed issue status changes                                                                                                          | Optional `meta`. The `board` plugin maps status to project field values.       |
| `end`      | The run settles as done or stopped                                                                                                          | Optional `meta`.                                                               |
| `session`  | Before and between attempts, at session start, on a pass condition change, after a timeout or a trusted event for a run waiting on a plugin | Optional `meta`, `minutes`, `costNote`, `call` and `watch`.                    |
| `event`    | A trusted event has a registered move                                                                                                       | A move, `{ move, why, usd }`, or no decision.                                  |

For example, `plugins: { board: { project: acme/3, fields: { Status: { working: In progress, done: Done } } } }` sets two field values. An unmapped status clears the field. GitHub needs project write access. <!-- code: src/plugins/eyes.ts#eyes src/plugins/board.ts#Settings src/plugins/github.ts#readProjectToken -->

Hooks run one at a time with a 30-second timeout per call. On delivery, status, end or admission, returned `meta` replaces the plugin's entry for that run. Read it with `meta.read()`. For data that follows an issue across runs, declare `data: { schema, reads }`. A hook can write its own entry and read entries whose owners it lists. The folder tracker stores entries in `data.json`. GitHub stores them in a hidden section of the issue body. Both expose their labels. <!-- code: src/run/events.ts#runHooks src/run/events.ts#callHook src/run/item.ts#makeItemData examples/plugins/trackers/folder.ts#readItemData src/plugins/github.ts#readBodyData -->

A failed delivery, status or end hook logs a warning. A failed session hook requests a wait. The lowest returned `minutes` and last returned `call` win. The call takes a nonempty `input.why`. A wait names the plugin and reason. A stop ends the run. A cancel asks how to continue. <!-- code: src/requests.ts#SessionResult src/run/events.ts#runSessionHooks src/verbs.ts#verbTable -->

## Reactive totals

```ts
export const spendMeasures = {
  usd: { op: 'sum', of: ['sessionEvent.usd', 'hook.usd', 'usd'] },
  unpriced: { op: 'last', of: ['sessionEvent.unpriced', 'unpriced'] },
} as const satisfies Record<string, Measure>;
```

`limits` returns `watch: { measures: spendMeasures, pass: { properties: { usd: { maximum: next.usdPerRun.value } } } }`. Each measure takes the first present path in `of`. Optional `where` fields require exact matches. The operations are `sum`, `count`, `max`, `min` and `last`. <!-- code: src/result.ts#Measure src/result.ts#makeNextValue src/plugins/limits.ts -->

After each harness event appended to a run trace, the engine folds unread trace and check lines into the run's totals. When a pass condition changes in either direction, the engine calls all session hooks with the run's spend. The hook receives no separate value for a custom measure. Judge sessions buffer their events and have no live watch. See [run storage](runs.md). <!-- code: src/run/execute.ts#openSession src/run/live.ts#startSessionWatch src/run/totals.ts#readTotalTail src/run/events.ts#readRunSpend -->

The timing of a session’s cost updates depends on its harness. The opencode parser reads each `step-finish`, pi reads assistant `message_end`, Claude reads the final result and Codex reads `turn.completed`. <!-- code: harnesses/opencode.ts#opencode harnesses/pi.ts#pi harnesses/claude.ts#claude harnesses/codex.ts#makeCodexHarness -->

A returned `wait`, `stop` or `cancel` interrupts the session. The driver asks the hooks again to apply the decision. To start a second workflow, the hook sends a trigger event through its own watch and can let the current session continue. This requires the hook and watch to share the process that holds the delivery callback. A grouped plugin's watch and hooks run in the same group process. <!-- code: src/run/steps.ts#runSteps src/plugin.ts#SessionHook src/serve.ts#startGroup tests/fixtures/remote/overrun.ts tests/live-totals.test.ts -->

## Event hooks

An event hook gets the event, issue, run and proposed move. It can use `signal` and `priceUsd(model, tokens)`. The last usable move wins. A hook's `stop` takes precedence. Only a human wait can take `pass` or `back`. The engine records each completed decision in the trace. If a hook fails, the next sync retries it with the later events still pending. Commands, bot events and comments routed elsewhere skip this hook. See [review events](workflows.md#review-events). <!-- code: src/plugin.ts#EventHook src/run/events.ts#readHookMoves src/verbs.ts#pickEventMove tests/fixtures/triggers/mention.ts -->

## Watch

```ts
export type PluginWatch<S = undefined> = (context: WatchContext<S>) => Promise<() => Promise<void>>;
```

A loop starts each non-tracker watch and the selected tracker's watch, once per plugin name across its instances. `readInstances()` lists the instances the plugin serves and their workflow `on` maps. A grouped plugin's `events` hook streams over its socket until the engine closes the call. A grouped plugin's own `watch` runs in its process for as long as that call: `readInstances()` there returns each instance's `name`, `repo`, `every` and `on` through `instances.read`, without `files` or `readEvents`, and `deliver` goes to the engine as `watch.deliver` and returns the engine's result. Its instance handles cannot read tracker events. A watch gets a `signal`; stopping the watch aborts it and every request the watch is waiting on. An `events` hook of `definePlugin` reads only its plugin settings key. When it yields an invalid item or a delivery fails, the engine closes the stream, logs why and starts it again after a backoff of up to one minute. See [run starts](workflows.md#run-starts) for event ownership and schedule slots. <!-- code: src/services.ts#pickTracker src/run/watch.ts#makeWatchHost src/define.ts#makeWatch -->

`deliver({ instance, events, sweep })` returns `{ added, dropped }` or `{ why }`. The inbox deduplicates events, drops malformed or future-dated entries (over five minutes ahead), and rejects entries with a source or a call. A sweep requests a tracker scan. <!-- code: src/run/watch.ts#makeWatchHost src/run/inbox.ts#appendInboxEvents -->

`pollEvery(context, read)` in `@jannik-stacks/agi/trackers` polls each instance at its interval, with a five-minute cursor overlap and up to 500 events per delivery. A poke allows another read one minute after the last one. GitHub uses this helper. The folder tracker requests a sweep when its files change. <!-- code: src/plugins/poll.ts#pollEvery src/plugins/github.ts#github examples/plugins/trackers/folder.ts#folder -->

## Trackers

A tracker plugin is a plugin that handles `subject.read`. It answers `tracker.read` with the git `origin`, an optional local `mirror`, an optional `push` remote that `agentgraph/` branches are fetched from instead of the origin, `links: true` when bot posts may link to the Studio, and `local: true` when CLI verbs may write as the instance owner. It may answer `checkout.token` with a token for fetching the origin. It also handles the `subjects.find`, `subjects.events` and `checkout.base` requests and the write requests `subject.write`, `subject.findWrite`, `subject.setStatus`, `subject.setHeader`, `subject.close`, `subject.readData` and `subject.writeData`, which `makeSubjectHandlers` builds. The engine passes the selected tracker, its folder, trust list and writer as `host.tracker`. A write that uses the run's checkout gets it as data in `checkout`: the folder, the git environment, `base`, `head` and `published`. The handler returns the `head` and `published` it leaves there in `checkout` next to the outcome, also on a refusal, and the engine applies them before its next step. The engine holds the run lock for the whole write and does not interrupt it. The paths are absolute, so the tracker must see the engine's filesystem. Only the engine sends `checkout`; a plugin that calls `subject.write` with one is refused. A push also writes `refs/worktree/published` in the worktree's git folder, so a retry after a lost reply builds on its own push. The folder tracker also handles `pull.read`, `pull.review`, `pull.merge` and `pull.export`. The engine passes the branch the issue's latest run worked on as `branch` and closes the issue behind a merged branch with a second `subject.close`. A custom tracker can wrap the shipped handlers and preserve its origin, as [my-folder](../examples/plugins/trackers/my-folder.ts) does. <!-- code: src/subjects.ts#ReadTracker src/subjects.ts#ReadCheckoutToken src/subjects.ts#WriteSubject src/plugins/pulls.ts#PullMerge src/subjects.ts#SubjectClose src/subjects.ts#writeSubject src/services.ts#makeTrackerSetup src/plugins/subjects.ts#makeSubjectHandlers -->

The engine uses the one tracker plugin in the list. With several, it uses the one whose declared `env` is set. GitHub is the default list's tracker. <!-- code: src/services.ts#pickTracker agentgraph.config.ts -->

## The folder tracker

```sh
export AGENTGRAPH_CONFIG=examples/plugins/trackers/agentgraph.config.ts
agi open "Handle an empty string in padStart"
agi review 1 changes "also cover length zero"
agi merge 1
git merge agentgraph/1
```

The [folder tracker](../examples/plugins/trackers/folder.ts) is a worked example of a tracker plugin, and the test double for the engine. [Its config](../examples/plugins/trackers/agentgraph.config.ts) lists it in place of GitHub. It keeps each instance's issues under `tracker/` in the instance folder. `AGENTGRAPH_TRACKER_DIR` points it at another folder, and picks it when GitHub is listed too. `@jannik-stacks/agi/trackers` exports it as `folder`. <!-- code: examples/plugins/trackers/folder.ts#folder examples/plugins/trackers/agentgraph.config.ts src/main.ts#readInstanceEnv src/trackers.ts -->

It stores `issue.md` in numbered folders. It keeps the timeline in `events.jsonl`, reactions in `reactions`, plugin item data in `data.json`, and branches in `origin.git`. Pull requests add `pull.json` and `diff.patch`. Graph `status` settings control the parent folder. Frontmatter records the issue state. To open an issue, write `issue.md` under an unused number or use `agi open`. The tracker compares manual label edits with `labels.json` and attributes changes to the issue author. Trusted labels can start workflows. The engine's own issues and label edits cannot supply a trusted trigger label. <!-- code: examples/plugins/trackers/folder.ts#folder examples/plugins/trackers/folder.ts#writeIssueFile src/workflow.ts#findTrustedLabel -->

A plugin adds CLI verbs with `cli`, a map from verb to `{ args, flags, what, run }`. `run` gets the parsed arguments and flags, and a host that can sync the instance, prepare its graph, drive an issue and report on it. A verb that shadows an engine verb is a load error. The folder tracker's [verbs](../examples/plugins/trackers/folder-cli.ts) refuse to run on a tracker that is not local. <!-- code: src/plugin.ts#CliVerb src/plugin.ts#CliHost src/plugin.ts#readPlugins bin/cli.ts#readArgs examples/plugins/trackers/folder-cli.ts#verbs -->

| Verb | Action |
| --- | --- |
| `open "<text>"` | Open an issue with the first line as its title, then drive it until it waits or ends. `--workflow`, `--label` and `--run-label` pick the workflow, add issue labels and set run labels. |
| `say <n> "<text>"` | Post a comment and drive the issue. `--line <path>:<line>` comments on a pull request line. `--label` adds issue labels. |
| `review <n> approve`, `review <n> changes "<why>"` | Approve the pull request, or request changes with pending line comments and drive the issue. |
| `merge <n>` | Fast-forward the instance base and close the issue associated with the branch. Merge the exported branch into your own checkout separately. |
| `export <n>` | Export the branch again. `--as <agentgraph/branch>` exports to another branch. `--patch <file>` writes to a new file. |
| `close <n>` | Close the issue and its open pull request without merging. |

The tracker exports the pull request branch into your repository and leaves the working tree and index alone. It skips automatic export if you moved, deleted or checked out the branch. Use `--read-only` to save an instance that writes no repository refs, and `export --patch` to retrieve a change. <!-- code: examples/plugins/trackers/folder.ts#writePullToRepo src/instance.ts#ensureInstance src/plugins/pulls.ts#mergePull -->

## Runners

A runner factory takes `RunnerHost` (data folder, image, cache and direct hosts) and returns a `Runner` layer. `open` prepares a checkout as a workspace. `whyRefused` reports settings it cannot enforce. `makeBoxRunner({ op, run })` in `@jannik-stacks/agi/runners` connects a remote runner. See [runner selection](sandbox.md#runners) and the [Modal example](../examples/plugins/modal/modal.ts). <!-- code: src/plugin.ts#RunnerHost src/sandbox.ts#Runner src/plugins/runners/remote.ts#makeBoxRunner -->

The engine runs every command through the `command.run` request. The payload holds the argv, workspace references, a profile (network, read-only root, limits, tool relay), environment values, credential references and a timeout. The handler streams `line` frames and then one `exit` frame with the code and usage. An aborted signal stops the command. Credentials travel as references, and the handler reads each value with `credential.read` while the command runs. `makeRunnerPlugin` turns a runner factory into a plugin that handles `command.run` in the opened workspace. `AGENTGRAPH_RUNNER` picks the one handler when several plugins offer it. <!-- code: src/requests.ts#RunCommand src/command.ts#readCommandLines src/plugins/runners/serve.ts#makeRunnerPlugin src/plugin.ts#readPicks -->

## Comment syntax

A syntax plugin supplies `match(event, { workflows })` and `format(call)`. The first match in config order wins. The optional `gesture(verb, label)` names the tracker gesture that replaces a verb, and comments cannot call a verb that has one. The engine uses it in its hints. The optional `refuse(why, event)` can reword or suppress a refusal. A trigger's optional `match` and `columns` are data, so a served plugin can define them. Each `match` rule lists event `kinds`, `equal` pairs of an event path and a settings path that must match, and `within` pairs that must match only when the setting is set. The first rule that fits gives its `call`, whose input text fills `{path}` from the workflow's settings. `columns` names the settings path that turns column reading on (`when`) and the one that selects the board (`from`). The engine matches each event against this data itself, with no request to the plugin. A trigger's optional `move` function runs in the engine, so a served plugin cannot define it. A served plugin delivers the event through its watch. <!-- code: src/plugin.ts#Syntax src/plugin.ts#Trigger src/verbs.ts#makeEventWithCall src/verbs.ts#formatRefusal src/verbs.ts#matchTrigger src/run/events.ts#findTriggerColumns src/event.ts#TriggerData -->

## Auth

Studio checks requests and live connections with one auth plugin. Selection uses `npm run dev -- --auth <name>`, instance `AGENTGRAPH_AUTH`, shell `AGENTGRAPH_AUTH`, then `token`. The plugin handles the `login.check` request and returns `user`, `login` or `refuse`. The [Cloudflare Access example](../examples/plugins/cloudflare-access.ts) checks signed headers. <!-- code: src/requests.ts#CheckLogin src/services.ts#pickAuth studio/auth.ts#readStudioAuth studio/auth.ts#makeStudioAuthPlugin -->

`token` prints a login URL. Set `AGENTGRAPH_STUDIO_TOKEN` for a fixed token. `password` reads `AGENTGRAPH_STUDIO_PASSWORD`. Selecting `none` grants access to anyone who can reach Studio. `AGENTGRAPH_STUDIO_API_TOKEN` grants bearer access when the plugin requests login. Signed sessions last one hour and renew up to twelve hours. `AGENTGRAPH_STUDIO_KEY` takes at least 32 characters. Changed signing inputs invalidate sessions. `POST /auth/logout` clears the cookie. Studio rejects cross-origin writes and live connections. <!-- code: src/plugins/auths.ts studio/auth.ts#makeStudioAuthPlugin -->

## Studio pages

```ts
export const PageData = Schema.Struct({ at: Schema.optionalKey(Schema.String), views: Schema.Array(PageView) });
export type PageData = typeof PageData.Type;

export type PageHost = {
  readRuns: () => Promise<RunRecord[]>;
  readRun: (run: string) => Promise<{ checks: CheckEntry[]; trace: Trace[] }>;
  readEvents: (since: string) => Promise<Event[]>;
};
```

| View     | Fields Studio renders                                                                                                                                                                                                                                             |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text`   | `text` and optional `tone` (`muted` or `warn`).                                                                                                                                                                                                                   |
| `days`   | `title`, `note`, `total` and rows with `day`, `series` and `value`. Select `counter`, `bar`, `line` or `table`. Each counter bar segment shows its series name and total on hover. Optional fields set USD units, series tones and a skipped count with a reason. |
| `action` | A button with `text`. It submits `input` to the Studio `say` or `label` action with the current user's permissions.                                                                                                                                               |

A plugin declares `page: { title, schema, read }`. The engine encodes the reply with the page schema. Studio checks it against `PageData` and renders it at `/<instance>/plugins/<name>`. The header shows the snapshot time (`at` or the current time) and “Days use UTC.” Page reads can request runs, checks, traces and events from that instance. Without a run data folder, Studio lists the page and shows “No instance with run data is served.” A grouped plugin's page reads in its process: the description carries `title` and `watch`, the engine sends `page.read`, and the page's `readRuns`, `readRun` and `readEvents` reach the engine as `runs.read`, `run.read` and `events.read`. Runs and trace lines cross that socket without a schema check, since their schemas hold checks the request digest cannot represent. <!-- code: src/page.ts#PageData src/page.ts#PageHost src/plugin.ts#readPlugins studio/plugins.ts#makePageHost studio/plugins.ts#readDataPages studio/src/DataPage.tsx#DataPage src/engine.ts#makeActionWebHandler -->

`GET /api/plugins/<name>/data` accepts an instance query and serves up to 16 MiB. A failed refresh keeps the last snapshot and shows the error. The default watch covers run data in the instance folder. In the plugin, `page: { watch: ['notes'] }` adds `<data>/plugins/<name>/notes` to this page's watch. Each entry must be a plain relative path inside the plugin's own files folder. An invalid path or a symlink prevents Studio from starting. <!-- code: studio/plugins.ts#makeStudioPagesPlugin studio/plugins.ts#readPageFolders studio/served.ts#startWatch src/read.ts#findPathUnder studio/src/state.ts#makeLiveJsonAtom -->

The dashboard plugin defaults an omitted `widgets` list to `[]`. It checks the filters when it reads the page. An `issues` widget with `workflow` or `step` displays a page warning naming the widget and the field. See the [dashboard settings](../examples/dashboard/README.md). [Results](checks.md) and [Bench](bench.md) have their own Studio readers and views. <!-- code: examples/plugins/dashboard/data.ts#DashboardSettings examples/plugins/dashboard/read.ts#readDashboard studio/plugins.ts#readResultsPage studio/plugins.ts#readBenchPages -->
