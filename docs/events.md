# Events and inbox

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
  field: Schema.optionalKey(FieldProposal.mapFields(Struct.omit(['kind']))),
  commit: Schema.optionalKey(Schema.Struct({ sha: Schema.String, title: Schema.String })),
  check: Schema.optionalKey(Schema.Struct({ name: Schema.String, conclusion: Schema.String })),
  call: Schema.optionalKey(EventCall),
  plugin: OptionalText,
});
export type Event = Types.Mutable<typeof Event.Type>;
```

At this HEAD, an event records a tracker change or carries an internal call. `issue` is a positive integer tracker item number, including a pull request number. `id` identifies the event at its source. `actor` is the actor's name. `at` is the event time as a string. `OptionalText` means an optional string. <!-- code: src/event.ts#Event src/event.ts#EventCall src/event.ts#PositiveInt src/proposal.ts#OptionalText -->

`kind` describes the change. `label` names an added or removed label. `field` holds `{ project, field, value }`, where `value` is a string or `null`. `commit` holds a SHA and title. `check` holds a name and conclusion. `review: true` marks a review comment; `reviewer` names the requested reviewer. The schema makes these payloads optional independently of `kind`. The inbox adds some checks described below. <!-- code: src/event.ts#Event src/proposal.ts#FieldProposal src/plugins/github.ts#makeGithub -->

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

`comment.at` is the original comment time; `edited` is its edit time. `path` and `line` locate a line comment. `under` identifies its thread. GitHub sets the event's `at` to the latest comment time, including an edit. <!-- code: src/event.ts#Comment src/plugins/github.ts#lastAt src/plugins/github.ts#toComment -->

`trusted` is the tracker's permission decision. The engine does not infer it from `actor`. `bot` is a separate flag. GitHub excludes bots, checks writer permissions and applies the instance trust list. It withholds untrusted comment text. Untrusted events cannot start a run or move it through the ordinary event rules. <!-- code: src/plugins/github.ts#makeGithub src/plugins/github.ts#toComment src/verbs.ts#getEventOutcome src/run/sync.ts#startTriggeredRuns -->

## Call

`call` is an interpreted instruction: a verb, an optional workflow and string inputs. On a trusted tracker event, the first matching syntax plugin can add it. Delivered events must arrive without it; interpretation happens inside the engine. <!-- code: src/event.ts#EventCall src/verbs.ts#makeEventWithCall src/run/inbox.ts#whyDropped -->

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

A `VerbCall` carries an instruction from the CLI or another run. `makeCallEvent` presents it to event handling as a `comment` event with `call` and `source`. It uses `input.text`, then `input.why`, as the comment body. `source` is absent on tracker events. `plugin` records the sending tracker on inbox delivery. A run's subject uses a different shape, `{ plugin, id }`, for the tracker item it works on. <!-- code: src/event.ts#VerbCall src/event.ts#Subject src/verbs.ts#makeCallEvent src/run/watch.ts#makeWatchHost -->

## Sources

| Source          | Path into the engine                                                                                                                                                                                                                  |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tracker read    | `subjects.events` returns `Event[]` for a `cursor` and workflow `on` maps. `subject.read` also returns the item's events. A scan or a run can read these directly.                                                                    |
| Tracker poll    | The tracker plugin reads its tracker from `instances.changed` and calls `engine.deliverEvents({ instance, events })`, which appends to the engine inbox. Only the selected tracker may call it. The engine sets `plugin` to its name. |
| GitHub webhook  | A signed notification pokes the matching instances' poller. The poller reads tracker events. The webhook body does not become an `Event`. Notifications from the App's own bot do not poke it.                                        |
| Folder edit     | The folder tracker calls `engine.deliverEvents({ instance, events: [], sweep: true })`. A sweep reads the tracker; there need not be an inbox event.                                                                                  |
| CLI instruction | `instructed()` builds a trusted `VerbCall` with origin and actor `cli`. The instruction path applies or queues it without the inbox.                                                                                                  |
| Run proposal    | A `tell` proposal creates a trusted call with origin `run` and the sending run's ID as actor. The target run's trace keeps it.                                                                                                        |
| Plugin command  | A plugin calls an engine command with `call(engine.startRun, ...)`. Mutating commands drive an instruction directly and request a sweep. They do not append an inbox event.                                                           |

<!-- code: src/subjects.ts#ReadEvents src/subjects.ts#ReadSubject src/main.ts#readTrackerEvents src/run/watch.ts#makeWatchHost src/plugins/webhook.ts#startGithubWebhook src/plugins/poll.ts#pollEvery examples/plugins/trackers/folder.ts#takeStarts bin/run.ts#instructed src/run/instruction.ts#runInstruction src/run/attempt.ts#runAttempt src/run/watch.ts#makeEngine -->

The engine still reads the tracker on a full sweep. `engine.deliverEvents` from the tracker plugin provides a second path through the inbox. `definePlugin` plugins run their own loops from `instances.changed` and use engine commands, as the schedule plugin does. <!-- code: src/run/scan.ts#readIssueScan src/requests.ts#InstancesChanged src/plugins/schedule.ts -->

## Inbox

```ts
const InboxRow = Schema.Union([
  Schema.Struct({ key: Schema.String, event: Event }),
  Schema.Struct({ ack: Schema.String }),
]);
```

The inbox is `<instance>/data/inbox/events.jsonl`. It stores one JSON object per line. An event row adds pending work. An acknowledgment row marks its key processed. These are example rows for one comment and its acknowledgment. <!-- code: src/run/inbox.ts#InboxRow src/run/inbox.ts#getInboxPath src/run/inbox.ts#readInboxKeys -->

```jsonl
{"key":"e1c460cb909d053c0867e710485deadf51bcfd14e0cf84fda1b3e8eb7a504e0a.true","event":{"id":"comment-42","issue":7,"kind":"comment","actor":"maintainer","bot":false,"trusted":true,"at":"2026-01-01T10:00:00.000Z","comment":{"id":"42","author":"maintainer","body":"Please cover the empty input.","at":"2026-01-01T10:00:00.000Z"},"plugin":"github"}}
{"ack":"e1c460cb909d053c0867e710485deadf51bcfd14e0cf84fda1b3e8eb7a504e0a.true"}
```

### Validation

An append checks the event schema. It rejects `source` or `call`, a missing payload for `comment`, `label`, `unlabel`, `field`, `commit` or `check`, an invalid date, or a date more than five minutes ahead. Dates must begin with `YYYY-MM-DDT` and parse with `Date.parse`. Each rejection logs a reason and increments `dropped`. A duplicate adds nothing and is not counted as dropped. `deliver` returns `{ added, dropped }` or `{ why }` when the sender cannot deliver. <!-- code: src/run/inbox.ts#whyDropped src/run/inbox.ts#appendInboxEvents src/run/watch.ts#makeWatchHost -->

### Keys

```ts
export const getEventKey = (m: Event) =>
  getSha(
    JSON.stringify([
      m.issue,
      m.id,
      m.kind,
      m.comment?.body,
      m.comment?.edited,
      m.label,
      m.reviewer,
      m.field?.value,
      m.commit?.title,
      m.check?.conclusion,
    ])
  );

