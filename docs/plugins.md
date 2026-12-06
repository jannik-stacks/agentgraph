# Plugins

```ts
import { definePlugin, engine } from '@jannik-stacks/agi/plugins';
import { Schema } from 'effect';

const Settings = Schema.Struct({ prefix: Schema.String });

export default definePlugin({
  name: 'notes',
  keys: { notes: Settings },
  hooks: {
    'status.changed': async ({ run }, { keys: { notes }, call, log }) => {
      const live = await call(engine.listRuns, { live: true });
      log(`${notes.prefix}: ${run.id} ${run.status}, ${live.length} live runs`);
    },
  },
});
```

This plugin logs each run change and how many runs are live. Its settings are `plugins: { notes: { prefix: status } }` in `settings.yaml`. `keys` declares schemas. `hooks` contains functions keyed by request name. `call(request, input)` sends a request to the plugin that answers it, or a command to the engine. <!-- code: src/define.ts#definePlugin src/define.ts#RequestContext src/requests.ts#sent src/run/live.ts#runStatusHooks -->

| Hook or field                | Input                                                                                                                                                                                                                                                                                                                                                              | Result                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hooks['instances.changed']` | `{ instances: { name, data, on, tracker? }[] }`, the served instances.                                                                                                                                                                                                                                                                                             | No result. The hook does one pass and starts or stops the plugin's own loop.                                                                                                                                                                                                                                                           |
| `hooks['session.checked']`   | Run id and instance, labels, events, spend, command timeout, timeout stop.                                                                                                                                                                                                                                                                                         | `SessionResult`: optional timeout, cost note, call and measure watch.                                                                                                                                                                                                                                                                  |
| `hooks['status.changed']`    | `{ run: RunView, from?: { status, step } }` after a run changes.                                                                                                                                                                                                                                                                                                   | Optional `{ watch }`; the hook runs again when its pass flips.                                                                                                                                                                                                                                                                         |
| `hooks['drafts.freeze']`     | `{ run: RunView, ensure?, aside? }` after an attempt's replies, before its checks. `ensure` is set on step freezes; `aside` names the answering step. The plugin that owns the run's subject freezes last and also gets `frozen`, the drafts of every other plugin in registry order, and `position`, the index in `frozen` where its own drafts belong, which it keeps in the plan's order, plus the step's `tools`, the run's `base`, its pull request as `to` and the flags `replying`, `held`, `pulled`, `untouched`, `changed` and `dirty`. | `{ drafts, verdict?, plan? }`: the drafts the plugin made in this attempt, as JSON, which checks read. Only the subject's plugin returns a `verdict` and a `plan`, and it must return both, the plan as `[]` when there is nothing to write: without either the step fails with an error that names the plugin. In an aside it judges every drafted comment and follow-up issue, whichever plugin drafted it; the engine itself refuses only `ask`, `push`, `run`, `tell` and, without an open pull request, `back`. The verdict holds the `problems` carried to the checks, `answer` when a comments-only reply passes without checks, and `end` when the try fails now, with `replace` when its problems replace the others. The plan holds the writes to settle in order, issues last: each `proposal` with its pull request base and `Stacks on` and `Replaces` lines resolved (`Replaces` names the closed pull request on the branch of the newest earlier run of the workflow, or on the workflow's own branch when no earlier run has one), the issue and thread a comment lands `on`, and for an aside the remark it `answers` and, for each follow-up issue, the `operation` it lands under. The engine stores the plan with the drafts before the checks and lands it as stored, also on a replay. |
| `handles`                    | A list of `Rpc.make` request contracts.                                                                                                                                                                                                                                                                                                                            | Each request has a function under its tag in `hooks`.                                                                                                                                                                                                                                                                                  |

These hooks run in the engine process or in a plugin group. See [instances](#instances), [engine commands](#engine-commands) and [planned changes](#planned-changes). <!-- code: src/requests.ts#InstancesChanged src/requests.ts#SessionChecked src/requests.ts#SessionResult src/requests.ts#StatusChanged src/requests.ts#FreezeDrafts src/requests.ts#Verdict src/plugins/outcomes.ts#pickVerdict src/requests.ts#RunView src/define.ts#definePlugin src/plugins/schedule.ts src/serve.ts#startGroup -->

[Plugin examples](plugin-examples.md) shows one small plugin for each of hooks, triggers, runners, trackers, pages and CLI verbs.

## Containers

```yaml
plugins:
  schedule:
    container: true
  ./plugins/notes.ts:
    container:
      { network_mode: bridge, mem_limit: 256m, environment: [NOTES_TOKEN], volumes: ['/srv/notes:/srv/notes:ro'] }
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
  npm:agi-plugin-dashboard: {}
