# Engine decisions

Read the current behaviour against `ff52b895`. Each option shows the part of a TypeScript contract that would change. Option signatures are sketches (inferred), including alternatives absent from the target declarations. Recommendations are proposals unless the decision says it has landed. S22 means replacing separate plugin hosts with one public request API. S21b means moving pull catch-up out of the engine while preserving check and child-run recovery.

### D1. What happens when a start arrives twice?

**Status.** Decided by the simpler-option rule

**Today.** A pending start compares its saved input. After initialization a matching key returns the saved run without comparing input. [src/run/start.ts:116-121](../src/run/start.ts#L116)

**Decision.** Every [run.start](names.md#name-run-start) has a [key](names.md#name-key). The engine returns the same run for the same key and input, and refuses different input for that key. One rule covers both a lost reply and a duplicate tracker delivery.

### D2. Who interprets a plain comment?

**Status.** Open, your pick

**Today.** A person writes on a GitHub issue or pull request. A folder tracker can receive a file or label change instead. The workflow can map either source's events to a move. These examples show who acts and what each value means. [src/verbs.ts:149-159](../src/verbs.ts#L149), [src/plugins/starts.ts:74-100](../src/plugins/starts.ts#L74), [folder.ts:332](../examples/plugins/trackers/folder.ts#L332)

| Who | Where | Example | What it controls |
| --- | --- | --- | --- |
| Contributor | Issue 7 | “Use v2.” | `answer` supplies the text at a human wait. A plain comment during work can supply news for the run. |
| Reviewer | Pull request 12 | “Looks good.” | `pass` approves the waiting step and the run moves on. |
| Reviewer | Pull request 12 | “Please add a test.” | `back` sends the waiting run to its configured return step with the text as the reason. |
| Operator | Folder tracker | A file records that work was closed. | `stop` ends the run. An approved label can pass a wait. |
| Bot | Review event | An approval arrives on pull request 12. | The tracker uses the default move for the event. A human review can use a configured move instead. |
| Contributor | GitHub issue | “Thanks.” | With `comment: none`, the run stays put. The tracker may react. |
| Operator | CLI | `agi stop` | An explicit command goes to the engine. The comment setting plays no part. |

**Today.** The `defaults` plugin registers [comment](names.md#name-on-comment). The GitHub and folder trackers register `approved`, `changes_requested` and `merged`. A workflow can say `on: { issues: { label: ready }, comment: answer, changes_requested: answer, merged: none }`. Move values are `answer`, `back`, `pass`, `stop` and `none`. For a plain comment, the engine ignores an untrusted author. It treats `back` and `pass` as `answer` outside a human wait. The example comments plugin parses explicit text such as `/agent:restart` and calls the engine. [src/plugins/defaults.ts:15](../src/plugins/defaults.ts#L15), [src/plugins/defaults.ts:35](../src/plugins/defaults.ts#L35), [src/event.ts:18](../src/event.ts#L18), [src/verbs.ts:149](../src/verbs.ts#L149), [examples/plugins/comments.ts:61](../examples/plugins/comments.ts#L61)

**Problem.** The tracker understands the event, but the engine still reads `w.on.comment` to decide what it means. A tracker author cannot own the whole rule.

**Example.** A reviewer writes “Add a test” while run 7 waits for approval. With `comment: back`, the reviewer wants the builder to receive that text and get another turn.

**Options.** A. The tracker registers the YAML key and its values, interprets the event and sends an explicit answer, pass, back or stop request. B. The engine interprets plain comments, so plugin authors and workflow authors share one comment vocabulary across trackers.

**Recommendation.** A. The tracker understands its own files, labels and review threads. The engine checks trust, permission, the run lock and whether the step is waiting for a person before it accepts pass or back.

**Your call.** Who interprets a plain comment, A or B?

### D3. Where does a reply destination survive a restart?

**Status.** Open, your pick

**Blocks.** Tracker reply placement and replay of external writes. The ownership change has landed.

**Names.** [thread](names.md#name-thread), [key](names.md#name-key), [run.tell](names.md#name-run-tell), [Refused](names.md#name-type-refused), [replyTo](names.md#name-replyto).

The tracker saves the destination under its own files. A later posting operation looks it up and can visibly refuse a missing destination. An engine checkpoint can still carry a comment identity, so removing every review-related field is separate work. [src/plugins/starts.ts:248](../src/plugins/starts.ts#L248).

```ts
const target = await readReplyTarget(dirname(dir), issue, c.id);
```

- **Tracker-owned placement**. `{ run: string; thread: string }`. The tracker can preserve a line reply across restart.
- **Opaque token through the engine**. `{ replyTo?: string }`. Queued calls must preserve a tracker token.

**Recommendation.** Retain the tracker-owned destination and refuse a missing target. Replay the delivery key when a crash separates the engine call from the tracker receipt.

### D4. Where does one plugin declaration execute?

**Status.** Decided by the simpler-option rule

**Today.** The loader imports modules or starts plugin groups. [src/plugin.ts:159-164](../src/plugin.ts#L159)

**Decision.** A plugin uses the same declaration in a process or container because its requests have the same meaning in both.

### D5. How many plugins may answer one request?

**Status.** Decided by the simpler-option rule

**Today.** The dispatcher selects a tracker by provider for routed calls. [src/dispatch.ts:35-38](../src/dispatch.ts#L35)

**Decision.** The engine accepts one handler per request name and rejects duplicates at load. One owner can combine two sources without letting their order choose a write destination.

<a id="c1-should-local-admission-policies-form-a-chain"></a>

**Admission policies (C1).** Decided by the simpler-option rule. One handler combines wait reasons and takes the tightest ceiling. Each policy can run without a cross-process chain.

### D6. What must a page or command preserve when its host is removed?

**Status.** Decided by the simpler-option rule

**Today.** A folder review command prepares work when a reviewer requests changes. [examples/plugins/trackers/folder-cli.ts:139-143](../examples/plugins/trackers/folder-cli.ts#L139)

**Decision.** Commands preserve preparation, batch results, output, exit codes, cancellation and cleanup. Pages read the selected instance so switching hosts preserves what the user sees.

### D7. What proves the public plugin API is complete?

**Status.** Decided by the simpler-option rule

**Today.** The sandbox opens a runner directly. [src/sandbox.ts:63-66](../src/sandbox.ts#L63)

**Decision.** A plugin uses the published SDK for sign-in, pages, commands, tools and workspace access because one checked interface covers local and remote calls.

### D8. How does a plugin pause and release a run?

**Status.** Decided

**Today.** A failed policy call becomes a visible wait. [src/run/events.ts:233-238](../src/run/events.ts#L233)

**Decision.** The engine checks admission under the run lock and saves the reason for a wait. Clearing the reason continues the same step with its feedback and retry counts.

### D9. What must survive a restart when only checks need to run again?

**Status.** Decided by the simpler-option rule

**Today.** The engine applies the outcome of checks after a branch update. [src/run/sync.ts:405-407](../src/run/sync.ts#L405)

**Decision.** The engine saves the check request and its key before execution. A restart can finish the checks once without spending another agent try. The git plugin owns the branch update and its conflicts.

### D10. Which workspace facts belong in the engine?

**Status.** Decided by the simpler-option rule

**Today.** A checkout includes its directory and git revisions. [src/types.ts:5-11](../src/types.ts#L5)

**Decision.** The engine keeps the workspace owner, directory, mounts, environment and lifetime. The git plugin keeps branch and revision data so a plain directory also works.

### D11. How do plugins learn which instances changed or stopped?

**Status.** Decided by the simpler-option rule

**Today.** The change hook receives configured instances and a shutdown notification. [src/run/watch.ts:189-193](../src/run/watch.ts#L189)

**Decision.** Plugins receive ordered changes and shutdown, can list idle instances and can return a deadline. The foreground command needs that deadline to finish pending work.

### D12. Where does experiment metadata live?

**Status.** Decided

**Today.** Bench saves the case and arm beside the run. [bench/runs.ts:96](../bench/runs.ts#L96)

**Decision.** Bench and tune store their own case and variant files beside the run because experiment formats can change independently of the checkpoint.

### D13. Who detects a rejected model login and resumes the run?

**Status.** Open, your pick

**Blocks.** Harness recovery and the signal that triggers a fresh admission check.

**Names.** [session.finish](names.md#name-session-finish), [rejected](names.md#name-rejected), [session.checked](names.md#name-session-checked), [wait](names.md#name-wait), [login.check](names.md#name-login-check), [ended](names.md#name-ended), [reference](names.md#name-reference).

Session execution recognizes a login failure in provider output. The step driver then stops the workflow and asks for a new run. Studio authenticates visitors through a separate request. The target harness can report a rejected session, but its typed result does not specify a reusable credential probe. [src/run/steps.ts:168-169](../src/run/steps.ts#L168).

```ts
if (e._tag === 'SessionStop' && e.reason === 'login')
  return settle({ kind: 'stop', why }, transition(w, current, { kind: 'stop', why: rejected }), 'login');
```

- **Engine detection**. `{ ended: 'login' }`. A provider text change can require a core patch.
- **Harness detection and probe**. `{ rejected: string; reference: string }`. The owner can retry access and keep the original run waiting (inferred).

**Recommendation.** Design the harness end fact and a cheap probe for the same credential and execution environment first. Resume the same step through normal admission when the probe succeeds.

### D14. Does a session upload need a permanent copy?

**Status.** Open, your pick

**Blocks.** Lifetime of bytes passed from an agent to a tool.

**Names.** [upload](names.md#name-upload), [readFile](names.md#name-readfile), [file.read](names.md#name-file-read), [ref](names.md#name-ref), [hash](names.md#name-hash), [bytes](names.md#name-bytes).

An agent sends PNG or JPEG bytes to its protected session endpoint. The tool server holds the bytes under a one-use reference and saves another copy by content hash. Reading or closing clears the memory copy, while the disk copy has no expiry. Built-in tracker posting and Studio do not use that copy to attach the image. [src/tools.ts:64-68](../src/tools.ts#L64).

```ts
await note('read', { ref, bytes: file.bytes.length, type: file.type, hash: file.hash });
ensureOpen(signal, 'session closed');
if (!files.delete(ref)) throw new Error('unknown, expired or outside this session');
total -= file.bytes.length;
return { type: file.type, bytes: new Uint8Array(file.bytes) };
```

- **Keep both copies**. `(bytes: Uint8Array) => Promise<{ ref: string; hash: string }>`. Disk usage can keep growing.
- **Session-only**. `(bytes: Uint8Array) => Promise<{ ref: string }>`. A tool must read before session close.
- **Storage plugin**. `(bytes: Uint8Array) => Promise<{ reference: string }>`. A selected provider owns retention.

**Recommendation.** Prove a tool can consume the upload once before removing future disk saves. Treat deletion of existing copies as a separate choice.

### D18. Which workflow version drives a saved run?

**Status.** Open, your pick

**Blocks.** Workflow loading, migration and restart semantics.

**Names.** [Workflow](names.md#name-type-workflow), [run.restart](names.md#name-run-restart), [RunRecord](names.md#name-type-runrecord), [version](names.md#name-version), [updates](names.md#name-updates).

The step driver uses the loaded workflow. It adjusts the graph used for a run with run-specific limits. That adjustment does not reload the original workflow files, so edited definitions can affect later steps. [src/folder.ts:413-414](../src/folder.ts#L413).

```ts
export const makeRunGraph = (graph: Graph, run: Pick<Run, 'minutes'>): Graph =>
  run.minutes === undefined ? graph : { ...graph, limits: { ...graph.limits, minutes: run.minutes } };
```

- **Pin the start version**. `{ workflow: string; version: string }`. Recovery needs the matching files and a rule for older runs.
- **Use live definitions**. `{ workflow: string }`. A changed step or check can alter an existing run.
- **Permit an operator override**. `{ workflow: string; version: string; updates: boolean }`. Each workflow can choose when edits take effect.

**Recommendation.** Pin the starting files by default and let the operator allow live updates per workflow. Define how a restart selects its version and how to read older runs before changing the loader.

### D21. Who groups spending across runs?

**Status.** Decided by the simpler-option rule

**Today.** The totals reader saves accumulated usage and its position for one run. [src/run/totals.ts:9-14](../src/run/totals.ts#L9)

**Decision.** The budget plugin totals saved usage across runs because those records already identify the work being counted.

### D25. Who starts and stops plugin services?

**Status.** Decided by the simpler-option rule

**Today.** The loader starts a process or container for a plugin group. [src/plugin.ts:140-144](../src/plugin.ts#L140)

**Decision.** The engine starts and stops its plugin groups because this gives each child one owner for cleanup. Studio launch is a separate choice.

### D36. Which tool behaviours must survive the API change?

**Status.** Decided by the simpler-option rule

**Today.** Remote runners can collect tool calls from agent output. [src/run/attempt.ts:288-292](../src/run/attempt.ts#L288)

**Decision.** The runner supplies a reachable tool endpoint. Direct calls preserve permission checks, refusal and settlement on pass without a second path that interprets process output.

### D37. Which old configuration fields still have readers?

**Status.** Decided by the simpler-option rule

**Today.** The compiler reads step dependencies when building the workflow. [src/workflow.ts:170](../src/workflow.ts#L170)

**Decision.** A configuration field stays until its parser, readers and migration are known because deleting a field can change an existing workflow.

### D38. Which execution features need another public interface?

**Status.** Decided by the simpler-option rule

**Today.** The sandbox acquires a checkout for execution. [src/sandbox.ts:57-63](../src/sandbox.ts#L57)

**Decision.** An execution feature uses existing requests until a working example needs another input or result. This keeps unused interfaces out of the SDK.

### D39. Where does retry and debounce state belong?

**Status.** Decided by the simpler-option rule

**Today.** Tracker code consumes offered events and looks up their runs. [src/plugins/starts.ts:168](../src/plugins/starts.ts#L168)

**Decision.** Each plugin saves its own delivery receipts and delay timers because it knows which external action it performed. The engine serializes run changes.

### D40. Which configuration and container boundaries need a contract?

**Status.** Decided by the simpler-option rule

**Today.** Command profiles carry network and read-only settings. [src/requests.ts:304-309](../src/requests.ts#L304)

**Decision.** The target keeps existing settings locations and execution controls because no demonstrated deployment requires a new socket runner or combined settings file.

### D41. Which plugin API types should stay public?

**Status.** Decided by the simpler-option rule

**Today.** The plugin entry exports host types, tracker helpers and page types. [src/plugin.ts:51-55](../src/plugin.ts#L51)

**Decision.** The SDK exports types used by external plugins because each public type commits the engine to supporting a caller.

### D42. What is the destination of a subjectless reply?

**Status.** Open, your pick

**Blocks.** Run subject and CLI input contracts.

**Names.** [Subject](names.md#name-type-subject), [RunRecord](names.md#name-type-runrecord), [run.tell](names.md#name-run-tell), [thread](names.md#name-thread).

The saved run schema permits an absent subject. The operational run schema requires one, and commands still use subject numbers in several places. The target delivers text by run ID and instance. It leaves external posting destinations with the source. [src/record.ts:121](../src/record.ts#L121).

```ts
export const RunRecord = Schema.Struct({ ...RunFields, subject: Schema.optionalKey(Subject) });
```

- **Explicit external destination**. `{ run: string; thread: string }`. A provider can post when a destination exists.
- **Run-local text**. `{ id: string; instance: string; key: string; text: string }`. A subjectless run can accept input without an external thread.

**Recommendation.** Specify the destination and visible refusal for a subjectless external post first. Prototype the proposed patch comparison flag (`--against`, the revision to compare with), and recover the original output and open-kind proposals before renaming the loop command.

### D43. Who restores tracker-owned facts?

**Status.** Decided by the simpler-option rule

**Today.** A tracker can submit checkpoints when the engine requests restoration. [src/plugins/starts.ts:284-285](../src/plugins/starts.ts#L284)

**Decision.** The engine recovers saved runs. Trackers restore their own pending deliveries because each can recover the files it owns.

### D44. How should parallel steps declare their report inputs?

**Status.** Open, your pick

**Blocks.** The workflow type and migration of parallel steps.

**Names.** [Workflow.steps](names.md#name-type-workflow-steps), [does](names.md#name-does), [agent](names.md#name-agent), [needs](names.md#name-needs), [reads](names.md#name-reads).

The compiler checks that dependencies name earlier steps. It can place steps with matching dependencies beside one another and restricts what those steps may declare. It also uses dependency names as report reads. The target example has only one agent per step. [src/workflow.ts:140-145](../src/workflow.ts#L140).

```ts
if (s.needs && !(before && (s.needs.includes(before) || isSameNeeds(s.needs, files[before]!.needs))))
  say(`${key}.needs`, `name ${before ?? 'an earlier step'}, or the same steps as it to run beside it`);
const beside = order.filter(n => n !== stepName && isSameNeeds(s.needs, files[n]!.needs));
const extra = Object.keys(s).filter(k => !['agent', 'skill', 'needs'].includes(k));
if (beside.length > 0 && extra.length > 0)
  say(key, `a step that runs beside others holds only agent, skill and needs, not ${extra.join(', ')}`);
```

- **Multiple agents in one step**. `{ agent: readonly string[] }`. Parallel execution is explicit but report inputs remain implicit.
- **Add explicit reads**. `{ agent: readonly string[]; reads: readonly string[] }`. A consumer can name which earlier reports enter its prompt.
- **Dependencies imply reads**. `{ agent: string; needs: readonly string[] }`. One field controls both order and prompt content.

**Recommendation.** Prefer the multiple-agent form with explicit report reads, subject to compiler and migration review. Demonstrate a parallel group and its downstream consumer before changing the target workflow type.

### D45. Must a plugin identify a parent when starting a child?

**Status.** Decided by the simpler-option rule

**Today.** The conflict resolver starts a child with the blocked run as parent. [src/run/pull/follow.ts:207-209](../src/run/pull/follow.ts#L207)

**Decision.** A child start reuses its stable start key and recorded origin because that identifies a retry without a second public parent field.

## Engine and plugin split

These five proposed changes come from the domain audit. The proposed shapes are design sketches (inferred). The target start request currently omits a subject entirely. Choosing whether an opaque subject crosses the engine boundary is part of moves one and four.

### 1. Work items and activity

Today the engine defines [Issue](names.md#name-type-issue), [Comment](names.md#name-type-comment) and [Event](names.md#name-type-event), including review kinds, labels and trust. The tracker can interpret those private facts and send only a work identity and an event it understands. A ready label on issue 7 then becomes a keyed start. [src/event.ts:21](../src/event.ts#L21) and [src/event.ts:60](../src/event.ts#L60).

```ts
type Before = Pick<Event, 'issue' | 'kind' | 'comment' | 'review' | 'label'>
type After = { subject: Subject; key: string; kind: string; data: unknown }
```

### 2. Discovery and recovery

The engine scans open issues and active runs. The current signature takes the loaded graph, an optional function for starting concurrent work, and numbered gates that serialize work per issue. The source can discover new work and send [run.start](names.md#name-run-start) or [run.tell](names.md#name-run-tell). The engine can drive stored run IDs directly, including pending starts, cleanup and final checks. D11 covers the deadline currently consumed by the foreground command. [src/run/scan.ts:49](../src/run/scan.ts#L49) and [bin/foreground.ts:28](../bin/foreground.ts#L28).

```ts
type Before = Parameters<typeof scanIssuesAndRunningRuns>
type IssueGateKey = number
type Discover = (instance: string) => Promise<{ due?: number }>
type DriveSaved = (run: Pick<RunView, 'instance' | 'id'>) => Promise<void>
```

### 3. Pull updates and conversations

Catch-up reads branch history, tries to merge or rebase, counts failed writes and may start a resolver. Pull and comment handling in synchronization and side conversations move to the tracker or git owner. After updating the branch, that owner sends [run.check](names.md#name-run-check) and the engine records the ordinary check result. [src/run/pull/follow.ts:147](../src/run/pull/follow.ts#L147), [src/run/sync.ts:392](../src/run/sync.ts#L392) and [src/run/aside.ts:122](../src/run/aside.ts#L122).

```ts
type Before = (workflow: Workflow, run: Run, graph: Graph, pull: NonNullable<Issue['pull']>) => unknown
type After = { instance: string; id: string; key: string; checks: [string, ...string[]] }
```

### 4. Identity for locks, writes and commands

The start lock uses an issue number. The same issue number identifies the start gate, contributes to the key for an external write and appears in the CLI flag. In the audit proposal the complete [Subject](names.md#name-type-subject) includes the provider, so two sources can both own item 7. A CLI lookup would take `--subject` in place of `--issue`. Run commands in the target already address an instance and run ID. [src/run/start.ts:111](../src/run/start.ts#L111), [src/run/scan.ts:15](../src/run/scan.ts#L15), [src/run/settle.ts:104](../src/run/settle.ts#L104) and [bin/run.ts:395](../bin/run.ts#L395).

```ts
type Before = (issue: number) => string
type After = (instance: string, subject: { plugin: string; id: string }) => string
```

### 5. Forge-specific setup, links and imports

Core formats an issue URL and the CLI checks the tracker name. GitHub App setup, URL parsing in Studio and forge-specific imports also belong with the integration. A tracker can supply display text and a link for its own work item. [src/status.ts:27](../src/status.ts#L27), [bin/run.ts:544](../bin/run.ts#L544), [bin/setup-app.ts:58](../bin/setup-app.ts#L58), [studio/src/runs/locate.ts:7](../studio/src/runs/locate.ts#L7) and [src/sandbox.ts:7](../src/sandbox.ts#L7).

```ts
type Before = (github: string, issue: number) => string
type After = (subject: Subject) => Promise<{ title: string; url?: string }>
```

<!-- code: src/event.ts src/run/scan.ts src/run/pull/follow.ts src/run/start.ts src/status.ts -->

### D46. Input request name

**Status.** Open, your pick

At stack tip `ddc72fde`, a plugin or operator sends text to the engine with `run.tell`. The engine handles it as `answer`. At a human wait, the text answers the step. If the run is busy with an agent or plugin, the engine refuses with `busy`. For an ended run that can take an answer, the engine queues the call, sets `pendingCalls` and reopens the run to handle it. If no step can answer, the engine refuses. A harness sees the text only as input to the next agent step. <!-- code: src/engine.ts src/run/instruction.ts src/run/sync.ts -->

| Name | What it tells the caller |
| --- | --- |
| `run.answer` | Matches the engine verb and names what the text does at a human wait. Recommended. |
| `run.input` | Names the payload. The caller needs the state rules to know when the engine accepts it. |
| `run.tell` | Keeps the existing request name. The name leaves the receiver and effect unclear. |

The owner picks the public name. Until then the declaration is [run.tell](names.md#name-run-tell).

### D47. Word names

**Status.** Open, your pick

For each request or hook, name who acts, what they act on and what they do. Each row gives the request name and any TypeScript member used for it. Step registrations are exploratory. The owner can pick each row separately. These are proposals (inferred).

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

Current ownership checks compare the subject's plugin with the tracker selected for the write. Some listing and start paths still read the ID as an issue number. The item, a delivery for that item and the destination thread can all have different IDs. <!-- code: src/event.ts src/dispatch.ts src/run/start.ts src/requests.ts src/keys.ts src/plugins/runners/env.ts -->

## Two-source proof

After D2, run one answer workflow from two plugins. Each chooses when to call the same engine action, [run.start](names.md#name-run-start). Its first step reads input.txt and asks a question. Restart while waiting, answer through [run.tell](names.md#name-run-tell), and have the final step write result.txt. Restart again and verify one start, one delivery and a preserved reply destination. Exercise a missing handler, duplicate registration, ambiguous provider choice and a saved subject whose original owner is absent. This is a proposed test.

## Decisions kept in chat

- **D15**. HTTPS requirements are remote deployment policy.
- **D16**. Who may expand tool access or load code is operator security policy.
- **D17**. Scanning outgoing bytes for supplied credentials is publication policy.
- **D19**. Which gesture retries a parked engine error is retry policy. The explicit resume command and parked state are described here.
- **D20**. Whether equality blocks spending is limits policy.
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
