# Engine decisions

This page lists the design choices for the target engine, one per section. Each section explains the situation in plain words, says what the code does today, and then gives the decision or the choice you still need to make.

Every section starts with a status:

- **Decided by you.** You picked it. The section says what is already built and what is left to build.
- **Decided, simpler option.** It does not change what the product is or does, so I picked the simpler option. Say so if you disagree.
- **Your call.** It changes how the product behaves. The section ends with one question.

"Today" always means the code on the current stack tip. Everything else describes the target.

---

<a id="d1"></a>

### D1. What happens when the same start arrives twice?

**Status.** Decided, simpler option. You confirmed it: a key is required.

**The situation.** A plugin starts a run with [run.start](names.md#name-run-start). Sometimes the same start arrives a second time. GitHub can deliver the same webhook twice. A tracker can also crash right after asking the engine to start a run, before it saved the answer, and then ask again after its restart. Without a guard, one request would make two runs that work on the same issue.

**Today.** A start can carry a [key](names.md#name-key), the ID of the command that asked for it. [src/run/instruction.ts:84](../src/run/instruction.ts#L84) The engine saves the key with the run. When a start arrives with a key it already knows, the engine returns the existing run instead of making a new one. There is one gap. The engine only compares the text and files of the two starts while the run is still being set up. Once the run is set up, a second start with the same key but different text quietly gets the old run back. [src/run/start.ts:116-121](../src/run/start.ts#L116)

```ts
// `before` is only read while the run is still pending setup
const before = known?.pendingStart && (yield* readStartSetup(store.getRunDir(known.id)));
if (before && !isDeepStrictEqual(wanted(before), wanted(setup)))
  return yield* new TrackerError({ message: `start ${seed.startKey} was asked before with other files or text` });
if (known) return known.pendingStart ? yield* startPendingRun(graph, known) : known;
```

**Example.** A chat plugin starts a run when someone types `/fix 7 the login button is broken`. It calls `run.start` with key `chat-9921` and crashes before it saves the reply. After its restart it sends the same call again and gets run 31 back, so issue 7 still has one run. Now say a bug makes it resend key `chat-9921` with different text. Today that quietly returns run 31 once setup is done. With the decision, it fails with "start chat-9921 was asked before with other files or text", so the bug shows up.

**Decision.** Every start must carry a key. The same key with the same text and files returns the existing run. The same key with different text or files is refused, at any point in the run's life.

**Why.** One rule with no exceptions. An optional key would need a second path for starts without one, and that path could not tell a retry from a new request.

**What changes.** The comparison also runs after setup, and a start without a key is refused. Two engine-internal starts pass no key today, the conflict helper and a step that starts a child run, so they get one too. [src/run/pull/follow.ts:209](../src/run/pull/follow.ts#L209), [src/run/attempt.ts:231](../src/run/attempt.ts#L231)

---

<a id="d2"></a>

### D2. Who decides what a plain comment does?

**Status.** Decided by you: the plugin that receives the comment decides.

**The situation.** People talk to a run by writing comments on GitHub. A comment can answer a question the run asked, steer an agent that is working, approve a review, send the work back, or stop the run. Something has to read the comment and pick one of those.

**Decision.** The GitHub plugin decides. It registers the YAML keys a workflow uses to say what comments do. It reads the comment and the workflow's settings, then calls a different engine request depending on what it decided. The engine only offers those requests and checks them. It never reads the comment settings and does not know they exist.

The usual behaviour for a plain comment:

| The run is | Example | The GitHub plugin calls | What happens |
| --- | --- | --- | --- |
| Waiting for a person (a question or a review) | "Use v2 of the API." | [run.tell](names.md#name-run-tell) with the text | The agent wakes up with the text as its answer. |
| Working, with an agent session open | "Also handle the empty case." | the request that adds a message to the open session | The working agent gets the message and can change course. Today the agent only picks up new comments as news between tries; sending into an open session is part of the session work in the plan. |
| Running a check step (tests, a judge) | "Looks fine to me." | nothing yet | The comment waits for the next step where a person is asked, so it never restarts a check. |
| Waiting for review, and the workflow says `changes_requested: back` | A review "Please add a test." | [run.move](names.md#name-run-move) with `back` | The run returns to the step that wrote the code, with the review as the reason. |
| Any state, from a bot or an untrusted author | Any text | nothing | Ignored. |

A different tracker can register different keys and map its events to the same engine requests in its own way. The CLI calls the same requests directly, for example `agi stop 7`, and gets the same checks.

**How a plugin registers a YAML key.** A plugin lists keys in its declaration, with a schema. When the engine loads a workflow, it checks each key under `on:` against the schema of the plugin that registered it, and keeps the value with the workflow. The registering plugin then reads its own key from the workflow it gets with each event.

```ts
// the GitHub plugin, target
definePlugin({
  name: 'github',
  keys: {
    issues: { at: ['on'], schema: IssueTrigger },
    comment: { at: ['on'], schema: Schema.Literals(['answer', 'none']) },
    changes_requested: { at: ['on'], schema: Move },
  },
});
```

```yaml
# a workflow
on: { issues: { label: ready }, comment: answer, changes_requested: back }
```

**Today, and what changes.**

- Today the `comment` key is registered by a built-in plugin called `defaults`. It has no behaviour of its own. It is a list of six `on:` keys (`issues`, `pull_request`, `issue_comment`, `comment`, `dispatch`, `conflict`) that is always loaded. [src/plugins/defaults.ts:28-38](../src/plugins/defaults.ts#L28)
- The engine then reads `comment` by its name, in its own code. That only works because the engine author knows the `defaults` plugin registers that name. Registering the key is just a formality here: the engine depends on it anyway. [src/verbs.ts:154](../src/verbs.ts#L154)

```ts
// engine code today: a hard-coded name for a key some plugin registered
const policy = w.on.comment as Move | undefined;
```

- In the target, `defaults` goes away. The GitHub plugin registers `issues`, `pull_request`, `issue_comment` and `comment`, because that is where those events come from. The folder tracker registers its own keys. `dispatch` and `conflict` describe engine features (one run starting another, and conflict repair), so the engine declares them itself.
- The engine drops the comment logic in `getCallOutcome`, which is about 10 lines. The GitHub plugin gains the table above.

**Left to build.** Move the keys into the GitHub plugin, move the comment logic there, and make "comment during a check step waits for the next person step" an explicit rule in the plugin. That rule is a target behaviour I have not checked against today's code yet.

---

<a id="d3-where-does-a-reply-destination-survive-a-restart"></a>

<a id="d3"></a>

### D3. Who remembers where to post a reply?

**Status.** Decided by you: the tracker keeps the threads, the agent can reply in a thread itself, and a thread the agent skipped gets a short note from the plugin.

**The situation.** A reviewer writes on line 8 of pull request 12: "Please add a test for the empty case." That comment starts a thread on line 8. The run takes the comment and works on it for twenty minutes. Its answer ("Added the test in `tests/empty.test.ts`") belongs in that thread, not as a new comment at the bottom of the pull request. The loop may restart in those twenty minutes, so the thread has to be saved somewhere.

**Today.** Three parts already exist.

- The tracker saves each comment's thread in its own files when the comment arrives, and refuses to post when the saved thread is missing ("reply target is missing"). [src/plugins/replies.ts:15-30](../src/plugins/replies.ts#L15), [src/plugins/subjects.ts:371](../src/plugins/subjects.ts#L371)
- The agent sees the thread ID next to each line comment in its prompt, and its comment tool takes `under`, the ID of the comment it answers. [src/plugins/context.ts:17-19](../src/plugins/context.ts#L17), [src/plugins/context.ts:218](../src/plugins/context.ts#L218)
- The agent's comment calls are drafts. When the step ends, the tracker gets all of them and posts each one in its thread. A draft without `under` goes to a thread that has no reply yet. [src/plugins/posts.ts:89-92](../src/plugins/posts.ts#L89)

```ts
// tracker: threads the agent already answered, then the ones still open
const threads = new Set(proposals.flatMap(p => (p.kind === 'comment' && p.under !== undefined ? [p.under] : [])));
const open = (run.replyTo ?? []).filter(s => s.under === undefined || s.under === null || !threads.has(s.under));
```

What is missing: a thread the agent did not answer gets nothing. The reviewer on line 8 never hears back if the agent forgot.

**Example.** Pull request 12 has two new line comments: "Please add a test for the empty case" on line 8 (thread 41) and "Typo in the name" on line 20 (thread 44). The last review step of the repair workflow fixes both. The agent replies in thread 41 with "Added the test in `tests/empty.test.ts`", but makes no call for thread 44. When the step ends, the GitHub plugin sees one draft for 41 and none for 44. It posts the agent's reply in 41, and its own short note in 44: "Addressed in commit `abc1234`. Run 31 did not reply here directly." If run 31 had stopped with an error instead, the note in both threads would say so: "Run 31 stopped before answering: tests failed. A maintainer will follow up." After a restart it still knows threads 41 and 44 from its own files.

**Decision.**

- The tracker keeps the threads in its own files. The engine stores nothing about them.
- The tracker passes the thread IDs to the agent, so the agent can reply in each thread through a tool call. In a classic workflow, that is the last review step.
- When the step ends, or the run stops or fails, the tracker checks which threads got a reply. Every thread without one gets a short note written by the plugin, not by a model: a few lines at most, with the commit or the reason the run stopped. Nobody waits forever on a thread the agent skipped.
- When more comments arrive while the agent works, the tracker picks per its settings: queue them for the next step, pass them into the running session, or cancel the session and start over with all of them. That is the same plugin choice as D2.

**Why.** Only the tracker knows what a thread is (a line comment on GitHub, a reply file in the folder tracker). It already sees every draft, so it knows which threads were answered without asking the engine.

**Left to build.** The note for skipped threads in the GitHub plugin, also when a run stops or fails. The queue, steer and cancel choice depends on the message request from D2.

**Deferred.** Plugins reading or searching a run's trace, for example from the end to find a reply. D3 does not need it, because every comment tool call already goes through the tracker. It will likely be needed later, so it is listed under [later](plan.md#later) in the plan.

---

<a id="d4"></a>

### D4. Where does a plugin run?

**Status.** Decided by you: plugins run inside the engine or in their own process or container, and a shared group's settings are written once under `groups`.

**The situation.** A plugin is written once, with [definePlugin](names.md#name-defineplugin). It can run inside the engine's own process, or in a separate process or container that talks to the engine through requests. A container is useful when a plugin needs other tools or should not see the engine's files.

**Today.** Both work, from the same plugin code. Two optional keys on a plugin's entry in `settings.yaml` choose where it runs. [src/plugin.ts:140-158](../src/plugin.ts#L140), [docs/plugins.md, Containers](../docs/plugins.md#containers)

- **Neither key:** the plugin loads inside the engine. This is the default, and every plugin in our real setups runs this way today. Only the tests use the other two.
- **`container`:** the plugin runs in its own Docker container. `container: true` uses the defaults: read-only, no network, no environment variables. A map sets Docker Compose style fields, and only these six: `image`, `network_mode`, `mem_limit`, `cpus`, `environment` (names of variables to pass through) and `volumes`. [src/serve.ts:85-96](../src/serve.ts#L85)
- **`group`:** a name the operator makes up. No group exists by default, and the engine gives no name a special meaning. Plugins with the same group name share one process: a plain node process next to the engine, or one container if they also set `container`. Every plugin in a group must have the same `container` settings, or loading fails.

```yaml
plugins:
  limits: {}                    # no key: inside the engine
  ./plugins/notes.ts:           # its own container, sees only /srv/notes and NOTES_TOKEN
    container: { network_mode: bridge, environment: [NOTES_TOKEN], volumes: ['/srv/notes:/srv/notes:ro'] }
  ./plugins/links.ts:           # "web" is just a name: links and feeds share one container
    group: web
    container: &web { network_mode: bridge }
  ./plugins/feeds.ts:
    group: web
    container: *web
```

A group is one trust boundary: its plugins share a process and can read each other's files. A plugin that must be isolated gets its own `container` and no group.

Why `links` and `feeds` need both keys today: `group: web` says "share one process", and `container` says "that process is a container". With `group` alone they would share a plain node process. With `container` alone each would get its own container. And because every member must repeat the same `container` settings, the example uses a YAML anchor: `&web` names the map `{ network_mode: bridge }`, and `*web` repeats it. That is plain YAML, nothing the engine knows about.

**Example.** The `limits` plugin only reads usage numbers, so it runs inside the engine at no cost. A notes plugin needs a token and one folder on the server, so the operator puts it in a container that sees only that folder and that token.

**Decision.** Keep both. The same plugin code runs in either place, and the settings choose where. A shared group's settings are written once, under a top-level `groups` key, so no plugin repeats them and no anchors are needed:

```yaml
groups:
  web: { container: { network_mode: bridge } }   # one container for both
plugins:
  ./plugins/links.ts: { group: web }
  ./plugins/feeds.ts: { group: web }
  ./plugins/notes.ts:                             # alone: container on the plugin, as today
    container: { network_mode: bridge, environment: [NOTES_TOKEN], volumes: ['/srv/notes:/srv/notes:ro'] }
```

A group with `{}` is a plain process, as today. A plugin with `group` names a group from `groups`, and an unknown name fails the load. `container` on a plugin in a group is refused, so there is one place to look.

**Why.** It is already built, and the choice belongs to whoever runs the engine, not to the plugin author. Allowing only separate processes would make every small plugin pay for a process boundary. Writing group settings once removes the "same settings on every member" rule and its error.

**Left to build.** The `groups` key and moving the check from "members disagree" to "unknown group". No real setup uses groups yet, so nothing needs migrating.

---

<a id="d5"></a>

### D5. Can two plugins answer the same request?

**Status.** Decided by you.

**The situation.** Plugins answer named requests. For example, [subject.read](names.md#name-subject-read) asks the plugin that owns a work item for the issue's title, text and comments. If two plugins both answered it, say a GitHub tracker and a folder tracker, the engine would not know whose answer to use, or where a reply should go.

**Today.** A second plugin that registers the same request fails when the engine loads, and the error names both plugins. Every run saves which plugin owns its work item. A write for that run, such as posting a comment, goes only to that plugin, and the engine refuses it otherwise. [src/dispatch.ts:25](../src/dispatch.ts#L25), [src/dispatch.ts:52](../src/dispatch.ts#L52) No setting names the tracker. The engine treats whichever plugin answers `subject.read` as "the tracker" and checks writes against it. [src/dispatch.ts:41](../src/dispatch.ts#L41)

```ts
// load time: a second handler for the same request stops the engine
if (known) throw new Error(`${request} takes one handler, but plugin ${known.plugin} and plugin ${name} both handle it`);
// call time: "the tracker" is whoever answers subject.read
const tracker = handlers.get(ReadSubject._tag)?.plugin ?? handler?.plugin;
```

**Example.** A team tracks bugs in GitHub and small chores in a folder. They load the GitHub tracker and the folder tracker together. Today the engine refuses to start: both answer `subject.read`. With the decision, they add one small plugin that answers `subject.read` by asking whichever source owns the work item. Run 40 belongs to GitHub, so its comments go to GitHub. A bug in the folder plugin cannot post to it.

**Decision.**

- One plugin per request name. A duplicate fails at load.
- To use two sources, such as GitHub issues and a folder, you write one small plugin that asks both and answers once.
- Each source plugin reads its own instance files and tells the engine when it next has work due.
- "The tracker" stops being a special plugin. Every write goes to the plugin that owns the run's work item.
- A write is refused when the run belongs to a different plugin.

**Built.** The duplicate check and the refused writes.

**Left to build.**

- Make "the tracker" an ordinary plugin: no code picks one plugin as the tracker any more, and each tracker reads its own instance files.
- Each tracker tells the engine when it next has work due, for example "the folder tracker holds two comments until 14:05". The engine waits for the earliest of these before it exits or checks again.
- Lower priority: a tiny example plugin that combines two sources and answers once.

---

<a id="c1-should-local-admission-policies-form-a-chain"></a>
<a id="c1"></a>

### C1. Several plugins can hold a run back. Who stops the run?

**Status.** Your call. I recommend your model: each plugin stops the run itself.

**The situation.** Limits are ordinary plugins. The operator lists them in `settings.yaml`, for example the shipped `limits` plugin (dollars and minutes per run) and a custom `spend-cap` plugin (tokens). Each one has its own rule. When two of them apply to the same run, someone has to make sure the strictest rule wins and every reason stays visible.

**Today.** The plugin decides, but the engine does the stopping. It works in three parts.

1. Before every agent session, the engine calls each plugin's `session.checked` hook. The hook gets the run, its labels, its spending so far and the workflow's time limit. [src/requests.ts:177-185](../src/requests.ts#L177)
2. The hook answers with data, not actions: a reason to wait, a time limit in minutes, and a `watch` rule such as "dollars at most 20". [src/requests.ts:159-172](../src/requests.ts#L159) The `limits` plugin builds that answer in about 40 lines. [src/plugins/limits.ts:76-112](../src/plugins/limits.ts#L76)
3. The engine combines the answers: every reason is kept, the smallest time limit wins. [src/run/events.ts:241-243](../src/run/events.ts#L241) During the session it follows the run's trace, and when a plugin's `watch` rule flips from passing to failing, it asks that plugin again, which then answers with a reason to wait, and the session stops. [src/run/live.ts:140-160](../src/run/live.ts#L140)

```ts
// engine: combine every plugin's answer
if (patch?.minutes !== undefined) current.minutes = Math.min(patch.minutes, current.minutes ?? Infinity);
if (patch?.wait !== undefined) waits.push(patch.wait);
if (patch?.watch) watches[hook.plugin] = patch.watch;
```

So the engine knows what a time limit is, how to combine two of them, and how to evaluate a `watch` rule over spending. That is about 150 lines of engine code for something only limit plugins care about.

**Example.** Run 31 starts its build session. `limits` allows $20 and 30 minutes. `spend-cap` allows 1M tokens. After 12 minutes the session reaches 1M tokens.

- **Today:** the engine sees `spend-cap`'s watch rule flip, asks `spend-cap` again, gets "used 1M of 1M tokens", and stops the session. Run 31 waits with that reason.
- **Your model:** `spend-cap` sees the usage itself and calls the engine to interrupt run 31 with "used 1M of 1M tokens". Run 31 waits with that reason. At minute 30, `limits` would have interrupted it too, but the session is already stopped, so that call does nothing.

**Options.**

- **A. Keep today.** Plugins answer with data, and the engine combines limits and watches spending.
- **B. Each plugin stops the run itself.** Before a session the engine still asks every plugin "may run 31 start?", and any one reason to wait holds it (as in D8). During the session, the engine sends plugins a usage notice. A plugin whose rule breaks calls the interrupt request with its reason, or uses its own timer for minutes. Whoever is first stops the run. A second interrupt of the same session does nothing. The engine no longer combines limits or evaluates `watch` rules.

**Recommendation.** B. It is the same rule as D2: the plugin decides and acts through ordinary engine requests, and the engine knows nothing about dollars, tokens or minutes. The strictest limit wins by itself, because it fires first. The cost: plugins get a notice for each usage update, so a busy session sends many notices. A plugin can ignore most of them.

**What B needs.** A usage notice to plugins during a session. An interrupt request that leaves the run waiting with the caller's reason and does not use up one of the step's tries (D8 already does this for the check before a session). A second interrupt of an already stopped session does nothing.

**Your call.** Keep the engine combining limits (A), or let each plugin stop the run itself (B)?

---

<a id="d6"></a>

### D6. Do plugin commands and pages keep everything they can do today?

**Status.** Decided: nothing is lost. The command shape is yours: each CLI command calls a typed request, and its schema checks the arguments. How a plugin pairs requests with functions is open in [D56](#d56).

**The situation.** A plugin can add a CLI command (such as `agi review 12 changes`) and a Studio page (such as a table of runs). Today both get a `host` object from the engine with helper methods. In the target, that object goes away and commands and pages become ordinary requests to the engine, like every other plugin call. The question is whether anything a command or page can do today gets lost on the way.

**Today.** A command receives `CliHost` with helpers such as `sync`, `prepare`, `drive` and `fail`. [src/define.ts:35-43](../src/define.ts#L35) The folder tracker's review command uses them to do different work for different input: asking for changes prepares a new round of work first, while approving only syncs. [examples/plugins/trackers/folder-cli.ts:139-144](../examples/plugins/trackers/folder-cli.ts#L139)

```ts
if (!verdict) host.fail('review takes approve or changes');
const n = readNumber('review', args, host);
const subject = await send(host, findPullSubject(host.instance.data, n));
if (verdict === 'changes_requested') await host.prepare('Nothing was posted.');
else await host.sync();
```

**Target (proposed).** A CLI command is declared like a tool: a `description` and the typed request it calls. The CLI turns the command line into that request's input and checks it against the request's schema, so the handler never parses strings. The same request can also be a tool or a page button.

```ts
export const review = Rpc.make('folder.review', {
  payload: {
    instance: Schema.String,
    item: Schema.NumberFromString.pipe(Schema.int()),
    verdict: Schema.Literals(['approve', 'changes']),
    text: Schema.optionalKey(Schema.String),
  },
  success: Schema.String,
  error: Refused,
});

export const folder = definePlugin({
  name: 'folder',
  cli: { review: { description: 'Review the pull request of an item', request: review, args: ['item', 'verdict', 'text'] } },
  setup(handle) {
    handle(review, async ({ instance, item, verdict, text = '' }, { call, files, signal }) => {
      await writeReview(files.dir, item, verdict, text, signal); // the tracker's own file
      const [run] = await call(engine.listRuns, { instance, subject: { plugin: 'folder', id: String(item) }, live: true });
      if (!run) return `recorded the review of #${item}, no run waits for it`;
      await call(engine.moveRun, { ...run, move: verdict === 'approve' ? 'pass' : 'back', why: text });
      return `${verdict === 'approve' ? 'approved' : 'sent back'} run ${run.id}`;
    });
  },
});
```

`agi folder review 12 changes "add a test"` fills `item`, `verdict` and `text` in the order of `args`. Every field can also be given as a flag, such as `--verdict changes`. `agi folder review 12 maybe` fails before the handler runs, with the schema's message: `verdict` must be "approve" or "changes". `instance` comes from the CLI's own `--instance`.

How each ability maps:

| Ability today (`CliHost`) | Target |
| --- | --- |
| `host.fail('...')` checks input | The request schema checks the input. The handler throws `Refused({ reason })` for anything a schema cannot say. The CLI prints the reason and exits 1. |
| `host.prepare`, `host.sync`, `host.drive` for the work behind a review | The tracker writes its own files and calls `run.move` (recommended name `run.moveStep`, D47) on the run it finds with `run.list` by plugin and item (D54). |
| Cleanup when the operator presses Ctrl-C | The context carries `signal`. The CLI cancels the request, and the handler stops at its next `await`. |
| Results per item | The request's own `success` schema says what comes back, for example `Schema.Array(Schema.Struct({ id, ok, text }))` for a command that closes several items. The CLI prints it. |
| Page tables with buttons | A page view `{ label, request, input }` is a button that sends the same request. |

The generic `OWNER.cli.run` request, which carried a command name and raw strings, goes away.

**Example.** An operator works with the folder tracker. They run `agi review 12 changes "add a test"`. The command checks the input, prepares a new round of work for pull request 12, and records the review. If the operator presses Ctrl-C halfway, the prepared work is cleaned up. `agi review 12 approve` skips the preparation.

**Decision.** Every ability stays: checking input, doing work only for the inputs that need it, cleaning up when cancelled, rich page tables with buttons, and results per item for commands that act on several items. Each one becomes an engine request the command or page calls, instead of a method on `host`.

**Why.** Dropping an ability would be a cut in scope, not a design choice.

**Left to build.** Today a command returns nothing structured (`Promise<void>`), so results per item are not possible yet. Cancelling a command has no test yet.

---

<a id="d56"></a>

### D56. How does a plugin say which requests it answers?

**Status.** Your call.

**The situation.** Every plugin answers some requests: a sync notice, its CLI commands, its tools. The plugin has to pair each request with the function that answers it. The engine needs that list to route requests, and the types should check each function against its request.

**Today.** A plugin lists the requests it answers in `handles`, then puts the functions in `hooks`, keyed by the request name as a string. The engine checks that both lists match when the plugin loads. [examples/plugins/comments.ts:55-59](../examples/plugins/comments.ts#L55), [src/define.ts:200-240](../src/define.ts#L200)

```ts
definePlugin({
  name: 'comments',
  handles: [ReadComment],
  hooks: {
    'comments.readComment': async ({ instance, subject, body }, { call }) => { ... },
  },
});
```

**Example.** The folder plugin answers two requests: `notices.sync`, which reads its inbox, and `folder.review`, which `agi folder review 12 approve` calls. Each option below writes the same plugin.

**Options.**

- **A. A `setup` function that calls `handle` once per request.** This is the current target draft, used by [examples.ts](examples.ts) and the [steps page](steps.md). It looks like esbuild's `setup(build)`. The engine learns the list only by running `setup`, and a plugin can add a handler conditionally.

  ```ts
  definePlugin({
    name: 'folder',
    setup(handle) {
      handle(notices.sync, async ({ instance }, { call }) => { ... });
      handle(review, async ({ item, verdict }, { call }) => { ... });
    },
  });
  ```

- **B. One list of pairs.** No callback. Each `handle(request, fn)` pair is checked against its request, and the engine reads the list without running anything.

  ```ts
  definePlugin({
    name: 'folder',
    handles: [
      handle(notices.sync, async ({ instance }, { call }) => { ... }),
      handle(review, async ({ item, verdict }, { call }) => { ... }),
    ],
  });
  ```

- **C. Functions keyed by request name.** Today's `hooks`, without the separate list. Effect's own RPC groups take handlers this way (`RpcGroup.toLayer({ ... })`). The keys are strings, so the requests have to be declared as a group first for the types to catch a typo.

  ```ts
  const requests = group(notices.sync, review);
  definePlugin({
    name: 'folder',
    handles: requests.of({
      'notices.sync': async ({ instance }, { call }) => { ... },
      'folder.review': async ({ item, verdict }, { call }) => { ... },
    }),
  });
  ```

**Recommendation.** B. It is one list, every pair is typed, and the plugin stays plain data like the rest of `definePlugin`.

**Your call.** A `setup` function (A), a list of pairs (B), or functions keyed by name (C)?

---

<a id="d7"></a>

### D7. How do we know the new plugin interface covers everything?

**Status.** Decided by you: a small static check, built later.

**The situation.** A plugin can run inside the engine or in a separate process or container (see D4). The new request-based interface has to carry everything a plugin does in both places. A type check alone only proves the shapes match, not that the behaviour is the same.

**Today.** One private shortcut is still left. The sandbox asks for a workspace through a request, but then opens the runner directly instead of through requests. [src/sandbox.ts:62-65](../src/sandbox.ts#L62)

```ts
const { lines: _, tools, replay, ...found } = yield* o.runner.open(work, graph);
yield* Effect.addFinalizer(() => Effect.sync(() => opened.delete(work.dir)));
opened.set(work.dir, { ...(tools && { tools }), ...(replay && { replay }) });
```

**Example.** The folder example reads its inbox with `readdir(settings.inbox)`. Inside the engine that works. In its own container it works only if the operator mounts that folder. A check that reads the plugin's source sees the `node:fs` import and reports it, so nobody finds out at run time.

**Decision.** One small check reads each plugin's source and reports two things: imports from outside the SDK (the same check as D41) and direct file system use outside `files.dir`. Either one means the plugin may behave differently in its own process. Plugins are not run twice to compare results. The sandbox shortcut above goes through requests like everything else.

**Why.** Running every plugin both ways costs a test setup per plugin. Reading the imports catches the usual cause with one check.

**Left to build.** Nice to have, not needed now. It is listed under [Later](plan.md#later).

---

<a id="d8"></a>

### D8. How does a plugin pause a run and let it go again?

**Status.** Decided, and built.

**The situation.** Some plugins need to hold a run back. The limits plugin, for example, stops a run from starting another agent session once it has spent its budget. The operator needs to see why the run waits, and the run should continue by itself once the reason is gone.

**Today.** Before each session, the engine asks plugins whether the run may go on. A plugin answers with a reason to wait, such as "spent $23 of $20". The engine saves that reason and shows the run as waiting. It asks again later, and when no plugin objects any more, it continues the same step. The wait does not use up one of the step's tries, and the feedback from earlier tries is kept. If a plugin fails to answer, that also becomes a reason to wait, naming the plugin. [src/run/settle.ts:79-84](../src/run/settle.ts#L79), [src/run/events.ts:235-238](../src/run/events.ts#L235)

```ts
if (checked.wait !== undefined && !isRunDone(next) && !(next.status === 'waiting' && isHeld))
  next = { ...next, status: 'waiting', waiting: { why: checked.wait } };
else if (checked.wait === undefined && next.waiting && 'why' in next.waiting) {
  const { waiting: _, ...rest } = next;
  next = { ...rest, status: isHuman ? 'waiting' : 'running' };
}
```

**Example.** Run 31 on issue 7 is at the build step and has spent its $20 limit. Studio shows "waiting: spent $23 of $20". The operator raises the limit to $40 with a label. On its next check, the engine sees no objection and run 31 continues building, with its earlier test failures still in the agent's feedback.

**Decision.** Keep it this way: plugins give a reason to wait, and the engine checks again and continues on its own. Nobody has to send a separate "wake up" command.

---

<a id="d9"></a>

### D9. When a pull request's base branch moves, what survives a crash?

**Status.** Decided: save a small "checks only" note before running the checks.

**The situation.** A pull request is built on top of `main`. When `main` moves on, the engine updates the pull request onto the new `main` and runs the checks (tests, judges) again. No agent needs to work for that. If the engine crashes while those checks run, it should finish them after the restart, without starting the agent again and without using up one of its tries.

**Today.** The engine does this "catch-up" itself, under the run's lock, and applies the result. Nothing is saved before the checks start, so after a crash the engine cannot tell that only checks were needed. [src/run/steps.ts:194-199](../src/run/steps.ts#L194)

```ts
if (checks) {
  const caught = yield* checks;
  if (!caught) return { run: current, drove: false };
  current = caught.run;
  if (caught.outcome) yield* settle(caught.outcome, transition(w, current, caught.outcome));
  else return { run: yield* writeRun(graph, current), drove: false };
```

**Example.** Pull request 12 for issue 7 has already used 2 of its 3 build tries. `main` moves, the engine updates the branch to commit `abc1234` and starts the tests. The machine restarts in the middle. Today the run could start the build agent again and spend try 3 to get the same code. With the decision, the engine finds the saved note "run the checks on `abc1234`", runs only the tests, and try 3 stays unused.

**Decision.** Before running the checks, save which checks to run and which commit they check. After a restart, finish that note first.

**Why.** Saving only the check names is not enough: they do not say which commit was checked, so an old note could pass a newer commit.

---

<a id="d10"></a>

### D10. Must a workspace be a git checkout?

**Status.** Your call.

**The situation.** A runner gives each step a folder to work in, called a workspace. Today that folder is always a git checkout with a base commit and a branch. Some work has no git repository at all: a plugin that processes a folder of JSON files, or a writing task in a plain folder.

**Today.** The workspace type requires git fields, so a plain folder does not fit. [src/types.ts:5-10](../src/types.ts#L5)

```ts
export const Checkout = Schema.Struct({
  dir: Schema.String,
  base: Schema.mutableKey(Schema.String),
  head: Schema.mutableKey(OptionalText),
  published: Schema.mutableKey(OptionalText),
  git: Schema.Struct({ GIT_DIR: Schema.String, GIT_WORK_TREE: Schema.String, GIT_INDEX_FILE: OptionalText }),
```

**Example.** A json-files plugin wants a run for item 7 to work in `/work/7`, a folder of plain JSON files. Today it has to make up a git repository, a base commit and a branch just to satisfy the type.

**Options.**

- **A. The engine knows only folders.** A workspace is a folder. Versions, branches and publishing belong to the git plugin, the same way GitHub comments belong to the GitHub plugin. Work without git becomes possible.
- **B. The engine keeps git.** Every workspace stays a git checkout, and the engine keeps saving its versions. Non-git work stays impossible.

**Recommendation.** A. It follows the same rule as comments: the engine knows no tool-specific concepts, and git is one plugin among others.

**Your call.** Should the engine see only folders (A), or keep git built in (B)?

---

<a id="d11"></a>

### D11. How do plugins learn that instances were added or removed?

**Status.** Decided: keep today's behaviour.

**The situation.** An instance is one project the engine works on, such as `stacks-kit` or `demo`. The operator can add or remove instances while the loop runs. Plugins such as the folder tracker need to know, so they can start or stop watching that project. The CLI also needs to know whether work is still due soon before it exits.

**Today.** The engine sends every plugin the full list of instances whenever it changes, always in order, including idle ones and removals. Plugins can also ask for the list at any time. The CLI reads when the next delayed work is due before it exits. [src/run/watch.ts:25-29](../src/run/watch.ts#L25), [bin/foreground.ts:28](../bin/foreground.ts#L28)

```ts
const sent = t.last.then(tell).catch((e: Error) => {
  throw new Error(`${plugin}: instances.changed failed: ${e.message}`);
});
t.last = sent.catch(() => {});
```

**Example.** The operator removes the `demo` instance while a reply to issue 7 is due in two seconds. The folder tracker gets the new list without `demo` and stops watching its folder. The CLI waits the two seconds for the reply before it exits.

**Decision.** Keep sending the full list, in order, and keep the query.

**Why.** It already works. Sending one notice per instance would need an extra "shutting down" signal, and polling could miss changes that happen in a row.

---

<a id="d12"></a>

### D12. Where do benchmark and tuning tools keep their notes about a run?

**Status.** Decided, and built.

**The situation.** The bench and tune tools start runs to compare variants, such as two prompts. They need to remember which variant each run belongs to. The engine should not have to know their formats.

**Today.** Bench writes its own `bench.json` next to the run, and tune writes `variant.json`. The engine's run files hold nothing from them. [bench/runs.ts:94-96](../bench/runs.ts#L94)

```ts
const id = await writeImportedRun({ checkout, tracker, data }, change, more);
await Effect.runPromise(writeRunLabels(data, id, labels));
writeFileAtomic(join(data, id, 'bench.json'), pinned);
```

**Example.** Bench compares variants A and B on the case `empty-login`. Run 31 belongs to A, so `runs/31/bench.json` says so. Studio's Bench page reads that file. The engine never reads it.

**Decision.** Each tool keeps its own file next to the run. The engine does not store extra data for callers.

---

<a id="d13"></a>

### D13. What happens when the model provider rejects a login?

**Status.** Your call.

**The situation.** An agent step runs with a model login, such as an API key or a ChatGPT subscription. Sometimes the provider rejects it mid-run because the key expired or the subscription ran out. The operator fixes the login and wants the interrupted work to go on where it stopped.

**Today.** The engine stops the run for good and tells the operator to start a new one. The step's progress and its tries are lost. [src/run/steps.ts:31](../src/run/steps.ts#L31), [src/run/steps.ts:173-176](../src/run/steps.ts#L173)

```ts
const rejected = 'the model provider rejected the key or login. Fix it, then start a new run.';
// ...
if (e._tag === 'SessionStop' && e.reason === 'login')
  return settle({ kind: 'stop', why }, transition(w, current, { kind: 'stop', why: rejected }), 'login');
```

**Example.** Run 31 is on its second build try when the OpenAI login expires. Today it ends with "the model provider rejected the key or login", and the operator has to start a new run on issue 7 from the first step.

**Options.** In both options, the run waits with the reason "login rejected" instead of stopping.

- **A. It continues by itself.** The harness plugin (the part that runs the agent) tries the login again from time to time, in the same environment. Once it works, it tells the engine to continue the run.
- **B. The operator continues it.** After fixing the login, the operator runs `agi resume 31`, and the run continues the same step.

**Recommendation.** B for now. It is simpler, and the operator is already at the keyboard fixing the login. A can be added later inside the harness plugin, with no engine change.

**Your call.** Should the run continue by itself once the login works (A), or wait for `agi resume` (B)?

---

<a id="d14-does-a-session-upload-need-a-permanent-copy"></a>

<a id="d14"></a>

### D14. How long does a file the agent uploads stay around?

**Status.** Your call.

**The situation.** An agent can hand a file to a plugin tool, for example a screenshot that the GitHub plugin attaches to a comment. The agent uploads the file and gets a short reference. The tool reads the file through that reference.

**Today.** Every upload is saved twice: in memory for the session, and on disk under `files/<hash>`. Reading the file through the reference removes it from memory, but the disk copy stays forever. [src/tools.ts:97-102](../src/tools.ts#L97), [src/store.ts:252](../src/store.ts#L252)

```ts
const hash = await save(bytes, signal);
ensureOpen(signal);
await note('put', { ref, bytes: size, type, hash });
files.set(ref, { bytes, type, hash });
return ref;
```

**Example.** The agent on issue 7 takes `empty-login.png` to show a bug and uploads it, and the GitHub plugin posts it in a comment. A year later, that screenshot and every other one is still on disk, though GitHub has its own copy.

**Options.**

- **A. Keep everything.** Today's behaviour. Disk use keeps growing.
- **B. Only during the session.** The file lives until the session ends. A tool must read it before then.
- **C. A storage plugin decides.** By default B. A storage plugin can keep copies longer and decide for how long.

**Recommendation.** C. The engine only holds files during the session, and keeping them longer is a plugin's choice. D55 covers the copies that are already on disk.

**Your call.** Keep everything (A), keep files only during the session (B), or only during the session unless a storage plugin keeps them (C)?

---

<a id="d18-which-workflow-version-drives-a-saved-run"></a>

<a id="d18"></a>

### D18. A workflow changes while a run waits. Which version does the run follow?

**Status.** Decided by you: a run follows the workflow it started with.

**The situation.** Runs can wait for days for a review. Meanwhile, someone edits the workflow, for example to change where a requested change sends the run.

**Today.** When a run first starts work, it saves a copy of the workflow files. [src/run/steps.ts:106-119](../src/run/steps.ts#L106) But nothing ever reads that copy back: when the engine picks the run's next step, it uses the workflow as it is loaded now. [src/folder.ts:413](../src/folder.ts#L413)

```ts
export const makeRunGraph = (graph: Graph, run: Pick<Run, 'minutes'>): Graph =>
  run.minutes === undefined ? graph : { ...graph, limits: { ...graph.limits, minutes: run.minutes } };
```

**Example.** Run 31 waits for review on pull request 12. Its workflow says `changes_requested: back` to the `build` step. The author changes the workflow so that changes go back to a new `draft` step. Then the reviewer writes "Please fix the empty case". Today run 31 goes to `draft`, a step that did not exist when it started. With the decision, it goes back to `build`, and only runs started after the edit use `draft`.

**Decision.** A run follows the copy of the workflow it saved when it started. To move a run to the new version, the operator restarts it.

**Left to build.** Use the saved copy when picking the next step, and decide what runs that started before copies existed should follow.

---

<a id="pick-d20"></a>

<a id="d20"></a>

### D20. Can a new session start when spending is exactly at the limit?

**Status.** Decided, simpler option: no. At the limit, the run waits.

**The situation.** The limits plugin stops new agent sessions once a run has spent its budget. Its check has to say what happens when spending is exactly at the limit.

**Today.** The check only stops values above the limit, so a run at exactly $20 of $20 starts one more session. [src/result.ts:120-123](../src/result.ts#L120)

```ts
if (typeof value === 'number' && type.maximum !== undefined && value > type.maximum)
  return `${at} must be at most ${type.maximum}${describe(type)}`;
```

**Example.** Run 31 has spent exactly $20 with a $20 limit. Today it starts another session, which can cost a few more dollars before the next spend report arrives.

**Decision.** Reaching the limit is enough to wait.

**Why.** It is the same amount of code either way. "At most $20" should not mean "a bit more than $20".

---

<a id="d21"></a>

### D21. Who adds up spending across several runs?

**Status.** Decided: a plugin.

**The situation.** An operator wants a budget across runs, such as "$100 per day for the demo instance". Something has to add up the spending of all runs in that day without counting anything twice.

**Today.** The engine keeps totals for one run at a time, and remembers how far it has read that run's records. [src/run/totals.ts:9-14](../src/run/totals.ts#L9) No daily budget exists. The spend-cap example checks one run.

```ts
export const Total = Schema.Struct({
  scope: Schema.Struct({ run: Schema.String }),
  read: Schema.Struct({ trace: Schema.Finite, checks: Schema.Finite }),
  measures: Schema.Record(Schema.String, Measure),
```

**Example.** On one day, runs 31 and 32 in `demo` spend $60 and $45. Before run 33 starts a session, a daily budget plugin sees $105 of $100 and asks run 33 to wait until tomorrow.

**Decision.** A budget plugin keeps its own totals and remembers which records it has counted. The engine keeps only the totals per run.

**Why.** Budget periods and grouping are policy, and policy lives in plugins (same as D2).

---

<a id="d25"></a>

### D25. Who starts and stops plugins that run in their own process?

**Status.** Decided: the engine, as today.

**The situation.** A plugin can run in its own process or container (see D4). Something has to start it when the engine starts and stop it when the engine stops.

**Today.** The engine reads the plugin settings and starts each process or container itself, then talks to it through requests. It stops them when it exits. [src/plugin.ts:162-167](../src/plugin.ts#L162)

```ts
? (
    await startGroup(spec, spec.container === undefined ? makeProcessArgs : launch, plugin =>
      openRequests(plugin, { ...Effect.runSync(Effect.orDie(readPluginHost(env))), data })
    )
  )[index]
: module && (await import(pathToFileURL(module).href)).default;
```

**Example.** The operator gives the notify and heartbeat plugins the same made-up group name, `alerts`, and one `container` setting (see D4). `agi loop` starts that one container, and Ctrl-C stops it again.

**Decision.** The engine starts and stops plugin processes from the settings. An operator does not run them by hand.

**Why.** It already works. Running them by hand would add a second way to start plugins and leave the operator in charge of shutdown.

**Left to build.** A test that stops the engine while a plugin container hangs, to show the container is still removed.

---

<a id="d36"></a>

### D36. What must stay true when an agent's tool call writes somewhere?

**Status.** Decided: refusals stay visible, and no write happens twice.

**The situation.** An agent calls plugin tools that write outside, for example "post this comment on pull request 12". The plugin can refuse, for example when the comment would land in the wrong place. That refusal must reach the agent and fail the step, so nobody thinks the comment was posted.

**Today.** Most runners give the agent a direct connection to the tools. The box runner cannot, so it uses the workaround from the runner section. The agent writes its calls into its reply, and the engine makes them after the session ends. [src/run/attempt.ts:288-292](../src/run/attempt.ts#L288)

```ts
const out = yield* runShell(script, graph, work.dir, env, 'none', replay ? undefined : mcp);
const { refused, reply } =
  replay && mcp ? yield* replay.take(out.output, mcp) : { refused: [], reply: out.output };
```

**Example.** The agent on issue 7 calls the comment tool with "Added the test in `tests/empty.test.ts`". The GitHub plugin finds no saved thread for it and refuses (see D3). The step fails with "reply target is missing", the next try sees that reason, and nothing is posted twice.

**Decision.** Every runner gives the agent a direct connection to its tools. A refused write fails the step with the plugin's reason. The workaround that replays calls after the session goes away.

**Left to build.** Direct tool connections for the box runner, and a test of a refused write through a remote runner.

---

<a id="d37"></a>

### D37. What happens to old workflow fields?

**Status.** Decided: no compatibility code. A field is either read or rejected.

**The situation.** Workflow files collect fields over time. When a field stops doing anything, an old workflow file might still contain it.

**Today.** Some fields that look unused are still read. For example, `needs` on a step is turned into the list of reports that step reads, so removing it would change what the review step sees. [src/workflow.ts:169-171](../src/workflow.ts#L169)

```ts
...(s.needs !== undefined && { reads: s.needs }),
...(beside.length > 0 && { beside }),
```

**Example.** A repair workflow has a `review` step with `needs: [build]`. If `needs` were dropped without checking, the review agent would no longer see the build report.

**Decision.** Go through the fields one by one. A field the engine still reads stays. A field nothing reads is removed, and a workflow that still uses it fails to load with a message naming the field and what to use instead. There is no code that quietly keeps old fields working. Existing workflow files are updated by hand.

**Why.** Compatibility code is not wanted yet. A clear load error is simpler than a reader for old fields.

**Left to build.** The field-by-field check. These need one each: issue branches, feedback restarts, milestone and auth settings, `agent` on a workflow, `returns` and `reads` on a step, and `session` on an agent.

---

<a id="d38"></a>

### D38. When does a plugin need a new kind of engine request?

**Status.** Decided: build features from existing requests first, and add a new one only when an example shows something is missing.

**The situation.** Plugin authors ask for more than the engine offers today: a run that starts a child run and waits for its result, work without a checkout, actions by a Studio visitor, or a tool that keeps running between sessions.

**Today.** All agent work goes through a workspace that the engine opens and is sure to close. [src/sandbox.ts:57-61](../src/sandbox.ts#L57)

```ts
const work = yield* Effect.acquireRelease(
  send(OpenWorkspace, { ...at, owner: startHeartbeat() }),
  work => Effect.orDie(send(CloseWorkspace, { work: work.dir })),
  { interruptible: true }
);
```

**Example.** The json-files plugin wants item 7 to start a child run that reads `input.txt` and reports "Tests passed". That already works with existing requests: `run.start` with the parent, then the child's report reaches the parent as text. A typed result that must survive a restart would need a new request, but only once an example shows plain text is not enough.

**Decision.** Each new request needs an example plugin that cannot be built without it.

**Why.** Every request is a promise to plugin authors. The fewer, the simpler.

---

<a id="d39"></a>

### D39. Where does a tracker keep comments it is holding back?

**Status.** Decided: in the tracker's own files, as today.

**The situation.** People often post a few comments in a row. The folder tracker waits until they stop, then hands the whole burst over at once. After a restart, it must still have the held comments and must not deliver one twice.

**Today.** The tracker saves held comments and their due time in `held.json`, and the deliveries it has handled in `taken.json`. [src/plugins/poll.ts:79-83](../src/plugins/poll.ts#L79)

```ts
ready.push(...burst.slice(0, start));
held.events.push(...burst.slice(start));
if (start < burst.length) held.due = Math.min(held.due ?? Infinity, quiet);
await writeFileUnder(dir, heldPath, JSON.stringify(held));
```

**Example.** Issue 7 gets "Use v2" and, two seconds later, "Also test empty input". The tracker holds both. It restarts during the wait, reads `held.json`, and delivers both comments together, once.

**Decision.** Waiting and retrying are the tracker's business, so it keeps them in its own files. The engine's run records hold none of it.

**Left to build.** A test for a crash after a post but before the receipt is saved.

---

<a id="d40"></a>

### D40. Who makes sure a command really runs without network or read-only?

**Status.** Decided: the runner enforces what the command asks for, or refuses it.

**The situation.** A step can ask for limits: no network, a read-only workspace, memory and time limits. Those only mean something if the runner (Docker, the box runner, Modal) actually applies them.

**Today.** Each command request carries these limits. [src/requests.ts:305-310](../src/requests.ts#L305) The box runner refuses a custom image and memory or CPU limits, and passes network and read-only through. [src/plugins/runners/remote.ts:19-24](../src/plugins/runners/remote.ts#L19) No test checks that each runner applies each field.

```ts
profile: Schema.Struct({
  network: Schema.Literals(['none', 'proxy', 'open']),
  readonly: Schema.optionalKey(Schema.Literal(true)),
  limits: Schema.optionalKey(CommandLimits),
  tools: Schema.optionalKey(Schema.Struct({ url: Schema.String, host: Schema.String })),
}),
```

**Example.** A review step on issue 7 runs with `network: none` and `readonly: true`, so it can read the patch but change nothing and send nothing out. The Docker runner applies both. A runner that cannot cut the network refuses the command with a reason, the same way `workspace.open` refuses (see the runner section).

**Decision.** Keep these fields on the command request. A runner applies each one or refuses the command. It never quietly ignores one.

**Left to build.** A test per runner that each limit is applied.

---

<a id="d41"></a>

### D41. Which types can plugin authors import?

**Status.** Decided by you: a small SDK, built from what real plugins import.

**The situation.** Plugin authors import types and helpers from the agi package. Whatever they can import, we have to keep working.

**Today.** The plugins entry exports a mix: request types, `definePlugin`, but also host types such as `CliHost` that D6 removes, and tracker helpers. [src/plugin.ts:54-58](../src/plugin.ts#L54)

```ts
export type { PluginContext, PluginFiles, RunnerHost, CliHost, CliVerb } from './define.ts';
export { type RequestContext, type RequestHost, definePlugin, makeHandler } from './define.ts';
export { FindSubjects, findSubjects, ReadBase, ReadSubject } from './subjects.ts';
```

**Example.** The run-count example imports `definePlugin` and `PageData`. Both belong in the SDK. `CliHost` does not, because commands become requests (D6).

**Decision.** The SDK exports what the example plugins and known outside plugins really import, and nothing else. A check fails the build when an example imports something outside the SDK. The [SDK section](README.md#sdk) has the list.

**Left to build.** The import scan over the examples and known outside plugins, and the check. Outside plugins could not be scanned yet.

---

<a id="d42-what-is-the-destination-of-a-subjectless-reply"></a>

<a id="d42"></a>

### D42. Where does a run's answer go when there is no issue to post it on?

**Status.** Decided, simpler option: the answer stays in the run's history, and nothing is posted.

**The situation.** Most runs belong to an issue, so their answer is posted there. Some runs have no issue: a nightly run started by a timer, for example. Its answer has nowhere to be posted.

**Today.** A saved run may lack an issue, but `run.start` still requires a subject number, so runs without an issue do not happen yet. [src/record.ts:122](../src/record.ts#L122), [src/requests.ts:242](../src/requests.ts#L242)

```ts
export const RunRecord = Schema.Struct({ ...RunFields, subject: Schema.optionalKey(Subject) });
export const isOnSubject = <R extends Pick<RunRecord, 'subject'>>(run: R): run is R & Pick<Run, 'subject'> =>
  run.subject !== undefined;
```

**Example.** A schedule plugin starts a nightly test run, `nightly-07`. It ends with "Tests passed". There is no issue, so nothing is posted. The text is the run's result: Studio shows it, `agi show nightly-07` prints it, and the schedule plugin can read it from the run's history.

**Decision.** A run without an issue keeps its answer as its result. That is normal, not an error. Posting is a tracker's job, and with no issue no tracker is involved.

---

<a id="d43"></a>

### D43. After a restart, who recovers what?

**Status.** Decided: each owner recovers its own files.

**The situation.** When the engine restarts, two kinds of work are unfinished: runs the engine saved, and comments a tracker had received but not yet delivered.

**Today.** The engine restores its saved runs. A tracker can hand the engine what it remembers about runs, and its held and handled comments stay in its own files (D39). [src/plugins/starts.ts:282](../src/plugins/starts.ts#L282)

```ts
if ((await call(engine.restoreRuns, { instance: instance.name })).needed)
  await call(engine.restoreRuns, { instance: instance.name, runs: await read() });
```

**Example.** The folder tracker restarts with `taken.json` saying comment 42 on issue 7 was taken but not yet handed over, while the engine has run 31 saved. The engine restores run 31 from its own files. The tracker finds comment 42 in its own files and hands it to run 31. Neither needs the other's files.

**Decision.** The engine recovers runs, and each plugin recovers its own pending work. A plugin with nothing pending does nothing at startup. The request that lets a tracker hand runs to the engine goes away once runs are fully in the engine's own files (see the word table).

---

<a id="d44-how-should-parallel-steps-declare-their-report-inputs"></a>

<a id="d44"></a>

### D44. How does a workflow run two reviews at the same time?

**Status.** Your call.

**The situation.** After the build step, a workflow wants a style review and a security review to run side by side, because they do not depend on each other. A later summary step waits for both, but should only quote the security review.

**Today.** Steps run side by side when they come one after another and list the same earlier steps in `needs`. Such steps can only have `agent`, `skill` and `needs`. A later step reads the reports of every step in its `needs`. [src/workflow.ts:141-146](../src/workflow.ts#L141)

```yaml
steps:
  build:    { agent: builder }
  style:    { agent: reviewer, skill: style, needs: [build] }
  security: { agent: reviewer, skill: security, needs: [build] }
  summary:  { agent: writer, needs: [style, security] }   # reads both reports
```

**Example.** For issue 7, `style` and `security` both need `build`, so they run together. `summary` waits for both. Today it also reads both reports, so the style nitpicks end up in the summary.

**Options.**

- **A. Keep today's rule.** Steps with the same `needs` run together, and a step reads every report it waits for. No new keys.
- **B. Add `reads`.** Same as A, plus an optional `reads: [security]` on a step to choose which of the reports it waits for go into its prompt.

**Recommendation.** A for now. It is already built and adds no new key. Add `reads` (B) when a real workflow needs to leave a report out.

**Your call.** Keep today's rule (A), or add `reads` now (B)?

---

<a id="d45"></a>

### D45. How does a child run find the run that started it?

**Status.** Decided, simpler option: the parent is passed explicitly, and the engine checks it.

**The situation.** A run can start a helper run and wait for it. When the helper ends, the engine has to wake the right parent.

**Today.** There are two ways. When the engine starts a conflict helper, it sets the parent itself. When a plugin starts a child, the engine works out the parent from where the call came from. [src/run/pull/follow.ts:207-209](../src/run/pull/follow.ts#L207), [src/run/instruction.ts:82](../src/run/instruction.ts#L82)

```ts
const resolved = { ...seed, ...Struct.pick(run, ['subject', 'checkout']), parent: run.id };
if (yield* startWorkflowRun(graph, { workflow: resolver.name, issue: readIssueNumber(run.subject) }, resolved))
  return { run: current };
```

**Example.** Run 31 on issue 7 hits a merge conflict while updating pull request 12. It starts helper run 32 to fix the conflict. When run 32 ends, the engine wakes run 31, which continues where it stopped.

**Decision.** `run.start` takes an optional `parent`. The engine checks that the parent exists, is waiting, and belongs to the same work item, then links them. The engine's own conflict helper uses the same field. Working out the parent from where the call came from goes away.

---

## Moving tracker and git knowledge out of the engine

The engine should not know what a GitHub issue, a label or a pull request is (D2, D5). Today it still does in five places. Each move below is decided by that rule, so none needs your pick. D10 decides how far move 3 goes.

---

<a id="move-1"></a>

### Move 1. The tracker turns activity into engine work

**Status.** Decided, follows from D2.

**The situation.** A person adds the `ready` label to GitHub issue 7, or drops a file into a folder item. Something has to turn that into "start a run" or "answer run 31".

**Today.** The engine's event type has an issue number and a list of tracker activity kinds, and engine code reads them. [src/plugins/events.ts:36-41](../src/plugins/events.ts#L36)

```ts
export const Event = Schema.Struct({
  source: Schema.optionalKey(Schema.String),
  id: Schema.String,
  issue: NonNegativeInt,
  on: Schema.optionalKey(PositiveInt),
  kind: Schema.Literals([
```

**Example.** The GitHub plugin sees `ready` added to issue 7. It calls `run.start` with key `github:7:ready` and its own item ID. The folder tracker sees `7/request.md` appear and calls `run.start` the same way. The engine sees two starts, not a label and a file.

**Decision.** The tracker reads its own activity and calls engine requests: `run.start`, the request from D46, or the message request from D2. The engine's event type loses issue numbers and activity kinds.

---

<a id="move-2"></a>

### Move 2. Plugins find new work, the engine finishes saved runs

**Status.** Decided, no feature changes.

**The situation.** After a restart, two things need doing: new work may be waiting in the tracker, and saved runs may be half done. Today one scan does both, and it walks the tracker's open issues to get there.

**Today.** The scan takes the workflows and a lock per issue number, and mixes open issues with saved runs. [src/run/scan.ts:49-53](../src/run/scan.ts#L49)

```ts
export const scanIssuesAndRunningRuns = (
  graph: Graph,
  fork?: DriveFork,
  gates = new Map<number, Semaphore.Semaphore>()
): Effect.Effect<Run[], TrackerError | StoreError, Services> =>
```

**Example.** The engine crashes while run 31 is cleaning up. Nobody comments on issue 7 afterwards. On restart the engine finds run 31 in its own files and finishes the cleanup. Separately, the GitHub plugin lists its open issues and starts runs for new ones.

**Decision.** The engine drives the runs it has saved, by run ID. Plugins find new work and call `run.start`. The scan no longer reads issues.

---

<a id="move-3"></a>

### Move 3. Updating a pull request branch moves to the git plugin

**Status.** Decided, follows from D2. How far it goes depends on D10.

**The situation.** While pull request 12 waits for review, `main` moves on. The branch has to be updated, and when that conflicts, a helper run fixes it. Then the checks run again (D9).

**Today.** The engine updates the branch itself and starts the conflict helper with the waiting run as its parent. [src/run/pull/follow.ts:207-209](../src/run/pull/follow.ts#L207)

```ts
const resolved = { ...seed, ...Struct.pick(run, ['subject', 'checkout']), parent: run.id };
if (yield* startWorkflowRun(graph, { workflow: resolver.name, issue: readIssueNumber(run.subject) }, resolved))
  return { run: current };
```

**Example.** Pull request 12 for issue 7 conflicts with the new `main`. The git plugin tries the update, sees the conflict, and starts helper run 32 with `parent: 31` (D45). When 32 is done, the git plugin asks the engine to run the checks on the new commit. Run 31 continues after they pass.

**Decision.** The git plugin updates branches and starts conflict helpers. The engine only runs the checks it is asked to run and records the result. With D10 A, the engine has no git code left. With D10 B, the engine keeps the checkout but not the branch updates.

---

<a id="move-4"></a>

### Move 4. Locks and lookups use plugin plus item ID

**Status.** Decided by D54.

**The situation.** GitHub issue 7 and folder chore 7 can exist at the same time (D5). They must not share a start lock, and a lookup must not mix their runs.

**Today.** The start lock is the issue number alone. [src/run/start.ts:109-111](../src/run/start.ts#L109)

```ts
const subject = makeSubject((yield* Subjects).tracker, p.issue);
const store = yield* Store;
yield* store.lock(String(p.issue), 'issues').pipe(
```

**Example.** GitHub issue 7 and folder chore 7 both get a start at the same second. They take the locks `github/7` and `folder/7`, so neither waits for the other, and each gets its own run.

**Decision.** Locks, write keys and lookups use the plugin name plus the item ID. CLI commands name a run by its run ID, as today.

---

<a id="move-5"></a>

### Move 5. Links and setup come from the integration

**Status.** Decided, no feature changes.

**The situation.** Studio shows a link for each run's item, and lets someone paste a GitHub comment link to find its run. The CLI has a GitHub App setup command. All of that only makes sense for GitHub.

**Today.** Studio itself knows the shape of GitHub comment links. [studio/src/runs/locate.ts:11-12](../studio/src/runs/locate.ts#L11) GitHub App setup lives in the engine's CLI. [bin/setup-app.ts:58](../bin/setup-app.ts#L58)

```ts
const { gh } = yield* Schema.decodeUnknownEffect(Query)(input);
const id = /(?:#discussion_r|#issuecomment-|#r|^)(\d+)$/.exec(gh)?.[1];
```

**Example.** A reviewer pastes `https://github.com/acme/mono/pull/12#discussion_r42` into Studio. Studio asks the plugins whether one of them knows this link. The GitHub plugin answers with run 31 and step `review`. With the folder tracker, a pasted path `issues/7` works the same way.

**Decision.** Each integration supplies the title and link of its items, reads its own links, and brings its own setup command (D6). Studio and the CLI contain no GitHub knowledge.

---

<a id="d46-input-request-name"></a>

<a id="d46"></a>

### D46. What is the request that sends text to a run called?

**Status.** Your call.

**The situation.** A plugin sends text to a run when a person answers it, for example when someone on GitHub replies to the run's question. Today this request is called `run.tell`. You asked whether "tell" means the text goes to the running agent or to the engine. It goes to the engine. The engine hands it to the next agent step as the answer. It is never typed into a live agent session (that would be the separate message request from D2).

**Today.** What the engine does with the text depends on the run. [src/run/instruction.ts:99-104](../src/run/instruction.ts#L99)

| The run is | What happens to the text |
| --- | --- |
| Waiting for a person | It becomes the answer, and the run continues. |
| Working, or waiting on the engine | Refused: "run 31 is busy". |
| Ended, and its workflow has a step that asks a person | Saved, and the run opens again to answer it. |
| Ended, with no such step | Refused: "nothing can answer run 31". |

```ts
if (run.status === 'waiting' && run.waiting && 'on' in run.waiting && run.waiting.on !== 'engine' && !human)
  return yield* refuse(`run ${run.id} is busy`, true);
if (!isRunDone(run)) return undefined;
if (!w.steps.some(isHumanWaitStep) && call.at > (run.ended ?? ''))
  return yield* refuse(`nothing can answer run ${run.id}`);
```

**Options.**

- **A. `run.answer`.** It says what the text is for: answering a run that waits for a person.
- **B. `run.input`.** It says what is sent, but not when it is accepted.
- **C. Keep `run.tell`.**

**Recommendation.** A. Every case where the text is accepted is an answer to a question from the run.

**Your call.** `run.answer` (A), `run.input` (B), or keep `run.tell` (C)?

---

<a id="d47-word-names"></a>

<a id="d47"></a>

### D47. Which names change?

**Status.** Your call, row by row.

**The situation.** Plugin authors learn what the engine does from its names. Some names hide what they act on. For example, `session.end` stops the current try of a step, even when the step runs a shell script and no agent session exists.

**Today.** The request names are listed in one place. [src/requests.ts:262-266](../src/requests.ts#L262)

```ts
endSession: changeRun('session.end', Why),
stopRun: changeRun('run.stop', Why),
moveRun: changeRun('run.move', { move: Schema.Literals(['pass', 'back']), why: OptionalText }),
```

**How to answer.** The table below has one row per word or request: what it means today, how it confuses people, and the name I recommend. Mark only the rows you disagree with. Every row you leave unmarked takes the recommended name. D46 is the `run.tell` row, decided on its own.

**Your call.** Which rows do you want different from the recommendation?

---

<a id="word-options"></a>

## Word table for D47

One row per word or request. "Keep" means no change. "Remove" means the request stops being public, because the plugin that owns the job does it itself (see the moves above). Mark only the rows you want different.

---

### Everyday words

| Word | What it means | What can confuse | Recommended |
| --- | --- | --- | --- |
| instance | One project the engine works on, such as `stacks-kit`, with its workflows and runs. | "Instance" also means a process or an object. | Keep `instance`. |
| workflow | The steps of a job and how a run moves between them, from a YAML file. | Can be mistaken for a run of it. | Keep `workflow`. |
| run | One pass of one workflow, such as run 31 on issue 7. | "Run" is also a verb, as in "run a command". | Keep `run`. |
| step | One named part of a workflow, such as `build`. | A second try of a step can sound like a second step. | Keep `step`. |
| attempt | One try of a step. Run 31 may be on attempt 2 of `build`. | Can mean a retried request, or a whole run. | `StepAttempt` as the type name. |
| session | One agent conversation, opened by the harness. | Studio logins and command streams also have session IDs. | `AgentSession` as the type name. |
| subject | The plugin plus its item ID that a run belongs to, such as GitHub issue 7 (D54). | The word does not say it is the item in a tracker. | `workItem`. |
| key | The ID a caller sends so a repeated call does not do the work twice (D1). | "Key" also means a setting name, an API key, or a YAML key. | `retryId`. See below. |

---

### Engine requests

| Today | What it does | Recommended | Why |
| --- | --- | --- | --- |
| [run.start](names.md#name-run-start) | Starts a workflow once per key and returns the run. | Keep. | Clear already. |
| [run.tell](names.md#name-run-tell) | Gives a person's text to a run that waits for it. | Your pick in D46. | |
| [run.move](names.md#name-run-move) | Passes the current step, or sends the run back. | `run.moveStep` | "Move a run" sounds like moving it to another project. |
| [run.stop](names.md#name-run-stop) | Ends the run for good and saves why. | Keep. | |
| [session.end](names.md#name-session-end) | Stops the current attempt, even for a step with no agent. | `run.interruptAttempt` | There may be no session to end. |
| [run.resume](names.md#name-run-resume) | Continues a run that was parked. | Keep. | |
| [run.restart](names.md#name-run-restart) | Starts a run over, at its first step or a named one. | Keep. | |
| [run.archive](names.md#name-run-archive) and [run.unarchive](names.md#name-run-unarchive) | Hide a run from the list, or show it again. | `run.setArchived` with true or false. | One flag, one request. |
| [run.check](names.md#name-run-check) | Runs named checks again without an agent attempt (D9). | `run.queueChecks` | "Check a run" sounds like reading its health. |
| [run.read](names.md#name-run-read) | Returns one run. | Keep. | |
| [run.list](names.md#name-run-list) | Lists the runs of one instance. | `instance.listRuns` | Says what it lists from. |
| [run.history](names.md#name-run-history) | Returns a run's trace and check results together. | `run.readHistory` | Every other read starts with a verb. |
| [trace.write](names.md#name-trace-write) | Adds an entry to a run's trace. | `run.appendTrace` | It never replaces the trace. |
| [runs.restore](names.md#name-runs-restore) | Lets a tracker hand saved runs to the engine after a restart. | Remove. | The engine recovers its own runs (D43). |
| [call.list](names.md#name-call-list) | Lists the requests recorded for a run. | Remove. | Its data is in `run.readHistory`. |
| [instances.read](names.md#name-instances-read) | Lists the instances the engine serves. | Remove. | Plugins get the list with `instances.changed` (D11). |
| [instances.changed](names.md#name-instances-changed) | Sends plugins the new list of instances. | Keep. | It does what it says (D11). |
| [status.changed](names.md#name-status-changed) | Tells plugins a run or its step changed. | `run.statusChanged` | "Status" can mean a GitHub label. |
| [result.changed](names.md#name-result-changed) | Tells a plugin a check result was saved. | `run.checkSaved` | "Result" can mean the run's final answer. |
| [session.checked](names.md#name-session-checked) | Asks plugins whether a run may start its next session (D8, C1). | `session.askToStart` | The reply can hold the run back, so it is a question. |
| [drafts.freeze](names.md#name-drafts-freeze) | Collects an agent's draft writes when a step ends. | Remove. | The tracker reads its own drafts (D3). |

---

### Runner and harness requests

| Today | What it does | Recommended | Why |
| --- | --- | --- | --- |
| [workspace.open](names.md#name-workspace-open) | Gets a folder for a run, or refuses with a reason (D40). | `sandbox.openWorkspace` | Says who answers it. |
| [workspace.close](names.md#name-workspace-close) | Gives the folder back to the runner that opened it. | `sandbox.closeWorkspace` | Same. |
| [command.run](names.md#name-command-run) | Runs one process in the workspace and streams numbered lines (D49). | `sandbox.runProcess` | "Command" also means a CLI command and a workflow script. |
| [command.replay](names.md#name-command-replay) | Reads a process's lines after a given line number (D49). | `sandbox.readProcessOutput` | "Replay" sounds like running it again. |
| [file.read](names.md#name-file-read) and [file.write](names.md#name-file-write) | Read or write one file in the workspace. | `workspace.readFile`, `workspace.writeFile` | Says whose file. |
| [credential.read](names.md#name-credential-read) | Turns a credential name into its secret for one session. | `credential.resolve` | It does not list or show credentials. |
| [tool.call](names.md#name-tool-call) | Passes an agent's tool call to the plugin that has the tool. | Keep. | |
| [session.prepare](names.md#name-session-prepare) | Builds the command and environment for an agent session. | `harness.prepareSession` | Says who answers it. |
| [session.finish](names.md#name-session-finish) | Reads a finished session's output: an answer, a question, or a rejected login (D13). | `harness.readSessionOutcome` | "Finish" sounds like killing the session. |
| [login.check](names.md#name-login-check) | Decides whether a browser visitor may use Studio (D51). | `studio.checkLogin` | Not an agent or GitHub login. |

---

### Tracker and plugin requests

Most of these become the tracker's own business after Move 1, so they stop being public engine requests. The tracker keeps the code, just not the public name.

| Today | What it does | Recommended | Why |
| --- | --- | --- | --- |
| [subject.read](names.md#name-subject-read), [subjects.find](names.md#name-subjects-find), [subjects.events](names.md#name-subjects-events), [subject.view](names.md#name-subject-view), [subject.context](names.md#name-subject-context) | Read issues, search them, read new activity, and build prompt text from them. | Remove. | Only the tracker reads its items (Move 1). |
| [subject.start](names.md#name-subject-start), [call.place](names.md#name-call-place) | Pick the workflow for an event, or the run for a comment. | Remove. | The tracker calls `run.start` or `run.tell` itself (D2). |
| [subject.write](names.md#name-subject-write), [subject.settle](names.md#name-subject-settle), [subject.say](names.md#name-subject-say), [subject.close](names.md#name-subject-close) | Post comments, apply a batch of writes, close issues. | Remove. | The tracker posts its own writes (D3). |
| [subject.findWrite](names.md#name-subject-findwrite) | Finds the proof that a write was already posted. | `tracker.findWriteReceipt` | Says what it finds. |
| [subject.setHeader](names.md#name-subject-setheader) | Updates the summary at the top of an issue. | `tracker.setItemHeader` | "Header" can mean an HTTP header. |
| [subject.setStatus](names.md#name-subject-setstatus), [subject.status](names.md#name-subject-status) | Set or compute the status shown on an issue. | `tracker.setItemStatus`, `tracker.readItemStatus` | An issue status is not a run status. |
| [tracker.notes](names.md#name-tracker-notes) | Returns the tracker's setup notes. | `tracker.readSetupNotes` | "Notes" can mean comments. |
| [tracker.read](names.md#name-tracker-read) | Describes the repository and where to push. | Remove. | It belongs to the git plugin (Move 3). |
| [pull.export](names.md#name-pull-export) | Copies a pull request's patch into a checkout. | `pull.exportPatch` | Says what is copied. |
| [pull.review](names.md#name-pull-review) | Posts a review on a pull request. | `pull.submitReview` | "Review" can mean reading reviews. |
| [pull.merge](names.md#name-pull-merge), [pull.read](names.md#name-pull-read) | Merge a pull request, or read its number and diff. | Keep. | |
| [checkout.base](names.md#name-checkout-base) | Picks the base commit and branch for a checkout. | `checkout.chooseBase` | It makes a choice. |
| [checkout.token](names.md#name-checkout-token) | Gives the credential for cloning. | `checkout.readCredential` | "Token" can mean a count of model tokens. |
| [git.readHead](names.md#name-git-readhead) | Turns a git reference into a commit. | Keep. | |
| [github.setField](names.md#name-github-setfield) | Sets a field on a GitHub project board. | `github.setProjectField` | "Field" can mean an issue field. |
| [OWNER.page.read](names.md#name-type-owner-page-read) | Read a plugin's Studio page. | Keep. | The plugin name in front says whose it is. |
| [OWNER.cli.run](names.md#name-type-owner-cli-run) | Runs a plugin's CLI command from a command name and raw strings. | Remove. | Each command calls its own typed request (D6). |
| [counts.read](names.md#name-counts-read) | The example plugin counts an instance's runs. | `counts.countRuns` | Says what it counts. |

---

### Step kinds

These matter only if D53 lets plugins add step kinds.

| Today | What it does | Recommended | Why |
| --- | --- | --- | --- |
| [step.agent](steps.md#step-contract) | Runs an agent. | `step.runAgent` | Verb first, like the requests. |
| [step.command](steps.md#step-contract) | Runs a workflow script in the workspace. | `step.runScript` | "Command" is used for too many things. |
| [step.humanWait](steps.md#step-contract) | Waits for a person's answer. | `step.waitForAnswer` | Says what it waits for. |
| [release.confirm](steps.md#step-contract) | The example plugin asks "Publish v2?" and waits. | `release.askApproval` | "Confirm" sounds like it is already approved. |

---

<a id="key-meanings"></a>

### What "key" means today

The word "key" means eight different things in the code, which makes D1 hard to read. With the recommended names, each use gets its own word.

| Where "key" is used today | Example | Recommended word |
| --- | --- | --- |
| The ID a caller repeats so a start or change happens once | `github:7:ready` on `run.start` | retry ID |
| A tracker's ID for one incoming comment or label | GitHub comment 42 | delivery ID |
| The ID of one notice the engine sends, or one write a plugin posts | the notice "run 31 finished" | notice ID, write ID |
| The YAML keys a plugin registers | `issue_comment:` under `on:` | setting |
| A plugin's name in the settings | `limits` | plugin name |
| The lock for starting work on an item | `github/7` (Move 4) | item lock |
| Names of environment variables and credentials | `OPENAI_API_KEY` | variable name, credential name |
| The GitHub App signing key and model API keys | the App's private key | private key, API key |

---

<a id="pick-d48"></a>

<a id="d48"></a>

### D48. Someone comments after the work is done. Who answers?

**Status.** Your call.

**The situation.** A run finishes and its pull request is open. Later, a reviewer asks a question in a review thread, such as "Why did you add this check?". Answering costs another agent session. Following D2, the GitHub plugin decides what to do with the comment. The question here is what it should do by default.

**Today.** The engine answers on the original run, in a short side session. It finds a step that answers comments, checks the spending limits, wakes the run, and runs the side session. [src/run/aside.ts:121-126](../src/run/aside.ts#L121)

```ts
if (!found) return { run, why: `no step of ${w.name} answers comments` };
const { labels, events } = yield* readSubject(run.subject);
const hooked = yield* runAdmission(makeRunGraph(graph, run), run, { labels, events });
if (hooked.why !== undefined) return { run: hooked.run, why: hooked.why };
const woken = yield* wake(hooked.run);
```

**Example.** Repair run 31 finished pull request 12. A reviewer asks "Why this check?" on line 20. With A, run 31 wakes briefly, answers in the thread, and its spending grows by that answer. With B, a new run 35 answers, with its own spending and history.

**Options.**

- **A. The original run answers.** Everything about pull request 12 stays in run 31's history.
- **B. A new run answers.** The GitHub plugin starts a small answer workflow for each late comment.
- **C. Nobody answers.** Late comments are ignored.

**Recommendation.** A. It is built, and the answer sits next to the work it explains.

**Your call.** The original run answers (A), a new run answers (B), or nobody (C)?

---

<a id="pick-d49"></a>

<a id="d49"></a>

### D49. Studio loses its connection while a command runs. What can it still show?

**Status.** Decided, simpler option: the runner keeps all output until the workspace closes.

**The situation.** Studio shows a command's output live. If the browser or the connection drops, the command keeps running. On reconnect, Studio should show the lines it missed.

**Today.** Output comes as a stream of lines with no line numbers, so a client that reconnects cannot ask for "everything after line 20". [src/requests.ts:315-320](../src/requests.ts#L315)

```ts
success: Schema.Union([
  Schema.Struct({ type: Schema.Literal('line'), text: Schema.String }),
  Schema.Struct({ type: Schema.Literal('exit'), code: Schema.Int, used: ResourceUsage }),
]),
```

**Example.** Run 31's tests print 500 lines. Studio drops at line 20 and reconnects at line 300. It asks for everything after line 20 and gets lines 21 to 500.

**Decision.** Each line gets a number, and the runner keeps all lines until the workspace closes. A reconnecting client asks for the lines after the last number it saw.

**Why.** Keeping only a window of lines would need a rule for how many and a "those lines are gone" answer. Output is small next to the workspace itself.

---

<a id="pick-d50"></a>

<a id="d50"></a>

### D50. What can a plugin page show?

**Status.** Decided: what pages show today stays.

**The situation.** A plugin can add a page to Studio, such as a table of spending per day. The question was whether pages should be limited to text and rows.

**Today.** Pages can already show a daily view with a counter, bar, line or table chart, a note, rows, and the reasons rows were skipped. [src/page.ts:14-19](../src/page.ts#L14)

```ts
view: Schema.Literal('days'),
title: Schema.String,
note: Schema.String,
chart: Schema.Literals(['counter', 'bar', 'line', 'table']),
total: Schema.String,
```

**Example.** A bench comparison page shows tokens per day for variants A and B as a line chart, with the note "A uses fewer tokens", and the same numbers as a table below.

**Decision.** Keep charts. Every chart comes with its numbers as a table, so it can be read without seeing the chart.

**Left to build.** A keyboard and screen reader check of the page view.

---

<a id="pick-d51"></a>

<a id="d51"></a>

### D51. Who checks who a browser visitor is?

**Status.** Decided by you: Studio checks its own visitors, and every plugin with its own port does its own login.

**The situation.** People open Studio in a browser, and some plugins serve their own web pages on their own port. Each has to know who is visiting before it lets them act, for example before adding a label to issue 7 in that person's name.

**Today.** Studio asks one login plugin to check each request, then keeps a signed session cookie. That check also guards live connections. [studio/auth.ts:147-151](../studio/auth.ts#L147)

```ts
const readAccess = async (req: IncomingMessage, url: URL, form?: URLSearchParams) => {
  const result = await check({ url, headers: req.headers, ...(form && { form }) });
  if (result.kind !== 'login') return { result };
  const session = await readSession(req);
```

**Example.** A visitor signs in to Studio through Cloudflare Access. They then open a dashboard plugin on its own port and click "add label ready" on issue 7. The dashboard checks the visitor itself, and sends the label request with that visitor's name, so the change shows who made it.

**Decision.** Studio's check stays built in for now. A plugin that opens a port checks its own visitors and passes the visitor's name with each request it makes on their behalf. There is no shared login chain.

---

<a id="pick-d52"></a>

<a id="d52"></a>

### D52. Who starts Studio?

**Status.** Decided by you: Studio becomes a plugin that the engine starts (D25). You called it the ideal case, not the next step. Today it does not.

**The situation.** Studio is the browser view of the engine. The engine can run with no terminal (for example in Docker Compose). Studio should then come up and go down with it, and reconnect after an engine restart.

**Today.** `agi studio` starts Studio as its own program in the foreground. Studio reads the engine's files directly instead of asking the engine. [bin/run.ts:705-710](../bin/run.ts#L705)

```ts
const { status } = spawnSync(process.execPath, [join(dir, 'watch.ts'), '--repo', i.checkout, ...flags], {
  cwd: dir,
  stdio: 'inherit',
```

**Example.** An operator runs the engine and Studio in Docker Compose on one server. They restart the engine after an update. Studio restarts with it and shows run 31 again, without anyone running `agi studio`.

**Decision.** Studio becomes a plugin. The engine starts and stops it (D25), and Studio reads everything through engine requests instead of from disk.

**Left to build.** This is a large step. The [Studio as a plugin](README.md#studio-as-a-plugin) section lists the missing read requests. The first one is "read one run with its traces and checks".

---

<a id="pick-d53"></a>

<a id="d53"></a>

### D53. Can a plugin add a new kind of workflow step?

**Status.** Your call.

**The situation.** A workflow step does one of three things today: run an agent, run a command, or wait for a person. A plugin author may want another kind, such as a release approval that asks "Publish v2?" in Slack and waits, even across restarts.

**Today.** Every step must name exactly one of `agent`, `run` and `wait`. [src/workflow.ts:110-114](../src/workflow.ts#L110)

```ts
const doers = [s.agent, s.run, s.wait].filter(d => d !== undefined);
if (doers.length !== 1) say(key, 'name exactly one of agent, run and wait');
```

**Example.** A release plugin wants a step `confirm: { release.confirm: { version: v2 } }`. With A, the author writes it as a `wait` step and the plugin posts the question and answers the wait. With B, the plugin registers the `release.confirm` kind and the engine calls the plugin when the step starts and when it resumes after a restart.

**Options.**

- **A. Three kinds only.** New behaviour is built from agent, command and wait steps plus plugin requests.
- **B. Plugins can register step kinds.** Agent, command and wait stay built in, and plugins add more. The [steps page](steps.md) sketches this.

**Recommendation.** B, which you suggested. It keeps the engine's own list to three and gives plugins the same power as the built-ins. It needs a clear rule for what the engine saves across a restart, which the steps page proposes.

**Your call.** Three kinds only (A), or plugins can register more (B)?

---

<a id="pick-d54"></a>

<a id="d54"></a>

### D54. How does someone find the runs for a GitHub issue when a folder item has the same number?

**Status.** Decided, following D5: every run saves which plugin owns its item, and lookups use both.

**The situation.** With GitHub and the folder tracker loaded together (D5), both can have an item 7. Asking for "the runs of item 7" has to return the right ones.

**Today.** The tracker looks runs up by number alone. [src/plugins/starts.ts:75-78](../src/plugins/starts.ts#L75)

```ts
const all = await call(engine.listRuns, { instance: i.name });
const own = all.filter(r => r.subject.id === String(m.issue));
```

**Example.** GitHub bug 7 has repair run 31. Folder chore 7 has run 40. A lookup for GitHub item 7 returns run 31 only.

**Decision.** Runs already save the owning plugin and the item ID together. `run.list` filters by both, so a lookup always names the plugin.

---

<a id="pick-d55"></a>

<a id="d55"></a>

### D55. What happens to uploads already saved on disk?

**Status.** Decided, simpler option: they stay where they are.

**The situation.** If D14 stops keeping uploads after the session, there are still the files saved so far under `files/<hash>`.

**Today.** Each upload is written to disk under its hash, readable only by the owner. [src/store.ts:251-255](../src/store.ts#L251)

```ts
const hash = getSha(bytes);
writeFileAtomic(join(dir, 'files', hash), bytes, { mode: 0o600, signal });
```

**Example.** An old screenshot for issue 7 sits in `files/3fa9...`. A custom plugin may still hold that hash.

**Decision.** Nothing is deleted automatically. The operator can delete old files by hand after checking that nothing reads them.

---

<a id="two-source-proof"></a>

## The test that proves the split

Once the moves above are built, one end-to-end test shows that the engine no longer depends on a particular tracker. It loads two trackers at once and runs the same small workflow from each.

**The workflow.** Step 1 reads `input.txt` and asks a person a question. Step 2 waits for the answer. Step 3 writes `result.txt`.

**The story.**

1. The GitHub plugin starts a run for issue 7, and the folder tracker starts a run for its item 7. Both use the same workflow (D5, Move 4).
2. The GitHub plugin sends its start twice, as after a lost reply. It still gets one run (D1).
3. Both runs ask their question and wait. The engine restarts.
4. A person answers on GitHub, in the thread of the question. The GitHub plugin passes the answer to its run (D46), not to the folder item's run.
5. Both runs write `result.txt`. The GitHub plugin posts the answer in the right thread (D3).
6. The engine restarts again. Still one run per item, each answer delivered once, and the thread still known.

**Failures it also checks.** A request nobody handles is refused with a clear reason. Two plugins registering the same request fail at startup (D5). A saved run whose plugin is no longer loaded is shown as such, not silently dropped.

---

<a id="decisions-kept-in-chat"></a>

## Other numbers from the review chat

D15 to D35 were numbered items in the review chat. They are not engine design questions, so this page does not decide them. They are listed here so the numbers do not look missing.

**Policy that a plugin or the operator sets.** The engine only provides the mechanism.

- **D15.** Whether Studio must sit behind HTTPS is a deployment choice. Example: the operator puts Studio on port 5194 behind an HTTPS proxy. Studio's own login check (D51) does not depend on it.
- **D16.** Who may load a plugin or give an agent more tools is the operator's security choice. The engine only refuses calls a plugin may not make. [src/dispatch.ts:43](../src/dispatch.ts#L43)
- **D17.** Which outgoing text gets scanned for secrets is the publishing plugin's choice. Today the tool server replaces known secrets in tool output. [src/tools.ts:155](../src/tools.ts#L155)
- **D19.** After an engine error, a run first asks a person what to do. On the next error it parks and waits. The operator resumes it with `agi resume` (the same command as D13 B). Whether a label can also resume it is the tracker's choice. [src/run/steps.ts:182](../src/run/steps.ts#L182)
- **D22.** When the engine was down for three hourly slots, the schedule plugin decides whether to start one catch-up run or three. Today it starts one. [src/plugins/schedule.ts:40](../src/plugins/schedule.ts#L40)
- **D23.** When an untrusted person opens issue 7, the GitHub plugin hides its text from the agent. Which maintainer action shows it is the GitHub plugin's choice. [src/plugins/github.ts:639](../src/plugins/github.ts#L639)
- **D24.** When comment 42 is edited from "Use v1" to "Use v2", the tracker decides whether the edit steers work. Today each version gets its own delivery. [src/plugins/starts.ts:25](../src/plugins/starts.ts#L25)

**Studio layout.** D28 (routes and where pages sit) and D29 (names, formatting and rows) belong to the Studio work in D52.

**Work process, not product.** D26 (a live test repository and the loop gate), D27 (talking with contributors), D30 (builder holds and check-in times), and D31 to D35 (Kit follow-ups, Kit contracts, Kit issue closing, Kit decision log cleanup, and the slide release issue) are about how we work, or about the Stacks Kit project.
