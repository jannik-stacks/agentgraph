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

This module defines the `issues` tool. An agent selects it with `tools: [issues]`. The service checks the input schema before it calls `execute`. The engine gives the session an authenticated MCP endpoint and records tool calls and redacted results in the trace. Tool names must be unique across the listed plugins and the harness's built-in tools. <!-- code: tests/fixtures/docs/plugins.ts src/plugin.ts#tool src/plugin.ts#readPlugins src/plugin-service.ts#routes src/tools.ts#startTools -->

In the sandbox, `agi file put /tmp/screenshot.png` returns a handle for a PNG or JPEG. A tool can consume it once with `ctx.readFile(ref)`. Each upload allows 10 MiB. A session allows 32 unread handles, 64 MiB held and 256 MiB received. Unread handles expire when the session closes. The store keeps the bytes by hash. <!-- code: src/tools.ts#makeFiles src/store.ts#fileStore infra/local/sandbox/file.ts#runFile -->

## Plugin service

```ts
export type ServedEntry = { manifest: unknown } & ({ spawn: URL; args?: JsonValue } | { url: string; secret?: string });
```

```json
{
  "name": "limits",
  "env": [],
  "tools": {},
  "hooks": ["session"],
  "claims": [
    {
      "at": "settings",
      "key": "limits-max",
      "schema": {
        "dialect": "draft-2020-12",
        "schema": {
          "type": "object",
          "properties": {
            "usd-per-run": { "type": "number", "exclusiveMinimum": 0 },
            "minutes": { "type": "number", "exclusiveMinimum": 0 }
          },
          "additionalProperties": false
        },
        "definitions": {}
      }
    }
  ],
  "needs": {}
}
```

This is the manifest for `limits` with one of its four claims. The other three place the same schema as `limits` in `settings`, `workflow` and `step`. To print one for the tool above, save the module as `issues.ts` and run `node src/plugin-service.ts issues.ts --manifest > issues.json` in the clone. Import the JSON in the config. The [dashboard config](../examples/plugins/agentgraph.config.ts) shows the whole registration. <!-- code: src/plugins/limits.json src/plugin-service.ts#describePlugin src/remote-plugin.ts#ServedEntry examples/plugins/agentgraph.config.ts -->

```ts
import config from '../../agentgraph.config.ts';
import { makeRemotePlugin } from '../../src/plugin.ts';
import manifest from './dashboard/dashboard.json' with { type: 'json' };

const dashboard = makeRemotePlugin({ manifest, spawn: new URL('./dashboard/dashboard.ts', import.meta.url) });

export default { ...config, plugins: [...config.plugins, dashboard], bench: { sets: [] } };
```

The config gives the engine the manifest for graph validation. On the first service call it opens the URL or starts a child process, then compares `GET /manifest` with the configured JSON. A mismatch fails the call. A manifest field this engine does not know fails the load, so a manifest from another version is not half read. A spawned service runs as the host user in `<data>/plugins/<name>`. A URL service can run in a separate container. <!-- code: src/remote-plugin.ts#makeService src/remote-plugin.ts#openService src/remote-plugin.ts#startService examples/deploy/plugin/compose.yaml -->

| Service environment          | Use                                                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `AGENTGRAPH_PLUGIN_ARGS`     | JSON argument to the exported plugin factory. A module may also export a definition.                               |
| `AGENTGRAPH_PLUGIN_SETTINGS` | Graph settings for a spawned service. Configure these on the server for a URL service.                             |
| `AGENTGRAPH_PLUGIN_SECRET`   | Bearer secret. Spawn generates one. A service with `AGENTGRAPH_PLUGIN_PORT` refuses to start without it.           |
| `AGENTGRAPH_PLUGIN_PORT`     | Listen on all interfaces at this port. Without it the child uses a free loopback port and exits when stdin closes. |

The service imports the module and calls its factory before clearing the setup variables. In the [Compose example](../examples/deploy/plugin/compose.yaml), `limits` needs no service settings, because the engine sends its keys with each call. <!-- code: src/plugin-service.ts src/define.ts#definePlugin -->

