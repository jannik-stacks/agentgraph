# Open questions

Start with the blocked issue sweep. Each row names alternatives and the evidence that would let the owner close the question. Options and proposed acceptance tests are design sketches (inferred).

## Issue sweep

| Question | Options and affected seams | What would settle it |
| --- | --- | --- |
| U1. What wakes a finished run when only the base branch moves? Replacement is blocked. Intake hooks emit nothing for that event. | A base-move plugin hook could pass a changed revision to a handler that calls [run.check](names.md#name-run-check). A git plugin watcher could poll [git.readHead](names.md#name-git-readhead), persist its last revision under [files.dir](names.md#name-files-dir) and issue the same keyed check. A narrowed engine timer could retain [due](names.md#name-due), list saved runs through [run.list](names.md#name-run-list) and schedule checks only for eligible runs. | The prototype passed 276 of 280 tests. Three cleanup tests saw redundant tracker reads. One triage test observed a changed read-after-write. Reproduce all four with read counts and ordering. Move only the base of a finished run, restart before delivery, and require one end-check pass. Exercise cleanup and retry scheduling on an idle instance before retiring the sweep. |

## Run identity and delivery

| Question | Options and affected seams | What would settle it |
| --- | --- | --- |
| U23. Does the engine need a subject? | Persist the owning plugin and item ID, or let the starting plugin look up the item from the start retry ID alongside instance and workflow. | Start two runs for the same item from different deliveries. Use the same local ID in another plugin. Restart, list both runs for the first item, route replies to their threads and refuse a foreign write. Keep the pair only if the caller and its saved mapping cannot do all three. |
| U2. Where does a reply go without an external subject? | Keep results in [run.history](names.md#name-run-history), or require a tracker-owned [thread](names.md#name-thread) for a public post and return [Refused](names.md#name-type-refused) when missing. | Start once without a subject and once from a review thread. Lose the receipt after posting and retry. Owner picks what the caller sees without a thread. |
| U3. Can two sources run in one instance? | Give each a distinct request behind an explicit composing [instances.changed](names.md#name-instances-changed) handler, or require separate instances. Check the saved [Subject](names.md#name-type-subject) before writing. | Load both sources, restart with their order reversed, then remove the original owner. Show one accepted start and zero redirected writes. |
| U4. Which workflow version resumes old work? | Pin the starting [version](names.md#name-version), allow explicit live [updates](names.md#name-updates), or keep following the configured graph. | Change a return step while waiting, then resume and restart. Compare reports, checks and old checkpoints. Owner picks the intended results. |
| U5. Does a child need a durable parent field? | Recover through [origin](names.md#name-origin) and the start [key](names.md#name-key), or validate [parent](names.md#name-parent) on start. | Crash after the child starts and before the parent saves its wait. Recover both a triage child and a conflict resolver with one parent wake. |
| U6. Who owns responses after completion? | Keep an aside under [session.checked](names.md#name-session-checked), or have a tracker start a separate workflow with [run.start](names.md#name-run-start) and a stored [thread](names.md#name-thread). | Replay one late review comment with the PR open and one after merge. Compare thread, spend, discarded edits and final state. Owner picks whether post-completion replies are required. |
| U16. Which name tells callers who takes the text? | [run.answer](names.md#name-run-answer), [run.input](names.md#name-run-input) or [run.tell](names.md#name-run-tell). | The owner picks a name after reviewing the state rules in [D46](decisions.md#d46-input-request-name). |

## Plugin contracts

| Question | Options and affected seams | What would settle it |
| --- | --- | --- |
| U25. Where should plugin authors import the SDK? | Prefer a sub-export of the engine package. A separate package could have its own dependencies and release cycle. | Compile an external tracker and runner against the packed entry. Identify a caller that needs a separate install or version before splitting the package. |
| U21. Does a sandbox runner need its own plugin kind? | Recommend an ordinary plugin with open, streamed command and explicit close requests. Prefer a check-only open at startup over waiting for the first real open to refuse. Require direct tool calls through the relay. See [where commands run](README.md#where-commands-run). | Refuse an unsupported graph before allocation. Open a supported workspace, call a tool directly, interrupt a command and close after reconnecting. Check whether ordinary handlers can enforce ownership and release every resource. |
| U18. Does a harness need a special contract? | Require [session.prepare](names.md#name-session-prepare) and [session.finish](names.md#name-session-finish) as a pair, or let a plugin register ordinary handlers. | Compare two harnesses. Check what the engine must know to launch each command, read its result and report a rejected login. |

### Visitor access

**U19. Is Studio the only service that needs a visitor identity?** Studio checks HTTP requests and live connections. It uses signed cookies or a bearer token and can ask the selected plugin to check a login. Actions receive the visitor identity. A page reader receives data readers without a visitor identity. The secret used for plugin calls identifies the caller on a different connection. <!-- code: studio/auth.ts studio/fixtures.ts studio/plugins.ts src/services.ts src/serve.ts -->

| Option (inferred) | Who checks a visitor | What would settle it |
| --- | --- | --- |
| Built into Studio | Studio owns login, sessions and checks on its routes. | Exercise a page read, a label change and a live connection with an expired session. |
| Express-style [middleware](names.md#name-middleware) | Each check can admit, refuse or pass the request to the next check. | Identify two checks that need to compose. Define their order and what happens on refusal, including a live connection. |
| Per plugin | Each plugin that publishes a port chooses its own sign-in. Studio can keep its existing gate. | Open Studio and a second plugin on separate ports. Decide which visitors may use each and whether either service must pass a visitor identity to the engine. |

### Studio process

**U20. Who starts Studio?** The engine could start it with a plugin group, or the operator could start it separately and attach it to a running engine (inferred). Restart each side in turn. Decide whether Studio must stay up while the engine is down and how it finds the right instances after reconnect.

## Execution and storage

| Question | Options and affected seams | What would settle it |
| --- | --- | --- |
| U22. Should plugins register step kinds? | Keep three built-ins, or let a plugin register a typed request and return a [step outcome](steps.md). | Replay a wait after restart, cancel an active command, and fail a check after a plugin reports success. Decide who stores resume data and which tool grants a custom kind needs. |
| U24. Who releases a workspace after the engine crashes? | The engine could list the opener's workspaces on restart and close those with no live owner. The runner could instead reclaim them when a renewable lease expires. | Kill the engine after open and before it records the reply. Restart beside a live run. Verify only the orphan is reclaimed and repeating close is safe. |
| U7. How can a workspace close after configuration changes? | Save the opener identity with [workspace.open](names.md#name-workspace-open), or defer reconfiguration until outstanding [workspace.close](names.md#name-workspace-close) calls finish. | Disconnect a remote runner, reorder providers and cancel. Prove the original owner releases the directory once with a fresh cleanup signal. |
| U17. Should callers name a session when interrupting work? | Keep [session.end](names.md#name-session-end), or name the request for the [attempt](names.md#name-attempt) it interrupts. Both take a run ID. | Compare cancellation of a command with cancellation during agent work. Decide which object the caller needs to identify. |
| U8. How much streamed output survives a disconnect? | Keep chunks until workspace close or bound retention and return an explicit gap on [command.replay](names.md#name-command-replay) after an expired [offset](names.md#name-offset). | Interrupt at a line and again at exit. Reconnect and verify ordered output, one terminal exit and a visible retention failure. |
| U9. Who detects recovered credentials? | Provide a harness-specific probe through [ready](names.md#name-ready) for the same [reference](names.md#name-reference), or require explicit [run.resume](names.md#name-run-resume) after a rejection. | Replace the credential while waiting. The next session must use the same execution environment and step, with its retry count intact. |
| U10. Does any consumer need upload retention? | Expose [readFile](names.md#name-readfile) once per session, or let a storage plugin take a durable copy through [upload](names.md#name-upload). Existing retained bytes are a separate owner decision. | Consume a PNG through local and served tools. End the session and test replay. Identify an actual post-session reader before keeping future copies. |
| U11. Can one admission owner represent independent policies? | Compose behind [session.checked](names.md#name-session-checked) or allow local [next](names.md#name-next) handlers. Each must preserve [maximum](names.md#name-maximum) and the blocking reason. | Combine a login blocker, a budget and a live watch. Clear them in reverse order after restart. Compare observable waits and cancellation. |
| U12. What counts against a daily budget? | Compute totals from [usage](names.md#name-usage), [trace.write](names.md#name-trace-write) and owner files, or ask core for a missing durable fact. | Replay a day boundary and a restart with concurrent runs. Check counting once, equality and reported spend after cancellation. |
| U13. Which page shapes must cross the plugin boundary? | Keep [views](names.md#name-views) limited to text and rows or extend [OWNER.page.read](names.md#name-type-owner-page-read) for charts with accessible descriptions. | Render one Results chart and one filtered Bench plot. Verify keyboard access, labels and instance isolation before choosing a larger shape. |
| U14. Can the target workflow describe parallel reports? | Keep adjacent steps with matching [needs](names.md#name-needs), or declare a parallel group and use [reads](names.md#name-reads) for explicit inputs. | Compile the same two reviewers and downstream consumer. Compare grants, shared checkout, report order and restart at either reviewer. |
| U15. How far should the settings schema reach? | Use [definePlugin.settings](names.md#name-defineplugin-settings) at existing locations or retain separate validation for an agent or check whose context is required. | Port the most nested check and agent settings from a real graph. Require equivalent errors for unknown keys and old files. |

<!-- code: src/run/scan.ts src/run/pull/follow.ts src/run/sync.ts src/run/aside.ts src/tools.ts src/plugins/git/requests.ts -->