```

A key under `plugins` names a listed plugin, a `./path` next to `settings.yaml` or an `npm:` package. A module key imports the module's default export and lists it. A module key must match the plugin name: `./plugins/notes.ts` serves `notes`. A plugin runs in the engine process unless its entry sets `group` or `container`. Plugins with the same `group` share one process. A plugin with `container` and no `group` is a group of its own and never shares a process with an explicit group of the same name. A group without `container` runs as a node process on the engine host. A group with `container` runs in one container, which the engine starts with `docker run` read only, without network unless `network_mode` says otherwise, as the host user and with only the environment variables named in `environment`. Every plugin of a group sets the same `container`, or none; a YAML anchor saves repeating it, and a difference fails the load. Each plugin keeps its own files folder `<data>/plugins/<name>`, settings and keys. A group is one trust boundary: its plugins share a process and can read each other's files folders, so give a plugin its own `container` to isolate it. A group of one runs in its files folder; a larger group runs in `<data>/plugins`. Only `definePlugin` plugins run in a group. `volumes` lists more `docker run --volume` mounts in compose style, such as `/srv/notes:/srv/notes:ro`. A tracker in a container that writes with the run's checkout needs the instance data folder at the same path, since it holds the worktrees in `cache/work`, their indexes in `cache/index` and the mirror in `mirror.git`. A folder tracker also needs its origin and issue folder. A tracker that gets a checkout it cannot see fails the write with an error that names this folder. <!-- code: src/plugin.ts#readPlugins src/serve.ts#ContainerSettings src/serve.ts#makeDockerArgs src/serve.ts#startGroup -->

The engine starts a group when it loads the plugins and reuses it while the group spec stays the same. When the group process exits, the next call to one of its plugins starts it again. When the engine exits on its own, it closes each group's stdin, kills a group that has not exited after 3 seconds and removes its sockets. On `process.exit` it removes the sockets, and the group exits when its stdin closes. A module that serves another plugin name than its key stops the group. When a restarted group describes other plugins than at load, the call fails and the next load starts the group anew. A group that fails to start reports its name, exit status and the last 4 KiB of its stderr, and leaves no process or socket behind. Each stderr line of a group is printed with the group name in brackets, and a plugin's `log` lines also carry the plugin name. <!-- code: src/serve.ts#openGroup src/serve.ts#startGroup tests/serve.test.ts -->

A group serves the handled requests and hooks of all its plugins with Effect RPC over HTTP on one unix socket, addressed by plugin and request, and the engine answers the plugins' calls on a second socket. Both carry a bearer secret that the engine generates per start. The engine passes it in `AGENTGRAPH_PLUGIN_SECRET`, the socket folder in `AGENTGRAPH_PLUGIN_SOCKETS` and the files folder and settings of each plugin as the first line on stdin, so they stay out of `docker inspect`; the group refuses to start without the secret. At connect the engine reads each plugin's name, settings and key schemas, and the digests of the requests it handles. A digest that differs from the engine's fails the load. A stream delivers items while the handler runs, and an aborted call interrupts the handler in the group. A handler that fails fails only its call. <!-- code: src/plugins/host.ts#serveGroup src/plugins/host.ts#describePlugin src/serve.ts#makeWireHandler src/serve.ts#makeWireClient tests/serve.test.ts -->

Each call carries its caller, subject, operation and key, set by the engine. A call the plugin makes while that call lasts runs with the engine's binding for it, so the plugin cannot pick another caller. A later call runs as the plugin with no subject. A hook can write a `comment`, `label`, `react` or `field` proposal only on the run's issue and the issues the engine delivered to it. <!-- code: src/serve.ts#CallContext src/dispatch.ts#makeDispatch src/run/events.ts#readHooks -->

A plugin lists the requests it handles in `handles`. Every hook context has `call(request, input)`, and a plugin may call any request at any time, also after its hook returned. A call that no plugin handles, or whose schema differs from the handler's, is refused with a `Refused` that names the plugin and the request. Only the engine sends `command.run`. A request that streams, such as `command.run`, takes an `async function*` hook, and a request that answers once takes a plain hook. A request listed twice, a handled request without a hook, or a schema check the digest cannot represent fails `definePlugin`. The engine builds one handler table at load. A request with two handlers is a load error. A call checks the payload, result and error against the request schemas. The handler runs with its own keys, files and environment. The engine sets the caller, the subject and an operation ID, and a payload cannot change them. The subject is the run's item as `{ plugin, id }`: the tracker plugin that owns it and its ID there, such as `{ plugin: 'github', id: '178' }`. Hook inputs carry no issue number; a hook reads `subject` from its context. A declared error is encoded with the request's error schema where the handler throws it and decoded once at the caller, so a `Refused` or a plain string error crosses a container socket unchanged. A plugin that answers requests exports them from a small file without its implementation, so a caller imports the contract only: `import { engine, github } from '@jannik-stacks/agi'` and `call(github.setField, input)`. GitHub handles `github.setField`, which board calls. The git plugin handles `workspace.open`, `workspace.close` and the `git.*` requests the engine sends for snapshots, diffs and branches, and the `git.*` requests a tracker sends for the local side of a push or rebase. The engine handles its own commands, below. <!-- code: src/dispatch.ts#makeHandlers src/dispatch.ts#makeDispatch src/requests.ts#runRequest src/define.ts#definePlugin src/plugins/github.ts#github src/plugins/github/requests.ts#setField src/plugins/git/requests.ts src/plugins/git/push.ts src/sandbox.ts#makeSandbox src/plugins/requests.ts tests/requests-files.test.ts -->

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

The first block is in `settings.yaml`. The second is frontmatter for a workflow with agent `a`. A plugin's `key` declares the schema for `plugins.<name>` at all three levels. Hooks get the closest whole block as `key`; a tool gets its key in `keys`, as a request hook does. Step `x` gets 2, step `y` gets 4, and a workflow without an override gets 6. A claim of a key other than the plugin name sits at the top level, as `limits-max` does in `settings.yaml`. A `makePlugin` plugin can separately declare `settingsSchema` for graph settings available as `context.settings`; a `definePlugin` plugin declares them as a schema under its own name in `keys`. A plugin with neither schema accepts only empty settings. <!-- code: tests/keys.test.ts src/plugin.ts#readPlugins src/keys.ts#readKey src/run/events.ts#readHooks src/run/execute.ts#openSession -->

```ts
claims: [{ at: 'on', key: 'schedule', schema: Schedule }],
```

Each claim names a place, a key and a schema. The engine registers each listed plugin's `key` and `claims`. An explicit claim adds a field in `settings`, `workflow`, `step`, `agent` or `check`. A claim at `on` registers a trigger. A hook can read its own graph claims with `await claim(at, name, key, step?)`. The loader reports unclaimed fields, invalid values, duplicate claims at one place and claims on engine fields. The wrapped plugin name can match a core field. For example, core `limits` and `plugins.limits` have separate schemas. <!-- code: src/plugins/schedule.ts src/define.ts#definePlugin src/keys.ts#makeKeyClaims src/keys.ts#compileKeys src/folder.ts#compileTriggers -->

At workflow and step level the loader silently ignores a `plugins` value that is not a map. <!-- code: src/keys.ts#splitWorkflowKeys src/keys.ts#compileKeys -->

A grouped plugin sends its settings and key schemas to the engine as JSON Schema. Its description rejects filters without a JSON Schema representation and value transforms, except a decoding default on an object value such as board's `fields`. Board in a group describes `project` as a string to the engine and still checks the `owner/number` format itself. <!-- code: src/plugins/host.ts#findLoss src/plugins/host.ts#describePlugin src/plugins/board.ts#Settings -->

Host values such as `github({ listen: { port: 5188 } })` are config arguments. To disable a plugin, omit it from the list. Each name must be unique and match `^[a-z][a-z0-9_-]*$`. The engine reserves `engine` and `run`. Each plugin context supplies `log` and `files.dir`. A `makePlugin` context and a tool context also supply declared `env` values (also read from `NAME_FILE`) and `files.read` and `files.write` for relative text files up to 1 MiB each; a `definePlugin` plugin declares its names in `env`, and in a group or container lists them in `container.environment` too. <!-- code: src/plugin.ts#PluginFile src/read.ts#readPluginEnv src/plugins/host.ts src/meta.ts#ownerPattern src/read.ts#readFileUnder src/plugins/github.ts#github -->

## Run hooks

| Hook      | When it runs                                                                                                                                | Reply                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `status`  | A run is written, or a returned watch flips                                                                                                 | Optional `watch`. The `board` plugin maps issue status to field values. |
| `session` | Before and between attempts, at session start, on a pass condition change, after a timeout or a trusted event for a run waiting on a plugin | Optional `minutes`, `costNote`, `call` and `watch`.                     |

For example, `plugins: { board: { project: acme/3, fields: { Status: { working: In progress, done: Done } } } }` sets two field values. An unmapped status clears the field. GitHub needs project write access. <!-- code: src/plugins/board.ts#Settings src/plugins/github.ts#readProjectToken -->

Hooks run one at a time with a 30-second timeout per call. A plugin keeps any data it wants in its files folder, `<data>/plugins/<name>`, in whatever form suits it; the session hook receives the run id, and data that follows an issue across runs is keyed by the run's `subject`. The `limits` plugin keeps the limits a run ran with in `<data>/plugins/limits/<run id>.json`. <!-- code: src/run/live.ts#runStatusHooks src/run/events.ts#runHook src/plugin.ts#makePluginFiles -->

A failed status hook logs a warning, and the next sync calls it again. A failed session hook requests a wait. The lowest returned `minutes` and last returned `call` win. The call takes a nonempty `input.why` and an optional `reason`, such as `budget` from the `limits` plugin. A call stops a running session with its `reason`, or `stalled` without one. On `budget` the engine applies the call instead of retrying the step, and an aside refuses its comments. A wait names the plugin and reason. A stop ends the run. A cancel asks how to continue. <!-- code: src/requests.ts#SessionResult src/run/events.ts#runSessionHooks src/run/live.ts#startSessionWatch src/verbs.ts#verbTable -->

## Reactive totals

```ts
export const spendMeasures = {
  usd: { op: 'sum', of: ['sessionEvent.usd', 'usd'] },
  unpriced: { op: 'last', of: ['sessionEvent.unpriced', 'unpriced'] },
  input: { op: 'sum', of: ['sessionEvent.input'], where: { 'sessionEvent.type': 'usage' } },
  output: { op: 'sum', of: ['sessionEvent.output'], where: { 'sessionEvent.type': 'usage' } },
} as const satisfies Record<string, Measure>;
```

`limits` returns `watch: { measures: spendMeasures, pass: { properties: { usd: { maximum: next.usdPerRun.value } } } }`. Each measure takes the first present path in `of`. Optional `where` fields require exact matches. The operations are `sum`, `count`, `max`, `min` and `last`. A plugin measures its own trace lines by their plugin name and scalar fields under `data`, such as `{ op: 'count', where: { plugin: 'github', 'data.kind': 'react' } }`. <!-- code: src/result.ts#Measure src/result.ts#makeNextValue src/plugins/limits.ts -->

After each harness event appended to a run trace, the engine folds unread trace and check lines into the run's totals. When a pass condition changes in either direction, the engine calls all session hooks with the run's spend: `{ usd, input, output, unpriced? }`. `input` and `output` are the token counts of the run's usage events; `input` includes cache reads and writes. Token totals do not see agent-judged checks: a check entry carries the judge's `usd` but not its tokens, so a USD cap counts judge usage and a token cap does not. The hook receives no separate value for a custom measure. Judge sessions buffer their events and have no live watch. See [run storage](runs.md). <!-- code: src/run/execute.ts#openSession src/run/live.ts#startSessionWatch src/run/totals.ts#readTotalTail src/run/events.ts#readRunSpend -->

The timing of a session’s cost updates depends on its harness. The opencode parser reads each `step-finish`, pi reads assistant `message_end`, Claude reads the final result and Codex reads `turn.completed`. <!-- code: harnesses/opencode.ts#opencode harnesses/pi.ts#pi harnesses/claude.ts#claude harnesses/codex.ts#makeCodexHarness -->

A returned `wait`, `stop` or `cancel` interrupts the session. The driver asks the hooks again to apply the decision. To start a second workflow, the hook calls `startRun` with the `call` its plugin's `instances.changed` hook got, and can let the current session continue. This requires both hooks to share a process. A grouped plugin's hooks run in the same group process. <!-- code: src/run/steps.ts#runSteps src/plugin.ts#SessionHook src/serve.ts#startGroup tests/fixtures/remote/overrun.ts tests/live-totals.test.ts -->

## Instances

A `definePlugin` plugin that runs its own loop handles the `instances.changed` hook. The engine sends it `{ instances: { name, repo, every, data, on, tracker? }[] }`, the instances the process serves with only the plugin's settings key in each `on` map, when an instance is served or unserved, and `[]` when the loop stops. `every` is the instance's poll interval in minutes. `data` is the instance's data folder. `tracker` is the instance's tracker binding, as `host.tracker` carries it to tracker handlers. A plugin reads its own credentials from its process environment; a served plugin gets the names its `container.environment` lists. The hook does one pass before it returns, so `agi loop --once` and a foreground drive run the pass once and then stop it. `repeatPass(key, running, pass)` in `@jannik-stacks/agi/plugins` aborts the loop under `key` and, while `running`, runs `pass` and runs it again after the milliseconds it returns. When a served plugin's process exits on its own, the engine starts it again and sends the last list. <!-- code: src/requests.ts#InstancesChanged src/run/watch.ts#makeWatchHost src/plugins/poll.ts#repeatPass src/serve.ts#makeServedPlugin src/plugins/schedule.ts -->

The engine reads no tracker events. A tracker finds its own work: it keeps a cursor in its folder, so after downtime it catches up from where it stopped, and turns what it reads into engine commands. <!-- code: src/run/watch.ts#makeEngine src/plugins/poll.ts#pollEvery src/plugins/starts.ts#takeStartEvents -->

### Plugin folder helpers

```ts
repeatPass(key, running, pass: (signal) => Promise<number>): Promise<void>
pollEvery(dir, read: (since) => Promise<unknown>, { everyMs, lookbackMs?, gapMs?, from? }): { poke(): void; stop(): Promise<void> }
pollEach(root, open: Map<dir, () => { read, everyMs, gapMs?, watch?: (poke) => () => void }>): Promise<(dir) => void>
pickReadyEvents(dir, events, { debounceMs, group? }): Promise<Event[]>
takeEachOnce(dir, items, { since, key, take: (item, tried?) => Promise<string | boolean> }): Promise<void>
startOnClose(call, { name, on }, events, { dir, since, self }): Promise<void>
```

These helpers need only `call` and a folder, so they work in a plugin's own process. `@jannik-stacks/agi/plugins` exports the first five and `@jannik-stacks/agi/trackers` exports `startOnClose`. Each keeps its state in files under `dir` and takes a file lock there. <!-- code: src/plugins/poll.ts src/plugins/closed.ts#startOnClose src/plugin.ts src/trackers.ts -->

`pollEvery` calls `read(since)` every `everyMs`. `since` is `cursor` minus `lookbackMs`, five minutes by default; the first read starts at the time `from` returns, else ten minutes back. The shipped trackers pass the start of the oldest live run. After a read it writes the read start to `cursor`; a read that throws leaves the cursor. A poke reads again once `gapMs` passed since the last read. When `pickReadyEvents` holds events in the same folder, the poller reads again when they are due. <!-- code: src/plugins/poll.ts#pollEvery src/plugins/poll.ts#readSince -->

`pollEach` keeps one `pollEvery` for each folder in `open` under `root`. It starts the new ones, waits for their first read, opens their `watch` and stops the ones `open` no longer lists. It returns a function that pokes the poll of a folder. A plugin calls it from `instances.changed` with one folder per instance. <!-- code: src/plugins/poll.ts#pollEach -->

`pickReadyEvents` combines stored and newly read events. It deduplicates by `issue:kind:id`, with the new event replacing the stored one. Events are sorted by time and grouped by issue, or by the supplied grouping function. The newest trusted event sets a group's debounce end. While it is still in the future, the trailing burst stays in `held.json`; adjacent events belong to that burst when their gap is less than `debounceMs`. Older bursts can pass. A group with no trusted event passes at once. Every call rewrites `held.json`, including stored events that disappeared from the tracker, so a held event comes back on a later call even when the read no longer returns it. GitHub runs its event reads through it, groups a pull with its owning issue and defaults `debounce` to 30 seconds. <!-- code: src/plugins/poll.ts#pickReadyEvents src/plugins/github.ts#github src/plugins/github.ts#readPulls -->

`takeEachOnce` offers each item to `take` in time order until a call takes it. `take` returns a run ID or `true` when it took the item, and `false` to get the item again on a later call, also when a later read no longer returns it. Before each offer the key is written as tried. When `take` throws, or the process stops, the key stays tried and the next call passes the time of that try as `tried`, so `take` can find the run it started instead of starting another. A taken key older than `since` is forgotten once no call offers it. <!-- code: src/plugins/poll.ts#takeEachOnce -->

`startOnClose` starts each workflow with `closed` in its `on` map through `takeEachOnce` under `dir/closed`, keyed by close and workflow. See [run starts](workflows.md#run-starts). <!-- code: src/plugins/closed.ts#startOnClose -->

Both trackers find their own work from `instances.changed`. For each instance they poll under `<instance name>/` in the plugin folder with `pollEach`, hold an issue's events with `pickReadyEvents`, and pass them to `takeStartEvents`. GitHub holds events for its `debounce` and polls every `every` minutes; its webhook listener pokes the poll. The folder tracker holds events for a second, skips the hold on the first read, since a foreground or `--once` pass stops right after it, and on a file change pokes the poll. <!-- code: src/plugins/github.ts#github examples/plugins/trackers/folder.ts#takeStarts -->

### Poll files

| Path under `<instance>/data/plugins/<tracker>/`                          | Contents                                                                                                 |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `<instance name>/cursor`                                                 | Poll read position as an ISO timestamp.                                                                  |
| `<instance name>/held.json`                                              | `{ due?, events }`: events waiting for debounce and the earliest release time in epoch milliseconds.     |
| `<instance name>/starts/taken.json`, `<instance name>/closed/taken.json` | `{ taken, waiting }` of `takeEachOnce`: key to `{ at, run?, tried? }`, and the items offered again.      |
| `pulls.json`                                                             | GitHub's mapping from pull request numbers to owning issue numbers. It groups their events for debounce. |

## Engine commands

```ts
readInstances(): { name, repo, every, on, branches?, tracker? }[]
startRun({ instance, workflow, subject, text?, step?, comment?, under?, actor?, at?, key? }): Run
tellRun({ id, instance?, subject?, at?, text, comment?, under? }): Run
endSession({ id, instance?, subject?, at?, why }): Run
stopRun({ id, instance?, subject?, at?, why }): Run
moveRun({ id, instance?, subject?, at?, move: 'pass' | 'back', why? }): Run
restartRun({ id, instance?, subject?, at?, step? }): Run
resumeRun({ id, instance?, subject?, at? }): Run
wakeRun({ id, instance?, subject?, at? }): Run
archiveRun({ id, instance?, subject?, at? }): Run
unarchiveRun({ id, instance?, subject?, at? }): Run
readRun({ id, instance? }): { run: Run }
listCalls({ id, instance? }): VerbCall[]
writeTrace({ id, instance?, data } | { id, instance?, applied } | { id, instance?, events }): { at }
restoreRuns({ instance, runs? }): { needed }
listRuns({ instance?, subject?, workflow?, live? }): Run[]
```

A plugin imports `engine` and calls them with `call`, such as `call(engine.listRuns, { live: true })`, from any hook, in process or served. The engine runs each one as a trusted call with the plugin as its origin, on the instances the process serves. The instance `commands` settings apply to the plugin's name as to any caller. A run id names a run in any served instance; when two instances have a run with that id, the call must name the instance. `moveRun` passes a run that waits at a human wait step or sends it back with `why`. `resumeRun` retries a run that an engine error parked, as `agi resume` does, and refuses any other run. `wakeRun` tries again a run that waits on a plugin, and leaves any other run as it is. `archiveRun` marks an ended run archived and starts each `on: archived` workflow on the run's subject; it refuses a live run. A start it could not make stays pending until a repeated archive or the next engine pass makes it. `unarchiveRun` clears the mark. Repeating either starts nothing new. Every other change command on an archived run is refused. The change commands take an optional `subject`, the issue or pull request the call came from, where the run then replies, and an optional `at`, the time of the event behind the call. A call that does not fit the run's state, such as `moveRun` on any other step or `endSession` on a run that waits, is refused. A comment cannot call it. `tellRun` with `comment` hands over a tracker comment, and `under` names the thread a reply goes under. A waiting run that is not at a human wait and waits on something other than an engine error, a router run, and an ended run that cannot answer refuse it. `startRun` takes a pull request as `subject` too, so a comment on a pull request can start a router there. With `at` and `key`, the run starts at the time of the event behind it and the key takes a repeated start once. `comment`, `under` and `actor` name the comment that asked, so the run replies in its thread. An ended run that can answer queues it for an aside. Each returned run carries its `branch` when the workflow names one. `writeTrace` appends `{ at, step, plugin, data }` to the run trace, with the run's current step and the calling plugin's name; the payload cannot set `plugin`. `data` is any JSON value up to 16 KiB, and the plugin checks it against its own schema before the call. Ended runs accept lines. With `applied` in place of `data`, it appends `{ at, step, applied }`, the record of a tracker write the plugin made for the run. With `events`, it appends `{ at, step, event }` for each tracker event the trace does not hold yet, as events the run heard; the 16 KiB limit applies to each event. `restoreRuns` without `runs` says whether the instance needs a rebuild. With `runs` it starts each missing checkpoint as a run with no sessions, and fails while any is still missing. Until the instance's tracker hook has answered or a rebuild is done, a command from another plugin for that instance is refused as busy. `listCalls` gives the calls in the run trace, typed and from the run. `branches` maps each workflow that names a branch to its template. <!-- code: src/requests.ts#engine src/run/watch.ts#makeEngine src/plugin.ts#readPlugins src/verbs.ts#verbTable src/run/instruction.ts#tellRun src/run/archive.ts#writeArchive -->

## Starts

`takeStartEvents` offers trusted label, unlabel, reopen, field, close, approval, change request and merge events to `takeEachOnce` under `starts/`. It first [moves the runs](workflows.md#review-events) an approval, the `approved` label, a change request, a merge or a close is for: the runs on that issue, or the run whose branch is the head of that pull request. It takes a trusted label, a reopen with the label on, or entry into an `issues` column and calls `startRun`. Then the tracker reacts with eyes on the issue and, for a column start, adds the workflow's label with its own client. An event older than a run of the same workflow on the issue, or followed by another add or removal of the same label, starts nothing. One live run per workflow holds an issue: while one holds it, the event waits in `starts/taken.json` for a later pass. Two workflows started by one reopen start at once. Removing the label stops the live runs of workflows with that label. Each pass then starts the `on: closed` workflows for the closes it read, so the foreground and `--once` start them too. Trusted plain comments go to their owner run with `tellRun`, as [comments](workflows.md#tries-and-waits) describes. Before each read, the poll [rebuilds an empty data folder](runs.md#the-data-folder) with `restoreRuns`; while the tracker cannot give its runs back, the poll reads nothing. <!-- code: src/plugins/starts.ts#takeStartEvents src/plugins/starts.ts#takeMove src/plugins/starts.ts#tellOwner src/plugins/poll.ts#takeEachOnce src/plugins/closed.ts#startOnClose src/plugins/starts.ts#makeRestorer src/run/start.ts#startProposedRun -->

## Trackers

A tracker plugin is a plugin that handles `subject.read`. It answers `tracker.read` with the git `origin`, an optional local `mirror`, an optional `push` remote that `agentgraph/` branches are fetched from instead of the origin, `links: true` when bot posts may link to the Studio, and `local: true` when CLI verbs and the Studio `say` action may write as the instance owner. It may answer `checkout.token` with a `CheckoutCredential` for fetching the origin: the `https://` URL prefix it applies to, ending in `/`, and the HTTP header line git sends there. It may answer `tracker.notes` with lines that `agi show` lists under Needs you, as the GitHub tracker does for other repositories its App installation reaches. The engine refuses a reply with any other key, sets the header as `http.<url>.extraheader` through the environment of clone and fetch only, and sets nothing else from the reply. It also handles the `subjects.find`, `subjects.events` and `checkout.base` requests; only the Studio page host reads `subjects.events`, and the write requests `subject.write`, `subject.settle`, `subject.say`, `subject.setStatus`, `subject.setHeader` and `subject.close`, which `makeSubjectHandlers` builds. The engine carries a proposal as an opaque draft, an object with a `kind`; `makeSubjectHandlers` decodes each draft strictly into a known proposal before the tracker's `write` sees it and refuses any other. `makeSubjectHandlers` runs the tracker's own `findWrite` before each `write` that carries an operation, so a write whose operation already posted returns that post; `findWrite` is not a request. It builds `subject.context`. For a prompt or an aside it needs no tracker call: the engine sends the subject and pull request it already read, and for a prompt the cycle listing when the step may file issues, the run's start, sessions and branch, and the news cursors; for an aside it sends the remarks. The plugin answers with the issue context, the "What you were asked" text and the context without what it shows, the news per cursor with the advanced cursor, the filed-issues line, the branch, wait and comments-only lines, and the aside header and checkout line. The engine renders only its own queued calls. When the base moved, the engine sends the git log and diff in `gain`; the plugin reads up to ten issues and pull requests the log names, and the issues those pull request bodies close, and answers with what the base gained. It builds `subject.say` from `write` and `tracker.read`: on a tracker that answers `local: true` it posts the text as a comment, and elsewhere it refuses. It builds `subject.settle` from `write`, `read` and `find`, and only the engine sends it: the engine sends the stored plan of a passed attempt or an aside, each write with its operation key, the recorded outcomes of those operations that already landed, and a `PushReceipt`. The receipt proves that the engine's own pushes in this attempt did not fail (`ok`) and, in `published`, names the `published` commit the run's last successful push or rebase left, which the engine records with that write, so a replayed push still counts. The plugin writes each proposal not yet landed on the issue and thread its plan entry names, and hands back all outcomes in order, with the error of the write that failed. After a failed push it writes only thread replies, each with a note. It refuses a pull request without a published head on the receipt's branch. For the issue proposals (`IssueProposal`) of the batch, the plugin applies the [filing rules](proposals.md#issue-filing), writes each issue or comment under its key, adds the task list of parts under the first key plus a hash of the parts it lists, finds an issue an earlier try already filed by its key, skips every key already recorded, and hands back in `start` each part the engine starts the workflow on, with its operation key. For an aside, each comment and issue names the remark it `answers`, and the engine sends one `replies` entry per remark with the reply's key; once every filing landed, the plugin posts one reply per remark where the plan placed it, made of the comments and the `#N` links of the issues filed for it. `subject.setHeader` carries the header text and, on the run's own subject, the [checkpoints](runs.md#the-data-folder) of its runs in `runs`. Without `runs`, the tracker keeps the checkpoints it has. A tracker that keeps them reads them back in its own poll, drops a checkpoint whose subject is not the one it was kept on, and gives them to the engine with `restoreRuns`, so the engine can [rebuild a lost data folder](runs.md#the-data-folder). The engine passes the selected tracker, its folder, trust list and writer as `host.tracker`. A write that uses the run's checkout gets it as data in `checkout`: the folder, the git environment, `base`, `head` and `published`. The handler returns the `head` and `published` it leaves there in `checkout` next to the outcome, also on a refusal, and the engine applies them before its next step. The engine holds the run lock for the whole write and does not interrupt it. The paths are absolute, so the tracker must see the engine's filesystem. Only the engine sends `checkout`; a plugin that calls `subject.write` with one is refused. A push also writes `refs/worktree/published` in the worktree's git folder, so a retry after a lost reply builds on its own push. The folder tracker also handles `pull.read`, `pull.review`, `pull.merge` and `pull.export`. The engine passes the branch the issue's latest run worked on as `branch` and closes the issue behind a merged branch with a second `subject.close`. A custom tracker can wrap the shipped handlers and preserve its origin, as [my-folder](../examples/plugins/trackers/my-folder.ts) does. <!-- code: src/subjects.ts#ReadTracker src/plugins/subjects.ts#ReadTrackerNotes src/subjects.ts#ReadCheckoutToken src/subjects.ts#CheckoutCredential src/subjects.ts#WriteSubject src/subjects.ts#SettleSubject src/subjects.ts#SaySubject src/plugins/proposal.ts#IssueProposal src/types.ts#PushReceipt src/plugins/pulls.ts#PullMerge src/subjects.ts#SubjectClose src/subjects.ts#writeSubject src/services.ts#makeTrackerSetup src/plugins/subjects.ts#makeSubjectHandlers src/subjects.ts#ReadContext -->

