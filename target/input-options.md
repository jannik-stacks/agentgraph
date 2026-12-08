# D57 / D58. Workspaces and conversations

[D57](decisions.md#d57) covers workspace selection, files and access policy. [D58](decisions.md#d58) compares conversation ownership, reuse and branching. Queueing and steering decide delivery; they do not select a workspace or imply a conversation fork. These are independent choices.

**Design review for rating. All four alternatives and their YAML are proposals. No option is selected.** The choice is who owns a second conversation when a person asks a question mid-run. Each design lets workflows name the same workspace and lets a receiving plugin choose among several kinds of input. Decide separately whether an answer can use tools, edit files, outlive the main run, or return context to it.

| Option | Where “Why this check?” goes | What the operator can follow | Relative implementation effort |
|---|---|---|---|
| A. Run-owned sessions | A second session on the existing run | One workflow timeline with simultaneous conversations | Medium. New session scheduling inside a run |
| B. Answer workflows | An ordinary linked run, reusable per thread | Separately inspectable, cancellable response work | Low–medium if existing run execution is reused |
| C. Addressable history tree | A child at a chosen point in conversation history | Several paths from the same message | Highest. Durable ancestry and checkpoint retention |
| D. Plugin-owned conversations | A plugin selects a saved session and requests one admitted turn | Plugin-defined thread continuity across workflows | Medium–high. Small engine vocabulary, more plugin recovery work |

~~~text
instance + work owner + opaque work identity + workspace name
                             |
                       workspace files <---- runner mounts in container(s)
                             ^
                             | can open the same workspace
                  workflow run A       workflow run B
                       |
                 session history at message M
                       |------------------+
                 parent continues     fork at M
~~~

In these examples, `callerThread` is source-private routing: the source maps its external thread to an opaque engine session or run handle. The YAML keys in these examples are illustrative configuration fields for selecting workflows, workspaces and conversation modes; final field names are not chosen. They are distinct from receipt keys for retry identity. Continuing a session contributes to its main history. A side branch leaves the parent unchanged unless its result is explicitly returned or promoted. Retaining or discarding that branch is separate from workspace files: discarding conversation context does not roll back file changes.

### Contracts shared by all four options

**File identity.** Resolve YAML such as `workspace: repair` against the full identity in the chart. The authorized opaque work handle includes the source account or repository binding that issued the work identity; a plugin name and item number alone are insufficient. Two owners’ item 7s resolve separately. A source-free start allocates a work identity and explicitly passes its handle to related runs. A workspace selects files, a session selects conversation history, a run pins a workflow execution, and a container supplies an execution environment. Each can have a different lifetime.

**What concurrent readers see.** One candidate policy gives a BTW question a captured conversation prefix, zero tools and no workspace mount, and gives a durable responder provider-enforced read-only access, such as a read-only mount. These access defaults remain open under D57. A live read can see an edit in progress. For a reproducible check or answer, request an immutable file revision or hold the writer out for the whole read. Shared writes require one fenced writer lease across runs and containers. For independent writes, request a runner-supported isolated snapshot at a specified **file** checkpoint. A conversation fork alone leaves files where they are. Git is optional. Returning a patch or answer is explicit, and applying it requires a new authorized write or input on the parent. There is no automatic Git merge or transcript rewrite.

**Handoff and recovery.** The opener retains the workspace identity, provider and last durable revision. Before releasing a writer, quiesce commands, flush or sync back changes and persist the provider’s exact revision receipt. The next opener fences the old writer by actually stopping or quiescing its process, then remounts or transfers that revision before executing. A provider that cannot enforce this refuses shared writes. A surviving local directory may suffice if the provider can verify it. Missing snapshots, ambiguous sync or unenforceable read-only access block the requested operation with a reason. A YAML flag alone cannot protect files.

**When an input arrives.** During an agent turn, queue for the next eligible turn, steer a specific live turn with harness acknowledgement, or admit a concurrent responder. During checks, queue for later or answer alongside the check under its file-consistency policy. During a wait, only an input correlated to that wait can satisfy it. An unrelated question leaves the wait open. A finished run can have a late answer under an explicit D48 policy. A stopped or archived run never resumes implicitly. Cancellation targets a call, session or linked run explicitly. Record the outcome and reconcile already-started writes or posts before retrying.

**Acceptance and cost.** Persist the caller’s stable key before dispatch and bind it to the full request, including target, mode and checkpoints. Identical retries return the original receipt even after completion. Conflicting reuse is refused. Record consumption, answer production and external publication separately. Only the plugin stores the external thread, event version, operation ID and posting receipt. After a lost acknowledgement it looks up the operation before reposting. Restart scans accepted unfinished work. For a live steer with uncertain acknowledgement, reconcile with the harness or report uncertainty before redelivery. A BTW receipt may retain status and usage while its text stays outside durable conversation history. If ephemeral text disappears on restart, surface interruption.

**Admission and model choice.** Each responder selects an agent and its configured model and harness. Pin that definition, the workflow version and the checkpoint at acceptance. Before starting or retrying any turn, check current credentials, admission policy, concurrency and measured usage against applicable run, work and instance limits, including sibling runs. Record reported usage once per attempt. Concurrent turns and delayed measurements can overshoot a spend limit. Unsupported requests receive reasons. Across harnesses, choose a fresh session or explicitly seed one with permitted transcript content, recording its source and any omitted context. A model change within a harness also requires adapter support for inherited history.

**Who creates the child session?** In A it belongs to the run, in B to the answer run, in C to a history branch and in D to a plugin-selected thread. All four delegate creation to the harness adapter. The engine records generic lineage: parent, exact checkpoint and child handle. The adapter may invoke a native fork command or clone supported session data under a fresh native identity. It preserves parent metadata, working-directory references and compaction boundaries, copies past tool results without executing calls, and obtains fresh permissions for future turns. Before creation it records an idempotent fork key. Before acknowledging it saves the key-to-native-child mapping. On retry it reconciles an interrupted creation or reports uncertainty. A latest-only adapter may fork the exact saved tip; it refuses an earlier message unless it can reconstruct that prefix faithfully.

### A. Give one run several sessions

~~~yaml
workspace: repair
on:
  comment:
    update: queue
    urgent: steer
    question: btw
    discussion: thread
    explore: fork
sessions:
  thread: { key: callerThread, agent: reviewer, files: readonly }
  fork: { from: selectedMessage, files: shared }
~~~

“Why this check?” gets an immediate context-only answer. “Keep discussing it here” opens a durable run-owned session. The source privately maps its thread to an opaque session handle. It can read files while the implementation continues. “Explore from before validation” creates another session from the chosen message. Editing shared files waits for the writer lease.

Reuse the run ledger, pinned graph, session opener and existing aside admission. The engine gains per-session scheduling, cancellation and result correlation within one run. The plugin maps destinations and posts replies. The runner enforces mounts and leases. This is the shortest path to one operator timeline, but a check, wait and concurrent answer must settle independently against the same run record.

### B. Compose ordinary workflows around a shared workspace

~~~yaml
# implementation workflow
workspace: repair
on:
  comment:
    update: queue
    urgent: steer
    question: btw
    discussion: { start: answer, reuse: callerThread }
    explore: { start: answer, history: selectedMessage, files: snapshot }
---
# answer workflow
name: answer
workspace: repair
steps:
  reply: { agent: reviewer }
~~~

A reviewer’s first discussion can start an answer run with the originating work handle and, under a read-only policy, read-only files. A second comment in that thread queues on that answer run. Another thread can answer concurrently. The ephemeral question uses one admitted tool-free turn. An exploration starts a linked run with the selected conversation checkpoint and a separately selected file revision.

Reuse run start, input, wait, cancel and pinned workflow loading. Start the answer run idempotently with the same scoped work handle and shared limits. The source plugin stores the external thread, originating run and opaque answer-run key together, and owns related-run mapping, results and cleanup. The engine owns each run lifecycle and admission. Omit D45’s `parent` field: D45 validates a waiting parent and wakes it on completion. The originating workflow continues independently. Making this link an engine-owned parent relationship would reopen D45. The runner enforces access and snapshot support. Ordinary responders bring ordinary run visibility and some extra records. Use the existing workflow executor for both plain and Git-backed work. Extending the separate plain driver into another response runtime would erase this option’s simplicity advantage.

### C. Make conversation checkpoints addressable

~~~yaml
workspace: repair
history:
  retain: branches
on:
  comment:
    update: { queue: current }
    urgent: { steer: activeTurn }
    question: { btw: selectedMessage }
    discussion: { branch: callerThread, from: selectedMessage }
    explore: { fork: selectedMessage, files: snapshot }
~~~

Select the message before validation and ask two reviewers to explore different approaches. Each begins with that prefix. Navigation selects a path to inspect or continue. A fork creates an independently resumable session. The original path and subsequent messages remain accessible. Selecting an old message cannot restore yesterday’s files without a separately retained file revision.

The engine indexes immutable message references, ancestry, named heads and per-head turns. The harness resolves supported native or cloned checkpoints. The plugin binds external threads to heads. The runner owns file revisions. Existing saved session IDs and fork flags are a starting point. They lack a general address for an earlier message. Choose C when revisiting arbitrary history is a primary product promise worth the retention and adapter cost.

### D. Let the receiving plugin own conversation continuity

~~~yaml
workspace: repair
on:
  comment:
    update: { input: queue }
    urgent: { input: steer }
    question: { turn: ephemeral, tools: none }
    discussion: { turn: resume, key: callerThread }
    explore: { turn: fork, from: selectedMessage }
    late: { turn: resume, key: callerThread }
~~~

A reviewer returns after implementation finishes. The plugin finds its saved conversation handle and asks for one turn against the pinned context. The same conversation can follow the work into a second workflow if explicitly bound. A plugin that only accepts updates needs no session map.

Reuse plugin-private storage and typed request handlers. The plugin owns conversation selection, turn ordering and retries. The engine offers a single admitted session-turn operation with a durable receipt and cancellation. The harness owns transcript storage, and the runner owns mounts. This gives integrations the most autonomy. It also makes equivalent behavior across sources harder to maintain. Execute turns through existing session execution and policy gates. A plugin scheduler that starts harness processes itself would duplicate the runtime.

### What changes in the decision map?

At integration HEAD `0adad7da`, `run.input` queues keyed text, wakes waiters and pokes the instance. Caller-scoped `run.input.read` reports queued, delivered or refused. Delivered establishes consumption only. Live steer is refused. The plain opener has a per-run directory and exclusive lease. For a resumed fork the session launcher copies the saved home. Claude maps the request to `--resume … --fork-session`, Pi to `--fork`, and OpenCode to `--session … --fork`. The Codex adapter resumes the original native ID and ignores `spec.fork`. A copied home alone proves neither a distinct native child nor arbitrary-checkpoint support. The last supplied full-check baseline is `0bffd9d8`. The earlier D2 replacement note predates read/wake and remains an engineering proposal.

Pi provides same-session tree navigation and separate-session forks. Claude provides a concurrent tool-free BTW outside the main transcript and a separate transcript-branch operation. Their conversation commands imply no filesystem snapshot. Claude documents worktree isolation separately. [Pi sessions](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sessions.md), [Claude BTW](https://code.claude.com/docs/en/interactive-mode#side-questions-with-btw), [Claude sessions](https://code.claude.com/docs/en/sessions#branch-a-session), [Claude worktrees](https://code.claude.com/docs/en/common-workflows#run-parallel-sessions-with-worktrees)

**Recommendation for rating: B first.** Start with linked, read-only answer runs and keyed queueing. This reuses ordinary run execution and gives each thread an independent lifecycle. Next expose tool-free BTW and latest-checkpoint forks only on adapters that can honor them. Add arbitrary checkpoint selection and tree navigation if the history-depth vote warrants C’s retention cost. Each stage can stand on its own.

**Product votes:** rate A ___ / B ___ / C ___ / D ___ out of five. Separately choose the ordinary comment default (queue, BTW or durable response), required history depth (latest saved turn or any retained message), and D48 default (original-run answer, linked answer run or visible skip). D2 keeps routing with the receiving plugin. D46 keeps the request name and reopens its delivery modes and outcomes. Keep normal intake on `run.tell` pending reply, refusal and crash-retry parity. D10/D40 govern workspace ownership and enforcement. All four fit either D53 outcome and leave the handler declaration in D56 to its separate clarification. Receipt encoding, lock storage and wake mechanics are engineering choices.
