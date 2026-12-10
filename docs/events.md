# Events

## Event

```ts
export const EventCall = Schema.Struct({
  verb: Schema.String,
  workflow: OptionalText,
  input: Schema.Record(Schema.String, Schema.String),
});
export type EventCall = typeof EventCall.Type;

export const Event = Schema.Struct({
  source: Schema.optionalKey(Schema.Literals(['cli', 'run'])),
  id: Schema.String,
  issue: PositiveInt,
  kind: Schema.Literals([
    'comment',
    'approved',
    'changes_requested',
    'review_requested',
    'merged',
    'closed',
    'reopened',
    'label',
    'unlabel',
    'field',
    'commit',
    'check',
  ]),
  actor: Schema.String,
  bot: Schema.Boolean,
  trusted: Schema.Boolean,
  at: Schema.String,
  comment: Schema.optionalKey(Comment),
  review: Schema.optionalKey(Schema.Literal(true)),
  reviewer: OptionalText,
  label: OptionalText,
  field: Schema.optionalKey(
    Schema.Struct({ project: Schema.String, field: Schema.String, value: Schema.NullOr(Schema.String) })
  ),
  commit: Schema.optionalKey(Schema.Struct({ sha: Schema.String, title: Schema.String })),
  check: Schema.optionalKey(Schema.Struct({ name: Schema.String, conclusion: Schema.String })),
  call: Schema.optionalKey(EventCall),
});
export type Event = Types.Mutable<typeof Event.Type>;
```

At this HEAD, an event records a tracker change or carries an internal call. `issue` is a positive integer tracker item number, including a pull request number. `id` identifies the event at its source. `actor` is the actor's name. `at` is the event time as a string. `OptionalText` means an optional string. <!-- code: src/plugins/events.ts#Event src/event.ts#EventCall src/event.ts#PositiveInt src/proposal.ts#OptionalText -->

`kind` describes the change. `label` names an added or removed label. `field` holds `{ project, field, value }`, where `value` is a string or `null`. `commit` holds a SHA and title. `check` holds a name and conclusion. `review: true` marks a review comment; `reviewer` names the requested reviewer. The schema makes these payloads optional independently of `kind`. <!-- code: src/plugins/events.ts#Event src/plugins/proposal.ts#FieldProposal src/plugins/github.ts#makeGithub -->

```ts
export const Comment = Schema.Struct({
  id: Schema.String,
  author: Schema.String,
  body: Schema.String,
  at: Schema.String,
  edited: OptionalText,
  path: OptionalText,
  line: Schema.optionalKey(PositiveInt),
  under: OptionalText,
});
export type Comment = Types.Mutable<typeof Comment.Type>;
```

`comment.at` is the original comment time; `edited` is its edit time. `path` and `line` locate a line comment. `under` identifies its thread. GitHub sets the event's `at` to the latest comment time, including an edit. <!-- code: src/plugins/events.ts#Comment src/plugins/github.ts#lastAt src/plugins/github.ts#toComment -->

`trusted` is the tracker's permission decision. The engine does not infer it from `actor`. `bot` is a separate flag. GitHub excludes bots, checks writer permissions and applies the instance trust list. It withholds untrusted comment text. Untrusted events cannot start a run or move it through the ordinary event rules. <!-- code: src/plugins/github.ts#makeGithub src/plugins/github.ts#toComment src/verbs.ts#getCallOutcome src/run/sync.ts#startTriggeredRuns -->

## Call