The engine uses the one tracker plugin in the list and refuses a list with several. GitHub is the default list's tracker. <!-- code: src/services.ts#pickTracker agentgraph.config.ts -->

## The folder tracker

```sh
export AGENTGRAPH_CONFIG=examples/plugins/trackers/agentgraph.config.ts
agi open "Handle an empty string in padStart"
agi review 1 changes "also cover length zero"
agi merge 1
git merge agentgraph/1
```

The [folder tracker](../examples/plugins/trackers/folder.ts) is a worked example of a tracker plugin, and the test double for the engine. [Its config](../examples/plugins/trackers/agentgraph.config.ts) lists it in place of GitHub. It keeps each instance's issues under `tracker/` in the instance folder. `AGENTGRAPH_TRACKER_DIR` points it at another folder, and picks it when GitHub is listed too. `@jannik-stacks/agi/trackers` exports it as `folder`. <!-- code: examples/plugins/trackers/folder.ts#folder examples/plugins/trackers/agentgraph.config.ts src/main.ts#readInstanceEnv src/trackers.ts -->

It stores `issue.md` in numbered folders. It keeps the timeline in `events.jsonl`, reactions in `reactions`, the run checkpoints in `runs.json`, and branches in `origin.git`. Pull requests add `pull.json` and `diff.patch`. Graph `status` settings control the parent folder. Frontmatter records the issue state. To open an issue, write `issue.md` under an unused number or use `agi open`. The tracker compares manual label edits with `labels.json` and attributes changes to the issue author. Trusted labels can start workflows. The engine's own issues and label edits cannot supply a trusted trigger label. <!-- code: examples/plugins/trackers/folder.ts#folder examples/plugins/trackers/folder.ts#writeIssueFile src/workflow.ts#findTrustedLabel -->