const getInboxKey = (m: Event) => `${getEventKey(m)}.${m.trusted}`;
```

`getSha` produces 64 lowercase SHA-256 hex digits. The inbox adds `.true` or `.false`. Changed content or trust can therefore produce another entry for the same event ID. `event.at`, `actor` and `plugin` do not affect the key. An append deduplicates against both pending and acknowledged keys. Reading folds the log in order: an event row sets its key pending; an acknowledgment marks a known key acknowledged. Writers share a semaphore per data folder within the process. <!-- code: src/run/events.ts#getEventKey src/hash.ts#getSha src/run/inbox.ts#getInboxKey src/run/inbox.ts#readInboxKeys src/run/inbox.ts#writeInbox -->

### Acknowledgments

`readInbox` returns the unacknowledged `{ key, event }` entries. `scanInbox` sorts them by time and scans issues named by trusted events. It also scans the owning issue when an event is on a run's pull request. An unavailable per-issue lock leaves those keys pending. The host asks for another inbox pass after 30 seconds while pending entries remain. <!-- code: src/run/inbox.ts#readInbox src/run/scan.ts#scanInbox src/run/watch.ts#makeWatchHost -->

Untrusted entries are acknowledged without driving their issues. A trusted entry is acknowledged after scans return for its issue and any mapped owner issues. This does not require a transition or a finished run. The issue scan catches a `TrackerError`, logs it and returns an empty result; that return can still lead to an acknowledgment. <!-- code: src/run/scan.ts#scanInbox src/run/scan.ts#readIssueScan -->

### Pruning

On serving an instance, the host rewrites the inbox. It removes acknowledged events older than one day and pending events older than `every` minutes. Age comes from `event.at`. For removed pending events, it reads tracker history from five minutes before the oldest removed timestamp and appends the result again. A failed history read is logged after the old entries have been removed. Pruning also removes the old keys, so deduplication lasts only while a key remains in the file. <!-- code: src/run/inbox.ts#removeOldInboxEvents src/run/watch.ts#makeWatchHost -->

## Scan and sync

```text
tracker reads > full scan ----------+
                                    v