`call` is an instruction the engine builds from its own commands and the CLI: a verb, an optional workflow and string inputs. The engine reads no commands from comment text. A plugin that reads commands from comments, such as the [comments example](plugin-examples.md#comments), calls an [engine command](plugins.md#engine-commands). <!-- code: src/event.ts#EventCall src/verbs.ts#makeCallEvent -->

```ts
export const VerbCall = Schema.Struct({
  ...EventCall.fields,
  id: Schema.String,
  at: Schema.String,
  issue: Schema.optionalKey(PositiveInt),
  run: OptionalText,
  source: Schema.Struct({ origin: Schema.Literals(['cli', 'run']), actor: Schema.String, trusted: Schema.Boolean }),
  files: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export type VerbCall = typeof VerbCall.Type;
```

A `VerbCall` carries an instruction from the CLI or another run. The engine queues and delivers it as a call. `makeCallEvent` presents it as a `comment` event with `call` and `source` only where a timeline is read: the subject timeline that prompts, session hooks and recorded events see, and the aside remarks the context plugin formats. It uses `input.text`, then `input.why`, as the comment body. `source` is absent on tracker events. A run's subject uses a different shape, `{ plugin, id }`, for the tracker item it works on. <!-- code: src/event.ts#VerbCall src/event.ts#Subject src/verbs.ts#makeCallEvent src/run/watch.ts#makeWatchHost -->

## Sources

| Source          | Path into the engine                                                                                                                                                                           |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tracker poll    | The tracker plugin reads its tracker from `instances.changed`, keeps its own cursor and turns what it finds into engine commands. The engine reads no tracker event stream.                    |
| GitHub webhook  | A signed notification pokes the matching instances' poller. The poller reads tracker events. The webhook body does not become an `Event`. Notifications from the App's own bot do not poke it. |
| Folder edit     | The folder tracker polls again when a file in the tracker folder changes.                                                                                                                      |
| CLI instruction | `instructed()` builds a trusted `VerbCall` with origin and actor `cli`. The instruction path applies or queues it.                                                                             |
| Run proposal    | A `tell` proposal creates a trusted call with origin `run` and the sending run's ID as actor. The target run's trace keeps it.                                                                 |
| Plugin command  | A plugin calls an engine command with `call(engine.startRun, ...)`. A mutating command queues a call on the run and drives its issue at once.                                                  |

<!-- code: src/run/watch.ts#makeWatchHost src/plugins/webhook.ts#startGithubWebhook src/plugins/poll.ts#pollEvery examples/plugins/trackers/folder.ts#folder bin/run.ts#instructed src/run/instruction.ts#runInstruction src/run/attempt.ts#runAttempt src/engine.ts#engineHandles -->

Before a call is gated or queued, the engine asks the tracker plugin to place it with `call.place`, once. A call that names a run belongs to that run's subject. A call on a pull request belongs to a run on another subject whose branch heads that pull request, else it stays where it was made. The same rule holds for the CLI, Studio, plugin commands and `tell` proposals; a `start` call is never moved. When the owner differs, the call keeps where it was made as `on`: replies and refusals land there, and the queued call keeps owner and `on` after a restart. A call that arrives with `on` is checked the same way and refused when its `issue` names another owner. Calls queued by an older engine in a run on another subject than their own are not moved any more, so let the engine handle them before an update. <!-- code: src/run/start.ts#readOwner src/plugins/place/owner.ts#pickCallOwner src/run/instruction.ts#runInstruction src/run/sync.ts#writeRefusals -->

The tracker saves every source comment's reply target, including an explicit top-level destination, in its own files before delivering the comment. Engine verbs carry the source comment identity and no thread target. Calls without a source comment use a top-level destination. The tracker resolves replies and refusals from that saved identity; frozen write plans retain the resolved destination across restarts. A missing target file freezes as `on.under: null` and refuses the post in the tracker, as does a deleted review comment. Intake's existing retention pruning removes saved targets once no pending call, active reply identity or recoverable write references them. Preserve the tracker plugin files with the run data. <!-- code: src/record.ts#Write src/plugins/replies.ts#writeReplyTarget src/plugins/replies.ts#readReplyTarget src/plugins/starts.ts#takeStartEvents src/plugins/outcomes.ts#takeOutcomeDrafts src/plugins/subjects.ts#makeSubjectHandlers -->

A queued call records the run it was queued for as `run`, and only that run takes it: a change to the router, the comment workflows or `commands` after the call was queued neither moves nor refuses it. A stop that names no run is the exception: it stays without `run`, and the run whose trace holds it takes it. A call whose id is already queued in a run of its subject returns that run unchanged, so a producer that retries an accepted call gets no refusal from the run's later state. A retried `resume` still checks `commands` first, and a call that names neither a run nor an issue is never matched this way. Before you update to this engine, stop intake and let the engine handle every unhandled call other than a stop without `run` in a live run or a run with pending comments; the engine no longer delivers such calls. <!-- code: src/run/instruction.ts#dispatchInstruction src/run/events.ts#pickCallOutcome -->

A tracker that was down catches up from its own cursor when it is served again. `takeEachOnce` keeps the keys it took, so a restart takes each event once. <!-- code: src/plugins/poll.ts#takeEachOnce src/plugins/starts.ts#takeStartEvents -->

## Scan and sync

```text
tracker poll > takeStartEvents > engine command > queued call > syncIssue > run drive
loop sweep > full scan ------------------------------------------^
```

A full scan lists open issues and stored runs. It considers open issues without a pull, live runs, ended runs with pending work, recent calls and runs eligible for feedback. It uses a lock per issue and calls `syncIssue`. <!-- code: src/main.ts#start src/run/scan.ts#scanIssuesAndRunningRuns -->

The sync reads run state and the calls of the engine commands and the CLI. It first answers existing runs, including ended runs with told comments, and wakes parents waiting on children. Then it starts triggered, explicitly driven or feedback runs. It follows changed bases, drives running steps and runs pending end checks. [Workflow rules](workflows.md) decide whether a call answers, passes, sends back or stops a run. <!-- code: src/run/sync.ts#readSync src/run/sync.ts#syncIssue src/run/sync.ts#answerRuns src/run/sync.ts#startTriggeredRuns src/run/sync.ts#wakeParentRuns -->

The trace records internal instructions under `call`. Told comments and replies use `issue:id` keys in `call`, `tried` and `handled` trace records. [Stored runs](runs.md#the-trace) <!-- code: src/run/events.ts#writeReceivedEvents src/event.ts#formatEventKey src/run/events.ts#findUnansweredCalls src/run/sync.ts#answerRuns src/run/events.ts#queueVerbCall -->

## Plugin interfaces

| Current mechanism        | Purpose                                                                     |
| ------------------------ | --------------------------------------------------------------------------- |
| `subject.read` handler   | Read current item data.                                                     |
| `instances.changed` hook | Run the plugin's own loop. It finds its own work and calls engine commands. |
| Run hooks                | React to status and sessions.                                               |

`definePlugin` exposes request hooks, tracker handlers and trigger schemas through keys at `on`. <!-- code: src/subjects.ts#ReadSubject src/plugin.ts#Trigger src/define.ts#definePlugin src/requests.ts#InstancesChanged src/define.ts#definePlugin -->

The engine commands are `startRun`, `tellRun`, `endSession`, `stopRun`, `moveRun`, `restartRun`, `resumeRun`, `archiveRun`, `unarchiveRun`, `readRun`, `listCalls`, `writeTrace`, `restoreRuns` and `listRuns`. A plugin calls them with `call(engine.listRuns, input)` from any hook, in process or served. See [engine commands](plugins.md#engine-commands) for inputs and limits, and [planned changes](plugins.md#planned-changes) for what is left to decide. <!-- code: src/requests.ts#engine src/requests.ts#RequestContext src/engine.ts#engineHandles -->

`makeEngine` marks mutating verb calls with `source: { origin: 'cli', actor: plugin, trusted: true }`. It translates `startRun` to `start`, `tellRun` to `answer`, `endSession` to `cancel`, and stop, move, restart, resume, archive and unarchive to their verbs. Read and list only read the store. Commands are scoped to the instances the plugin serves. The tracker keeps its [poll files](plugins.md#poll-files) in its own folder. <!-- code: src/engine.ts#engineHandles src/plugins/poll.ts -->
