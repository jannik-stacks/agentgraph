# Code style

The rules for agentgraph code. If a rule and the code disagree, fix the code or raise the rule.
Don't quietly work around it.

## Philosophy

**Small tools, plain data between them** (the Unix philosophy). The engine runs workflows and nothing
else. Scripts slice and score, and write JSON the studio only reads. Every piece runs from the CLI on its own.

**Simple, not easy** (Rich Hickey, "Simple Made Easy"). Simple means one concept, one role, nothing braided
together. A copied type, an extra option or a compat shim is easy today and tangles the code tomorrow. When a
part underperforms, fix its abstraction instead of cutting or wrapping it.

**Deep modules** (John Ousterhout, _A Philosophy of Software Design_). Storage, git, the sandbox and the
harnesses each hide a lot behind a small interface, and tests sit at that interface. A wrapper that only
renames its callee has to earn its place.

Good code reads well from its types and signatures alone, with bodies that are plain composition. Design at
that level first.

## Types

1. **Derive types, never copy them.** A variant is `Pick`, `Omit`, `Partial`, an indexed access,
   `ReturnType`/`Parameters` or `typeof X.Type` at the use site.
   ```ts
   type Made = { mounts: Mount[]; image: string; network?: string }; // bad
   type Made = { mounts: Mount[] } & Pick<Graph, 'image' | 'network'>; // good
   ```
2. Anything handwritten twice is a red flag: types, schemas, helpers.
3. Schemas first: Effect schemas define graph files and types are inferred.
4. No early names. A one-field variation stays inline; a pair is `{ harness, model }`, not a `Point`.
5. A new type name needs a reason. If only one place uses it, inline it.
6. Options that apply to one case belong to that case: a union on `kind`, not a bag of optional fields.

## Naming

7. Exported functions start with a verb from the fixed set in `docs/patterns.md#names` (`parse`,
   `compile`, `format`, `make`, `get`, `find`, `read`, `write`, `run`, ...).
8. `is` returns a boolean, `why` returns a reason or undefined: `isAgentBranch`, `whyUnpushable`.
9. No `Of`, `For` or `From` anywhere in a name: `splitTraceIntoVisitedSteps`, not `visitsOf`; `parseSetupLabels`, not
   `envOfLabels`. A preposition right after the leading verb is fine: `waitForLock`.
10. Types and components are a qualifier plus a noun: `RunLink`, `DiskCacheEntry`, never `Mark` or `Item`.
11. Spell words out: no `Repo`, `Dep` or `Cfg` in type names. The allowed abbreviations are
    `Dirs`, `Ms`, `Id`, `Url`, `Json`, `Sha`, `Ast`, `Api`, `Cli`, `Pid` and `Env`.
12. Name what a thing is for, not what it holds: `SharedMount`, not `DependencyVolume`.
13. Type suffixes mean one thing each: `Spec` is an input describing what to make, `Result` what one action
    hands back, `Entry` one keyed record of a cache, store or log, `Settings` configuration (never Config or
    Options), `Point` a position, `Lookup` a value for a key, and `XWithY` a pair. There is no `Index` or
    `Map` suffix.
14. Core code in `src/` uses the short terms from `docs/index.md#terms`. Edge code (bench, tune, studio,
    `bin/`, graph scripts, test doubles) uses long, self-explaining names.
