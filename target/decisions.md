# Engine decisions

This page lists the design choices for the target engine, one per section. Each section explains the situation in plain words, says what the code does today, and then gives the decision or the choice you still need to make.

Every section starts with a status:

- **Decided by you.** You picked it. The section says what is already built and what is left to build.
- **Decided, simpler option.** It does not change what the product is or does, so I picked the simpler option. Say so if you disagree.
- **Your call.** It changes how the product behaves. The section ends with one question.

"Today" always means the code on the current stack tip. Everything else describes the target.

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

**What changes.** The comparison also runs after setup, and a start without a key is refused.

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

<a id="d3-where-does-a-reply-destination-survive-a-restart"></a>

<a id="d3"></a>

### D3. Who remembers where to post a reply?

**Status.** Decided by you: the tracker keeps the threads, and the agent can reply in a thread itself.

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

**Example.** Pull request 12 has two new line comments: "Please add a test for the empty case" on line 8 (thread 41) and "Typo in the name" on line 20 (thread 44). The last review step of the repair workflow fixes both. The agent replies in thread 41 with "Added the test in `tests/empty.test.ts`", but makes no call for thread 44. When the step ends, the GitHub plugin sees one draft for 41 and none for 44. It posts the agent's reply in 41, and posts its own short fixed reply in 44, such as "Addressed in commit `abc1234`", or nothing, depending on its settings. After a restart it still knows threads 41 and 44 from its own files.

**Decision.**

- The tracker keeps the threads in its own files. The engine stores nothing about them.
- The tracker passes the thread IDs to the agent, so the agent can reply in each thread through a tool call. In a classic workflow, that is the last review step.
- When the step ends, the tracker checks which threads got a reply and decides what to do with the rest: post a fixed reply without a model (for example a short summary with the commit), or post nothing.
- When more comments arrive while the agent works, the tracker picks per its settings: queue them for the next step, pass them into the running session, or cancel the session and start over with all of them. That is the same plugin choice as D2.

**Why.** Only the tracker knows what a thread is (a line comment on GitHub, a reply file in the folder tracker). It already sees every draft, so it knows which threads were answered without asking the engine.

**Left to build.** The fallback reply for unanswered threads, as a GitHub plugin setting. The queue, steer and cancel choice depends on the message request from D2.

**Open detail.** You suggested the plugin could read the run's traces from the end to see which threads were answered. Today it does not need to: the drafts reach the tracker directly when the step ends. Reading traces would matter only for a reply the agent posts directly instead of as a draft, which no runner does today.

<a id="d4"></a>

### D4. Where does a plugin run?

**Status.** Decided, simpler option.