tracker watch > inbox > inbox scan > syncIssue > run starts and wakes > run drive
```

A full scan lists open issues and stored runs. It considers open issues without a pull, live runs, ended runs with pending work, recent calls and runs eligible for feedback. It reads events from the tracker. An inbox scan supplies pending events as that scan's event batch and considers the trusted events' issues and their owners. Both use a lock per issue and the same `syncIssue`. <!-- code: src/main.ts#start src/run/scan.ts#readIssueScan src/run/scan.ts#scanIssuesAndRunningRuns src/run/scan.ts#scanInbox -->

The sync reads run state and events, adds calls from trusted syntax, and maps pull request events to the issue's run. It first delivers to existing runs, answers ended runs and wakes parents waiting on children. Then it starts triggered, explicitly driven or feedback runs. It follows changed bases, drives running steps and runs pending end checks. [Workflow rules](workflows.md) decide whether an event answers, passes, sends back or stops a run. <!-- code: src/run/sync.ts#readSync src/run/sync.ts#syncIssue src/run/sync.ts#deliverEventsToWaitingRuns src/run/sync.ts#startTriggeredRuns src/run/sync.ts#wakeParentRuns -->

`eventCursor` in `run.json` records how far the run has consumed events. Fresh events normally have `at` greater than that cursor or the run's start. The trace records tracker event revisions under `event` and internal instructions under `call`. Comment ownership and replies use `issue:id` keys in `owned`, `tried` and `handled` trace records. An inbox acknowledgment can leave an owned comment pending in the run until its next human wait or its end. Inbox acknowledgments and run comment handling are separate. [Stored runs](runs.md#the-trace) <!-- code: src/run/events.ts#writeReceivedEvents src/run/events.ts#formatEventKey src/run/events.ts#writeOwned src/run/events.ts#readPending src/run/sync.ts#deliverEventsToWaitingRuns src/run/start.ts#queueVerbCall -->

## Plugin interfaces

| Current mechanism                          | Purpose                                                                           |
| ------------------------------------------ | --------------------------------------------------------------------------------- |
| `subjects.events`, `subject.read` handlers | Read tracker changes and current item data.                                       |
| `instances.changed` hook                   | Run the plugin's own loop. It can deliver tracker events or call engine commands. |
| Old `syntax.match`, `syntax.format`        | Interpret a trusted event as a verb call and format it.                           |
| Old trigger `move`                         | Select event moves.                                                               |
| Run hooks                                  | React to deliveries, status and sessions.                                         |

These are mechanisms at this HEAD. `definePlugin` exposes request hooks. The old `makePlugin` form still supplies tracker behavior, syntax and trigger functions. <!-- code: src/subjects.ts#ReadEvents src/subjects.ts#ReadSubject src/plugin.ts#Syntax src/plugin.ts#Trigger src/plugin.ts#PluginHooks src/requests.ts#InstancesChanged src/define.ts#definePlugin -->

The engine commands are `startRun`, `tellRun`, `endSession`, `stopRun`, `moveRun`, `restartRun`, `asideRun`, `readRun`, `listRuns` and `deliverEvents`. A plugin calls them with `call(engine.listRuns, input)` from any hook, in process or served. See [engine commands](plugins.md#engine-commands) for inputs and limits, and [planned changes](plugins.md#planned-changes) for what is left to decide. <!-- code: src/requests.ts#engine src/define.ts#RequestContext src/run/watch.ts#makeEngine -->

`makeEngine` marks mutating verb calls with `source: { origin: 'cli', actor: plugin, trusted: true }`. It translates `startRun` to `start`, `tellRun` to `answer`, `endSession` to `cancel`, and stop, move and restart to their verbs. `asideRun` uses an aside instruction. Read and list only read the store. Commands are scoped to the instances the plugin serves. The tracker keeps its [poll files](plugins.md#poll-files) in its own folder. <!-- code: src/run/watch.ts#makeEngine src/plugins/poll.ts -->