Tools, hooks and page reads use `POST /tools/<name>`, `/hooks/<kind>` and `/page`. A hook or request call must name its caller, subject and operation, or the service answers 400. A service can request an operation on the open response stream. The caller answers at `/answers` with the call and request IDs. The host checks which operations the call allows. A hook can write a `comment`, `label`, `react` or `field` proposal only on the run's issue and the issues the engine delivered to it. <!-- code: src/remote-plugin.ts#answer src/plugin-service.ts#routes src/plugin-service.ts#server src/run/events.ts#readHooks -->

A plugin lists the requests it handles in `handles` and the requests it calls in `needs`, and it can call only those; the engine itself may call any handled request. A request that streams, such as `events` or `command.run`, takes an `async function*` hook, and a request that answers once takes a plain hook. A request listed twice, a handled request without a hook, or a schema check the digest cannot represent fails `definePlugin`. The engine builds one handler table at load. A request with two handlers, a required need without a handler, or a need whose schemas differ from the handler's is a load error. A call checks the payload, result and error against the request schemas. The handler runs with its own keys, files and environment. The engine sets the caller, the subject and an operation ID, and a payload cannot change them. The subject is the run's item as `{ plugin, id }`: the tracker plugin that owns it and its ID there, such as `{ plugin: 'github', id: '178' }`. Hook inputs carry no issue number; a hook reads `subject` from its context. A service answers a request at `POST /requests/<name>`. A declared error is encoded with the request's error schema where the handler throws it and decoded once at the caller, so a `Refused` or a plain string error crosses a service unchanged. GitHub handles `board.setField`. The engine handles `instances.read` itself and answers a watch with the instances it serves. <!-- code: src/dispatch.ts#makeHandlers src/dispatch.ts#makeDispatch src/requests.ts#runRequest src/define.ts#definePlugin src/plugins/github.ts#github -->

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

The first block is in `settings.yaml`. The second is frontmatter for a workflow with agent `a`. A manifest's `key` declares the schema for `plugins.<name>` at all three levels. Hooks and tools get the closest whole block as `key`. Step `x` gets 2, step `y` gets 4, and a workflow without an override gets 6. A claim of a key other than the plugin name sits at the top level, as `limits-max` does in `settings.yaml`. A plugin can separately declare `settingsSchema` for graph settings available as `context.settings`. A plugin with neither schema accepts only empty settings. <!-- code: tests/keys.test.ts src/plugin.ts#readPlugins src/keys.ts#readKey src/run/events.ts#readHooks src/run/execute.ts#openSession -->

```ts
claims: [{ at: 'on', key: 'schedule', schema: Schedule }],
```

Each claim names a place, a key and a schema. The engine registers `key` and `claims` from served manifests. An explicit claim adds a field in `settings`, `workflow`, `step`, `agent` or `check`. A claim at `on` registers a trigger. A hook can read its own graph claims with `await claim(at, name, key, step?)`. The loader reports unclaimed fields, invalid values, duplicate claims at one place and claims on engine fields. The wrapped plugin name can match a core field. For example, core `limits` and `plugins.limits` have separate schemas. <!-- code: src/plugins/schedule.ts src/define.ts#definePlugin src/plugin-service.ts#describePlugin src/keys.ts#makeKeyClaims src/keys.ts#compileKeys src/remote-plugin.ts#makeService src/folder.ts#compileTriggers -->

At workflow and step level the loader silently ignores a `plugins` value that is not a map. <!-- code: src/keys.ts#splitWorkflowKeys src/keys.ts#compileKeys -->

The manifest printer rejects filters without a JSON Schema representation and value transforms, except a decoding default on an object value such as board's `fields`. The board manifest describes `project` as a string. Its service also checks the `owner/number` format. <!-- code: src/plugin-service.ts#findLoss src/plugins/board.json src/plugins/board.ts#Settings -->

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