A plugin adds CLI verbs with `cli`, a map from verb to `{ args, flags, what, run }`. `run` gets the parsed arguments and flags, and a host that can sync the instance, prepare its graph, drive an issue and report on it. A verb that shadows an engine verb is a load error. The folder tracker's [verbs](../examples/plugins/trackers/folder-cli.ts) refuse to run on a tracker that is not local. <!-- code: src/plugin.ts#CliVerb src/plugin.ts#CliHost src/plugin.ts#readPlugins bin/cli.ts#readArgs examples/plugins/trackers/folder-cli.ts#verbs -->

| Verb                                               | Action                                                                                                                                                                                  |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `open "<text>"`                                    | Open an issue with the first line as its title, then drive it until it waits or ends. `--workflow`, `--label` and `--run-label` pick the workflow, add issue labels and set run labels. |
| `say <n> "<text>"`                                 | Post a comment and drive the issue. `--line <path>:<line>` comments on a pull request line. `--label` adds issue labels.                                                                |
| `review <n> approve`, `review <n> changes "<why>"` | Approve the pull request, or request changes with pending line comments and drive the issue.                                                                                            |
| `merge <n>`                                        | Fast-forward the instance base and close the issue associated with the branch. Merge the exported branch into your own checkout separately.                                             |
| `export <n>`                                       | Export the branch again. `--as <agentgraph/branch>` exports to another branch. `--patch <file>` writes to a new file.                                                                   |
| `close <n>`                                        | Close the issue and its open pull request without merging.                                                                                                                              |

