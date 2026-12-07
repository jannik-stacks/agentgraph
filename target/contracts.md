# Contract closure

These declarations describe the target, not shipped runtime behavior. The accepted-work and usage packet is a proposal, not a frozen runtime contract. The committed `setup(handle)` syntax remains a temporary baseline; [D56](decisions.md#d56) is open. [D8](decisions.md#d8) remains open too: admission must finish before every chargeable session, preserve all blockers and the current step, and reject at equality. No live interrupt mechanism is selected here. The workflow extensibility choice in [D53](decisions.md#d53) is still open.

## Run identity

`Subject` is the pair `{ plugin, id }`. `run.start` accepts an optional subject, `run.list` filters by that complete pair, and `RunView` preserves it. A folder item `7` and a GitHub item `7` are different subjects. Omitting the filter lists all runs in the instance; omitting the subject starts a run whose result remains in engine history. The caller must be authorized for the subject before any effect.

An optional `parent` on `run.start` names an existing waiting run in the same instance and with the same subject. A child of a subjectless parent is subjectless too. Acceptance validates these conditions under the parent lock. The engine saves the association and delivers the child's saved outcome through that association; integration policy decides whether to request a child. [D45](decisions.md#d45) and [D54](decisions.md#d54) remain the authority for these invariants.

## Saved definitions

Each private run record stores a `DefinitionSnapshot`: its content hash, entry file path and exact file contents. This is part of the run's authoritative record, with no second registry required. `RunView` exposes only its hash and entry path. It includes the workflow and all referenced instructions and workflow-owned scripts required to interpret and execute that workflow. Paths are relative to the definition root. Installed plugin binaries, credentials, command interpreters and files supplied as task input remain outside this snapshot.

Recovery uses the saved files even when their source files have changed or disappeared. A missing or hash-mismatched snapshot is a visible refusal requiring migration or operator action; it never falls back to the current definition. Referenced files outside the definition root must be copied into the definition before accepting a new run.

`run.restart` without `definition` keeps the saved snapshot. An explicit `definition` is the content hash of a definition loaded by the current process. The engine must resolve, validate and save its exact contents before accepting the restart; an unknown hash is refused. This proposed hash spelling supplies the deliberate version choice in [D18](decisions.md#d18), not automatic adoption during recovery.

## Accepted work

`AcceptedOperation` replaces the incomplete continuation list inside the same authoritative run record. The engine saves the caller, stable caller key, request tag and decoded serializable input before acknowledging acceptance or starting effects. Its opaque operation `id` remains stable after restart. Within an instance and run, the same caller and key find the same operation; changed request or input is refused. `operation.read` uses that caller-scoped key and returns the saved operation after a lost reply. The engine also uses the stable operation ID as `RequestContext.operation` while dispatching its work.

`run.check` now requires `work: { plugin, revision }`. The plugin owns the opaque immutable revision and must retain the exact input needed to restore it, including working changes. A moving branch or path is insufficient. The saved accepted input and result bind to this identity. Work may not change while checking it; a different revision needs a different handoff key. The engine compares identities without interpreting Git or other revision formats.

The operation's `state` is a discriminated union. Accepted has no progress yet; running has serializable progress; waiting retains progress and a visible reason. Completed has a saved success or error result and `pendingNotifications` containing exact request inputs and stable keys. Cancellation after acceptance completes with a saved error reason once owned cleanup finishes. Progress and results remain plugin-neutral data.

Saving a completed result, applying its run transition once, and recording pending notifications form one atomic commit boundary in that run record. A completed state therefore means its transition was applied; there is no separate boolean that can disagree. Pending entries are removed after the receiver acknowledges them. A lost reply can cause retry with the same notification key. Recovery reuses saved results before executing remaining work. An unknown external outcome waits for the owner's inspection or receipt rather than assuming it is safe to repeat. Storage layout and transaction implementation remain private, as required by [D9](decisions.md#d9).

The `runFolderChecks` showcase in [identity-examples.ts](identity-examples.ts) starts one owned folder run, submits checks for an immutable folder input, and reads their saved operation. Repeating it after restart retains both handoff keys. `recoverAcceptedChecks` supplies the common check/recovery path. It is an illustrative caller, not an implementation of crash recovery. Runtime acceptance still requires the crash-window tests in the migration plan.

## Measured usage

`UsageSample` identifies a cumulative measurement for one run and session with a stable sample ID and an RFC 3339 UTC timestamp. The RFC 3339 format is a semantic requirement; the current `at` schema checks only that the string is nonempty. Its counters describe that session through that timestamp, not a delta to add repeatedly. Measurements are nonnegative and may only advance for a session. Prices, time windows and aggregate storage belong to the budget plugin.

The engine saves `UsageEntry` records with their runs before exposing a cursor. Reads and observation project this authoritative data; they do not own a second event store. Cursors must preserve a complete read boundary across process restarts. How that ordering works over independently committed run records remains unresolved; these declarations do not prove it or choose a storage or locking mechanism.

The implementation must prove that a write delayed past a returned watermark cannot be skipped. The required regression delays one run's write, commits another run's sample and reads a watermark, then completes the delayed write and restarts. Reading and observing from that watermark must still deliver the delayed sample.

`usage.read` returns committed samples after an opaque instance cursor and a cursor identifying its complete read boundary, including an empty page. `usage.observe` starts after that boundary and replays any samples committed before its live subscription. Observation may repeat samples after reconnect; consumers deduplicate by sample ID and save their aggregate with the cursor. Sample IDs are unique within an instance. A session's final measurement is recorded even if the command fails. A cursor that can no longer be replayed is refused rather than silently skipping history.

`readBudgetUsage` illustrates the intended history-to-observation call sequence through the same cursor. Its gapless behavior remains subject to the ordering proof above. These proposed requests describe the replay and observation boundary in [D21](decisions.md#d21); it does not choose a [D8](decisions.md#d8) live interruption mechanism. Cross-run aggregation and admission behavior remain runtime/plugin work.
