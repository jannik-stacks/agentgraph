# Design questions and checks

These rows show the design choices and the checks that exercise them. Each row says whether the question is decided, with a link to the decision. Open ones are also in the [pick list](README.md#needs-your-pick). The checks describe proposed tests (inferred).

## Issue sweep

| Question | Options and affected seams | What would settle it |
| --- | --- | --- |
| U1. What wakes a finished run when only the base branch moves? | **Decided by the simpler-option rule.** The engine retains a narrow timer for base changes because a finished run can need checks without a new tracker event. | The prototype passed 276 of 280 tests. Three cleanup tests saw redundant tracker reads. One triage test observed a changed read-after-write. Reproduce all four with read counts and ordering. Move only the base of a finished run, restart before delivery, and require one end-check pass. Exercise cleanup and retry scheduling on an idle instance before retiring the sweep. |

## Run identity and delivery

| Question | Options and affected seams | What would settle it |
| --- | --- | --- |
| U23. Does the engine need a subject? | **Decided ([D54](decisions.md#d54)).** Each run saves the owning plugin and item ID, and locks and lookups use both. | Start two runs for the same item from different deliveries. Use the same local ID in another plugin. Restart, list both runs for the first item, route replies to their threads and refuse a foreign write. Keep the pair only if the caller and its saved mapping cannot do all three. |
| U2. Where does a reply go without an external subject? | **Decided ([D42](decisions.md#d42)).** A run without an item keeps its answer as its result. Nothing is posted. | Start once without a subject and once from a review thread. Lose the receipt after posting and retry. Owner picks what the caller sees without a thread. |
| U3. Can two sources run in one instance? | **Decided ([D5](decisions.md#d5)).** Several trackers can be loaded at once. Each handles its own items, and two handlers for one request fail at startup. | Load both sources, restart with their order reversed, then remove the original owner. Show one accepted start and zero redirected writes. |
| U4. Which workflow version resumes old work? | **Decided by you ([D18](decisions.md#d18)).** Keep the starting definition and content hash across process restarts. Workflow edits need a full process restart; deliberate run restart may adopt a new version. No hot reload. | Change a route and prompt, restart with the original files gone, and recover the original definition. New admissions use the reloaded version. Keep current credential and admission checks. |
| U5. Does a child need a durable parent field? | **Decided ([D45](decisions.md#d45)).** `run.start` takes an explicit `parent`, and the engine checks it exists, waits and belongs to the same item. | Crash after the child starts and before the parent saves its wait. Recover both a triage child and a conflict resolver with one parent wake. |
| U6. Who owns responses after completion? | **Open, your pick ([D48](decisions.md#d48)).** The original run answers late comments (recommended), a new run answers, or nobody does. | Deliver one late review comment with the PR open and one after merge. Compare thread, spend, discarded edits and final state. Owner picks whether post-completion replies are required. |
| U16. Which name tells callers who takes the text? | **Open, your pick ([D46](decisions.md#d46)).** `run.answer` (recommended), `run.input`, or keep `run.tell`. | The owner picks a name after reviewing the state rules in [D46](decisions.md#d46-input-request-name). |

## Plugin contracts

| Question | Options and affected seams | What would settle it |
| --- | --- | --- |
| U25. Where should plugin authors import the SDK? | **Decided by the simpler-option rule.** The SDK is a package sub-export because a plugin can use the engine version it already installs. | Compile an external tracker and runner against the packed entry. Identify a caller that needs a separate install or version before splitting the package. |
| U21. Does a sandbox runner need its own plugin kind? | **Decided by the simpler-option rule.** The sandbox runner is an ordinary plugin. [workspace.open](names.md#name-workspace-open) returns the directory and tool relay or refuses with a reason. One real open covers validation and allocation. | Refuse an unsupported graph before allocation. Open a supported workspace, call a tool directly, interrupt a command and close after reconnecting. Check whether ordinary handlers can enforce ownership and release every resource. |
| U18. Does a harness need a special contract? | **Decided by the simpler-option rule.** A harness handles the ordinary prepare and finish requests as a pair because the engine needs both to run an agent. | Compare two harnesses. Check what the engine must know to launch each command, read its result and report a rejected login. |

### Visitor access

**U19. Is Studio the only service that needs a visitor identity?** **Decided by you ([D51](decisions.md#d51)).** Studio keeps its own login check, and each plugin with its own port checks its own visitors. Today: Studio checks HTTP requests and live connections. It uses signed cookies or a bearer token and can ask the selected plugin to check a login. Actions receive the visitor identity. A page reader receives data readers without a visitor identity. The secret used for plugin calls identifies the caller on a different connection. <!-- code: studio/auth.ts studio/fixtures.ts studio/plugins.ts src/services.ts src/serve.ts -->

| Option (inferred) | Who checks a visitor | What would settle it |
| --- | --- | --- |
| Built into Studio | Studio owns login, sessions and checks on its routes. | Exercise a page read, a label change and a live connection with an expired session. |
| Express-style [middleware](names.md#name-middleware) | Each check can admit, refuse or pass the request to the next check. | Identify two checks that need to compose. Define their order and what happens on refusal, including a live connection. |
| Per plugin | Each plugin that publishes a port chooses its own sign-in. Studio can keep its existing gate. | Open Studio and a second plugin on separate ports. Decide which visitors may use each and whether either service must pass a visitor identity to the engine. |

### Studio process

**U20. Who starts Studio?** **Decided ([D52](decisions.md#d52)).** The engine starts Studio as a plugin. Restart each side in turn. Decide whether Studio must stay up while the engine is down and how it finds the right instances after reconnect.

## Execution and storage

| Question | Options and affected seams | What would settle it |
| --- | --- | --- |
| U22. Should plugins register step kinds? | **Open, your pick ([D53](decisions.md#d53)).** Three step kinds only, or plugins can add more (recommended). | Resume a wait after restart, cancel an active command, and fail a check after a plugin reports success. Decide who stores resume data and which tool grants a custom kind needs. |
| U24. Who releases a workspace after the engine crashes? | **Decided by the simpler-option rule.** The engine asks the opener to reclaim workspaces without a live run on restart because recovery can reuse saved ownership without a lease timer. | Kill the engine after open and before it records the reply. Restart beside a live run. Verify only the orphan is reclaimed and repeating close is safe. |
| U7. How can a workspace close after configuration changes? | **Decided by the simpler-option rule.** The engine records the opener because a configuration change must still release the original workspace. | Disconnect a remote runner, reorder providers and cancel. Prove the original owner releases the directory once with a fresh cleanup signal. |
| U17. Should callers name a session when interrupting work? | **Open, your pick ([D47](decisions.md#d47)).** The word table recommends `run.interruptAttempt`, because a step may have no agent session. | Compare cancellation of a command with cancellation during agent work. Decide which object the caller needs to identify. |
| U8. How much streamed output survives a disconnect? | **Decided ([D49](decisions.md#d49)).** Each output line is numbered, and the runner keeps all lines until the workspace closes. | Interrupt at a line and again at exit. Reconnect and verify ordered output, one terminal exit and a visible retention failure. |
| U9. How does a rejected login reach the operator? | **Decided ([D13](decisions.md#d13)).** Fail clearly through normal engine state; GitHub posts a comment and updates persistent issue and pull-request status. No probing or automatic recovery. | Reject model access and verify the same safe reason reaches the saved run, comment and sticky status, including delivery retry. |
| U10. Who retains files after delivery? | **Decided ([D14](decisions.md#d14)).** The runner owns workspace files and the receiving plugin chooses its copies' retention. The engine releases transient transfer bytes after receipt or abandonment. Existing archives stay ([D55](decisions.md#d55)). | Deliver a PNG to local and served plugins. Fail delivery before receipt, verify temporary cleanup and meaningful trace metadata, and keep source files under runner policy. |
| U11. How do policies check, interrupt and resume work? | **Open, your pick ([D8 and C1](decisions.md#d8)).** A: returned limits and engine watches; B: admission reasons and plugin interrupts (recommended); C: no-result hooks and plugin commands. | Reach a budget before a new session and during one. Raise the trusted label limit while another policy still blocks. Recover after restart and refuse a stale-session interrupt. |
| U12. How do daily and weekly budgets react across runs? | **Decided by you ([D21](decisions.md#d21)).** A plugin aggregates timestamped usage increments with durable totals and replay position. Graph-level instance settings need no per-step budget keys. The usage observation seam remains to build; D8 enforcement remains open. | Use concurrent runs and repeated or missed samples; cross a day boundary and restart. Restore aggregate state before admission, without counting cumulative samples twice. |
| U13. Which page shapes must cross the plugin boundary? | **Decided ([D50](decisions.md#d50)).** Pages keep their charts, and every chart comes with its numbers as a table. | Render one Results chart and one filtered Bench plot. Verify keyboard access, labels and instance isolation before choosing a larger shape. |
| U14. Can the target workflow describe parallel reports? | **Open, your pick ([D44](decisions.md#d44)).** Keep today's rule, steps with the same `needs` run side by side (recommended), or also add `reads`. | Compile the same two reviewers and downstream consumer. Compare grants, shared checkout, report order and restart at either reviewer. |
| U15. How far should the settings schema reach? | **Decided by the simpler-option rule.** Plugins validate settings at their existing locations because moving the fields adds migration without changing their meaning. | Port the most nested check and agent settings from a real graph. Require equivalent errors for unknown keys and old files. |

<!-- code: src/run/scan.ts src/run/pull/follow.ts src/run/sync.ts src/run/aside.ts src/tools.ts src/plugins/git/requests.ts -->