The tracker exports the pull request branch into your repository and leaves the working tree and index alone. It skips automatic export if you moved, deleted or checked out the branch. Use `--read-only` to save an instance that writes no repository refs, and `export --patch` to retrieve a change. <!-- code: examples/plugins/trackers/folder.ts#writePullToRepo src/instance.ts#ensureInstance src/plugins/pulls.ts#mergePull -->

## Tools

```ts
import { definePlugin, FindSubjects } from '@jannik-stacks/agi/plugins';
import { Schema } from 'effect';

export default definePlugin({
  name: 'issues',
  tools: {
    search: {
      description: 'Search issues in this repository by keywords',
      input: Schema.Struct({ query: Schema.String }),
      run: async ({ query }, { call }) => call(FindSubjects, { query, limit: 10 }),
    },
  },
});
```

An agent selects this tool by its plugin-qualified name: `tools: [read, issues.search]`. The load fails on a name the plugin does not list. The harness sees `issues_search`, since model function names allow no dots, and the engine's MCP server maps it back. `definePlugin` adds one `tool.call` handler and lists each tool's description and JSON Schema input on it, so a plugin in a group or container offers tools too. `run` gets the decoded input and the request context with the run view as `run`, the calling `session`, the declared `env`, the `repo` and `files` with `read` and `write`. Each call is bound to the run, attempt and session that made it, also in a judge session: `run.attempt` is the attempt that was in progress when the session opened, and it is absent once that attempt has ended or the run is not running, so an outcome tool refuses a late call. In an aside session `run.attempt` is the session's own key, so the aside's drafts stay apart from any attempt. A call cancelled before `run` starts does not run. A wrong input is refused with the schema message. The 64 KiB request body limit bounds each call's input. The engine gives the session an authenticated MCP endpoint and records each call and its redacted result in the trace. The values of declared env, also those read from `*_FILE`, are redacted in results, errors and the trace. <!-- code: src/define.ts#definePlugin src/requests.ts#CallTool src/plugin.ts#readPlugins src/tools.ts#startTools -->