Hooks run one at a time with a 30-second timeout per call. On delivery, status, end or admission, returned `meta` replaces the plugin's entry for that run. Read it with `meta.read()`. For data that follows an issue across runs, declare `data: { schema, reads }`. A hook can write its own entry and read entries whose owners it lists. The folder tracker stores entries in `data.json`. GitHub stores them in a hidden section of the issue body. Both expose their labels. <!-- code: src/run/events.ts#runHooks src/run/events.ts#callHook src/run/item.ts#makeItemData src/plugins/folder.ts#readItemData src/plugins/github.ts#readBodyData -->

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

A returned `wait`, `stop` or `cancel` interrupts the session. The driver asks the hooks again to apply the decision. To start a second workflow, the hook sends a trigger event through its own watch and can let the current session continue. This requires the hook and watch to share the process that holds the delivery callback. Spawn reuses a process for the same module, arguments, data directory, settings and declared environment. <!-- code: src/run/steps.ts#runSteps src/plugin.ts#SessionHook src/remote-plugin.ts#openService tests/fixtures/remote/overrun.ts tests/live-totals.test.ts -->

## Event hooks

An event hook gets the event, issue, run and proposed move. It can use `signal` and `priceUsd(model, tokens)`. The last usable move wins. A hook's `stop` takes precedence. Only a human wait can take `pass` or `back`. The engine records each completed decision in the trace. If a hook fails, the next sync retries it with the later events still pending. Commands, bot events and comments routed elsewhere skip this hook. See [review events](workflows.md#review-events). <!-- code: src/plugin.ts#EventHook src/run/events.ts#readHookMoves src/verbs.ts#pickEventMove tests/fixtures/triggers/mention.ts -->

## Watch

```ts
export type PluginWatch<S = undefined> = (context: WatchContext<S>) => Promise<() => Promise<void>>;
```

A loop starts each non-tracker watch and the selected tracker's watch, once per plugin name across its instances. `readInstances()` lists the instances the plugin serves and their workflow `on` maps. A served watch holds `POST /watch` open until the host closes the call. It can ask to deliver events. Its instance handles cannot read tracker events. A watch gets a `signal`; stopping the watch aborts it and every request the watch is waiting on. An `events` hook of `definePlugin` reads only its plugin settings key. When it yields an invalid item or a delivery fails, the engine closes the stream, logs why and starts it again after a backoff of up to one minute. See [run starts](workflows.md#run-starts) for event ownership and schedule slots. <!-- code: src/services.ts#pickTracker src/run/watch.ts#makeWatchHost src/remote-plugin.ts#makeService src/plugin-service.ts#watchUntilClosed -->

`deliver({ instance, events, sweep })` returns `{ added, dropped }` or `{ why }`. The inbox deduplicates events, drops malformed or future-dated entries (over five minutes ahead), and rejects entries with a source or a call. A sweep requests a tracker scan. <!-- code: src/run/watch.ts#makeWatchHost src/run/inbox.ts#appendInboxEvents -->

`pollEvery(context, read)` in `@jannik-stacks/agi/trackers` polls each instance at its interval, with a five-minute cursor overlap and up to 500 events per delivery. A poke allows another read one minute after the last one. GitHub uses this helper. The folder tracker requests a sweep when its files change. <!-- code: src/plugins/poll.ts#pollEvery src/plugins/github.ts#github src/plugins/folder.ts#folder -->

## Trackers

A tracker plugin is a plugin that handles `subject.read`. It answers `tracker.read` with the git `origin`, an optional local `mirror`, `links: true` when bot posts may link to the Studio, and `local: true` when local verbs such as `agi start` and `agi say` may write as the instance owner. It may answer `checkout.token` with a token for fetching the origin. It also handles the `subjects.find`, `subjects.events` and `checkout.base` requests and the write requests `subject.write`, `subject.findWrite`, `subject.setStatus`, `subject.setHeader`, `subject.close`, `subject.readData` and `subject.writeData`, which `makeSubjectHandlers` builds. The engine passes the selected tracker, its folder, trust list and writer as `host.tracker`. A write that changes the checkout gets a lease the engine holds for the length of the write, and the handler reads it with `readLease`. A folder tracker also handles `pull.read`, `pull.review`, `pull.merge` and `pull.export`. The engine passes the branch the issue's latest run worked on as `branch` and closes the issue behind a merged branch with a second `subject.close`. A custom tracker can wrap the shipped handlers and preserve its origin. [Folder tracker example](../examples/plugins/trackers/my-folder.ts). <!-- code: src/subjects.ts#ReadTracker src/subjects.ts#ReadCheckoutToken src/subjects.ts#WriteSubject src/plugins/pulls.ts#PullMerge src/subjects.ts#SubjectClose src/subjects.ts#readLease src/services.ts#makeTrackerSetup src/plugins/subjects.ts#makeSubjectHandlers -->