**The situation.** A plugin is written once, with [definePlugin](names.md#name-defineplugin). It can run inside the engine's own process, or in a separate process or container that talks to the engine through requests. A container is useful when a plugin needs other tools or should not see the engine's files.

**Today.** Both work, from the same plugin code. In the settings, a plugin with no `container` or `group` key loads inside the engine. A plugin with one of those keys runs in its own process or container, and several plugins can share one with the same `group`. [src/plugin.ts:140-165](../src/plugin.ts#L140)

```yaml
plugins:
  limits: {}                    # inside the engine
  ./plugins/notes.ts:           # its own container, can read only /srv/notes
    container: { network_mode: bridge, environment: [NOTES_TOKEN], volumes: ['/srv/notes:/srv/notes:ro'] }
  ./plugins/links.ts:           # links and feeds share one process
    group: web
  ./plugins/feeds.ts:
    group: web
```

**Example.** The `limits` plugin only reads usage numbers, so it runs inside the engine at no cost. A notes plugin needs a token and one folder on the server, so the operator puts it in a container that sees only that folder and that token.

**Decision.** Keep both. The same plugin code runs in either place, and the settings choose where.

**Why.** It is already built, and the choice belongs to whoever runs the engine, not to the plugin author. Allowing only separate processes would make every small plugin pay for a process boundary.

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
- Each source plugin reads its own instance files and reports when it is ready.
- "The tracker" stops being a special plugin. Every write goes to the plugin that owns the run's work item.
- A write is refused when the run belongs to a different plugin.

**Built.** The duplicate check and the refused writes.

**Left to build.** An example plugin that combines two sources, the per-plugin instance files and readiness report (the plan task defines exactly what readiness means), and making "the tracker" an ordinary plugin.

<a id="c1-should-local-admission-policies-form-a-chain"></a>

**Admission policies (C1).** Decided by the simpler-option rule. One handler combines wait reasons and takes the tightest ceiling. Each policy can run without a cross-process chain.

<a id="d6"></a>

### D6. Do plugin commands and pages keep everything they can do today?

**Status.** Decided: yes, nothing is lost.

**The situation.** A plugin can add a CLI command (such as `agi review 12 changes`) and a Studio page (such as a table of runs). Today both get a `host` object from the engine with helper methods. In the target, that object goes away and commands and pages become ordinary requests to the engine, like every other plugin call. The question is whether anything a command or page can do today gets lost on the way.

**Today.** A command receives `CliHost` with helpers such as `sync`, `prepare`, `drive` and `fail`. [src/define.ts:35-43](../src/define.ts#L35) The folder tracker's review command uses them to do different work for different input: asking for changes prepares a new round of work first, while approving only syncs. [examples/plugins/trackers/folder-cli.ts:139-144](../examples/plugins/trackers/folder-cli.ts#L139)

```ts
if (!verdict) host.fail('review takes approve or changes');
const n = readNumber('review', args, host);
const subject = await send(host, findPullSubject(host.instance.data, n));
if (verdict === 'changes_requested') await host.prepare('Nothing was posted.');
else await host.sync();
```

**Example.** An operator works with the folder tracker. They run `agi review 12 changes "add a test"`. The command checks the input, prepares a new round of work for pull request 12, and records the review. If the operator presses Ctrl-C halfway, the prepared work is cleaned up. `agi review 12 approve` skips the preparation.

**Decision.** Every ability stays: checking input, doing work only for the inputs that need it, cleaning up when cancelled, rich page tables with buttons, and results per item for commands that act on several items. Each one becomes an engine request the command or page calls, instead of a method on `host`.

**Why.** Dropping an ability would be a cut in scope, not a design choice.

**Left to build.** Today a command returns nothing structured (`Promise<void>`), so results per item are not possible yet. Cancelling a command has no test yet.

<a id="d7"></a>

### D7. How do we know the new plugin interface covers everything?

**Status.** Decided: a plugin counts as working only when it works both inside the engine and in its own process.

**The situation.** A plugin can run inside the engine or in a separate process or container (see D4). The new request-based interface has to carry everything a plugin does in both places. A type check alone only proves the shapes match, not that the behaviour is the same.

**Today.** One private shortcut is still left. The sandbox asks for a workspace through a request, but then opens the runner directly instead of through requests. [src/sandbox.ts:62-65](../src/sandbox.ts#L62)

```ts
const { lines: _, tools, replay, ...found } = yield* o.runner.open(work, graph);
yield* Effect.addFinalizer(() => Effect.sync(() => opened.delete(work.dir)));
opened.set(work.dir, { ...(tools && { tools }), ...(replay && { replay }) });
```

**Example.** The run-count example plugin counts the runs of the `demo` instance. Its test runs it once inside the engine and once in its own process, and checks that both give the same count. A runner test cancels a command halfway and checks that the workspace folder is released both ways.

**Decision.** Each example plugin gets a test that runs it both ways and compares the results, including cleanup after a cancel. The sandbox shortcut above goes through requests like everything else.

**Why.** This is the only way to show the interface is complete. Without it, a feature can quietly work in one place and fail in the other.

<a id="d8"></a>

### D8. How does a plugin pause a run and let it go again?

**Status.** Decided, and built.

**The situation.** Some plugins need to hold a run back. The limits plugin, for example, stops a run from starting another agent session once it has spent its budget. The operator needs to see why the run waits, and the run should continue by itself once the reason is gone.

**Today.** Before each session, the engine asks plugins whether the run may go on. A plugin answers with a reason to wait, such as "spent $23 of $20". The engine saves that reason and shows the run as waiting. It asks again later, and when no plugin objects any more, it continues the same step. The wait does not use up one of the step's tries, and the feedback from earlier tries is kept. If a plugin fails to answer, that also becomes a reason to wait, naming the plugin. [src/run/settle.ts:79-84](../src/run/settle.ts#L79)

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

<a id="d18-which-workflow-version-drives-a-saved-run"></a>

<a id="d18"></a>

### D18. A workflow changes while a run waits. Which version does the run follow?

**Status.** Decided by you: a run follows the workflow it started with.

**The situation.** Runs can wait for days for a review. Meanwhile, someone edits the workflow, for example to change where a requested change sends the run.

**Today.** When a run first starts work, it saves a copy of the workflow files. [src/run/steps.ts:106-119](../src/run/steps.ts#L106) But when the engine picks the run's next step, it uses the workflow as it is loaded now, not that copy. [src/folder.ts:413](../src/folder.ts#L413)

```ts
export const makeRunGraph = (graph: Graph, run: Pick<Run, 'minutes'>): Graph =>
  run.minutes === undefined ? graph : { ...graph, limits: { ...graph.limits, minutes: run.minutes } };
```

**Example.** Run 31 waits for review on pull request 12. Its workflow says `changes_requested: back` to the `build` step. The author changes the workflow so that changes go back to a new `draft` step. Then the reviewer writes "Please fix the empty case". Today run 31 goes to `draft`, a step that did not exist when it started. With the decision, it goes back to `build`, and only runs started after the edit use `draft`.

**Decision.** A run follows the copy of the workflow it saved when it started. To move a run to the new version, the operator restarts it.

**Left to build.** Use the saved copy when picking the next step, and decide what runs that started before copies existed should follow.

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

**Example.** The operator puts the notify and heartbeat plugins in a shared group `web` with a container setting. `agi loop` starts that one container, and Ctrl-C stops it again.

**Decision.** The engine starts and stops plugin processes from the settings. An operator does not run them by hand.

**Why.** It already works. Running them by hand would add a second way to start plugins and leave the operator in charge of shutdown.

**Left to build.** A test that stops the engine while a plugin container hangs, to show the container is still removed.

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

<a id="d40"></a>

### D40. Who makes sure a command really runs without network or read-only?

**Status.** Decided: the runner enforces what the command asks for, or refuses it.

**The situation.** A step can ask for limits: no network, a read-only workspace, memory and time limits. Those only mean something if the runner (Docker, the box runner, Modal) actually applies them.

**Today.** Each command request carries these limits. [src/requests.ts:305-310](../src/requests.ts#L305) Nothing checks that every runner applies them all.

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

<a id="d42-what-is-the-destination-of-a-subjectless-reply"></a>

<a id="d42"></a>

### D42. Where does a run's answer go when there is no issue to post it on?

**Status.** Decided, simpler option: the answer stays in the run's history, and nothing is posted.

**The situation.** Most runs belong to an issue, so their answer is posted there. Some runs have no issue: a nightly run started by a timer, for example. Its answer has nowhere to be posted.

**Today.** A saved run may lack an issue, but `run.start` still requires an issue number, so runs without an issue do not happen yet. [src/record.ts:122](../src/record.ts#L122), [src/requests.ts:242](../src/requests.ts#L242)

```ts
export const RunRecord = Schema.Struct({ ...RunFields, subject: Schema.optionalKey(Subject) });
export const isOnSubject = <R extends Pick<RunRecord, 'subject'>>(run: R): run is R & Pick<Run, 'subject'> =>
  run.subject !== undefined;
```

**Example.** A schedule plugin starts a nightly test run, `nightly-07`. It ends with "Tests passed". There is no issue, so nothing is posted. The text is the run's result: Studio shows it, `agi show nightly-07` prints it, and the schedule plugin can read it from the run's history.

**Decision.** A run without an issue keeps its answer as its result. That is normal, not an error. Posting is a tracker's job, and with no issue no tracker is involved.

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

## Engine and plugin split

These five proposed changes come from the domain audit. The proposed shapes are design sketches (inferred). The target start request currently omits a subject entirely. Choosing whether an opaque subject crosses the engine boundary is part of moves one and four.

### 1. Work items and activity

**Today.** The engine defines [Issue](names.md#name-type-issue), [Comment](names.md#name-type-comment) and [Event](names.md#name-type-event), including review kinds, labels and trust. [src/event.ts:21](../src/event.ts#L21)

**Target (inferred).** The tracker can interpret those private facts and send only a work identity and an event it understands. A ready label on issue 7 then becomes a keyed start. [src/event.ts:21](../src/event.ts#L21) and [src/event.ts:60](../src/event.ts#L60).

```ts
type Before = Pick<Event, 'issue' | 'kind' | 'comment' | 'review' | 'label'>
type After = { subject: Subject; key: string; kind: string; data: unknown }
```

### 2. Discovery and recovery

**Today.** The engine scans open issues and active runs. The current signature takes the loaded graph, an optional function for starting concurrent work, and numbered gates that serialize work per issue. [src/run/scan.ts:49](../src/run/scan.ts#L49)

**Target.** The source can discover new work and send [run.start](names.md#name-run-start) or [run.tell](names.md#name-run-tell). The engine can drive stored run IDs directly, including pending starts, cleanup and final checks. D11 covers the deadline currently consumed by the foreground command. [src/run/scan.ts:49](../src/run/scan.ts#L49) and [bin/foreground.ts:28](../bin/foreground.ts#L28).

```ts
type Before = Parameters<typeof scanIssuesAndRunningRuns>
type IssueGateKey = number
type Discover = (instance: string) => Promise<{ due?: number }>
type DriveSaved = (run: Pick<RunView, 'instance' | 'id'>) => Promise<void>
```

### 3. Pull updates and conversations

**Today.** Catch-up reads branch history, tries to merge or rebase, counts failed writes and may start a resolver. [src/run/pull/follow.ts:147](../src/run/pull/follow.ts#L147)

**Target.** Pull and comment handling in synchronization and side conversations move to the tracker or git owner. After updating the branch, that owner sends [run.check](names.md#name-run-check) and the engine records the ordinary check result. [src/run/pull/follow.ts:147](../src/run/pull/follow.ts#L147), [src/run/sync.ts:392](../src/run/sync.ts#L392) and [src/run/aside.ts:122](../src/run/aside.ts#L122).

```ts
type Before = (workflow: Workflow, run: Run, graph: Graph, pull: NonNullable<Issue['pull']>) => unknown
type After = { instance: string; id: string; key: string; checks: [string, ...string[]] }
```

### 4. Identity for locks, writes and commands

**Today.** The start lock uses an issue number. The same issue number identifies the start gate, contributes to the key for an external write and appears in the CLI flag. [src/run/start.ts:111](../src/run/start.ts#L111)

**Option A in D54 (inferred).** In the audit proposal the complete [Subject](names.md#name-type-subject) includes the provider, so two sources can both own item 7. A CLI lookup would take `--subject` in place of `--issue`. Run commands in the target already address an instance and run ID. [src/run/start.ts:111](../src/run/start.ts#L111), [src/run/scan.ts:15](../src/run/scan.ts#L15), [src/run/settle.ts:104](../src/run/settle.ts#L104) and [bin/run.ts:395](../bin/run.ts#L395).

```ts
type Before = (issue: number) => string
type After = (instance: string, subject: { plugin: string; id: string }) => string
```

### 5. Forge-specific setup, links and imports

**Today.** The engine formats an issue URL and the CLI checks the tracker name. [src/status.ts:27](../src/status.ts#L27)

**Target.** GitHub App setup, URL parsing in Studio and forge-specific imports also belong with the integration. A tracker can supply display text and a link for its own work item. [src/status.ts:27](../src/status.ts#L27), [bin/run.ts:544](../bin/run.ts#L544), [bin/setup-app.ts:58](../bin/setup-app.ts#L58), [studio/src/runs/locate.ts:7](../studio/src/runs/locate.ts#L7) and [src/sandbox.ts:7](../src/sandbox.ts#L7).

```ts
type Before = (github: string, issue: number) => string
type After = (subject: Subject) => Promise<{ title: string; url?: string }>
```

<!-- code: src/event.ts src/run/scan.ts src/run/pull/follow.ts src/run/start.ts src/status.ts -->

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

## Word options

The table gives the current spelling, its meaning and the proposed alternative (inferred).

| Word or request name | Meaning | Possible confusion | Recommendation and options |
| --- | --- | --- | --- |
| Instance | One configured project supplies workflows and holds their runs. | Also used for a process or an object. | Use `project instance` when describing deployment. Keep `instance` in requests. |
| Workflow | A named definition lists steps and how to move between them. | A reader may mistake the definition for a live run. | Keep `workflow`. Use `workflow definition` beside saved run data. |
| Run | One execution of one workflow. | Also a verb for executing a command. | Keep `run`. Say `workflow run` beside commands. |
| Step | A named part of the workflow. | A visit to the step may sound like another definition. | Use `workflow step` at the boundary and `step` inside a workflow. |
| Attempt | One try at the current step. | Could mean a request retry or a whole run. | Prefer `StepAttempt` to `stepTry`. |
| Session | The harness can open or resume an agent conversation. | Studio login and a command stream also use session IDs. | Prefer `HarnessSession` to `agentSession` for the agent conversation. Review the interrupt separately in U17. |
| Plugin | A named extension registers calls or hooks. | The word alone leaves its job open. | Keep `plugin`. Name the job when relevant. |
| Source | A plugin chooses when to send work to the engine. | Could mean a repository or an event's origin. | Use `starting plugin` when discussing who called `run.start`. |
| Runner | A plugin opens workspaces and executes commands there. | Sounds like the engine driving the workflow. | Use `sandbox runner`. U21 uses ordinary plugin requests. |
| Subject | The plugin name and its local item ID identify where a run belongs. | The word hides ownership. A reply can also need a thread within that item. | First test whether the engine needs the pair (U23). If kept, prefer `workItem`. Other options are `item`, `owner`, `origin`, `replyTo` and `subject`. Today `origin` and `replyTo` already carry other data. |
| Key | A caller keeps one ID for the first call and all its retries. | A fresh request ID on each try would repeat the action. Settings and secrets also use “key”. | Prefer `retryId`. Alternatives are `dedupeId`, `requestId`, `idempotencyKey` and `key`. |
| [status.changed](names.md#name-status-changed) (`notices.changed`) | The engine sends plugins the run and its current step. | Status could mean an issue label. A step can change while the run stays running. | Prefer `run.statusChanged`. Other options are `run.changed` and `on.runChanged`. |
| [run.start](names.md#name-run-start) (`engine.startRun`) | Starts a workflow once for a delivery key and returns the saved run. | Could mean launch a process. The run is a workflow. | Keep `run.start`. |
| [run.tell](names.md#name-run-tell) (`engine.tellRun`) | The engine accepts text for a human wait or queues input for an ended run. | Could mean send text straight to the harness. | Prefer `run.answer`. Alternatives are `run.input` and `run.tell` (D46). |
| [run.move](names.md#name-run-move) (`engine.moveRun`) | Asks the engine to pass a step or send the run back. | Sounds like moving a run to another project. | Prefer `run.moveStep`. |
| [run.stop](names.md#name-run-stop) (`engine.stopRun`) | Ends the workflow and records why. | Could mean pause. This ends the run. | Keep `run.stop`. |
| [session.end](names.md#name-session-end) (`engine.endSession`) | Interrupts the current execution attempt. | Sounds like closing a harness conversation. | Prefer `run.interruptAttempt`. |
| [run.resume](names.md#name-run-resume) (`engine.resumeRun`) | Asks the engine to continue a parked run. | A parked run and a parked harness session can both resume. | Keep `run.resume`. |
| [run.restart](names.md#name-run-restart) (`engine.restartRun`) | Restarts a run, optionally at a named step. | A restart can begin at a chosen step. | Keep `run.restart`. |
| [run.archive](names.md#name-run-archive) (`engine.archiveRun`) | Sets whether a run is archived. | The same call can also restore listing visibility. | Prefer `run.setArchived`. |
| [run.unarchive](names.md#name-run-unarchive) (`engine.unarchiveRun`) | Restores a run to the active listing through a separate command today. | A second action hides the shared archived flag. | Remove the public request. |
| [run.check](names.md#name-run-check) (`engine.checkRun`) | Queues named workflow checks without another agent attempt. | Could mean read the run's health. | Prefer `run.queueChecks`. |
| [run.read](names.md#name-run-read) (`engine.readRun`) | Returns the public record of a single run. | A reader might expect the full trace. | Keep `run.read`. |
| [run.list](names.md#name-run-list) (`engine.listRuns`) | Lists the public records in one instance. | The scope of the listing is unclear. | Prefer `instance.listRuns`. |
| [run.history](names.md#name-run-history) (`engine.readHistory`) | Reads saved check entries and trace events together. | A noun leaves the action unclear. | Prefer `run.readHistory`. |
| [trace.write](names.md#name-trace-write) (`engine.writeTrace`) | Appends keyed evidence to a run's history. | Write could mean replace the trace. | Prefer `run.appendTrace`. |
| [runs.restore](names.md#name-runs-restore) (`engine.restoreRuns`) | Offers saved checkpoints for restoring an instance. | A plugin supplying checkpoints looks like the owner of recovery. | Remove the public request. |
| [call.list](names.md#name-call-list) | Lists commands recorded for a run. | Calls could mean plugin RPCs or queued engine verbs. | Remove the public request. |
| [instances.read](names.md#name-instances-read) (`engine.readInstances`) | Lists the projects currently served by the engine, including idle ones. | Read could mean load project settings. | Remove the public request. |
| [instances.changed](names.md#name-instances-changed) (`notices.sync`) | Tells the discovery plugin to look for work in one configured project. | Sounds like a settings notification. | Prefer `instance.discoverWork`. |
| [result.changed](names.md#name-result-changed) (`notices.result`) | Delivers one saved workflow check entry to the result observer. | Result could mean the whole workflow's outcome. | Prefer `run.checkResultSaved`. |
| [session.checked](names.md#name-session-checked) (`notices.checked`) | Asks the admission plugin whether work may proceed and which usage ceilings apply. | Sounds like a completed check. The reply can block the session. | Prefer `session.checkAdmission`. |
| [drafts.freeze](names.md#name-drafts-freeze) | Collects and validates proposed writes before settlement. | Freeze hides who settles the proposed writes. | Keep draft settlement inside the owner. |
| [workspace.open](names.md#name-workspace-open) (`runner.open`) | Acquires a working directory for one run. | Open could mean opening an editor. | Prefer `sandbox.openWorkspace`. |
| [workspace.close](names.md#name-workspace-close) (`runner.close`) | Releases a directory through its original runner. | Close leaves the workspace owner unclear. | Prefer `sandbox.closeWorkspace`. |
| [command.run (sandbox: execute one process)](names.md#name-command-run) (`runner.exec`) | The engine asks the sandbox runner to execute one process. | Command also means a CLI verb, a workflow script, a plugin verb or a saved engine instruction. | Prefer `sandbox.runProcess`. Alternatives are `sandbox.exec` and `runner.execute`. |
| [command.replay](names.md#name-command-replay) (`runner.replay`) | Reads command output after a saved offset. | Replay sounds like executing the process again. | Prefer `sandbox.readProcessOutput`. |
| [file.read](names.md#name-file-read) (`runner.read`) | Returns workspace file bytes encoded as base64 text. | The path could belong to the plugin or the host. | Prefer `workspace.readFile`. |
| [file.write](names.md#name-file-write) (`runner.write`) | Writes base64-encoded bytes to a workspace path. | The path could belong to the plugin or the host. | Prefer `workspace.writeFile`. |
| [credential.read](names.md#name-credential-read) (`readCredential`) | Resolves a credential reference to a redacted secret. | Read could mean list names or inspect metadata. | Prefer `credential.resolveReference`. |
| [tool.call](names.md#name-tool-call) | Bridges a session tool invocation to its implementation. | The tool name in the payload selects its provider. | Keep `tool.call`. |
| [session.prepare](names.md#name-session-prepare) (`harness.prepare`) | Builds the command, environment and credential references for an agent session. | Could mean provisioning a workspace. | Prefer `harness.prepareSession`. |
| [session.finish](names.md#name-session-finish) (`harness.finish`) | Interprets a process exit and output as a result, a question or a rejection. | Finish sounds like killing an active process. | Prefer `harness.readSessionOutcome`. |
| [login.check](names.md#name-login-check) (`checkLogin`) | Decides whether to admit a Studio visitor, display login or refuse access. | Could refer to an agent or tracker login. | Prefer `studio.checkLogin`. |
| [OWNER.page.read](names.md#name-type-owner-page-read) (`readPage`) | Reads one plugin's page for the selected instance, with its registered name in place of OWNER. | The owner prefix identifies which plugin supplies the page. | Keep `OWNER.page.read`. |
| [counts.page.read](names.md#name-counts-page-read) | Studio reads the counts page for one instance. | The counts prefix identifies the example page owner. | Keep `counts.page.read`. |
| [OWNER.cli.run](names.md#name-type-owner-cli-run) (`runCli`) | Invokes a command supplied by the named plugin. | The owner and CLI prefixes identify a plugin verb. | Keep `OWNER.cli.run`. |
| [counts.cli.run](names.md#name-counts-cli-run) | The CLI asks the counts plugin to run its verb. | The CLI prefix distinguishes the example verb from a sandbox process. | Keep `counts.cli.run`. |
| [counts.read](names.md#name-counts-read) | Counts the runs in one instance for the example tool, command and page. | The name omits what gets counted. | Prefer `counts.countRuns`. |
| [git.readHead](names.md#name-git-readhead) | The git plugin resolves a reference to its commit. | Head means a Git reference here. | Keep `git.readHead`. |
| [github.setField](names.md#name-github-setfield) | Sets or clears a field on a project board. | Field could mean part of an issue or a project card. | Prefer `github.setProjectField`. |
| [checkout.base](names.md#name-checkout-base) | Chooses a base and branch for a workflow checkout. | A noun hides the choice of branch and base. | Prefer `checkout.chooseBase`. |
| [checkout.token](names.md#name-checkout-token) | Provides credentials needed to access a checkout. | Token could mean a usage count. | Prefer `checkout.readCredential`. |
| [pull.export](names.md#name-pull-export) | Exports a patch from the tracker to a checkout. | The name omits what gets exported. | Prefer `pull.exportPatch`. |
| [pull.merge](names.md#name-pull-merge) | Merges a pull request and returns its branch and commit references. | The pull request is the object being merged. | Keep `pull.merge`. |
| [pull.read](names.md#name-pull-read) | Reads the number and diff of a matching pull request. | Read could mean fetching a branch. The reply describes a pull request. | Keep `pull.read`. |
| [pull.review](names.md#name-pull-review) | Submits a review and an optional line position in its comment. | Review could mean reading earlier reviews. | Prefer `pull.submitReview`. |
| [call.place](names.md#name-call-place) | Finds the issue and run to receive a command. | Place could mean dispatch an engine verb immediately. | Remove the public request. |
| [subject.close](names.md#name-subject-close) | Closes associated work items and returns their numbers. | Subject hides the tracker item being closed. | Remove the public request. |
| [subject.context](names.md#name-subject-context) | Builds prompt context from the issue, discussion and current run. | Context could mean engine or plugin context. | Remove the public request. |
| [subject.findWrite](names.md#name-subject-findwrite) | Finds the existing receipt for a proposed write. | Finding a draft differs from finding proof it was applied. | Prefer `tracker.findWriteReceipt`. |
| [subject.read](names.md#name-subject-read) | Reads one bound work item, including its title, body and events. | Subject could mean the run or its tracker item. | Remove the public request. |
| [subject.say](names.md#name-subject-say) | Posts text to the bound work item. | Say leaves the destination unclear. | Remove the public request. |
| [subject.setHeader](names.md#name-subject-setheader) | Updates the summary at the top of a work item. | Header could mean an HTTP header. | Prefer `tracker.setItemHeader`. |
| [subject.setStatus](names.md#name-subject-setstatus) | Publishes an external status with optional label names. | Tracker status and engine run status differ. | Prefer `tracker.setItemStatus`. |
| [subject.settle](names.md#name-subject-settle) | Applies a batch of writes with their operation identities. | Settle hides which plugin applies the writes. | Remove the public request. |
| [subject.start](names.md#name-subject-start) | Selects a workflow from tracker events and configured triggers. | Sounds like starting a run. The reply chooses a workflow. | Remove the public request. |
| [subject.status](names.md#name-subject-status) | Computes the external issue status for a run. | Could mean the run's saved status. | Prefer `tracker.readItemStatus`. |
| [subject.view](names.md#name-subject-view) | Builds issue views for a set of runs. | The name hides a read across several tracker items. | Remove the public request. |
| [subject.write](names.md#name-subject-write) | Applies one proposed external write and returns its receipt. | Write could mean updating a run record. | Remove the public request. |
| [subjects.events](names.md#name-subjects-events) | Reads tracker activity from a cursor. | The name omits the cursor read. | Remove the public request. |
| [subjects.find](names.md#name-subjects-find) | Searches the tracker's work items using filters. | Subjects hides the tracker search scope. | Remove the public request. |
| [tracker.notes](names.md#name-tracker-notes) | Returns the tracker's setup notes. | Notes could mean work item comments. | Prefer `tracker.readSetupNotes`. |
| [tracker.read](names.md#name-tracker-read) | Describes the repository origin and optional local mirror and push destination. | Read hides the repository connection details. | Remove the public request. |
| [step.agent](steps.md#step-contract) | The handler runs an agent and returns its outcome. | A kind name hides the handler action. | Prefer `step.runAgent`. |
| [step.command](steps.md#step-contract) | The handler runs a workflow script in the sandbox. | Command could mean an engine verb. | Prefer `step.runScript`. |
| [step.humanWait](steps.md#step-contract) | The handler waits for an answer and passes it forward. | Wait leaves the expected reply unclear. | Prefer `step.waitForAnswer`. |
| [release.confirm](steps.md#step-contract) | The example plugin asks for approval and reads the answer on resume. | Confirm sounds like approval has already been given. | Prefer `release.askApproval`. |

### Key meanings

| Use in contracts, examples or source | Proposed words (inferred) |
| --- | --- |
| Start or change, including a scheduled slot or bench case reused on retry | Retry ID for the call. A saved `startKey` is the start retry ID. |
| Incoming tracker delivery and its local receipt | Delivery ID. The plugin may use it as the retry ID. |
| Status or result hook, external write and its receipt | Notification ID for the hook. Write ID for one outgoing effect. |
| Plugin `keys`, settings paths and unclaimed trigger keys | Settings fields, settings path and trigger field. |
| Plugin entry in configuration, property in a map or record | Plugin name, entry ID or field name, according to what the lookup selects. |
| Identity used to serialize issue starts | Issue number today. Item lock ID if the target keeps the item. |
| Runner environment and credential dictionaries | Environment variable name or credential reference. |
| GitHub App signing key and provider API key | App private key and API credential. |

**Today.** In `src/dispatch.ts:35`, ownership checks compare the subject's plugin with the tracker selected for the write. Some listing and start paths still read the ID as an issue number. The item, a delivery for that item and the destination thread can all have different IDs. <!-- code: src/event.ts src/dispatch.ts src/run/start.ts src/requests.ts src/keys.ts src/plugins/runners/env.ts -->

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

<a id="pick-d52"></a>

<a id="d52"></a>

### D52. Who starts Studio?

**Status.** Decided, following D25: the engine starts Studio like any other plugin. Today it does not.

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

## Two-source proof

In this proposed test, two plugins start the same answer workflow (inferred). Each chooses when to call the same engine action, [run.start](names.md#name-run-start). Its first step reads input.txt and asks a question. The engine restarts while the run waits. A plugin answers through [run.tell](names.md#name-run-tell), and the final step writes result.txt. A second restart preserves one start, one delivery and the reply destination. The test also covers a missing handler, duplicate registration, ambiguous provider choice and a saved subject whose original owner is absent.

## Decisions kept in chat

- **D15**. HTTPS requirements are remote deployment policy.
- **D16**. Who may expand tool access or load code is operator security policy.
- **D17**. Scanning outgoing bytes for supplied credentials is publication policy.
- **D19**. Which gesture retries a parked engine error is retry policy. The explicit resume command and parked state are described here.
- **D22**. Which missed schedule slots to replay is scheduler policy.
- **D23**. Which action authorizes withheld issue text is tracker trust policy.
- **D24**. Whether older comment edits can steer work is tracker input policy.
- **D26**. A live test repository and the loop gate concern integration process.
- **D27**. Contributor communication and handoff timing concern process.
- **D28**. Studio routes, reader placement and catalog layout are a Studio refactor.
- **D29**. Studio naming, formatting and row layout concern presentation.
- **D30**. Builder holds and check-in intervals concern process.
- **D31**. Bot follow-ups concern the Kit queue.
- **D32**. Client contracts and gap closure concern Kit.
- **D33**. Issue closure and migration actions concern Kit.
- **D34**. Decision-log cleanup concerns Kit documentation.
- **D35**. Filing the slide-release issue concerns release process.

Within D43, tracker gestures and labels remain tracker policy. Within D42, CLI renaming stays with the command design. The unnumbered loop restart, startup label selection and human-merge label choices remain operational or tracker policy.