The github and folder trackers offer `openPr`, `comment`, `label`, `react`, `field`, `issue` and `merge`. Each call keeps a draft in the plugin folder in the shape of the matching proposal. A draft belongs to the attempt that made it, so drafts of a failed, stopped or interrupted attempt are dropped, and a late call of an earlier attempt leaves the current attempt's drafts alone. A later `openPr` call replaces an earlier one. The plugin refuses a `label` call on an `agent:` or trigger label, a `merge` of a pull request that is not from the run branch, and at freeze carries the same refusals for stored drafts, plus a push or pull request on another branch and a pull request into another base, an `issue` whose fields do not fit its `relation`, and an `issue` without `relation` that lacks a `## Done when` heading, sets an `agent:` or trigger label, files under a withheld issue or under a parent that sits too deep. When the attempt ends, the plugin hands its drafts to the engine, and the engine treats them as the step's proposals: step checks see them, and when the step passes the engine writes them with the same checks, refusals, operation keys and traces as other proposals. A refused write fails the step and the agent reads the reason on its next try. `openPr` takes the branch and base of the run checkout and gets `Stacks on #<n>` and `Replaces #<n>` as a `pull_request` proposal does. An `issue` with `relation: part` becomes a child issue with a run, as a part proposal does. Step checks also read every frozen draft, with its plugin, from `AGENTGRAPH_DRAFTS`. A `comment` that answers a review comment lands where that comment was said. A plugin can also make an outcome required: `ensure: [openPr, comment, label]` under the tracker's own key, in `settings.yaml`, a workflow or a step (`steps: { implement: { plugins: { github: { ensure: [openPr] } } } }`). The tracker merges its own `ensure` and `status` fields across the three levels, so a step block that sets only `ensure` keeps `status` from `settings.yaml`. When no `openPr` draft exists and no pull request is open for the run branch, the plugin adds one with the issue title and `Closes #<n>`. When it needs a comment and the agent made no `comment` call, it adds the step's report. A tracker error while the plugin reads its drafts or while the engine writes them halts the step as any engine error does. <!-- code: src/plugins/outcomes.ts#takeOutcomeDrafts src/plugins/outcomes.ts#makeOutcomeTools src/plugins/outcomes.ts#readTrackerKey src/plugins/drafts.ts#writeDraft src/run/attempt.ts#pickTryOutcome src/plugins/github.ts#github examples/plugins/trackers/folder.ts#folder -->