## Runners

A runner factory takes `RunnerHost` (data folder, image, cache and direct hosts) and returns a `Runner` layer. `open` prepares a checkout as a workspace. `whyRefused` reports settings it cannot enforce. `makeBoxRunner({ op, run })` in `@jannik-stacks/agi/runners` connects a remote runner. See [runner selection](sandbox.md#runners) and the [Modal example](../examples/plugins/modal/modal.ts). <!-- code: src/plugin.ts#RunnerHost src/sandbox.ts#Runner src/plugins/runners/remote.ts#makeBoxRunner -->

The engine runs every command through the `command.run` request. The payload holds the argv, workspace references, a profile (network, read-only root, limits, tool relay), environment values, credential references and a timeout. The handler streams `line` frames and then one `exit` frame with the code and usage. An aborted signal stops the command. Credentials travel as references, and the handler reads each value with `credential.read` while the command runs. `makeRunnerPlugin` turns a runner factory into a plugin that handles `command.run` in the opened workspace. `AGENTGRAPH_RUNNER` picks the one handler when several plugins offer it. <!-- code: src/requests.ts#RunCommand src/command.ts#readCommandLines src/plugins/runners/serve.ts#makeRunnerPlugin src/plugin.ts#readPicks -->

## Comment syntax

A syntax plugin supplies `match(event, { workflows })` and `format(call)`. The first match in config order wins. The optional `refuse(why)` can reword or suppress a refusal. A trigger's optional `match`, `move` and `columns` functions run in the engine. A served plugin registers an `on` key by schema and delivers the event through its watch. <!-- code: src/plugin.ts#Syntax src/plugin.ts#Trigger src/verbs.ts#makeEventWithCall src/verbs.ts#formatRefusal src/run/events.ts#findTriggerColumns -->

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

A plugin declares `page: { title, schema, read }`. The service encodes the reply with the page schema. Studio checks it against `PageData` and renders it at `/<instance>/plugins/<name>`. The header shows the snapshot time (`at` or the current time) and “Days use UTC.” Page reads can request runs, checks, traces and events from that instance. Without a run data folder, Studio lists the page and shows “No instance with run data is served.” <!-- code: src/page.ts#PageData src/page.ts#PageHost src/plugin-service.ts#readPage studio/plugins.ts#makePageHost studio/plugins.ts#readDataPages studio/src/DataPage.tsx#DataPage src/engine.ts#makeActionWebHandler -->

`GET /api/plugins/<name>/data` accepts an instance query and serves up to 16 MiB. A failed refresh keeps the last snapshot and shows the error. The default watch covers run data in the instance folder. In the manifest, `page: { watch: ['notes'] }` adds `<data>/plugins/<name>/notes` to this page's watch. Each entry must be a plain relative path inside the plugin's own files folder. An invalid path or a symlink prevents Studio from starting. <!-- code: studio/plugins.ts#makeStudioPagesPlugin studio/plugins.ts#readPageFolders studio/served.ts#startWatch src/read.ts#findPathUnder studio/src/state.ts#makeLiveJsonAtom -->

The dashboard plugin defaults an omitted `widgets` list to `[]`. It checks the filters when it reads the page. An `issues` widget with `workflow` or `step` displays a page warning naming the widget and the field. See the [dashboard settings](../examples/dashboard/README.md). [Results](checks.md) and [Bench](bench.md) have their own Studio readers and views. <!-- code: examples/plugins/dashboard/data.ts#DashboardSettings examples/plugins/dashboard/read.ts#readDashboard studio/plugins.ts#readResultsPage studio/plugins.ts#readBenchPages -->