15. Edge types never take a core word: `TuneProposerResult`, not `Proposal`.
16. One word per concept, one export per name. Retired words, each with a clearer word to start from, are
    listed once in [src/retired.ts](src/retired.ts); lint, the loader and the agentgraph example's checks read that
    list. The lint asks for a clearer word rather than a one-for-one swap. A word without a `text` pattern
    is retired for names only, since text keeps other meanings of it (git's `core.bare`, `stacks-core`, a `timestamp`).
    `retired-word` checks every declared name, locals, parameters and destructured names too, word by word.
17. Don't overload taken words: session is a harness session, run is one workflow execution, no `core`,
    no export named like an Effect or platform type (`TokenScope`, not `Scope`).

## Comments and docs links

18. No code comments. The one exception is `// UNEXPECTED: <what and why>`. TSDoc goes only on the published
    surface, the names the `package.json` `exports` entries export (`src/plugin.ts`, `src/trackers.ts`,
    `src/runners.ts` and what they re-export): a short statement of what it does, plus `@example` or `@throws`
    where it helps. Lint directives, knip's `@internal` and `@public`, `@vite-ignore` and a shebang stay.
19. Explanation lives in `docs/`. A claim links to its code with a hidden `<!-- code: src/run/settle.ts#writeProposals -->`,
    never a visible `workflow.ts#load`.
20. Links are checked both ways: `bin/refs.mjs` fails on dead ones, and review checks the docs when
    linked code changes.
21. Docs show the defining parts (types, signatures, short excerpts), not whole files.

## Simplicity and reuse

22. Plan first: two to four options as types and signatures, ranked by lines and complexity. Pick the
    simplest.
23. Design structural changes twice, have another model challenge the pick, then build.
24. Smallest correct change, but holistic: wire both sides and miss no caller.
25. No option, field or layer the data doesn't demand. Not needed now means removed. A needed part that
    works badly is different: fix its implementation or abstraction instead of cutting it, so a reduce pass
    removes only what nothing needs.
26. Search before adding a function: `rg` the verb and the noun, check Node and Effect.
27. Delegate: a built-in or maintained library (`util.parseEnv`, `Effect.timeoutOrElse`, LiteLLM) beats our
    own code.
28. One source of truth: `src/` owns logic; CLI, studio and API are thin wrappers.
29. Work the model doesn't need to know about is plain engine code.
30. Storage, git, sandbox and harnesses are deep modules with small interfaces.
31. Replaceable parts are plugins with small adapters, and ours use the same seam anyone else would.
32. No compat code: no old-name tables, legacy defaults or old-shape readers. Git history is the reference.
33. End every implementation with a reduce pass: un-export unused, drop aliases, delete dead code, merge
    exact copies.

## Layout

34. `src/` is production code only. Test doubles live in `tests/doubles/`, named after the file they
    replace. Tests assert outside loops and branches: one `it.each` row per case, or collect the results
    and assert once.
35. Layer folders; imports only go down; no cycles.
36. The engine repo holds the engine and one minimal example. A repo's graph lives in its `.agentgraph/` folder or in a
    `<repo>-agentgraph` repo.
37. The engine is the process that drives runs; a runner is where its commands run (`local`, `box` or a plugin).
    Keep them apart.
38. Everything runs through plain npm scripts and the CLI. Agent instructions live in `AGENTS.md`; there
    is no `CLAUDE.md`, not even a stub.

## Workflow and config fields

39. Fields users type stay short (`back`, `until`, `tries`, `checks`, `judge`); types may qualify them
    (`CheckJudge`).
40. Values read as words: `session: fresh | same`.
41. Every field is explainable in one sentence, or it goes.
42. Borrow shapes people know, such as GitHub Actions `on:` and cancel-in-progress.
43. A workflow file compiles to one checked state machine; unknown keys fail with their path.
44. Config stays minimal and safe, with nothing hackable in it.
45. Workflow and check edits need evidence from traces; without it they are a proposal.

## Lint and enforcement

46. If a tool can check a rule, a tool checks it. This is the one list of what tools enforce. The `bin/` tools,
    oxlint, knip and tsc run in `npm run check:static`; the agentgraph example's script checks run there through
    `sh bin/precommit.sh`; `tests/docs.test.ts` runs with the tests.

    | Rule             | Tool                                     | Fails on                                                                                                                                                                                                      |
    | ---------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
    | 2                | `enum-copy`                              | a copied list of a union's values; a number both `src/` and a graph script hold                                                                                                                               |
    | 6                | `code-shape`                             | a tagged `Schema.Union` whose members share no tag key                                                                                                                                                        |
    | 7, 9, 13, 16, 18 | `bin/style.mjs` (oxlint)                 | `verb-first`, `no-of-for`, `type-suffix`, `unique-export`, `retired-word` and `no-comment`                                                                                                                    |
    | 16, 38, 55, 59   | `rules`, over the lines a change adds    | prose bans, unicode diagram arrows, retired terms, a `CLAUDE.md`, a two-dot range to `HEAD`, a force push and an `update-ref` without its old sha                                                             |
    | 19, 20, 21       | `bin/refs.mjs`, `tests/docs.test.ts`     | dead docs links and anchors, uncited user-facing names, an unclosed code block, a code anchor inside one, the plugin example drifting from `tests/fixtures/docs/plugins.ts`, an undocumented `run.json` field |
    | 20               | `docs-sync`                              | a new schema of a user-written file that no docs page names                                                                                                                                                   |
    | 20               | `bin/commands.mjs`                       | a documented command, npm script or flag that does not exist                                                                                                                                                  |
    | 24               | `propagation` (warn)                     | a renamed or removed name still used elsewhere                                                                                                                                                                |
    | 25, 48           | knip, `bin/fields.mjs`, `unused-exports` | unused files, exports and dependencies; a schema field `src/` never reads; an addition nothing wires in                                                                                                       |
    | 34               | `test-guards`                            | assertions in loops and branches, tests of code still there a change drops without a reason, and assertions that pass whatever the code does                                                                  |
    | 35               | oxlint `import/no-cycle` and import bans | an import cycle or an import that goes up a layer                                                                                                                                                             |
    | 55               | `bin/diagrams.mjs` (warn)                | a misaligned diagram                                                                                                                                                                                          |
    | 60 to 64         | `bin/ratchets.mjs`                       | a count over its number in `bin/ratchets.json`, or under it until `--write` lowers the number                                                                                                                 |
    | 65               | oxlint `no-restricted-globals`           | a `fetch` or `globalThis.fetch` in `src/` or `harnesses/` outside the allowlisted files                                                                                                                       |
    | 57               | `bin/commit-msg.mjs`                     | a commit message that is not one conventional subject with a short body                                                                                                                                       |
    | 58               | `hygiene`                                | a home folder, a private email or a denied word in what the bot publishes                                                                                                                                     |
    | all code         | `lint`, `types`, oxfmt, tsc              | lint errors on added lines, unformatted files and type errors                                                                                                                                                 |
    | studio           | `code-shape`                             | a component defined inside a function, an eagerly loaded route and the studio UI rules                                                                                                                        |

47. Old naming violations sit in `bin/style-baseline.txt`; comments have no baseline. `node bin/style.mjs --write`
    only removes the entries a change fixed. A new exception is a line added by hand, with its reason in
    [Exceptions](#exceptions), so review sees it.
48. A setting nothing reads can't exist: knip and static analysis run after every big change.
49. Checks name exact tools and commands; judged checks cover only what no tool decides.
50. `npm run check:static` passes before every commit; `npm run check` passes once per branch before merge. Rules
    here carry good and bad examples.

## Prose in repo docs

51. Plain, short sentences. Open with what was decided, then the specifics.
52. Say where things happen: "opened a local PR in the dogfood tracker".
53. Explain each term on first use (arm, case set); if it needs too much explaining, rename it.
54. Keep pages short; have a second model rewrite stiff paragraphs.
55. No em-dash taglines on headings, no `·`, no math symbols, no marketing words. Diagram arrows in fenced
    blocks are ASCII `>` `<` `v` `^`; a plain `→` in prose is fine.

## Exceptions

A rule may have an exception when following it reads worse. Every exception is listed here with its
reason, and the lint baseline or allowlist points back to this list. On every implementation loop,
reread this list and ask whether a restructure or rename would remove an exception. Don't add a new
one without that check.

- **Layer constructors are named `<how><Service>`, without a verb:**
  `fileStore`, `harnessSession`, `hostSandbox` and the test double `replaySession`.
  They read as values handed to `Effect.provide`. `bin/style.mjs` exempts exactly the ones it
  would flag.
- **Plugins are named after what they are:** `opencode()`, `claude()`, `pi()`, `github()`, `token()`
  and the other built-ins read in `agentgraph.config.ts` the way Vite's `vue()` does. The auth names
  are also the values of `AGENTGRAPH_AUTH`. The harness schema helper `some` reads as
  `some(Str, 'type', 'id')`, a list of optional fields. `bin/style.mjs` exempts these names.

- **Display metadata raises the engine ceiling by 43 lines and the tracker-line count by one:**
  The engine stores bounded display facts under the calling plugin's name, while plugins retain private state.
  The added tracker-line match is the generic `label` field, not tracker behavior.
  <!-- code: src/record.ts#RunMetadata src/engine.ts#engineHandles -->

- **Queued run input raises the engine ceiling by 45 lines:**
  The input request keeps a caller-keyed call until a human wait and refuses live steering.
  Input receipt and delivery selection use saved run identity; legacy source-bound requests retain
  their subject check.
  <!-- code: src/engine.ts#engineHandles src/verbs.ts#getCallOutcome -->

- **Saved definitions, check recovery and served transfers raise the engine ceiling to 11,690 lines:**
  Durable source capture and recovery belong to the engine. Source pinning adds 141 lines, and
  accepted manual-check recovery adds 75, including owner isolation and status acknowledgment. The served transfer receipt adds 73 lines. The other ratchets stay unchanged. Follow up by simplifying transfer receipt handling and selecting and materializing one saved graph
  per drive instead of repeating it at adjacent entry points. Retire the older `graphTree` writer once
  graph-size readers consume the saved definition manifest, preserving existing archives.
  <!-- code: src/run/definition.ts#readRunGraph src/run/steps.ts#runSteps src/run/sync.ts#syncIssue src/run/steps.ts#driveSteps -->

- **Plain workspace admission raises the engine ceiling by 54 lines:**
  The sandbox retains a run's opener identity and folder before command execution. Common runner workspaces
  no longer require Git fields; the Git plugin owns its checkout-specific open and close requests.
  Follow up by sharing the remaining workflow workspace setup and command paths after source-independent
  step execution lands, replacing the older checkout-only entry points within that functionality.
  <!-- code: src/sandbox.ts#makeSandbox src/types.ts#Workspace -->

- **Source-independent script steps raise the engine ceiling by 163 lines:**
  The existing driver selects plain or Git preparation and uses one script executor and transition loop.
  Script steps apply their CPU and memory limits at the shared runner boundary.
  Admission and status hooks accept records without a subject; source-backed hooks retain their binding.
  Follow up by folding the remaining Git preparation into its owning plugin and giving agent and fan-out checks explicit workspace capabilities instead of requiring a checkout.
  <!-- code: src/run/steps.ts#runSteps src/run/attempt.ts#runScriptStep src/requests.ts#RunRecordView src/subjects.ts#runSubjectEffect -->

- **Durable input delivery raises the engine ceiling by 26 lines:**
  Human waits retain each delivered input's existing call identity in the saved answer. Recovery skips that
  identity before acknowledging its queued call, preserving the wait and any independently registered gates.
  Follow up by sharing this receipt boundary with the remaining source-driven input consumers.
  <!-- code: src/run/steps.ts#runSteps src/record.ts#RunRecord -->

- **Source-independent end-check selection adds four engine lines:**
  An unscoped check includes ended records without a subject and still excludes records owned by another source.
  <!-- code: src/run/instruction.ts#dispatchInstruction -->
- **Source-free fresh starts add 158 engine lines:**
  The existing start record, input hash and pending setup serve runs with or without a subject. Generic discovery,
  commands and production layers can reach the same plain driver without constructing a source service.
  Follow up by sharing the remaining
  source command placement and extending the standalone CLI through this boundary.
  <!-- code: src/run/start.ts#startRecordRun src/run/scan.ts#scanStoredRuns src/run/execute.ts#runSessionEffect -->

- **Shared archive starts add ten engine lines:**
  Archive-triggered children use the existing keyed pending-start primitive, including source-free parents.
  The parent retains pending workflow names until child initialization succeeds; discovery resumes saved children.
  <!-- code: src/run/archive.ts#writeArchive src/run/start.ts#startRecordRun src/run/scan.ts#scanStoredRuns -->

- **Source-free restart recovery adds 101 engine lines:**
  An existing queued call owns restart intent until a keyed child start succeeds. Discovery replays unfinished calls;
  the parent receipt follows child acceptance. Archive checks the same intent under the parent lock. No extra operation
  store or state schema is introduced.
  Follow up by reading restart calls through existing trace tail offsets when long-history profiling warrants it.
  <!-- code: src/run/restart.ts#runStoredRestart src/run/scan.ts#scanStoredRuns -->

- **Plain script checks add 58 engine lines:**
  Step and end checks share their existing result handling with plain workspaces. End checks reopen the saved owner
  and ask the runner for read-only commands; accepted manual checks retain their checkpoints through status publication.
  The existing check selector serves both source-bound and independent runs. Follow up by expressing agent and fan-out
  workspace requirements as capabilities, replacing their current checkout-only refusal.
  <!-- code: src/run/check.ts#runStepChecks src/run/check.ts#runPendingChecks src/run/execute.ts#runShell -->

- **Terminal reply recovery adds 27 engine lines:**
  The engine retries generic terminal status while the source owns reply targets and delivery receipts.
  Follow up by sharing the saved notification boundary with other terminal publications.
  <!-- code: src/run/live.ts#runStatusHooks src/run/settle.ts#writeRun -->

- **Source-free agent steps add 115 engine lines:**
  The existing stored-run loop calls the shared session execution path. Its owner saves the normal session checkpoint on
  start and retains it through policy waits; the existing queued-call wakeup handles active stops. No source or Git
  service is constructed. Ordinary custom tools now share the optional source context through the same executor,
  reducing the engine by six lines. Follow up by sharing the small source and independent-session interrupt readers.
  <!-- code: src/run/execute.ts#runAgentStep src/run/steps.ts#runSteps src/run/instruction.ts#runRecordInstruction -->

- **Source-bound native input scheduling adds 21 engine lines:**
  A source scan schedules waiting workspace runs with queued native input through the existing driver. Generic starts
  save the selected opener before preparation, so workflows beginning at a human wait use the same path.
  The legacy comment aside does not consume that input; ordinary source comments keep their current route.
  Follow up by folding the existing queued-input trace reads if long-history profiling warrants it.
  <!-- code: src/run/sync.ts#syncIssue src/run/steps.ts#runSteps src/run/start.ts#startRecordRun -->

- **Selected-workspace source restart adds 39 engine lines:**
  The existing stored restart accepts a source binding, retains verified start input and pins the child opener before
  preparation. The transient opener becomes the existing workspace receipt, without changing its directory contract.
  Source scans recover accepted restarts through the same path. Archive uses the existing calls lock and pending-restart
  fence for those workspaces; idle scans reuse their record snapshot and refresh only after restart recovery.
  Legacy Git restart selection stays separate.
  Follow up by moving that remaining Git restart policy behind its owner.
  <!-- code: src/run/restart.ts#runStoredRestart src/run/start.ts#startPendingRun src/sandbox.ts#makeSandbox src/run/archive.ts#writeArchive src/run/scan.ts#scanIssuesAndRunningRuns -->

- **Input handoff adds 19 engine lines:**
  Before a receiver opens a session for native input, the existing trace saves the selected call IDs.
  Draft placement can observe consumption before completion without treating it as a source reply.
  The same trace deduplicates replayed handoffs; a later explicit refusal takes precedence. No second status store is introduced.
  Follow up by folding delivery reads with the existing trace reader when profiling warrants it.
  <!-- code: src/run/events.ts#writeDelivered src/run/aside.ts#runAside src/engine.ts#engineHandles -->

- **Input delivery observation adds 25 engine lines:**
  The existing accepted call, saved answer and handled receipt expose caller-owned queued/delivered/refused status.
  Queue acceptance wakes existing waiters after durable saving and lock release; no operation or notification store is
  added. Delivery does not claim a source reply. Follow up by folding status reads through existing trace offsets if
  long-history profiling warrants it.
  <!-- code: src/engine.ts#engineHandles src/requests.ts#engine src/run/events.ts#queueVerbCall -->

- **Explicit workspace ownership adds 28 engine lines:**
  A startup-derived loader fact distinguishes an explicitly configured opener from the automatic default. The shared
  workspace path can serve a source-bound run without treating its subject as a VCS choice, while existing Git defaults
  retain their preparation. Saved work refuses an incompatible opener. Source context remains independent of preparation,
  and unsupported source drafts refuse before being saved. Follow up by moving Git preparation behind its owner and
  retiring the default-selection bridge once the existing Git workflows use that boundary.
  <!-- code: src/plugin.ts#readPlugins src/run/steps.ts#runSteps src/sandbox.ts#makeSandbox -->

- **Plain command check slicers add two engine lines:**
  The existing slicer executes commands on either workspace shape and forwards the read-only flag for ended checks.
  Git selectors still require Git facts; item limits and result recovery retain their existing owners.
  <!-- code: src/run/checkout.ts#findFanOutItems src/run/check.ts#runOneCheck -->

- **Plain file judges add six engine lines:**
  File judges use the shared result and check-record path without a Git checkout. Their saved session is carried through
  plain-step transitions, and ended judges project the existing read-only command flag through the harness boundary.
  Plain work has no authoritative revision for pass-cache reuse, so its judges run again.
  Follow up by exposing explicit trace and step fan-out workspace capabilities instead of retaining the remaining Git guards.
  <!-- code: src/run/check.ts#runOneCheck src/run/steps.ts#runSteps src/harnesses.ts#harnessSession -->

- **Plain workflow controls add 51 engine lines:**
  The existing workflow draft hook supplies only ask/back outcomes to independent runs. Source-specific handlers guard
  their own binding; no source write plan or second executor is introduced. Question answers reuse the saved call receipt
  and session checkpoint, while admission gates retain precedence. Follow up by sharing pure ask/back selection with the
  source attempt path after the remaining workspace capabilities are explicit.
  <!-- code: src/run/live.ts#runWorkflowControls src/run/steps.ts#runSteps src/verbs.ts#getCallOutcome -->

- **Queued active restarts add 60 engine lines:**
  The existing calls lock accepts restart intent while the driver owns the run lock. Driver acknowledgement leaves
  that call pending until the existing keyed child start succeeds. The parent lock is released before child work runs;
  a scheduler wake covers acceptance racing with driver exit. No new operation store or run field is introduced.
  The generic command driver shares one busy-lock result check across starts, restarts and other commands.
  Follow up by profiling the existing pending-call trace reads before choosing a narrower cursor.
  <!-- code: src/run/restart.ts#runStoredRestart src/run/steps.ts#runSteps src/engine.ts#drive -->

- **Verified restart input adds 35 engine lines:**
  Source-free starts retain their existing private setup file and verify its input hash before restart. The creation
  primitive accepts one before-save effect under its existing run lock, so input persistence precedes the first record
  and an ID collision cannot overwrite an accepted setup. Source-bound setup cleanup stays unchanged.
  Follow up by sharing accepted-input reads with the remaining prompt builders as those consumers move to generic runs.
  <!-- code: src/store.ts#startRun src/run/start.ts#readRunInput src/run/start.ts#startPendingRun src/run/restart.ts#runStoredRestart -->

- **Workspace execution receipts add 15 engine lines:**
  Commands retain the live opener's authority separately from serialized session data. The private receipt survives
  local metadata composition, is revoked on close and refuses stale callers after the same path reopens.
  <!-- code: src/sandbox.ts#makeSandbox src/session.ts#Session src/run/execute.ts#runSession -->

- **Runner replay admission adds 76 engine lines:**
  The existing request dispatcher binds command and replay calls to a live runner receipt. Session execution carries its
  trace key to that boundary; runner plugins retain numbered output and own command cleanup. No second command lifecycle
  API is added. Services compose the runner binding; the sandbox receives an injected call without importing a plugin.
  Follow up by sharing the sandbox command and replay admission when Studio reads use the same receipt.
  <!-- code: src/sandbox.ts#makeSandbox src/services.ts#makeRunnerCall src/requests.ts#ReplayCommand src/run/execute.ts#runSession src/plugin.ts#readPlugins -->

- **Studio output admission adds 220 engine lines:**
  A read-only local socket connects a served Studio to the original live runner receipt. Discovery is per run and command,
  including buffered judges and scripts, and stays within the workspace scope. The existing wire transport carries frames;
  no second output log or command control API is added. The output module is a port, and layer checks classify it with
  the sandbox and store. Follow up by sharing the remaining command-admission plumbing when other live readers need it.
  Sessions without live output do not publish command discovery markers.
  <!-- code: src/output.ts#startRunOutput src/output.ts#readRunOutput src/sandbox.ts#makeSandbox src/services.ts#makeProductionLayers src/actions.ts#ReadOutput -->

- **Pending start and scan recovery add 24 engine lines:**
  Saved start input is verified before materializing the definition or attachments, and the queued call uses that input.
  A busy run no longer prevents discovery from reaching other runs. Follow up by sharing verified setup reads between
  restart and pending-start recovery.
  <!-- code: src/run/start.ts#startPendingRun src/run/scan.ts#scanStoredRuns -->

- **Registry-owned plugin groups add 58 engine lines:**
  Each registry owns its group processes and callback routes. Failed loads close acquired sockets and processes;
  a graph that borrowed a registry leaves it open. Published registries keep their groups through handler use.
  <!-- code: src/plugin.ts#readPlugins src/serve.ts#makeGroups src/folder.ts#loadGraph -->

## Commits

56. Small linear commits, one change each; no merge commits; never rewrite pushed history.
57. One conventional-commit subject line; optional body of one to three lines on why only.
    `bin/commit-msg.mjs` checks it.
58. Never commit secrets. Agents don't sign or push.
59. A one-off review diffs the branch against its merge-base, `base...HEAD` with three dots; two dots
    are fine between two recorded shas. Anything persisted or rerun (end checks, exports, baselines,
    patches) uses the sha recorded when the work settled, never a merge-base or tip recomputed against a
    live branch. An engine ref update names the old sha it expects: `update-ref <ref> <new> <old>`,
    `--force-with-lease=<ref>:<sha>`.

## Checked limits

Each rule here names the check that enforces it. A `bin/ratchets.mjs` count fails above its number in
`bin/ratchets.json` and below it until `node bin/ratchets.mjs --write` lowers the number, so the limit follows the tree down.

60. Tracker words (GitHub, pull request, Octokit) belong in tracker plugins; their count in the engine, `src/`
    outside `src/plugins/`, only goes down (`tracker-words`). The same count in `studio/src` and `bin/`, which also
    counts `pull_request` and `issue_comment`, only goes down too (`studio-cli-tracker-words`).
61. The engine does not grow: its line count stays at or under the committed number (`engine-lines`).
62. Exports serve production code and tests go through them; knip's `@internal` tag, which keeps a test-only
    export alive, only goes down (`internal-tags`).
63. Shared helpers are imported, not written again: `formatParagraphs` for joining paragraphs and `isRecord` for a
    plain object check (`paragraph-join`, `record-check`).
64. A number someone writes, in settings, a graph file or a hook result, decodes with `Schema.Finite` or `Schema.Int`
    and a bound, never a bare `Schema.Number` (`bare-number`).
65. Every network call in the engine has a timeout: `fetch` runs only in the files `.oxlintrc.json` allowlists, inside
    `Effect.tryPromise` with its signal and `Effect.timeoutOrElse` (oxlint `no-restricted-globals` and
    `no-restricted-properties`).
66. Only the files `.oxlintrc.json` lists read `process.env`; other engine code gets settings and secrets from
    them or from Effect `Config` (oxlint `node/no-process-env`).
67. A test stays well under its timeout: `npm run check` lists every test at half its timeout or more and fails at
    80 percent; a slow test gets faster, split, or a place in the `tools` project (`bin/slow-tests.mjs`).
68. `npm run check` ends with `check: exit N`, its real exit code, so a piped run still shows the result
    (`bin/check.sh`).