Two shipped plugins always load and offer tools any agent can select. `git.push` takes a commit `message` and pushes the checkout to the run branch, as a `push` proposal does; a later call replaces an earlier one. `workflow.ask` takes a `question` for the maintainer or a `runner` problem, `workflow.back` takes `why`, `workflow.start` takes `workflow`, `issue` and an optional `step` and starts that workflow as a `run` proposal does, and `workflow.tell` takes `issue`, `verb`, `input` and an optional `workflow`. Their drafts go through the same freeze as the tracker tools. Selecting a tool in `tools:` is its grant. Every session gets `workflow.ask`, and a step with `back` gets `workflow.back`. <!-- code: src/plugins/git.ts src/plugins/workflow.ts src/plugins/drafts.ts#makeDraftTool src/plugin.ts#readPlugins -->

A `run` step gets the same endpoint when its `tools` lists plugin tools. The script calls one with `agi tool workflow.start '{"workflow":"issue","issue":7}'`; the tool's reply goes to stdout, and a refusal exits nonzero with the reason on stderr. Such a step still has no network. Local Docker gives its container an internal network of its own that holds only the tool relay, so the script reaches the tool endpoint and nothing else. In a box the script prints its calls instead, as a box session does. <!-- code: infra/local/sandbox/tool.ts#runTool src/run/execute.ts#startRunTools src/plugins/runners/docker.ts#dockerArgs src/plugins/runners/remote.ts -->

