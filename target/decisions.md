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

**Status.** Your call, together with [D8](#d8). That section now contains the full example and three designs to vote on.

The choice covers both admission and live enforcement: A keeps returned limits and engine watches; B returns only an admission reason and lets plugins interrupt (recommended); C uses no-result hooks and plugin commands before and during a session. Every option preserves a budget wait and checks all policies again before resuming. Raising a GitHub limit cannot clear an unrelated blocker.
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

**Status.** Your call on the three designs below. The earlier decision still holds: a budget wait preserves the step, feedback and retry count, and can clear when the budget increases. This feedback reopens how plugins check, interrupt and resume work. A builds on the current mechanism; B and C are proposals. No new runtime change has been made.

**The situation.** A limit must work before the first session, during a session and after an operator changes it. Checking only live usage lets an already exhausted run start again. Checking only before a session lets a long session keep spending.

**Today.** Before each session, the engine calls every eligible `session.checked` hook. Plugins return `wait`, `minutes` and `watch`; the engine keeps every reason, takes the smallest time limit and watches spending during the session. The limits plugin already reads trusted `agent:usd-per-run:40` and `agent:minutes:60` labels, bounded by `limits-max`. Conflicting, invalid or excessive overrides cause a wait. Its timeout wait clears only when the time limit increases. [limits plugin](../src/plugins/limits.ts#L25), [hook replies](../src/requests.ts#L159), [combining replies](../src/run/events.ts#L219), [live watch](../src/run/live.ts#L140)

The run waits with a saved reason and is checked again on later passes. It keeps its step and feedback. That behaviour exists; a void hook, usage notices and a dedicated request to pause for policy do not. Today's `run.stop` ends the run; `session.end` interrupts and asks how to continue. Neither means "wait for this budget to change". [saved wait](../src/run/settle.ts#L79), [session ending](requests.ts#L20)

**One example for all three options.** Run 31 on issue 7 has spent $23 of $20. The limit plugin holds it at the build step. An operator replaces `agent:usd-per-run:20` with `agent:usd-per-run:40`, or, in the proposed board integration, moves its card to a column configured for $40. GitHub interprets that change, the new limit takes effect, and admission runs again. The same step can continue if every policy allows it. A login blocker can still keep it waiting. A stopped agent process need not remain alive while the run waits; the next session uses the saved context the harness supports.

**A. Plugins return limits; the engine enforces them.** Keep today's split. Before starting, the engine asks every policy for data. During the session, it evaluates their watches and time limits. It interrupts into a saved wait when one fails. A label change wakes admission, which asks every policy again.

```ts
async function beforeSession({ usage }) {
  const usd = await readCurrentLimit();
  return usage.usd >= usd
    ? { wait: `Spent $${usage.usd} of $${usd}` }
    : { watch: { usd: { maximum: usd } } };
}
```

This keeps policy plugins small and uses the existing mechanism. The engine retains the rules for combining limits and watching usage. The shown admission comparison follows [D20](#d20); today's inclusive `maximum` check still needs that correction.

**B. Plugins answer admission and interrupt their own limits.** Before every session, each policy returns only a reason to wait or nothing. While work runs, usage notices and plugin timers let each policy react. A policy calls a generic engine request to interrupt the current session into a saved wait. The engine handles cancellation and recovery, but knows no budget units or watch language. A limit change requests another admission check; the engine also revisits saved policy waits after restart.

```ts
async function beforeSession({ usage }) {
  return usage.usd >= await readCurrentLimit() ? 'Budget reached' : undefined;
}
async function usageChanged({ run, session, usage }) {
  if (usage.usd >= await readCurrentLimit())
    await pauseForPolicy({ run, session, why: 'Budget reached' });
}
```

The admission reply and the live reaction use the same policy check. A plugin failure at admission also holds the run, as today. The first valid interrupt stops that session; later calls for the same session do nothing. On recheck, every policy runs, so clearing one reason cannot bypass another. This adds usage delivery and one waiting transition, and removes engine-owned limit aggregation and watches.

**C. Hooks return nothing; plugins issue the commands.** A pre-session hook returns no policy result. It can call the same pause request used for live usage. Once all hooks finish, the engine starts only if none paused that proposed session. GitHub applies a changed limit and requests resume; resume runs these hooks again before work starts. A saved policy wait is revisited after restart too.

```ts
async function beforeSession({ run, session, usage }) {
  if (usage.usd >= await readCurrentLimit())
    await pauseForPolicy({ run, session, why: 'Budget reached' });
}
async function limitChanged({ run }) {
  await requestAdmissionAgain({ run });
}
```

This gives plugins the same command model before and during a session. It also needs an explicit ordering rule: allocate the proposed session, finish all hooks, then start under the run lock only if that session is still eligible. Hook calls must not wait on a lock held by their caller. A hook failure must save a wait. An interrupt naming an old session must never stop its replacement. These are additional mechanics compared with B's returned reason.

**Policy failures in B and C.** Required policy monitoring must not disappear while work keeps spending. A failed policy or unavailable usage delivery pauses the session with that reason; recovery checks saved usage and restores any timer before admission. The detection and delivery contract is still to specify, not a feature these sketches already provide.

The function names in these sketches describe proposed operations, not accepted SDK exports. Choosing B or C requires specifying that waiting transition; renaming `run.stop` does not supply it.

**Who reads GitHub labels?** In all three options, GitHub owns trusted label events and board fields. The generic limits policy owns dollars, minutes, defaults and ceilings. Today those concerns share `limits.ts`; separating them must preserve trusted-author checks, conflicting-label errors and `limits-max` enforcement. The engine receives neither label syntax nor board column names.

A small integration can call a typed request owned by the configured limits plugin. For example, `setLimit({ run, usd: 40 })` saves the normalized policy change before `requestAdmissionAgain({ run })`. These are illustrative request names; whether that policy applies to a run, subject or workflow remains a separate configuration choice. There is one handler for each request, following [D5](#d5), rather than a new chain of arbitrary plugin writes. Repeated delivery sets the same limit and safely requests admission again. A board move raises a limit only if the integration explicitly maps it that way.

**Safety of resuming.** All options recheck before starting a chargeable session, including a side conversation. The run lock serializes admission and state changes. Live notices can arrive after spending passes a limit, so none promises an exact billing ceiling. [D20](#d20) still forbids starting at equality. [D21](#d21) still puts budgets across runs in a plugin; these sketches add no shared-budget reservation system.

**Recommendation.** B. It keeps the before-start decision a small question with an answer and gives live enforcement to the policy plugin. C fits a strict no-result hook preference, with extra ordering rules to make commands safe. A keeps the most existing code.

**Your call.** A: returned limits and engine watches, B: returned wait reason and plugin interrupts, or C: no-result hooks and plugin commands?
---

<a id="d9"></a>

### D9. What must survive a crash after the engine accepts work?

**Status.** Decided by you: recovery is a general engine responsibility from the point it accepts a handoff. Pull requests and base-branch policy belong to plugins. This replaces the narrower plan for a pull-request-specific "checks only" note.

**The situation.** A plugin asks the engine to start a run, run checks or perform a workflow action. The process can crash after accepting that request, during execution or after the work finishes but before the caller gets its reply. The engine must know what it accepted and how far it got. A lock alone remembers none of that.

**Today.** The pieces exist, but the complete guarantee does not. The file store writes a temporary file, flushes it and renames it over the saved run. Locks exclude another worker; the driver rereads the run after acquiring its lock. Saved `pendingChecks` already let final workflow checks continue after restart. However, the current branch catch-up path does not save a complete accepted check operation before executing it, and saving trace, results and run state is not one transaction. [file writes](../src/store.ts#L65), [run locking](../src/run/steps.ts), [remaining end checks](../src/run/settle.ts#L35), [branch follow-up](../src/run/pull/follow.ts)

**Who saves what?**

| Owner | Saved state | What it decides after restart |
| --- | --- | --- |
| GitHub or git plugin | External event cursor, issue and pull-request identity, base and head observations, branch-update policy, outstanding handoff key and any external-write receipt. | Whether a branch needs updating, whether an external effect already happened, and which common engine request to send or retry. |
| Engine | Accepted request key and input, workflow and step, work identity needed by the operation, progress, saved results, attempt counts and pending notifications. | Which accepted operation remains, what completed, and whether to reconnect, resume or safely retry it. |
| Runner or external-effect owner | Workspace/process identity, reconnect information or a receipt for its own effect, where supported. | Whether work still runs, whether an effect already happened, and whether repetition is safe. |

A plugin's files do not become engine policy. The engine does not inspect a pull request, select a base branch or decide that a branch should be rebased.

**Example.** A plugin notices that `main` moved. Its own policy updates the working branch and records the resulting work identity. It then asks the engine to run the workflow's tests, using a stable request key. Once accepted, that check operation belongs to the engine. A crash during tests must recover that operation, without opening a new build-agent attempt. A later branch change must not reuse a result from different work.

```ts
const work = await updateBranchAccordingToPolicy();
const key = await saveHandoff({ work, checks: ['tests'] });
await call(engine.checkRun, { instance, id, key, checks: ['tests'] });
```

This uses the existing target request name, not a new pull-request command. The engine must also bind the accepted operation to the work being checked. The current target sketch has no explicit work-identity field; that part still needs designing. A caller key prevents duplicate requests; it does not by itself prove what code was tested.

**The target flow.**

1. The plugin saves its pending handoff and stable key. If it loses the reply, it can retry the same request rather than invent a new one.
2. The engine validates the request and serializes acceptance with the relevant run state. It durably records the accepted input and the identity of the work before starting effects or acknowledging acceptance. The same key and same input identify the same operation; changed input conflicts.
3. The worker claims the saved operation, rereads its current state and runs the next unfinished part. It saves results, progress and whether each result has changed the run, so recovery can reuse completed work without applying its transition twice. A saved result is associated with its work identity.
4. After a crash, a new worker reacquires ownership and reads that state. It reconnects where supported, otherwise retries only work whose repetition is safe. If an external effect's outcome cannot be established, it waits with a reason rather than blindly repeating it.
5. Completion and its run transition are committed consistently, preferably in one authoritative record. A caller can read the saved result again. If notification delivery is required, pending deliveries are saved too. Delivery may repeat after a lost reply; the receiver uses the saved notification key to recognize it. The plugin records the completed handoff and advances its cursor.

**Where the lock fits.** Your point is that intent must survive independently of the worker and its lock. That does not require writing shared run state without a lock. A lean file-backed design can acquire the run lock, reread and validate, save the accepted operation, then execute from that saved intent. An intake journal could instead save the request before a worker claims it. The invariant is durable acceptance before execution or acknowledgement; the exact locking and storage transaction remain implementation choices. Recovery claims the same recorded operation, not a newly invented task. The plugin releases its own state lock before awaiting engine work; engine callbacks that can call back into it must not wait on a lock their caller holds.

Atomic replacement prevents a partly written file from appearing as a complete checkpoint. Mutual exclusion prevents concurrent owners from changing the same state. Durable intent and progress make recovery possible. A check may run again if it finished just before its result was saved. None alone makes an external action happen exactly once; the owner also needs a receipt, an idempotency key or a way to inspect the outcome.

**Left to build.** Generalize saved operation recovery beyond final checks. Specify the accepted-operation record, work binding, progress and notification commit boundary, then test crashes before acceptance, after acceptance, during execution, after saving a result and before delivering the reply. The target's `continuation: string[]` is still an incomplete sketch, not this storage contract. No runtime change has been made here.
---

<a id="d10"></a>

### D10. Must a workspace be a git checkout?

**Status.** Decided by you: no. The engine works with a workspace; Git is optional and its state belongs to a plugin. Your approval is conditional on checking the seams below. The target runner sketch supports this direction, but the complete workflows are not implemented or proved yet.

**The situation.** Most coding runs use Git, but a workflow may process plain files or use another version-control system. The engine needs somewhere to execute work and a way to recover it. Neither requirement gives it a reason to interpret branches, commits or publishing.

**Today.** The runtime `Checkout` requires Git fields, `workspace.open` takes source and branch information, and the sandbox and attempt paths call Git snapshot and restore operations. Changing only the workspace return type would leave those dependencies behind. [Checkout](../src/types.ts#L5), [workspace requests](../src/requests.ts), [sandbox](../src/sandbox.ts), [attempts](../src/run/attempt.ts)

**What the target seams already express.** The runner opens a workspace with capability requirements, executes commands, reads and writes files, replays output and closes the workspace. Its reply is `{ dir, relay }`, with no Git field. The engine remembers the opener so later commands and cleanup reach the same runner. These are target declarations, not proof that the runtime supports work without Git. [runner requests](requests.ts#L70), [requirements](types.ts#L120), [runner lifecycle](README.md#where-commands-run)

```ts
type Workspace = Rpc.Success<typeof runner.open>;

const workspace = await call(runner.open, {
  id, instance, requirements, readonly: false,
});
```

**Three situations.** Preparation and saving below are plugin-owned operations. Their names illustrate each plugin's implementation; they are not new SDK exports or a proposed universal snapshot API. A plugin uses runner requests for remote files and processes, rather than treating `dir` as a path on its own host.

| Situation | Before execution | After execution and on recovery |
| --- | --- | --- |
| Plain JSON files | A folder plugin copies the selected input into the opened workspace. It saves which input was selected. | It saves outputs before the workspace closes. After a crash it can restore the same input and saved progress, or reconnect to the surviving workspace. No repository is created. |
| Git coding task | A Git plugin prepares the selected revision and working branch through the runner. | It captures the working changes and version receipt in its own state, publishes according to its policy, and restores that exact work for checks or recovery. A moving branch name alone is insufficient. |
| Another version-control system | Its plugin prepares a chosen revision through the same command and file requests. | It saves and restores its own revision and working changes. The engine treats that receipt as plugin-owned state and never interprets its format. |

For plain files, the existing target requests can write input, execute a program and read output:

```ts
await call(runner.write, { dir: workspace.dir, path: 'input.json', base64: input });
const output = await call(runner.exec, {
  dir: workspace.dir, session, argv: ['node', 'process.mjs'],
  env: {}, credentials: {}, network: 'none', timeoutMs: 60_000,
});
for await (const chunk of output) consume(chunk);
const result = await call(runner.read, { dir: workspace.dir, path: 'output.json' });
await saveOutput(result);
```

The plugin must also supply `process.mjs` and persist its selected input. Merely writing `output.json` inside a temporary workspace does not preserve it after close.

A Git plugin can use the same execution request with an argument list such as `['git', 'checkout', '--detach', revision]` after preparing the repository. A different plugin can use its own VCS command. Both run where the workspace lives. Cloning, credentials, branch selection, preserving uncommitted changes and publishing remain their policies, not engine branches around `command.run`.

**What is still missing?**

- **Preparation order.** The engine must not start a session until the owning plugin has supplied its input. The current runner requests do not show where that preparation joins the saved workflow. Do not register a second `workspace.open` handler for Git; [D5](#d5) still gives that request one owner. Use an ordinary plugin request in the workflow or a deliberate composition at that boundary. The exact seam remains to specify.
- **Recovery input and outputs.** The plugin needs persistent input identity and any receipt or working changes required to restore the workspace. The engine needs to record the accepted operation and where preparation reached, as in [D9](#d9). The current target has no complete restore or output-retention contract. Plugins retain what their task needs; a folder workflow need not acquire a VCS to do that.
- **Runner ownership after restart.** `{ dir, relay }` alone does not say whether a workspace survives, how to reopen it, or how a changed configuration finds its original owner. Reconnection, command replay and cleanup of orphaned workspaces must be demonstrated with the runner lifecycle. Host paths are not portable workspace identities.

**Decision.** Keep repository and version semantics outside the engine. Preserve its workspace lifecycle, execution and recovery responsibilities. The remaining seam work is a verification condition on this decision, not a reason to silently require Git again.

**Verification before implementation is called complete.** Run the plain-file example without invoking Git, then exercise a Git workspace with uncommitted changes and a plugin with another revision format. Crash after preparation, during execution and before saving outputs. Recover the selected work, route through the original runner and clean up after success, failure and cancellation. The same saved input must be used for any repeated check.
---

<a id="d11"></a>

### D11. What happens when instance configuration changes?

**Status.** Decided by you: restart the engine. Instances are fixed for the lifetime of that process; adding or removing one does not need hot reload.

**Today.** The runtime sends ordered full-list changes, keeps a query and replays the list when a served plugin restarts. The same path is also used to discover external work and drain delayed replies. These are separate concerns. [instance watching](../src/run/watch.ts), [plugin restart](../src/serve.ts), [foreground draining](../bin/foreground.ts)

**Decision.** Plugins initialize from the relevant fixed configuration. Configuration changes take effect after shutdown and restart. A served plugin that crashes initializes again from the same configuration. Keep ordinary shutdown cleanup: stop watchers and polling, cancel active work and await the cleanup that owns its resources.

**Example.** To add `demo`, edit configuration and restart. Existing saved runs and pending plugin work recover normally. There is no live-list reconciliation or ordered add/remove history to replay.

External work can still arrive while the engine runs. Source polling, due times, debounced replies and a foreground command's finite drain remain. The target request currently called `instances.changed({ instance }) -> { due? }` is a discovery tick, not configuration reload; its name still needs to reflect that distinction. This decision removes dynamic configuration machinery, not work discovery or recovery.

**Left to build.** Replace the runtime hot-change path with fixed startup configuration and verify restart, plugin reinitialization and cleanup. No runtime change has been made.

---

<a id="d12"></a>

### D12. Where do benchmark and tuning plugins keep their metadata?

**Status.** Decided by you: Bench and Tune are plugins and own their metadata and storage. The engine does not know those formats.

**Today.** Bench writes `bench.json` beside a run, and Tune writes `variant.json`. Those locations are existing implementation choices, not an engine contract. [benchmark storage](../bench/runs.ts#L94)

**Example.** Bench associates run 31 with variant A and case `empty-login`. Its plugin saves that association and its page reads it. It can use its private files or another store; the engine supplies the generic run ID and lifecycle facts.

**Decision.** Each plugin chooses how and where to keep its own metadata. Do not add benchmark, tuning or other caller-specific fields to the engine's run record. Callable tools remain one way a plugin exposes actions; they are not the name for Bench or Tune themselves.

---

<a id="d13"></a>

### D13. What happens when a model login is rejected?

**Status.** Decided by you: fail clearly and publish the failure through the normal plugin path. No login probing or automatic recovery protocol.

**Today.** A rejected login stops the run and saves a generic reason. The detailed trace and original progress remain in the saved run. Normal status delivery updates the issue and pull-request labels and sticky header. The sticky header does not include the stopped reason. A failure comment is not guaranteed: today's automatic question comment is for a waiting run. [login failure](../src/run/steps.ts), [saved status delivery](../src/run/settle.ts#L54), [tracker publication](../src/status.ts)

**Example.** Run 31 stops during build because the provider rejects its login. The engine saves a concise, safe reason. The GitHub plugin posts one explanatory comment and updates the issue and pull request's persistent status with the failure and next action. The operator fixes the login and uses the ordinary start or restart commands when ready.

**Decision.** The harness supplies the failure; the engine records it and sends its ordinary status or result notification. GitHub owns comment formatting, sticky issue and pull-request updates, and delivery receipts. Preserve enough detail for a person to act without dumping raw credentials or provider output. A failed post is retried through the plugin's normal delivery mechanism.

The target already has `session.finish`'s rejected reason, stopped state with `why`, and `status.changed`; use those seams. Ensure the concise reason reaches both the comment and persistent status. Polishing the sticky presentation is deferred. This ruling adds no credential timer, health check or special resume state. No runtime change has been made.
---

<a id="d14-does-a-session-upload-need-a-permanent-copy"></a>

<a id="d14"></a>

### D14. Where do uploaded files live after delivery?

**Status.** Decided by you: the runner owns its workspace files, receiving plugins choose their own retention, and the engine releases temporary transfer data after delivery. Existing archived uploads stay under [D55](#d55).

**Today.** An agent uploads image bytes to the tool server. It keeps a one-use session reference and also writes a permanent copy under the engine data directory's `files/<hash>`. Reading the reference consumes the session copy; closing the session clears unused references. The trace records transfer metadata. This duplicates bytes beyond their delivery lifetime. [session uploads](../src/tools.ts#L73), [engine copy](../src/store.ts#L247)

**Where the data belongs.**

| Data | Owner and lifetime |
| --- | --- |
| Original screenshot or other workspace file | The runner owns its disk and recycling policy. A plugin can request cleanup under its normal lifecycle; the engine does not prescribe retention until merge or close. |
| Bytes temporarily passing through the engine | Only for routing to the receiver. Release them when receipt succeeds, or when the bounded transfer is abandoned. No new permanent engine copy. |
| A copy received by GitHub or another plugin | That plugin chooses where to put it, whether to retain it and how to retry its own later publication. |
| Run trace and check records | Durable engine data, separate from runner files. Transfer metadata in a trace does not promise that the original file bytes remain available. |

**Example.** A screenshot lives in the runner as `empty-login.png`. The GitHub plugin needs its bytes for a comment. The engine routes them if needed; once the plugin has received them, the engine releases its transfer copy. The runner's original and any plugin copy follow their respective owners' policies.

```ts
const screenshotBytes = await readScreenshotFromWorkspace(workspace, 'empty-login.png');
try {
  await deliverScreenshotToPlugin({ receiver: 'github', screenshotBytes });
} finally {
  releaseTemporaryTransfer(screenshotBytes);
}
```

These descriptive functions illustrate the flow, not accepted SDK exports. Delivery means the receiving plugin has the bytes, not merely that a read started. The delivery operation includes any bounded retries; if it fails, do not mark it received. Report failure and clean up. Releasing the transfer buffer does not delete the runner's source file. Any publication after receipt belongs to the receiver.

**Seam still to specify.** Today an in-process tool gets a `readFile` host callback. The target `RequestContext` does not expose an equivalent byte-transfer request for served plugins. Runner `file.read` and `file.write` handle workspace files; they do not by themselves route an upload to another plugin. Demonstrate that transfer across the process boundary, including failed delivery and cleanup, before removing permanent copies for new transfers. No runtime change or existing-file deletion has been made.
---

<a id="d18-which-workflow-version-drives-a-saved-run"></a>

<a id="d18"></a>

### D18. A workflow changes while a run waits. Which version does the run follow?

**Status.** Decided by you: a run keeps the definition it started with, including after an engine restart. Workflow edits require a full process restart; no workflow hot reload.

**Today.** The runtime saves workflow files as a Git tree when work first opens its workspace, but never reads that saved tree to drive the run. The loop reloads the current graph on later passes. [saved graph](../src/run/steps.ts#L106), [current loading](../bin/run.ts)

**Example.** Run 31 waits for review. Its saved workflow sends requested changes back to `build`. The operator edits that route to `draft` and restarts the engine. Run 31 still returns to `build`; new runs use `draft`. A deliberate manual restart can adopt the new definition, but ordinary recovery never does so silently.

**Decision.** Load the configured graph once per process. When accepting a new run, save its workflow definition and a content hash, then reference that saved version throughout the run. Keep the saved content in engine data while runs need it, or use an immutable source that can retrieve exactly that content. Git can supply it, but is optional under [D10](#d10). A hash identifies the content; it cannot recover files that were edited or deleted.

The snapshot must include workflow-owned inputs needed to interpret it, such as routes, checks and referenced agent instructions. Otherwise old steps could silently run new prompts. The exact boundary for referenced scripts still needs to be specified. This is not a snapshot of installed plugin binaries or the whole execution environment. Credentials and current admission rules still apply; saving a definition never preserves permission to bypass them.

**Left to build.** Read and use the saved definition, record its hash with the run and stop automatic graph reload. The current target run schema does not yet carry that pin. Keep storage simple; no new cache registry is required. Manual version selection is not yet represented by the restart request. Missing old snapshots need an explicit migration or failure, not a silent fallback to the current graph. Verify old routes and instructions after edits and process restart, even if the original files are gone. No runtime change has been made.
---

<a id="pick-d20"></a>

<a id="d20"></a>

### D20. Can a new session start when spending is exactly at the limit?

**Status.** Decided by you: consider the maximum reached at equality, especially before a new session.

**The situation.** The limits plugin stops new agent sessions once a run has spent its budget. Its check has to say what happens when spending is exactly at the limit.

**Today.** The check only stops values above the limit, so a run at exactly $20 of $20 starts one more session. [src/result.ts:120-123](../src/result.ts#L120)

```ts
if (typeof value === 'number' && type.maximum !== undefined && value > type.maximum)
  return `${at} must be at most ${type.maximum}${describe(type)}`;
```

**Example.** Run 31 has spent exactly $20 with a $20 limit. Today it starts another session, which can cost a few more dollars before the next spend report arrives.

**Decision.** Reaching the limit is enough to wait: usage at or above the maximum blocks a new session. Keep the comparison simple; this adds no exact live-billing guarantee.

**Why.** It is the same amount of code either way. "At most $20" should not mean "a bit more than $20".

---

<a id="d21"></a>

### D21. How do plugins enforce daily and weekly budgets across runs?

**Status.** Decided by you: plugins aggregate usage across runs and react to it. Limits are not restricted to one run or one step. The observation seam below still needs implementing; the admission and interrupt mechanism remains the [D8 vote](#d8).

**Today.** Saved usage measures and live watches operate per run. The target offers `run.list`, `run.history` and admission usage, but no replayable live usage observation across runs. `result.changed` reports workflow check results, not spending. [usage measures](../src/result.ts#L58), [run totals](../src/run/totals.ts), [target requests](requests.ts#L15)

**Example.** A budget plugin for `demo` permits $100 per day and $500 per week across all its runs. Once today's measured spending reaches $100, every new session in that instance waits, including sessions in existing runs. The plugin also reacts to usage from active sessions and interrupts them through the chosen D8 mechanism. Tomorrow's daily window can clear while the weekly budget still blocks.

The existing plugin settings declaration can register this at `instance`, the configured graph level, without adding a field to every workflow step:

```ts
settings: {
  at: ['instance'],
  schema: Schema.Struct({
    dailyUsd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    weeklyUsd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
}
```

**Small primitive composition.** The plugin reads saved usage, maintains its own totals and observation cursor, checks admission, and reacts to new measurements. The missing shared seam is a way to observe timestamped usage with stable run, session and sample identity, then read or replay anything missed. Existing trace/history storage can supply the saved side; this does not require another event store or a generic rule language in the engine.

```ts
async function observeUsage(sample) {
  await updateBudgetState(state => {
    const sessionKey = JSON.stringify([sample.instance, sample.run, sample.session]);
    const previous = state.sessions[sessionKey];
    if (previous && sample.sequence <= previous.sequence) return state;
    const additionalUsd = sample.totalUsd - (previous?.totalUsd ?? 0);
    return saveUsageAndCursor(state, { ...sample, sessionKey, usd: additionalUsd });
  });
  await recheckActiveRuns(sample.instance);
}
async function beforeSession({ run }) {
  const totals = await readWindowTotals(run.instance);
  if (totals.dailyUsd >= settings.dailyUsd) return 'Daily budget reached';
  if (totals.weeklyUsd >= settings.weeklyUsd) return 'Weekly budget reached';
}
```

These are illustrative plugin functions and a proposed cumulative sample shape, not accepted SDK exports. The sample total is monotonic within its session; the plugin counts only its increase. Saving that increase and cursor together prevents counting it twice after a restart. Serialize updates within the plugin's budget scope. Rebuild or replay missed usage before admitting work after recovery. The same saved samples can produce daily, weekly or other windows without another engine total.

**Window semantics.** Count timestamped usage increments, not lifetime run totals filtered by the run's start date: one run can span several days. Attribute the illustrated increase to its measurement timestamp; that is an approximation if a sample spans midnight. The plugin must state its timezone, window boundaries and handling of unavailable prices. Window changes or a raised budget trigger another check; a different still-exhausted window continues to block.

**Boundary.** The engine supplies generic observation, saved results, lifecycle and the D8 admission/interrupt actions. The plugin chooses scope, aggregation, periods, thresholds and messages. Concurrent sessions and delayed usage reports can overshoot; this design does not reserve spend or promise an exact billing ceiling.

**Left to build.** Specify the smallest usage read/observation contract with stable identity and replay position, then prove two concurrent runs, a repeated sample, a missed update, a day boundary and restart. Keep the aggregate in plugin state, not the engine's run schema. No runtime change has been made.
---

<a id="d25"></a>

### D25. Who starts and stops plugins?

**Status.** Decided by you: the core manages plugin lifecycle from configuration. Its engine runs in the same process by default; no additional manager or daemon is required.

**Today.** The CLI loads configuration and plugin modules, starts configured child processes or containers, connects their requests and stops them on shutdown. In-process plugins run alongside the engine. [plugin startup](../src/plugin.ts), [hosting](../src/serve.ts)

**Example.** `agi loop` starts the configured plugins and engine. A plugin configured for a shared container runs there; a local plugin stays in the main process. The operator does not start those plugin processes by hand.

**Decision.** Keep that managed startup and shutdown. Load configuration, prepare the host and engine request registry, then initialize the configured plugins. The hosting role can be split internally if that simplifies implementation, but this ruling requires neither another process nor a new public component name. Startup failure and shutdown still release resources already opened.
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
| [instances.read](names.md#name-instances-read) | Lists the instances the engine serves. | Remove. | Plugins initialize from fixed configuration; changes require restart ([D11](#d11)). |
| [instances.changed](names.md#name-instances-changed) | The target sketch uses this tag for a discovery tick with a due time. | Rename still needed. | Live configuration changes are removed in [D11](#d11); work discovery remains. |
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

**The situation.** [D14](#d14) releases future engine transfer copies after delivery. Files already saved under `files/<hash>` still exist.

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
- **D19.** After an engine error, a run first asks a person what to do. On the next error it parks and waits. The operator resumes it with `agi resume`. Whether a label can also resume it is the tracker's choice. [src/run/steps.ts:182](../src/run/steps.ts#L182)
- **D22.** When the engine was down for three hourly slots, the schedule plugin decides whether to start one catch-up run or three. Today it starts one. [src/plugins/schedule.ts:40](../src/plugins/schedule.ts#L40)
- **D23.** When an untrusted person opens issue 7, the GitHub plugin hides its text from the agent. Which maintainer action shows it is the GitHub plugin's choice. [src/plugins/github.ts:639](../src/plugins/github.ts#L639)
- **D24.** When comment 42 is edited from "Use v1" to "Use v2", the tracker decides whether the edit steers work. Today each version gets its own delivery. [src/plugins/starts.ts:25](../src/plugins/starts.ts#L25)

**Studio layout.** D28 (routes and where pages sit) and D29 (names, formatting and rows) belong to the Studio work in D52.

**Work process, not product.** D26 (a live test repository and the loop gate), D27 (talking with contributors), D30 (builder holds and check-in times), and D31 to D35 (Kit follow-ups, Kit contracts, Kit issue closing, Kit decision log cleanup, and the slide release issue) are about how we work, or about the Stacks Kit project.