In the sandbox, `agi file put /tmp/screenshot.png` returns a handle for a PNG or JPEG. A tool of a plugin that runs in the engine process can consume it once with `ctx.readFile(ref)`; a plugin in a group or container gets no `readFile`. Each upload allows 10 MiB. A session allows 32 unread handles, 64 MiB held and 256 MiB received. Unread handles expire when the session closes. The store keeps the bytes by hash. <!-- code: src/tools.ts#makeFiles src/store.ts#fileStore infra/local/sandbox/file.ts#runFile -->

## Runners

A runner factory takes `RunnerHost` (data folder, image, cache and direct hosts) and returns a `Runner` layer. `open` prepares a checkout as a workspace. `whyRefused` reports settings it cannot enforce. `makeBoxRunner({ op, run })` in `@jannik-stacks/agi/runners` connects a remote runner. See [runner selection](sandbox.md#runners) and the [Modal example](../examples/plugins/modal/modal.ts). <!-- code: src/plugin.ts#RunnerHost src/sandbox.ts#Runner src/plugins/runners/remote.ts#makeBoxRunner -->

The engine runs every command through the `command.run` request. The payload holds the argv, workspace references, a profile (network, read-only root, limits, tool relay), environment values, credential references and a timeout. The handler streams `line` frames and then one `exit` frame with the code and usage. An aborted signal stops the command. Credentials travel as references, and the handler reads each value with `credential.read` while the command runs. `makeRunnerPlugin` turns a runner factory into a plugin that handles `command.run` in the opened workspace. `AGENTGRAPH_RUNNER` picks the one handler when several plugins offer it. <!-- code: src/requests.ts#RunCommand src/command.ts#readCommandLines src/plugins/runners/serve.ts#makeRunnerPlugin src/plugin.ts#readPicks -->

## Triggers

A trigger's optional `move` function runs in the engine. The engine passes every workflow's `on` settings with the tracker's events request, and the tracker sets `trusted` on each event before the engine reads it. A served plugin registers an `on` key by schema and starts runs with `startRun`. <!-- code: src/plugin.ts#Trigger src/run/events.ts#pickTriggerSettings -->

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

A plugin declares `page: { title, schema, read }`. The engine encodes the reply with the page schema. Studio checks it against `PageData` and renders it at `/<instance>/plugins/<name>`. The header shows the snapshot time (`at` or the current time) and “Days use UTC.” Page reads can request runs, checks, traces and events from that instance. Without a run data folder, Studio lists the page and shows “No instance with run data is served.” <!-- code: src/page.ts#PageData src/page.ts#PageHost src/plugin.ts#readPlugins studio/plugins.ts#makePageHost studio/plugins.ts#readDataPages studio/src/DataPage.tsx#DataPage src/engine.ts#makeActionWebHandler -->

`GET /api/plugins/<name>/data` accepts an instance query and serves up to 16 MiB. A failed refresh keeps the last snapshot and shows the error. The default watch covers run data in the instance folder. In the plugin, `page: { watch: ['notes'] }` adds `<data>/plugins/<name>/notes` to this page's watch. Each entry must be a plain relative path inside the plugin's own files folder. An invalid path or a symlink prevents Studio from starting. <!-- code: studio/plugins.ts#makeStudioPagesPlugin studio/plugins.ts#readPageFolders studio/served.ts#startWatch src/read.ts#findPathUnder studio/src/state.ts#makeLiveJsonAtom -->

The dashboard plugin defaults an omitted `widgets` list to `[]`. It checks the filters when it reads the page. An `issues` widget with `workflow` or `step` displays a page warning naming the widget and the field. See the [dashboard settings](../examples/dashboard/README.md). [Results](checks.md) and [Bench](bench.md) have their own Studio readers and views. <!-- code: examples/plugins/dashboard/data.ts#DashboardSettings examples/plugins/dashboard/read.ts#readDashboard studio/plugins.ts#readResultsPage studio/plugins.ts#readBenchPages -->

## Planned changes

These decisions are not implemented yet.

- Scans and the separate tracker selection go, now that each plugin finds its own work from `instances.changed`.
