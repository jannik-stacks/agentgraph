# Names

Read a request as a conversation. The caller supplies the input in parentheses. The handler returns the type after the arrow. A promise gives one answer. An asynchronous iterable yields one chunk at a time. A hook is a request the engine initiates at a specific point in its life cycle. An instance is one configured project. A tracker owns external work items. A runner executes processes, and a harness translates between one agent and its process.

Source locations refer to `ff52b895`. The run input and cancellation rules below follow stack tip `ddc72fde`. For a new name the location identifies its closest existing operation. Status compares the named contract with the target. An example illustrates a flow, including proposed flows for new contracts. Shapes show the relevant fields. In TypeScript, `?` marks an optional field, `Pick` selects fields and `typeof` refers to an existing declaration. Effect supplies runtime schemas. In generic signatures, R stands for the request declaration and S for the settings type or schema. A property followed by square brackets selects its value type. The RPC helpers extract the input (Payload), reply (Success) or stream item (SuccessChunk) from a declaration.

[Engine core index](#engine-core-index) | [Requests and hooks index](#requests-and-hooks-index) | [Plugin kinds index](#plugin-kinds-index)

<!-- code: src/requests.ts src/define.ts src/record.ts src/workflow.ts src/subjects.ts -->

## Name index

### Engine core index

| Name | Kind | Target |
| --- | --- | --- |
| [attempt](#name-attempt) | run field | same |
| [scheduler](#name-scheduler) | engine work | changes |
| [source](#name-source) | plugin role | same |
| [agent](#name-agent) | field | same |
| [answerReview](#name-answerreview) | function | new |
| [Applied](#name-type-applied) | type | changes |
| [ask](#name-ask) | field | changes |
| [back](#name-back) | field | changes |
| [checkout](#name-checkout) | field | changes |
| [Checkout](#name-type-checkout) | type | changes |
| [Checkpoint](#name-type-checkpoint) | type | changes |
| [CheckResult](#name-type-checkresult) | schema | changes |
| [CheckResult.status](#name-type-checkresult-status) | field | changes |
| [checks](#name-checks) | field | changes |
| [child](#name-child) | field | changes |
| ~~[Comment](#name-type-comment)~~ | type | removed |
| [continuation](#name-continuation) | field | new |
| [does](#name-does) | field | changes |
| [endChecks](#name-endchecks) | field | changes |
| [Event](#name-type-event) | type | changes |
| [feedback](#name-feedback) | field | changes |
| [fix](#name-fix) | workflow example | new |
| [Graph](#name-type-graph) | type | changes |
| [id](#name-id) | field | same |
| [instance](#name-instance) | field | changes |
| ~~[issue](#name-issue)~~ | field | removed |
| ~~[Issue](#name-type-issue)~~ | type | removed |
| [judge](#name-judge) | field | changes |
| [kind](#name-kind) | field | changes |
| [measures](#name-measures) | field | changes |
| ~~[meta](#name-meta)~~ | field | removed |
| [name](#name-name) | field | changes |
| [needed](#name-needed) | field | changes |
| [needs](#name-needs) | field | changes |
| [note](#name-note) | workflow example | new |
| [on](#name-on) | field | changes |
| [origin](#name-origin) | field | changes |
| [outcome](#name-outcome) | field | same |
| [Outcome](#name-type-outcome) | type | changes |
| [parent](#name-parent) | field | changes |
| [pendingChecks](#name-pendingchecks) | field | changes |
| [pendingStart](#name-pendingstart) | field | changes |
| [question](#name-question) | field | same |
| [readable](#name-readable) | workflow example | new |
| [repair](#name-repair) | workflow example | new |
| [replyTo](#name-replyto) | field | changes |
| [result](#name-result) | field | changes |
| [review](#name-review) | workflow example | new |
| [rounds](#name-rounds) | field | same |
| [Run](#name-type-run) | type | changes |
| [run lock](#name-run-lock) | lock | changes |
| [RunRecord](#name-type-runrecord) | schema | changes |
| [RunRecord.state](#name-type-runrecord-state) | field | changes |
| [RunView](#name-type-runview) | schema | changes |
| [RunView.tries](#name-type-runview-tries) | field | same |
| [scope](#name-scope) | field | changes |
| [skill](#name-skill) | field | same |
| [startKey](#name-startkey) | field | changes |
| [state](#name-state) | field | changes |
| [State](#name-type-state) | type | changes |
| [status](#name-status) | field | changes |
| [Step kind](#name-step-kind) | workflow operation | open |
| [StepSpec](#name-step-spec) | workflow entry | open |
| [StepOutcome](#name-step-outcome) | handler reply | open |
| [makeStepRequest](#name-make-step-request) | registration helper | open |
| [step](#name-step) | field | same |
| [StepFile](#name-type-stepfile) | schema | changes |
| [steps](#name-steps) | field | changes |
| [subject](#name-subject) | field | changes |
| [Subject](#name-type-subject) | type | changes |
| [tests](#name-tests) | workflow example | new |
| [to](#name-to) | field | same |
| [transition](#name-transition) | function | changes |
| [tries](#name-tries) | field | same |
| [updates](#name-updates) | field | new |
| [value](#name-value) | field | changes |
| [VerbCall](#name-type-verbcall) | type | changes |
| [version](#name-version) | field | changes |
| [why](#name-why) | field | same |
| [workflow](#name-workflow) | field | same |
| [Workflow](#name-type-workflow) | type | changes |
| [Workflow.checks](#name-type-workflow-checks) | field | changes |
| [Workflow.steps](#name-type-workflow-steps) | field | changes |

### Requests and hooks index

| Name | Kind | Target |
| --- | --- | --- |
| [AbortSignal](#name-type-abortsignal) | type | same |
| [archived](#name-archived) | field | changes |
| [AsyncIterable](#name-type-asynciterable) | type | same |
| [at](#name-at) | field | changes |
| [authorization](#name-authorization) | field | same |
| ~~[AuthRequest](#name-type-authrequest)~~ | type | removed |
| ~~[AuthResult](#name-type-authresult)~~ | type | removed |
| [Awaited](#name-type-awaited) | type | same |
| [busy](#name-busy) | field | same |
| [bytes](#name-bytes) | field | same |
| [call](#name-call) | method | same |
| ~~[call.list](#name-call-list)~~ | request | removed |
| [caller](#name-caller) | field | same |
| [change](#name-change) | request fields | changes |
| [changed](#name-changed) | reply declaration | same |
| [check](#name-check) | field | changes |
| [cli](#name-cli) | field | changes |
| ~~[CliHost](#name-type-clihost)~~ | type | removed |
| [context](#name-context) | parameter | changes |
| ~~[costNote](#name-costnote)~~ | field | removed |
| [count](#name-count) | field | new |
| [ctx](#name-ctx) | parameter | same |
| [data](#name-data) | field | changes |
| [definePlugin](#name-defineplugin) | declaration helper | changes |
| [definePlugin.settings](#name-defineplugin-settings) | field | changes |
| [definePlugin.tools](#name-defineplugin-tools) | field | changes |
| [description](#name-description) | field | same |
| [dict](#name-dict) | schema | changes |
| [digest](#name-digest) | field | same |
| ~~[drafts.freeze](#name-drafts-freeze)~~ | hook | removed |
| [due](#name-due) | field | same |
| [ended](#name-ended) | field | changes |
| [engine](#name-engine) | request group | changes |
| [engine.archiveRun](#name-engine-archiverun) | request | changes |
| [engine.checkRun](#name-engine-checkrun) | request | new |
| [engine.endSession](#name-engine-endsession) | request | changes |
| [engine.listRuns](#name-engine-listruns) | request | changes |
| [engine.moveRun](#name-engine-moverun) | request | changes |
| [engine.readHistory](#name-engine-readhistory) | request | new |
| ~~[engine.readInstances](#name-engine-readinstances)~~ | request | removed |
| [engine.readRun](#name-engine-readrun) | request | changes |
| [engine.restartRun](#name-engine-restartrun) | request | changes |
| [engine.resumeRun](#name-engine-resumerun) | request | changes |
| [engine.startRun](#name-engine-startrun) | request | changes |
| [engine.stopRun](#name-engine-stoprun) | request | changes |
| [engine.tellRun](#name-engine-tellrun) | request | changes |
| [engine.writeTrace](#name-engine-writetrace) | request | changes |
| [entry](#name-entry) | field | changes |
| [env](#name-env) | field | changes |
| [error](#name-error) | field | same |
| [files](#name-files) | field | same |
| [files.dir](#name-files-dir) | field | same |
| [handle](#name-handle) | function | new |
| [hash](#name-hash) | field | changes |
| ~~[HookContext](#name-type-hookcontext)~~ | type | removed |
| [input](#name-input) | field | changes |
| [instances.changed](#name-instances-changed) | hook | changes |
| ~~[instances.read](#name-instances-read)~~ | request | removed |
| [checkout.chooseBase](#name-checkout-base) | name option | open |
| [checkout.readCredential](#name-checkout-token) | name option | open |
| [counts.countRuns](#name-counts-read) | name option | open |
| [credential.resolve](#name-credential-read) | name option | open |
| [github.setProjectField](#name-github-setfield) | name option | open |
| [harness.prepareSession](#name-session-prepare) | name option | open |
| [harness.readSessionOutcome](#name-session-finish) | name option | open |
| [instance.listRuns](#name-run-list) | name option | open |
| [on.runChanged](#name-run-change-hook) | name option | open |
| [pull.exportPatch](#name-pull-export) | name option | open |
| [pull.submitReview](#name-pull-review) | name option | open |
| [release.askApproval](steps.md#step-contract) | name option | open |
| [run.appendTrace](#name-trace-write) | name option | open |
| [run.changed](#name-run-change-hook) | name option | open |
| [run.checkSaved](#name-result-changed) | name option | open |
| [run.interruptAttempt](#name-session-end) | name option | open |
| [run.moveStep](#name-run-move) | name option | open |
| [run.queueChecks](#name-run-check) | name option | open |
| [run.readHistory](#name-run-history) | name option | open |
| [run.setArchived](#name-run-archive) | name option | open |
| [run.statusChanged](#name-run-change-hook) | name option | open |
| [runner.execute](#name-command-run) | name option | open |
| [sandbox.closeWorkspace](#name-workspace-close) | name option | open |
| [sandbox.exec](#name-command-run) | name option | open |
| [sandbox.openWorkspace](#name-workspace-open) | name option | open |
| [sandbox.readProcessOutput](#name-command-replay) | name option | open |
| [sandbox.runProcess](#name-command-run) | name option | open |
| [session.askToStart](#name-session-checked) | name option | open |
| [step.runAgent](steps.md#step-contract) | name option | open |
| [step.runScript](steps.md#step-contract) | name option | open |
| [step.waitForAnswer](steps.md#step-contract) | name option | open |
| [studio.checkLogin](#name-login-check) | name option | open |
| [tracker.findWriteReceipt](#name-subject-findwrite) | name option | open |
| [tracker.readItemStatus](#name-subject-status) | name option | open |
| [tracker.readSetupNotes](#name-tracker-notes) | name option | open |
| [tracker.setItemHeader](#name-subject-setheader) | name option | open |
| [tracker.setItemStatus](#name-subject-setstatus) | name option | open |
| [workspace.readFile](#name-file-read) | name option | open |
| [workspace.writeFile](#name-file-write) | name option | open |
| [Retry ID](#name-retry-id) | name option | open |
| [Work item](#name-work-item) | name option | open |
| [StepAttempt](#name-step-attempt) | name option | open |
| [AgentSession](#name-harness-session) | name option | open |
| [key](#name-key) | field | changes |
| [keys](#name-keys) | field | changes |
| [log](#name-log) | method | same |
| [makeErrorClass](#name-makeerrorclass) | function | same |
| [maximum](#name-maximum) | field | changes |
| [minutes](#name-minutes) | field | changes |
| [mode](#name-mode) | field | new |
| [move](#name-move) | field | same |
| [next](#name-next) | continuation | new |
| [NoInfer](#name-type-noinfer) | type | new |
| [notices](#name-notices) | request group | changes |
| [notices.changed](#name-notices-changed) | hook | changes |
| [notices.checked](#name-notices-checked) | hook | changes |
| [notices.result](#name-notices-result) | hook | new |
| [notices.sync](#name-notices-sync) | hook | changes |
| [on.comment](#name-on-comment) | setting | changes |
| [operation](#name-operation) | field | same |
| [output](#name-output) | field | changes |
| [page](#name-page) | field | changes |
| [payload](#name-payload) | field | same |
| [plugin](#name-plugin) | field | changes |
| ~~[PluginContext](#name-type-plugincontext)~~ | type | removed |
| [PluginRequest](#name-type-pluginrequest) | type | same |
| [Promise](#name-type-promise) | type | same |
| [readFile](#name-readfile) | method | changes |
| [Readonly](#name-type-readonly) | type | same |
| [reads](#name-reads) | field | changes |
| [reason](#name-reason) | field | changes |
| [Record](#name-type-record) | type | same |
| [Redacted.Redacted](#name-type-redacted-redacted) | type | same |
| [ref](#name-ref) | field | changes |
| [Refused](#name-type-refused) | error class | changes |
| [registered](#name-registered) | symbol field | new |
| [Reply](#name-type-reply) | type | same |
| [request](#name-request) | field | new |
| [RequestContext](#name-type-requestcontext) | type | changes |
| [RequestContext.call](#name-type-requestcontext-call) | method | changes |
| [RequestContext.files](#name-type-requestcontext-files) | field | same |
| [RequestContext.signal](#name-type-requestcontext-signal) | field | same |
| [result.changed](#name-result-changed) | hook | new |
| [Rpc](#name-type-rpc) | library | same |
| [Rpc.AnyWithProps](#name-type-rpc-anywithprops) | type | same |
| [Rpc.Payload](#name-type-rpc-payload) | type | same |
| [Rpc.Success](#name-type-rpc-success) | type | same |
| [Rpc.SuccessChunk](#name-type-rpc-successchunk) | type | same |
| [run](#name-run) | field | changes |
| [run.archive](#name-run-archive) | request | changes |
| [run.check](#name-run-check) | request | new |
| [run.history](#name-run-history) | request | new |
| [run.list](#name-run-list) | request | changes |
| [run.move](#name-run-move) | request | changes |
| [run.read](#name-run-read) | request | changes |
| [run.restart](#name-run-restart) | request | changes |
| [run.resume](#name-run-resume) | request | changes |
| [run.start](#name-run-start) | request | changes |
| [run.stop](#name-run-stop) | request | changes |
| [run.answer](#name-run-answer) | name option | open |
| [run.input](#name-run-input) | name option | open |
| [pendingCalls](#name-pendingcalls) | field | same |
| [answer](#name-answer) | engine verb | same |
| [cancel](#name-cancel) | engine verb | same |
| [run.tell](#name-run-tell) | request | changes |
| ~~[run.unarchive](#name-run-unarchive)~~ | request | removed |
| ~~[RunnerHost](#name-type-runnerhost)~~ | type | removed |
| ~~[runs.restore](#name-runs-restore)~~ | request | removed |
| [schema](#name-schema) | field | changes |
| [Schema](#name-type-schema) | library | same |
| [Schema.Top](#name-type-schema-top) | type | same |
| [Schema.Undefined](#name-type-schema-undefined) | schema | new |
| [session](#name-session) | field | changes |
| [session.checked](#name-session-checked) | hook | changes |
| [session.end](#name-session-end) | request | changes |
| ~~[SessionHook](#name-type-sessionhook)~~ | type | removed |
| [settings](#name-settings) | field | changes |
| [setup](#name-setup) | function | new |
| [signal](#name-signal) | field | same |
| [Run change hook names](#name-run-change-hook) | name options | open |
| [status.changed](#name-status-changed) | hook | changes |
| [stream](#name-stream) | field | same |
| [strings](#name-strings) | schema | changes |
| [Struct](#name-type-struct) | library | same |
| [success](#name-success) | field | same |
| [tag](#name-tag) | field | same |
| [text](#name-text) | field | changes |
| [title](#name-title) | field | same |
| [token](#name-token) | function | same |
| [tools](#name-tools) | field | changes |
| [trace](#name-trace) | field | changes |
| [trace.write](#name-trace-write) | request | changes |
| [Type](#name-type-type) | type projection | same |
| [upload](#name-upload) | function | changes |
| [usage](#name-usage) | field | changes |
| [usd](#name-usd) | field | same |
| [wait](#name-wait) | field | same |
| [watch](#name-watch) | field | same |
| [what](#name-what) | field | same |

### Plugin kinds index

| Name | Kind | Target |
| --- | --- | --- |
| [after](#name-after) | field | new |
| [args](#name-args) | field | changes |
| [argv](#name-argv) | field | same |
| [Actions](#name-actions) | Studio HTTP requests | changes |
| [daemon](#name-daemon) | deployment option | open |
| [middleware](#name-middleware) | access option | open |
| [published port](#name-published-port) | deployment | new |
| [auth](#name-auth) | plugin example | changes |
| [base](#name-base) | field | changes |
| [base64](#name-base64) | field | new |
| [body](#name-body) | field | changes |
| [branch](#name-branch) | field | changes |
| ~~[call.place](#name-call-place)~~ | request | removed |
| [checkLogin](#name-checklogin) | request | changes |
| [checkout.base](#name-checkout-base) | request | changes |
| [checkout.token](#name-checkout-token) | request | changes |
| [chunk](#name-chunk) | schema | changes |
| [command](#name-command) | field | changes |
| [command inputs](#name-command-inputs) | type | changes |
| [command.env](#name-command-env) | field | same |
| [command.replay](#name-command-replay) | request | new |
| [command.run (sandbox: execute one process)](#name-command-run) | request | changes |
| [command.tools](#name-command-tools) | field | changes |
| [comment](#name-comment) | field | changes |
| [container](#name-container) | field | changes |
| [containers](#name-containers) | request group | new |
| [countRuns](#name-countruns) | function | new |
| [counts](#name-counts) | plugin example | new |
| ~~[counts.cli.run](#name-counts-cli-run)~~ | request | removed |
| [counts.page.read](#name-counts-page-read) | request | changes |
| [counts.read](#name-counts-read) | request | new |
| [cpus](#name-cpus) | field | same |
| [credential](#name-credential) | field | new |
| [credential.read](#name-credential-read) | request | changes |
| [credentials](#name-credentials) | field | same |
| ~~[defineSandbox](#name-definesandbox)~~ | factory | removed |
| [detail](#name-detail) | field | same |
| [dir](#name-dir) | field | changes |
| [docker](#name-docker) | plugin example | changes |
| [executionError](#name-executionerror) | schema | changes |
| [exit](#name-exit) | field | changes |
| [failure](#name-failure) | field | changes |
| [file.read](#name-file-read) | request | new |
| [file.write](#name-file-write) | request | new |
| [flags](#name-flags) | field | changes |
| [folder](#name-folder) | plugin example | changes |
| [form](#name-form) | field | same |
| [git-owned requests](#name-git-owned-requests) | request group | changes |
| [git.readHead](#name-git-readhead) | request | same |
| [github](#name-github) | plugin example | changes |
| [github.setField](#name-github-setfield) | request | changes |
| [group](#name-group) | field | changes |
| [harness](#name-harness) | request group | changes |
| [harness input](#name-harness-input) | type | changes |
| [harness.finish](#name-harness-finish) | request | changes |
| [harness.prepare](#name-harness-prepare) | request | changes |
| [head](#name-head) | field | changes |
| [headers](#name-headers) | field | changes |
| [image](#name-image) | field | changes |
| [inbox](#name-inbox) | field | new |
| [IssueStatus](#name-type-issuestatus) | schema | changes |
| [label](#name-label) | field | changes |
| [limits](#name-limits) | field | changes |
| [limits plugin](#name-limits-plugin) | plugin example | changes |
| [limits.usd](#name-limits-usd) | field | changes |
| [line](#name-line) | field | changes |
| [login](#name-login) | field | changes |
| [login.check](#name-login-check) | request | changes |
| [memoryBytes](#name-memorybytes) | field | changes |
| [network](#name-network) | field | same |
| [nextDelivery](#name-nextdelivery) | function | new |
| [offset](#name-offset) | field | new |
| [owner](#name-owner) | function | changes |
| ~~[OWNER.cli.run](#name-type-owner-cli-run)~~ | request | removed |
| [OWNER.page.read](#name-type-owner-page-read) | request | changes |
| [path](#name-path) | field | new |
| [prepare](#name-prepare) | field | changes |
| [provider](#name-provider) | field | changes |
| [pull.export](#name-pull-export) | request | same |
| [pull.merge](#name-pull-merge) | request | same |
| [pull.read](#name-pull-read) | request | same |
| [pull.review](#name-pull-review) | request | same |
| [readCount](#name-readcount) | function | new |
| [readCredential](#name-readcredential) | function | changes |
| [readonly](#name-readonly) | field | changes |
| [readPage](#name-readpage) | function | changes |
| [ready](#name-ready) | probe | changes |
| [receipt](#name-receipt) | delivery record | new |
| [recordDelivery](#name-recorddelivery) | function | new |
| [reference](#name-reference) | field | same |
| [refuse](#name-refuse) | field | changes |
| [rejected](#name-rejected) | field | changes |
| [rows](#name-rows) | field | changes |
| [runCli](#name-runcli) | function | changes |
| [sandbox runner](#name-sandbox-runner) | plugin role | open |
| [runner](#name-runner) | request group | changes |
| [runner.close](#name-runner-close) | request | changes |
| [runner.exec (sandbox: execute one process)](#name-runner-exec) | request | changes |
| [runner.open](#name-runner-open) | request | changes |
| [runner.read](#name-runner-read) | request | new |
| [runner.replay](#name-runner-replay) | request | new |
| [runner.write](#name-runner-write) | request | new |
| [saved](#name-saved) | field | changes |
| [session.finish](#name-session-finish) | request | changes |
| [session.prepare](#name-session-prepare) | request | changes |
| [skipped](#name-skipped) | field | new |
| ~~[subject.close](#name-subject-close)~~ | request | removed |
| ~~[subject.context](#name-subject-context)~~ | request | removed |
| [subject.findWrite](#name-subject-findwrite) | request | changes |
| ~~[subject.read](#name-subject-read)~~ | request | removed |
| ~~[subject.say](#name-subject-say)~~ | request | removed |
| [subject.setHeader](#name-subject-setheader) | request | changes |
| [subject.setStatus](#name-subject-setstatus) | request | changes |
| ~~[subject.settle](#name-subject-settle)~~ | request | removed |
| ~~[subject.start](#name-subject-start)~~ | request | removed |
| [subject.status](#name-subject-status) | request | changes |
| ~~[subject.view](#name-subject-view)~~ | request | removed |
| ~~[subject.write](#name-subject-write)~~ | request | removed |
| ~~[subjects.events](#name-subjects-events)~~ | request | removed |
| ~~[subjects.find](#name-subjects-find)~~ | request | removed |
| [thread](#name-thread) | field | changes |
| [timeoutMs](#name-timeoutms) | field | same |
| [tool.call](#name-tool-call) | request | changes |
| [tracker](#name-tracker) | field | changes |
| [tracker.notes](#name-tracker-notes) | request | changes |
| ~~[tracker.read](#name-tracker-read)~~ | request | removed |
| [trusted](#name-trusted) | field | changes |
| [url](#name-url) | field | same |
| [user](#name-user) | field | same |
| [verifyToken](#name-verifytoken) | function | new |
| [views](#name-views) | field | changes |
| [workspace.close](#name-workspace-close) | request | changes |
| [requirements](#name-requirements) | field | new |
| [sessions](#name-sessions) | field | new |
| [offlineCommands](#name-offlinecommands) | field | new |
| [SDK](#name-sdk) | public imports | new |
| [checkOnly](#name-checkonly) | field | removed |
| [checked](#name-checked) | field | removed |
| ~~[whyRefused](#name-whyrefused)~~ | runner interface | removed |
| ~~[Replay](#name-box-tool-replay)~~ | runner interface | removed |
| [WorkspaceRequirements](#name-workspace-requirements) | schema | new |
| [relay](#name-relay) | field | new |
| [workspace.open](#name-workspace-open) | request | changes |

## Engine core

<a id="name-attempt"></a>

### attempt

One try at a workflow step. The engine records its ID in `run.attempt`. Agent work may open or resume harness sessions. A command or a human wait can finish without one.

<!-- code: src/run/attempt.ts src/run/steps.ts src/engine.ts -->

<a id="name-scheduler"></a>

### Scheduler

The engine work that checks which saved runs can move, admits work within the limits and revisits waits. See [order, locks and wake-ups](README.md#scheduler).

<a id="name-source"></a>

### source

A plugin acts as a source when it chooses work and calls [run.start](#name-run-start) or sends input to a run. The plugin chooses the trigger and key.

<!-- code: src/run/attempt.ts src/run/steps.ts src/engine.ts -->

<a id="name-agent"></a>

### agent

Names the agent assigned to the step. The workflow author supplies this field to the engine.

```ts
{ agent: string }
```

The fix step runs the builder.

Today [src/workflow.ts:54](../src/workflow.ts#L54). Target **same**.

<a id="name-answerreview"></a>

### answerReview

The example helper sends text to a waiting repair run. The workflow author supplies the input and the engine executes it.

```ts
(ctx: RequestContext, instance: string, id: string, key: string, text: string) => Promise<RunView>
```

A tracker forwards the release-note answer.

Closest current operation [src/requests.ts:257](../src/requests.ts#L257). Target **new**.

<a id="name-type-applied"></a>

### Applied

A receipt records whether a proposed external write succeeded. The engine keeps the current value for its workflow driver.

```ts
type Receipt = Pick<Applied,'operation'|'ok'|'reason'>
```

Settlement records a refused comment so the step can fail visibly.

Today [src/event.ts:109](../src/event.ts#L109). Target **changes**.

<a id="name-ask"></a>

### ask

Declares the question that makes the step wait for a person. The workflow author supplies this field to the engine.

```ts
{ ask: string }
```

Review asks which change the note should mention.

Today [src/workflow.ts:57](../src/workflow.ts#L57). Target **changes**.

<a id="name-back"></a>

### back

Configures a bounded return to an earlier step. The workflow author supplies this field to the engine.

```ts
{ back: { to: string; rounds: number } | undefined }
```

Review can send failing work back to fix.

Today [src/workflow.ts:27](../src/workflow.ts#L27). Target **changes**.

<a id="name-checkout"></a>

### checkout

A current run may record its base and branch. The engine records the workspace owner's facts.

```ts
{ checkout?: { base: string; branch?: string } }
```

A conflict resolver can inherit the blocked run's checkout.

Today [src/record.ts:68](../src/record.ts#L68). Target **changes**.

<a id="name-type-checkout"></a>

### Checkout

The current workspace carries git information as well as a directory. The engine writes this value and supplies it to readers.

```ts
type Directory = Pick<Checkout,'dir'>
```

Catch-up opens a checkout at the pull request base.

Today [src/types.ts:5](../src/types.ts#L5). Target **changes**.

<a id="name-type-checkpoint"></a>

### Checkpoint

The recoverable part of a run includes its subject, step and status. The engine keeps the current value for its workflow driver.

```ts
type Progress = Pick<Checkpoint,'subject'|'id'|'step'|'status'>
```

The tracker can offer checkpoints while restoring an instance.

Today [src/record.ts:39](../src/record.ts#L39). Target **changes**.

<a id="name-type-checkresult"></a>

### CheckResult

A check either passes or fails with text, or skips with a reason. A check returns the result to the engine, which saves it and notifies the observer.

```ts
type Verdict = { status: 'passed' | 'failed'; text: string } | { status: 'skipped'; why: string }
```

A readability judge skips with a reason that remains visible in history.

Today [src/result.ts:197](../src/result.ts#L197). Target **changes**. [Target declaration](types.ts#L43).

<a id="name-type-checkresult-status"></a>

### CheckResult.status

The check discriminator distinguishes success, failure and a counted skip. The check supplies its result to the engine.

```ts
type Status = CheckResult['status']
```

A skipped readability assessment retains the stated reason.

Today [src/result.ts:197](../src/result.ts#L197). Target **changes**.

<a id="name-checks"></a>

### checks

Defines named checks on a workflow and selects them by name on a step or checks-only request. The workflow author supplies this field to the engine.

```ts
{ checks: Workflow['checks'] }
```

Fix selects the tests command and note selects the readability judge.

Today [src/workflow.ts:61](../src/workflow.ts#L61). Target **changes**.

<a id="name-child"></a>

### child

Names the child whose completion releases a waiting parent. The engine saves the field and projects it for run readers.

```ts
{ child: string }
```

A triage run waits for its implementation run.

Today [src/run/sync.ts:291](../src/run/sync.ts#L291). Target **changes**.

<a id="name-type-comment"></a>

### Comment

A discussion message can identify a line of a change. The tracker supplies the value to the engine today. The proposed tracker keeps the forge-specific details.

```ts
type Message = Pick<Comment,'body'|'path'|'line'>
```

A reviewer asks for a change on one line.

Today [src/event.ts:40](../src/event.ts#L40). Target **removed**.

<a id="name-continuation"></a>

### continuation

The current sketch privately lists remaining checks. [D9](decisions.md#d9) requires general accepted-operation recovery: request identity and input, work binding, progress and applied transitions. The check-name array below does not yet express that contract.

```ts
{ continuation: readonly string[] | undefined }
```

A plugin can ask for checks on selected work; the engine saves the accepted operation before executing it. Source policy stays in the plugin.

Closest current operation [src/record.ts:70](../src/record.ts#L70). Target **new**. [Target declaration](types.ts#L86).

<a id="name-does"></a>

### does

Selects an agent, command or human question for a step. The workflow author supplies this field to the engine.

```ts
{ does: Workflow['steps'][string]['does'] }
```

Review asks the person for release-note wording.

Today [src/workflow.ts:22](../src/workflow.ts#L22). Target **changes**.

<a id="name-endchecks"></a>

### endChecks

Selects the checks that run at workflow completion. The workflow author supplies this field to the engine.

```ts
{ endChecks: readonly string[] | undefined }
```

Repair runs tests again after the note is written.

Today [src/workflow.ts:16](../src/workflow.ts#L16). Target **changes**.

<a id="name-type-event"></a>

### Event

A tracker event records an external action such as a review or label change. The tracker supplies the value to the engine today. The proposed tracker keeps the forge-specific details.

```ts
type Activity = Pick<Event,'kind'>
```

A tracker turns a new comment into a keyed answer.

Today [src/event.ts:60](../src/event.ts#L60). Target **changes**.

<a id="name-feedback"></a>

### feedback

The run preserves instructions or a failure explanation for the next attempt. The engine saves the field for its run readers.

```ts
{ feedback?: string }
```

The builder sees the test failure when review sends it back.

Today [src/record.ts:80](../src/record.ts#L80). Target **changes**.

<a id="name-fix"></a>

### fix

The repair example's first step assigns a builder and checks its work. The workflow author supplies the entry to the engine.

```ts
{ does: { agent: 'builder' }; checks: ['tests']; tries: 2 }
```

The builder gets a second try if its test fails.

Closest current operation [src/workflow.ts:13](../src/workflow.ts#L13). Target **new**.

<a id="name-type-graph"></a>

### Graph

The loaded configuration brings workflows, agents, checks and plugin registrations together. The engine keeps the current value for its workflow driver.

```ts
type Definitions = Graph['workflows']
```

The engine selects repair from the instance's configured workflows.

Today [src/folder.ts:27](../src/folder.ts#L27). Target **changes**.

<a id="name-id"></a>

### id

Identifies a run within its instance, or an execution session within its run. The engine saves the field and projects it for run readers.

```ts
{ id: string }
```

A tracker saves the returned run ID beside its reply thread.

Today [src/record.ts:39](../src/record.ts#L39). Target **same**.

<a id="name-instance"></a>

### instance

Names the configured project containing the run. The engine saves the field and projects it for run readers.

```ts
{ instance: string }
```

The count page requests only runs for the selected project.

Today [src/requests.ts:112](../src/requests.ts#L112). Target **changes**.

<a id="name-issue"></a>

### issue

The current engine uses the tracker's positive work-item number in commands and locks. The workflow author supplies the entry to the engine.

```ts
{ issue: number }
```

The gate for issue 7 serializes competing starts.

Today [src/run/start.ts:111](../src/run/start.ts#L111). Target **removed**.

<a id="name-type-issue"></a>

### Issue

A tracker work item carries a number, title and other forge data. The tracker supplies the value to the engine today. The proposed tracker keeps the forge-specific details.

```ts
type IssueTitle = Pick<Issue,'number'|'title'>
```

The tracker reads issue 7's title when assembling input.

Today [src/event.ts:21](../src/event.ts#L21). Target **removed**.

<a id="name-judge"></a>

### judge

Names the evaluator for a check that needs a judgment. The workflow author supplies this field to the engine.

```ts
{ judge: string }
```

The editor evaluates the readability of the release note.

Today [src/result.ts:197](../src/result.ts#L197). Target **changes**.

<a id="name-kind"></a>

### kind

A discriminator describes an external event or engine outcome. The tracker supplies external event kinds and the engine supplies transition outcomes.

```ts
type Kind = Event['kind']
```

The tracker interprets a label event before choosing an engine command.

Today [src/event.ts:65](../src/event.ts#L65). Target **changes**.

<a id="name-measures"></a>

### measures

A totals record selects the measurements to accumulate from check and trace records. The engine saves the field for its run readers.

```ts
{ measures: Record<string,Measure> }
```

The limits plugin can watch the spending measure.

Today [src/run/totals.ts:12](../src/run/totals.ts#L12). Target **changes**.

<a id="name-meta"></a>

### meta

The retired caller metadata field allowed associations on an engine run. The caller formerly supplied this value to the engine.

```ts
{ meta?: Record<string,unknown> }
```

Bench currently keeps its association in a file beside the run. [D12](decisions.md#d12) makes its format and storage the owning plugin's choice, not a required location.

Today [bench/runs.ts:96](../bench/runs.ts#L96). Target **removed**.

<a id="name-name"></a>

### name

Names a workflow or a registered plugin. The workflow author supplies this field to the engine.

```ts
{ name: string }
```

The caller selects the workflow named repair.

Today [src/workflow.ts:9](../src/workflow.ts#L9). Target **changes**.

<a id="name-needed"></a>

### needed

The current restore response tells the tracker whether it should submit saved checkpoints. The engine answers the tracker.

```ts
{ needed: boolean }
```

The tracker reads its backup only when the engine requests it.

Today [src/requests.ts:254](../src/requests.ts#L254). Target **changes**.

<a id="name-needs"></a>

### needs

Lists the steps on which this step depends. The workflow author supplies this field to the engine.

```ts
{ needs: readonly string[] | undefined }
```

Note depends on review.

Today [src/workflow.ts:63](../src/workflow.ts#L63). Target **changes**.

<a id="name-note"></a>

### note

The repair example's final step assigns the writing agent. The workflow author supplies the entry to the engine.

```ts
{ needs: ['review']; does: { agent: 'writer' }; checks: ['readable'] }
```

The writer receives the release-note answer.

Closest current operation [src/workflow.ts:13](../src/workflow.ts#L13). Target **new**.

<a id="name-on"></a>

### on

The workflow currently groups tracker trigger and comment settings under this field. The workflow author supplies the configuration to the engine.

```ts
type Triggers = Workflow['on']
```

A ready label can select a workflow.

Today [src/workflow.ts:14](../src/workflow.ts#L14). Target **changes**.

<a id="name-origin"></a>

### origin

The current call records who originated the work. The command source supplies its identity to the engine.

```ts
{ origin: string }
```

A start issued from another run can identify its parent.

Today [src/event.ts:102](../src/event.ts#L102). Target **changes**.

<a id="name-outcome"></a>

### outcome

An attempt hands its transition input to the step driver through this field. The workflow author supplies the entry to the engine.

```ts
{ outcome: Outcome }
```

Failed checks on a changed base can produce a backward transition.

Today [src/run/pull/follow.ts:255](../src/run/pull/follow.ts#L255). Target **same**.

<a id="name-type-outcome"></a>

### Outcome

The engine uses a step outcome to choose the next run state. The engine writes this value and supplies it to readers.

```ts
type OutcomeKind = Outcome['kind']
```

Failed tests send the builder back with feedback.

Today [src/record.ts:17](../src/record.ts#L17). Target **changes**.

<a id="name-parent"></a>

### parent

Links a child run to the run waiting for it. The engine saves the field and projects it for run readers.

```ts
{ parent: string | undefined }
```

A conflict resolver returns to its blocked parent.

Today [src/record.ts:67](../src/record.ts#L67). Target **changes**.

<a id="name-pendingchecks"></a>

### pendingChecks

The current checkpoint can queue final workflow checks. D9 needs to resume a different operation on updated work. The workflow author supplies the entry to the engine.

```ts
{ pendingChecks?: string[] }
```

A stopped run queues its final checks for later execution.

Today [src/workflow.ts:245](../src/workflow.ts#L245). Target **changes**.

<a id="name-pendingstart"></a>

### pendingStart

The checkpoint marks a start whose initialization still needs to finish. The engine sets and clears this flag during initialization.

```ts
{ pendingStart?: true }
```

Recovery resumes the initialization interrupted by a crash.

Today [src/record.ts:105](../src/record.ts#L105). Target **changes**.

<a id="name-question"></a>

### question

Holds the prompt requiring a person's answer. The engine saves the field and projects it for run readers.

```ts
{ question: string }
```

The review step asks what to mention in the release note.

Today [src/record.ts:30](../src/record.ts#L30). Target **same**.

<a id="name-readable"></a>

### readable

The example check asks an editor to judge the note. The workflow author supplies the entry to the engine.

```ts
{ judge: 'editor' }
```

The writer's step runs the readability judgment before finishing.

Closest current operation [src/workflow.ts:13](../src/workflow.ts#L13). Target **new**.

<a id="name-repair"></a>

### repair

The example workflow fixes a problem, asks a human, then writes a note. The workflow author supplies the input and the engine executes it.

```ts
const workflow: Workflow = repair
```

Its final check runs the tests again.

Closest current operation [src/workflow.ts:13](../src/workflow.ts#L13). Target **new**.

<a id="name-replyto"></a>

### replyTo

The checkpoint identifies outstanding reply positions. The engine records the comment identity for the tracker.

```ts
type Positions = Run['replyTo']
```

The engine can identify the outstanding comment while the tracker looks up its line thread.

Today [src/record.ts:50](../src/record.ts#L50). Target **changes**.

<a id="name-result"></a>

### result

Holds the completed run's text, or the structured check outcome inside a history entry. The engine saves the field and projects it for run readers.

```ts
{ result: string }
```

The writer's finished note becomes the repair result.

Today [src/record.ts:17](../src/record.ts#L17). Target **changes**.

<a id="name-review"></a>

### review

The repair example waits for a human after the fix step. The workflow author supplies the entry to the engine.

```ts
{ needs: ['fix']; does: { ask: string } }
```

The engine asks what the release note should mention.

Closest current operation [src/workflow.ts:13](../src/workflow.ts#L13). Target **new**.

<a id="name-rounds"></a>

### rounds

Counts repeated visits per loop on a run and sets the loop bound as a number in a back edge. The engine saves the field and projects it for run readers.

```ts
{ rounds: Record<string,number> }
```

A review can return to fix until its configured round limit is reached.

Today [src/record.ts:46](../src/record.ts#L46). Target **same**.

<a id="name-type-run"></a>

### Run

The operational run record requires a bound work item today. The engine keeps the current value for its workflow driver.

```ts
type BoundRun = RunRecord & { subject: Subject }
```

The engine reads the current step while driving issue 7.

Today [src/record.ts:107](../src/record.ts#L107). Target **changes**.

<a id="name-run-lock"></a>

### run lock

The engine serializes competing writes to the same run. The engine acquires and releases the lock around state changes.

```ts
type Identity = Pick<RunView,'id'|'instance'>
```

A second worker waits while the owner checks admission and changes the run.

Today [src/run/steps.ts:184](../src/run/steps.ts#L184). Target **changes**.

<a id="name-type-runrecord"></a>

### RunRecord

The private checkpoint holds the state needed to resume a run. The engine writes it and supplies a projection to readers. The continuation shown below remains an incomplete sketch of the recovery contract in [D9](decisions.md#d9).

```ts
type Saved = RunView & { continuation?: string[] }
```

A restart reads which step and checks remain.

Today [src/record.ts:121](../src/record.ts#L121). Target **changes**. [Target declaration](types.ts#L78).

<a id="name-type-runrecord-state"></a>

### RunRecord.state

The tagged state records progress and the information needed to leave a wait. The engine writes this value and supplies it to readers.

```ts
type Progress = RunView['state']
```

A waiting review step keeps the question until the engine receives text.

Today [src/record.ts:44](../src/record.ts#L44). Target **changes**. [Target declaration](types.ts#L84).

<a id="name-type-runview"></a>

### RunView

The public projection lets callers read a run while keeping pending check work private. The engine writes this value and supplies it to readers.

```ts
type PublicRun = {
  id: string; instance: string; workflow: string; step: string
  state: typeof State.Type; tries: number; rounds: Record<string, number>
}
```

The tracker reads the waiting question to notify the issue thread.

Today [src/requests.ts:110](../src/requests.ts#L110). Target **changes**. [Target declaration](types.ts#L89).

<a id="name-type-runview-tries"></a>

### RunView.tries

Counts attempts at the current step. The engine writes this value and supplies it to readers.

```ts
type Attempts = RunView['tries']
```

The builder's failed tests can consume the first of two tries.

Today [src/record.ts:45](../src/record.ts#L45). Target **same**. [Target declaration](types.ts#L83).

<a id="name-scope"></a>

### scope

The totals reader identifies which run its accumulated values describe. The engine saves the field for its run readers.

```ts
{ scope: { run: string } }
```

A count of spending belongs to one run before a policy groups it by day.

Today [src/run/totals.ts:10](../src/run/totals.ts#L10). Target **changes**.

<a id="name-skill"></a>

### skill

Selects an optional skill for the agent. The workflow author supplies this field to the engine.

```ts
{ skill: string | undefined }
```

A workflow can attach a writing skill to its writer.

Today [src/workflow.ts:60](../src/workflow.ts#L60). Target **same**.

<a id="name-startkey"></a>

### startKey

The engine uses the start call identity to recognize duplicate starts. The engine saves and consults the key on a start.

```ts
{ startKey?: string }
```

Redelivering an issue start finds the existing run.

Today [src/record.ts:104](../src/record.ts#L104). Target **changes**.

<a id="name-state"></a>

### state

Groups run status with the data needed for that status. The engine saves the field and projects it for run readers.

```ts
{ state: RunView['state'] }
```

A waiting run stores the question to display.

Today [src/record.ts:44](../src/record.ts#L44). Target **changes**.

<a id="name-type-state"></a>

### State

The private schema distinguishes active work, three waiting cases, parking and terminal states. The engine writes this value and supplies it to readers.

```ts
type Progress =
  | { status: 'running' }
  | { status: 'waiting'; question: string }
  | { status: 'waiting'; why: string }
  | { status: 'waiting'; child: string }
  | { status: 'parked' | 'stopped'; why: string }
  | { status: 'done'; result: string }
```

A child wait holds the child's ID while an admission wait holds a reason.

Today [src/record.ts:44](../src/record.ts#L44). Target **changes**. [Target declaration](types.ts#L68).

<a id="name-status"></a>

### status

Distinguishes run states and, on check results, distinguishes passed, failed and skipped. The engine saves the field and projects it for run readers.

```ts
{ status: RunView['state']['status'] }
```

The tracker publishes waiting while the reviewer decides.

Today [src/record.ts:44](../src/record.ts#L44). Target **changes**.

<a id="name-step-kind"></a>

### Step kind

The operation selected by a workflow step. The [step sketch](steps.md) gives each kind a typed request made by `makeStepRequest`. The plugin example registers `release.confirm` with that request.

<a id="name-step-spec"></a>

### StepSpec

A named workflow entry with the kind and input accepted by one registered step request (inferred).

<a id="name-make-step-request"></a>

### makeStepRequest

Builds a typed request for one step kind in the [exploratory contract](steps.md#step-contract).

<a id="name-step-outcome"></a>

### StepOutcome

The reply to one start or resume in the [exploratory contract](types.ts). The engine uses pass, failed, wait or back to decide the next action.

<a id="name-step"></a>

### step

Identifies the current workflow step or the step that produced a history entry. The engine saves the field and projects it for run readers.

```ts
{ step: string }
```

After the builder passes, the run points to review.

Today [src/record.ts:43](../src/record.ts#L43). Target **same**.

<a id="name-type-stepfile"></a>

### StepFile

The input schema validates the configuration fields on one step. The engine keeps the current value for its workflow driver.

```ts
type Definition = typeof StepFile.Type
```

A definition may name an agent and its prerequisites.

Today [src/workflow.ts:53](../src/workflow.ts#L53). Target **changes**.

<a id="name-steps"></a>

### steps

Associates step names with the work to do. The workflow author supplies this field to the engine.

```ts
{ steps: Workflow['steps'] }
```

Repair declares fix, review and note.

Today [src/workflow.ts:15](../src/workflow.ts#L15). Target **changes**.

<a id="name-subject"></a>

### subject

The binding identifies the source work item when a caller operates on one. The engine binds this value for the tracker handling the call.

```ts
{ subject?: Subject }
```

A saved issue reference must still belong to the tracker accepting the write.

Today [src/requests.ts:374](../src/requests.ts#L374). Target **changes**.

<a id="name-type-subject"></a>

### Subject

A work item is identified by its provider and a provider-local identifier. The engine writes this value and supplies it to readers.

```ts
type Subject = { plugin: string; id: string }
```

The GitHub tracker identifies issue 7 using its own name and the string "7". This scopes writes and groups runs for the item. See the [word names decision](decisions.md#d47-word-names).

Today [src/event.ts:9](../src/event.ts#L9). Target **changes**.

<a id="name-tests"></a>

### tests

The example check runs the project's test command. The workflow author supplies the entry to the engine.

```ts
{ run: ['npm','test'] }
```

The repair workflow selects tests after the fix and again at completion.

Closest current operation [src/workflow.ts:13](../src/workflow.ts#L13). Target **new**.

<a id="name-to"></a>

### to

Names the step a backward edge enters. The workflow author supplies this field to the engine.

```ts
{ to: string }
```

The review edge points to fix.

Today [src/workflow.ts:27](../src/workflow.ts#L27). Target **same**.

<a id="name-transition"></a>

### transition

Applies one workflow outcome to one run. The engine writes this value and supplies it to readers.

```ts
(workflow: Workflow, run: Run, outcome: Outcome) => Run
```

The engine moves a passing step to its successor.

Today [src/workflow.ts:242](../src/workflow.ts#L242). Target **changes**.

<a id="name-tries"></a>

### tries

Counts attempts on the record and limits attempts in a step definition. The engine saves the field and projects it for run readers.

```ts
{ tries: number }
```

Repair allows two builder attempts.

Today [src/workflow.ts:24](../src/workflow.ts#L24). Target **same**.

<a id="name-updates"></a>

### updates

The proposed switch permits live workflow updates for one workflow. The operator would supply this setting to the workflow loader (inferred).

```ts
{ updates: boolean }
```

An operator permits edits to affect a particular running workflow (inferred).

Closest current operation [src/folder.ts:413](../src/folder.ts#L413). Target **new**.

<a id="name-value"></a>

### value

The totals reader stores accumulated measurement values under their names. The engine saves the field for its run readers.

```ts
{ value: Record<string,unknown> }
```

A budget reader obtains the accumulated value for the run.

Today [src/run/totals.ts:13](../src/run/totals.ts#L13). Target **changes**.

<a id="name-type-verbcall"></a>

### VerbCall

A recorded command carries identity, origin, input and optional attached files. The engine keeps the current value for its workflow driver.

```ts
type CallIdentity = Pick<VerbCall,'id'|'source'>
```

A retried start uses the command identity to find its pending run.

Today [src/event.ts:96](../src/event.ts#L96). Target **changes**.

<a id="name-version"></a>

### version

A version identifies the graph used to produce a check entry. The engine saves the check version for history readers.

```ts
{ version: string }
```

[D18](decisions.md#d18) requires a saved starting definition and content hash that remain recoverable after process restart. A check's version field alone is not that saved definition; the target run pin still needs to be represented.

Today [src/record.ts:202](../src/record.ts#L202). Target **changes**.

<a id="name-why"></a>

### why

Explains a wait, stop, backward move or counted skip. The engine saves the field and projects it for run readers.

```ts
{ why: string }
```

The limits plugin explains a budget wait in the saved run.

Today [src/record.ts:29](../src/record.ts#L29). Target **same**.

<a id="name-workflow"></a>

### workflow

Selects the graph that drives the run. The engine saves the field and projects it for run readers.

```ts
{ workflow: string }
```

A plugin starts the repair graph.

Today [src/record.ts:42](../src/record.ts#L42). Target **same**.

<a id="name-type-workflow"></a>

### Workflow

A named graph defines its steps, check definitions and final checks. The workflow author supplies the graph to the engine.

```ts
type GraphInput = Pick<Workflow,'name'|'steps'|'checks'|'endChecks'>
```

Repair runs a builder, asks a human, then runs a writer.

Today [src/workflow.ts:13](../src/workflow.ts#L13). Target **changes**. [Target declaration](types.ts#L50).

<a id="name-type-workflow-checks"></a>

### Workflow.checks

The workflow maps names to command checks or judge definitions. The workflow author supplies definitions to the engine.

```ts
type Checks = Workflow['checks']
```

Repair defines tests as a command and readable as an editor judgment.

Today [src/workflow.ts:16](../src/workflow.ts#L16). Target **changes**.

<a id="name-type-workflow-steps"></a>

### Workflow.steps

Maps step names to their action, prerequisites, checks and retry settings. The workflow author supplies steps to the engine.

```ts
type Steps = Workflow['steps']
```

The note step depends on the review step.

Today [src/workflow.ts:20](../src/workflow.ts#L20). Target **changes**. [Target declaration](types.ts#L52).

## Requests and hooks

<a id="name-type-abortsignal"></a>

### AbortSignal

The host's cancellation signal tells a handler when its caller stops waiting. The caller and handler share this type through their request declaration.

```ts
type Cancellation = RequestContext['signal']
```

Canceling a command tells the runner to interrupt it.

Today [src/requests.ts:390](../src/requests.ts#L390). Target **same**.

<a id="name-archived"></a>

### archived

Selects archive or restore within the same request. The caller supplies the field and the receiving engine command checks it.

```ts
{ archived: boolean }
```

An operator sends false to restore a completed repair.

Today [src/requests.ts:266](../src/requests.ts#L266). Target **changes**.

<a id="name-type-asynciterable"></a>

### AsyncIterable

A streamed answer lets its consumer await successive items. The caller and handler share this type through their request declaration.

```ts
AsyncIterable<typeof chunk.Type>
```

The engine reads test output until it receives the exit record.

Today [src/requests.ts:378](../src/requests.ts#L378). Target **same**.

<a id="name-at"></a>

### at

Lists permitted setting locations, or timestamps a saved check entry when used in history. The plugin declares the field for the engine's loader.

```ts
{ at: readonly ('instance'|'workflow'|'step'|'agent'|'check')[] }
```

The limits plugin accepts settings on instances, workflows and steps.

Today [src/define.ts:92](../src/define.ts#L92). Target **changes**.

<a id="name-authorization"></a>

### authorization

A request header carries the token checked by the access plugin. The declaring plugin and engine use this contract when exchanging typed requests.

```ts
{ authorization?: string }
```

The example access plugin extracts the token before resolving a user.

Today [src/requests.ts:339](../src/requests.ts#L339). Target **same**.

<a id="name-type-authrequest"></a>

### AuthRequest

Current Studio login input includes HTTP headers, a URL and optional submitted form. The engine supplies the value to the handling plugin.

```ts
type LoginUrl = AuthRequest['url']
```

A password plugin reads a submitted secret.

Today [src/plugin.ts:75](../src/plugin.ts#L75). Target **removed**.

<a id="name-type-authresult"></a>

### AuthResult

The current login reply distinguishes a visitor, a login location and a refusal. The engine supplies the value to the handling plugin.

```ts
type VisitorReply = typeof CheckLogin.successSchema.Type
```

The token plugin returns a visitor after validating a token.

Today [src/plugin.ts:77](../src/plugin.ts#L77). Target **removed**.

<a id="name-type-awaited"></a>

### Awaited

This TypeScript utility describes the value obtained by awaiting a promise. The caller and handler share this type through their request declaration.

```ts
type Value = Awaited<Promise<RunView>>
```

A caller receives a run view when a start completes.

Today [src/requests.ts:386](../src/requests.ts#L386). Target **same**.

<a id="name-busy"></a>

### busy

Marks a refusal caused by work already in progress. The engine and the observing plugin exchange this field.

```ts
{ busy: true | undefined }
```

A second start can encounter a busy run.

Today [src/requests.ts:15](../src/requests.ts#L15). Target **same**.

<a id="name-bytes"></a>

### bytes

Holds the uploaded image contents for a tool. The declaring plugin and engine use this contract when exchanging typed requests.

```ts
{ bytes: Uint8Array }
```

A posting tool consumes the screenshot while the session is open. [D14](decisions.md#d14) requires an actual byte-transfer seam for served receivers; this host callback does not supply one.

Today [src/tools.ts:68](../src/tools.ts#L68). Target **same**.

<a id="name-call"></a>

### call

Invokes a typed request on the engine or another plugin. The engine supplies the value to the plugin handling the call.

```ts
{ call: RequestContext['call'] }
```

The counts handler reads the instance's runs.

Today [src/requests.ts:386](../src/requests.ts#L386). Target **same**.

<a id="name-call-list"></a>

### call.list

Lists commands recorded for a run. A source, operator or plugin calls the engine.

```ts
(input: { id: string; instance?: string }) => Promise<VerbCall[]>
```

A tracker checks the calls already delivered to a run.

Today [src/requests.ts:269](../src/requests.ts#L269). Target **removed**.

<a id="name-caller"></a>

### caller

Names the component that initiated this call. The engine supplies the value to the plugin handling the call.

```ts
{ caller: string }
```

A handler can distinguish a call from the engine from a plugin call.

Today [src/requests.ts:374](../src/requests.ts#L374). Target **same**.

<a id="name-change"></a>

### change

Adds a durable operation key to a run selector. The engine supplies the value to the handling plugin.

```ts
type Change = Pick<RunView,'id'|'instance'> & { key: string }
```

An answer delivered twice identifies the same operation.

Today [src/requests.ts:221](../src/requests.ts#L221). Target **changes**.

<a id="name-changed"></a>

### changed

The common command reply returns a public run or a declared refusal. The engine supplies the value to the handling plugin.

```ts
{ success: typeof RunView; error: typeof Refused }
```

A rejected start supplies the reason instead of a run.

Today [src/requests.ts:231](../src/requests.ts#L231). Target **same**.

<a id="name-check"></a>

### check

Names the individual evaluated check. The engine and the observing plugin exchange this field.

```ts
{ check: string }
```

The history entry identifies tests as the failed check.

Today [src/result.ts:198](../src/result.ts#L198). Target **changes**.

<a id="name-cli"></a>

### cli

Declares command names and help for each command. The plugin declares the field for the engine's loader.

```ts
{ cli: Record<string,{ what: string; args?: string; flags?: readonly string[] }> }
```

The counts plugin exposes count.

Today [src/define.ts:184](../src/define.ts#L184). Target **changes**.

<a id="name-type-clihost"></a>

### CliHost

The current command host supplies preparation, drive, report and failure callbacks. The engine supplies the value to the handling plugin.

```ts
type Prepare = CliHost['prepare']
```

The example review command prepares work only when changes are requested.

Today [src/define.ts:35](../src/define.ts#L35). Target **removed**.

<a id="name-context"></a>

### context

The registration callback receives this scoped handler context as its second argument. The declaring plugin and engine use this contract when exchanging typed requests.

```ts
type Host = RequestContext
```

The limits handler reads validated settings from its context.

Today [src/requests.ts:380](../src/requests.ts#L380). Target **changes**.

<a id="name-costnote"></a>

### costNote

A current session hook may attach a human-readable note to spending. The declaring plugin and engine use this contract when exchanging typed requests.

```ts
{ costNote?: string }
```

The limits hook formats the run's active dollar cap.

Today [src/requests.ts:169](../src/requests.ts#L169). Target **removed**.

<a id="name-count"></a>

### count

The counts plugin uses this name for its CLI command and agent tool. The declaring plugin and engine use this contract when exchanging typed requests.

```ts
{ count: { description: string; request: PluginRequest } }
```

The command prints the count for the selected instance.

Closest current operation [examples/plugins/run-count.ts:8](../examples/plugins/run-count.ts#L8). Target **new**.

<a id="name-ctx"></a>

### ctx

The examples abbreviate the scoped request context with this parameter name. The declaring plugin and engine use this contract when exchanging typed requests.

```ts
type Context = RequestContext
```

The review helper sends its answer using the context's call method.

Today [src/requests.ts:380](../src/requests.ts#L380). Target **same**.

<a id="name-data"></a>

### data

Carries a JSON value to append to the trace. The caller supplies the field and the receiving engine command checks it.

```ts
{ data: unknown }
```

A plugin appends a posting receipt.

Today [src/requests.ts:272](../src/requests.ts#L272). Target **changes**.

<a id="name-defineplugin"></a>

### definePlugin

Declares a plugin's name, settings and capabilities. The setup function receives a registration callback, and verify in the sketch is the plugin's login handler. The plugin and engine use this contract at registration or dispatch.

```ts
definePlugin({ name: 'access', setup(handle) { handle(checkLogin, verify) } })
```

The counts plugin declares a page, a CLI command and a tool.

Today [src/define.ts:169](../src/define.ts#L169). Target **changes**. [Target declaration](types.ts#L28).

<a id="name-defineplugin-settings"></a>

### definePlugin.settings

Declares where settings may appear and how to validate them. The plugin and engine use this contract at registration or dispatch.

```ts
{ at: readonly ('instance'|'workflow'|'step'|'agent'|'check')[]; schema: Schema.Top }
```

A plugin can require a path at instance scope.

Today [src/define.ts:92](../src/define.ts#L92). Target **changes**. [Target declaration](types.ts#L30).

<a id="name-defineplugin-tools"></a>

### definePlugin.tools

Names the requests that an agent can invoke as tools. The plugin and engine use this contract at registration or dispatch.

```ts
Record<string,{ description: string; request: PluginRequest }>
```

The count tool calls the same request as the count page.

Today [src/define.ts:106](../src/define.ts#L106). Target **changes**. [Target declaration](types.ts#L40).

<a id="name-description"></a>

### description

Describes a tool to its caller. The plugin declares the field for the engine's loader.

```ts
{ description: string }
```

The count tool says it counts runs in this instance.

Today [src/define.ts:107](../src/define.ts#L107). Target **same**.

<a id="name-dict"></a>

### dict

The local schema maps string names to string values. The harness gives the runner string maps.

```ts
type Dictionary = Record<string,string>
```

A harness returns environment overrides for a command.

Today [src/requests.ts:310](../src/requests.ts#L310). Target **changes**.

<a id="name-digest"></a>

### digest

A short hash identifies the payload, reply, failure and stream schemas for one request. The declaring plugin and engine use this contract when exchanging typed requests.

```ts
{ digest: string }
```

The engine refuses a caller whose declaration differs from the handler's declaration.

Today [src/requests.ts:32](../src/requests.ts#L32). Target **same**.

<a id="name-drafts-freeze"></a>

### drafts.freeze

Collects and validates proposed writes before settlement. The engine calls the registered plugin.

```ts
typeof FreezeDrafts
```

The write owner prepares the list of proposed comments when a step passes.

Today [src/requests.ts:133](../src/requests.ts#L133). Target **removed**.

<a id="name-due"></a>

### due

Gives the next time discovery wants to run. The engine and the observing plugin exchange this field.

```ts
{ due: number | undefined }
```

The scheduler returns the next pending slot.

Today [src/requests.ts:213](../src/requests.ts#L213). Target **same**.

<a id="name-ended"></a>

### ended

A session end records the reason the agent stopped. The session driver reports the end to the engine.

```ts
{ ended: 'login' }
```

A login rejection currently triggers a terminal workflow stop.

Today [src/run/execute.ts:378](../src/run/execute.ts#L378). Target **changes**.

<a id="name-engine"></a>

### engine

Groups commands the engine answers. The engine supplies the value to the handling plugin.

```ts
type Commands = keyof typeof engine
```

A scheduling plugin uses the group's start command.

Today [src/requests.ts:235](../src/requests.ts#L235). Target **changes**.

<a id="name-engine-archiverun"></a>

### engine.archiveRun

This is the TypeScript member for [run.archive](#name-run-archive). Sets whether a run is archived. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; id: string; key: string; archived: boolean }) => Promise<RunView>
```

The operator restores an archived run by sending false.

Today [src/requests.ts:266](../src/requests.ts#L266). Target **changes**. [Target declaration](requests.ts#L23).

<a id="name-engine-checkrun"></a>

### engine.checkRun

This is the TypeScript member for [run.check](#name-run-check). Queues named workflow checks without another agent attempt. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; id: string; key: string; checks: [string, ...string[]] }) => Promise<RunView>
```

After updating a pull request branch, its owner asks the engine to rerun tests.

Closest current operation [src/run/pull/follow.ts:222](../src/run/pull/follow.ts#L222). Target **new**. [Target declaration](requests.ts#L24).

<a id="name-engine-endsession"></a>

### engine.endSession

This is the TypeScript member for [session.end](#name-session-end). Interrupts the current execution attempt. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; id: string; key: string; why: string }) => Promise<RunView>
```

An operator cancels a hung test command.

Today [src/requests.ts:261](../src/requests.ts#L261). Target **changes**. [Target declaration](requests.ts#L20).

<a id="name-engine-listruns"></a>

### engine.listRuns

This is the TypeScript member for [run.list](#name-run-list). Lists the public records in one instance. A source, operator or plugin calls the engine.

```ts
(input: { instance: string }) => Promise<RunView[]>
```

The count tool counts the entries returned for its selected project.

Today [src/requests.ts:279](../src/requests.ts#L279). Target **changes**. [Target declaration](requests.ts#L26).

<a id="name-engine-moverun"></a>

### engine.moveRun

This is the TypeScript member for [run.move](#name-run-move). Asks the engine to pass a step or send the run back. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; id: string; key: string; why: string; move: 'pass' | 'back' }) => Promise<RunView>
```

An operator sends the review step back with a reason.

Today [src/requests.ts:263](../src/requests.ts#L263). Target **changes**. [Target declaration](requests.ts#L18).

<a id="name-engine-readhistory"></a>

### engine.readHistory

This is the TypeScript member for [run.history](#name-run-history). Reads saved check entries and trace events together. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; id: string }) => Promise<{ checks: (typeof entry.Type)[]; trace: unknown[] }>
```

A results page reads the reason a final test skipped.

Closest current operation [src/page.ts:39](../src/page.ts#L39). Target **new**. [Target declaration](requests.ts#L27).

<a id="name-engine-readinstances"></a>

### engine.readInstances

This is the TypeScript member for [instances.read](#name-instances-read). Lists the projects currently served by the engine, including idle ones. A source, operator or plugin calls the engine.

```ts
() => Promise<Rpc.Success<typeof engine.readInstances>>
```

Today a comment listener looks up a project before it has any runs. In the target, plugins initialize from fixed configuration ([D11](decisions.md#d11)); no live configuration query is required.

Today [src/requests.ts:236](../src/requests.ts#L236). Target **removed**.

<a id="name-engine-readrun"></a>

### engine.readRun

This is the TypeScript member for [run.read](#name-run-read). Returns the public record of a single run. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; id: string }) => Promise<RunView>
```

A page opens the repair run selected from its listing.

Today [src/requests.ts:268](../src/requests.ts#L268). Target **changes**. [Target declaration](requests.ts#L25).

<a id="name-engine-restartrun"></a>

### engine.restartRun

This is the TypeScript member for [run.restart](#name-run-restart). Restarts a run, optionally at a named step. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; id: string; key: string; step?: string }) => Promise<RunView>
```

The operator restarts repair at the writer step.

Today [src/requests.ts:264](../src/requests.ts#L264). Target **changes**. [Target declaration](requests.ts#L22).

<a id="name-engine-resumerun"></a>

### engine.resumeRun

This is the TypeScript member for [run.resume](#name-run-resume). Asks the engine to continue a parked run. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; id: string; key: string }) => Promise<RunView>
```

An operator resumes after fixing a workspace error.

Today [src/requests.ts:265](../src/requests.ts#L265). Target **changes**. [Target declaration](requests.ts#L21).

<a id="name-engine-startrun"></a>

### engine.startRun

This is the TypeScript member for [run.start](#name-run-start). Starts a workflow once for a delivery key and returns the saved run. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; workflow: string; key: string; text: string }) => Promise<RunView>
```

A plugin chooses when to start repair and supplies the key and input text.

Today [src/requests.ts:237](../src/requests.ts#L237). Target **changes**. [Target declaration](requests.ts#L16).

<a id="name-engine-stoprun"></a>

### engine.stopRun

This is the TypeScript member for [run.stop](#name-run-stop). Ends the workflow and records why. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; id: string; key: string; why: string }) => Promise<RunView>
```

An operator stops a repair that is no longer needed.

Today [src/requests.ts:262](../src/requests.ts#L262). Target **changes**. [Target declaration](requests.ts#L19).

<a id="name-engine-tellrun"></a>

### engine.tellRun

This is the TypeScript member for [run.tell](#name-run-tell). Delivers text to an existing run under a stable key. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; id: string; key: string; text: string }) => Promise<RunView>
```

A plugin or operator sends text to the engine with `run.tell`. The engine handles it as `answer`. At a human wait, the text answers the step. If the run is busy with an agent or plugin, the engine refuses with `busy`. For an ended run that can take an answer, the engine queues the call, sets `pendingCalls` and reopens the run to handle it. If no step can answer, the engine refuses. A harness sees the text only as input to the next agent step. See the [input request name](decisions.md#d46-input-request-name). <!-- code: src/engine.ts src/run/instruction.ts src/run/sync.ts -->

Today [src/requests.ts:257](../src/requests.ts#L257). Target **changes**. [Target declaration](requests.ts#L17).

<a id="name-engine-writetrace"></a>

### engine.writeTrace

This is the TypeScript member for [trace.write](#name-trace-write). Appends keyed evidence to a run's history. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; id: string; key: string; data: unknown }) => Promise<void>
```

A plugin records the receipt for delivering a result.

Today [src/requests.ts:270](../src/requests.ts#L270). Target **changes**. [Target declaration](requests.ts#L32).

<a id="name-entry"></a>

### entry

Identifies one saved check and its outcome. The engine and the observing plugin exchange this field.

```ts
{ entry: { at: string; step: string; check: string; result: CheckResult } }
```

The observer receives the writer's skipped readability result.

Today [src/record.ts:199](../src/record.ts#L199). Target **changes**.

<a id="name-env"></a>

### env

Supplies permitted environment values in a handler, while command inputs carry string environment overrides. The engine supplies the value to the plugin handling the call.

```ts
{ env: Readonly<Record<string,Redacted.Redacted<string> | undefined>> }
```

The remote runner reads its configured service setting.

Today [src/requests.ts:396](../src/requests.ts#L396). Target **changes**.

<a id="name-error"></a>

### error

The schema specifies failures that may cross the request boundary. The request author declares it, and the engine validates failures raised by the handler.

```ts
type Failure = typeof Refused.Type
```

A busy run returns a refusal with a reason.

Today [src/requests.ts:24](../src/requests.ts#L24). Target **same**.

<a id="name-files"></a>

### files

Locates plugin-owned persistent state. The engine supplies the value to the plugin handling the call.

```ts
{ files: { dir: string } }
```

The tracker stores a delivery receipt under its files directory.

Today [src/requests.ts:387](../src/requests.ts#L387). Target **same**.

<a id="name-files-dir"></a>

### files.dir

The directory belongs to the plugin whose handler is executing. The engine supplies it to the plugin.

```ts
{ dir: string }
```

A tracker can store a delivery cursor here.

Today [src/requests.ts:387](../src/requests.ts#L387). Target **same**.

<a id="name-handle"></a>

### handle

Registers the function that will answer a particular request. In upload storage, a handle instead means a temporary file reference. The plugin and engine use this contract at registration or dispatch.

```ts
<R extends PluginRequest>(request: R, run: (input: Rpc.Payload<R>, context: RequestContext) => Reply<R>) => void
```

The limits plugin registers its spending check.

Closest current operation [src/define.ts:164](../src/define.ts#L164). Target **new**. [Target declaration](types.ts#L33).

<a id="name-hash"></a>

### hash

Identifies a saved sequence of bytes by its contents. The declaring plugin and engine use this contract when exchanging typed requests.

```ts
{ hash: string }
```

Two copies of the same screenshot have the same content hash.

Today [src/tools.ts:97](../src/tools.ts#L97). Target **changes**.

<a id="name-type-hookcontext"></a>

### HookContext

The older API plan uses this name for the environment supplied to hook implementations. The baseline uses request context types for that role. The declaring plugin and engine use this contract when exchanging typed requests.

```ts
type Host = RequestContext<unknown>
```

A status handler receives files, logging and a cancellation signal.

Today [src/define.ts:96](../src/define.ts#L96). Target **removed**.

<a id="name-input"></a>

### input

Counts input tokens in usage, names input for a harness and holds the payload at a call site. The engine and the observing plugin exchange this field.

```ts
{ input: number }
```

The admission check receives the builder's input-token count.

Today [src/requests.ts:105](../src/requests.ts#L105). Target **changes**.

<a id="name-instances-changed"></a>

### instances.changed

Tells the discovery plugin to look for work in one configured project. The engine calls the registered plugin.

```ts
(input: { instance: string }) => Promise<{ due?: number }>
```

The GitHub tracker checks for a trusted delivery and returns an empty reply when it has no timer. This is a work-discovery tick; [D11](decisions.md#d11) removes live configuration changes and requires restart instead. The current tag still needs a clearer name.

Today [src/requests.ts:211](../src/requests.ts#L211). Target **changes**. [Target declaration](requests.ts#L36).

<a id="name-instances-read"></a>

### instances.read

Lists the projects currently served by the engine, including idle ones. A source, operator or plugin calls the engine.

```ts
() => Promise<Rpc.Success<typeof engine.readInstances>>
```

Today a comment listener looks up a project before it has any runs. In the target, plugins initialize from fixed configuration ([D11](decisions.md#d11)); no live configuration query is required.

Today [src/requests.ts:236](../src/requests.ts#L236). Target **removed**.

<a id="name-retry-id"></a>

### Retry ID

Proposed name `retryId` for the caller's ID for one action across retries. The other options are `dedupeId`, `requestId`, `idempotencyKey` and the existing [key](#name-key). The engine also uses a key on notices. See [D47](decisions.md#d47-word-names).

<a id="name-work-item"></a>

### Work item

Proposed name `workItem` for a plugin and its item ID if the engine keeps [Subject](#name-type-subject). Other options are `item`, `owner`, [origin](#name-origin), [replyTo](#name-replyto) and `subject`. A thread identifies a reply destination within that item.

<a id="name-step-attempt"></a>

### StepAttempt

Proposed public name for one [attempt](#name-attempt) at a workflow step.

<a id="name-harness-session"></a>

### AgentSession

Proposed public name for the [session](#name-session) that an agent harness opens or resumes.

<a id="name-key"></a>

### key

Identifies a delivery or change across retries. The caller supplies the field and the receiving engine command checks it.

```ts
{ key: string }
```

A scheduling plugin can use the due time as its start key. See the [key meanings](decisions.md#key-meanings) and the [retry ID proposal](#name-retry-id).

Today [src/requests.ts:246](../src/requests.ts#L246). Target **changes**.

<a id="name-keys"></a>

### keys

The current request context carries the plugin's resolved configuration keys. The engine supplies configuration to a plugin handler.

```ts
type Settings = RequestContext<unknown>['keys']
```

The limits hook reads its configured policy from the current host.

Today [src/requests.ts:381](../src/requests.ts#L381). Target **changes**.

<a id="name-log"></a>

### log

Emits a line through the host logger. The engine supplies the value to the plugin handling the call.

```ts
{ log: (line: string) => void }
```

A limits handler reports why admission was delayed.

Today [src/requests.ts:389](../src/requests.ts#L389). Target **same**.

<a id="name-makeerrorclass"></a>

### makeErrorClass

This local alias constructs a schema-backed failure class. The contract author supplies the schema used by caller and handler.

```ts
typeof Schema.TaggedError
```

The refusal class declares a required reason.

Today [src/requests.ts:14](../src/requests.ts#L14). Target **same**.

<a id="name-maximum"></a>

### maximum

Sets optional ceilings for individual usage measures. The engine and the observing plugin exchange this field.

```ts
{ maximum: Partial<typeof usage.Type> | undefined }
```

A policy can cap dollars while leaving minutes uncapped.

Today [src/requests.ts:170](../src/requests.ts#L170). Target **changes**.

<a id="name-minutes"></a>

### minutes

Measures elapsed time in usage and the time ceiling in an admission reply. The engine and the observing plugin exchange this field.

```ts
{ minutes: number }
```

A policy permits only the remaining minutes.

Today [src/requests.ts:182](../src/requests.ts#L182). Target **changes**.

<a id="name-mode"></a>

### mode

The hosting option distinguishes a local module from a served process. The operator would choose the host mode for the loader (inferred).

```ts
{ mode: 'local' | 'served' }
```

The dual-host option lets one plugin run locally (inferred).

Closest current operation [src/plugin.ts:157](../src/plugin.ts#L157). Target **new**.

<a id="name-move"></a>

### move

Selects the direction of an explicit step transition. The caller supplies the field and the receiving engine command checks it.

```ts
{ move: 'pass' | 'back' }
```

A reviewer sends the builder back to fix a test.

Today [src/requests.ts:263](../src/requests.ts#L263). Target **same**.

<a id="name-next"></a>

### next

A proposed chain gives each local admission handler a callback for invoking the remaining handlers. The declaring plugin and engine use this contract when exchanging typed requests.

```ts
() => Promise<{ wait?: string }>
```

A policy with no objection lets the next policy check the session (inferred).

Closest current operation [src/run/events.ts:227](../src/run/events.ts#L227). Target **new**.

<a id="name-type-noinfer"></a>

### NoInfer

This TypeScript utility prevents a payload or handler from changing the request type inferred at registration. The caller and handler share this type through their request declaration.

```ts
type Input<R extends PluginRequest> = NoInfer<Rpc.Payload<R>>
```

The page request determines which instance input its handler accepts.

Closest current operation [src/requests.ts:386](../src/requests.ts#L386). Target **new**.

<a id="name-notices"></a>

### notices

Groups the requests the engine sends when discovering work, publishing changes or checking admission. The engine supplies the value to the handling plugin.

```ts
type Notifications = keyof typeof notices
```

Before launching the builder the engine sends an admission request.

Today [src/requests.ts:366](../src/requests.ts#L366). Target **changes**.

<a id="name-notices-changed"></a>

### notices.changed

This is the TypeScript member for [status.changed](#name-status-changed). Today the engine sends the current run and optional previous status and step. In the target sketch one observer receives the saved run with a notification ID (inferred).

```ts
(input: { run: RunView; key: string }) => Promise<void>
```

The tracker looks up the saved thread and posts the new waiting state.

Today [src/requests.ts:118](../src/requests.ts#L118). Target **changes**. [Target declaration](requests.ts#L40).

<a id="name-notices-checked"></a>

### notices.checked

This is the TypeScript member for [session.checked](#name-session-checked). Asks the admission plugin whether work may proceed and which usage ceilings apply. The engine calls the registered plugin.

```ts
(input: { run: RunView; usage: typeof usage.Type }) => Promise<{ wait?: string; maximum?: Partial<typeof usage.Type> }>
```

Before launching the builder, the limits plugin compares reported spending with the configured cap and can return a reason to wait.

Today [src/requests.ts:176](../src/requests.ts#L176). Target **changes**. [Target declaration](requests.ts#L42).

<a id="name-notices-result"></a>

### notices.result

This is the TypeScript member for [result.changed](#name-result-changed). Delivers one saved workflow check entry to the result observer. The engine calls the registered plugin.

```ts
(input: { run: RunView; key: string; entry: typeof entry.Type }) => Promise<void>
```

The observer publishes the reason the readability check skipped.

Closest current operation [src/record.ts:199](../src/record.ts#L199). Target **new**. [Target declaration](requests.ts#L41).

<a id="name-notices-sync"></a>

### notices.sync

This is the TypeScript member for [instances.changed](#name-instances-changed). Tells the discovery plugin to look for work in one configured project. The engine calls the registered plugin.

```ts
(input: { instance: string }) => Promise<{ due?: number }>
```

The GitHub tracker checks for a trusted delivery and returns an empty reply when it has no timer. This is a work-discovery tick; [D11](decisions.md#d11) removes live configuration changes and requires restart instead. The current tag still needs a clearer name.

Today [src/requests.ts:211](../src/requests.ts#L211). Target **changes**. [Target declaration](requests.ts#L36).

<a id="name-on-comment"></a>

### on.comment

Configures what an ordinary tracker comment does to a run. The workflow author configures the tracker in the proposed split.

```ts
type CommentMove = 'answer' | 'back' | 'pass' | 'stop' | 'none'
```

With none selected a plain review comment need only receive a reaction.

Today [src/verbs.ts:153](../src/verbs.ts#L153). Target **changes**.

<a id="name-operation"></a>

### operation

Identifies this operation across related calls. The engine supplies the value to the plugin handling the call.

```ts
{ operation: string }
```

A tracker associates a write receipt with the operation that produced it.

Today [src/requests.ts:374](../src/requests.ts#L374). Target **same**.

<a id="name-output"></a>

### output

Counts output tokens in usage and carries output text or its destination in harness calls. The engine and the observing plugin exchange this field.

```ts
{ output: number }
```

The harness reads the command output before returning a result.

Today [src/requests.ts:106](../src/requests.ts#L106). Target **changes**.

<a id="name-page"></a>

### page

Registers a Studio page and its refresh triggers. The plugin declares the field for the engine's loader.

```ts
{ page: { title: string; watch?: readonly string[] } }
```

The counts plugin exposes Run count.

Today [src/define.ts:178](../src/define.ts#L178). Target **changes**.

<a id="name-payload"></a>

### payload

The schema specifies the input a caller must send. The request author declares it, and the engine validates the caller's input.

```ts
type Payload = Rpc.Payload<typeof engine.tellRun>
```

A tell requires the target run and the answer text.

Today [src/requests.ts:24](../src/requests.ts#L24). Target **same**.

<a id="name-plugin"></a>

### plugin

The subject carries the name of the tracker that owns the ID. The tracker supplies its identity when the engine binds a subject.

```ts
{ plugin: string }
```

The GitHub tracker can recognize an issue ID bound to its own name.

Today [src/event.ts:9](../src/event.ts#L9). Target **changes**.

<a id="name-type-plugincontext"></a>

### PluginContext

The current host gives plugins settings, environment, logging and private files. The engine supplies the value to the handling plugin.

```ts
type Settings = PluginContext<{ inbox: string }>['settings']
```

A page reads the settings configured for its owner.

Today [src/define.ts:30](../src/define.ts#L30). Target **removed**.

<a id="name-type-pluginrequest"></a>

### PluginRequest

An Effect remote procedure call declaration names a request and describes its input, success, failure and streaming mode. The plugin and engine use this contract at registration or dispatch.

```ts
type PluginRequest = Rpc.AnyWithProps
```

The engine checks a registered request's schema before delivering a payload.

Today [src/requests.ts:21](../src/requests.ts#L21). Target **same**. [Target declaration](types.ts#L4).

<a id="name-type-promise"></a>

### Promise

A unary call resolves once with a result or rejects with a failure. The caller and handler share this type through their request declaration.

```ts
Promise<RunView>
```

An accepted start resolves with the saved run.

Today [src/requests.ts:377](../src/requests.ts#L377). Target **same**.

<a id="name-readfile"></a>

### readFile

Reads bytes from a one-use session upload reference in the current tool host. An in-process tool calls the engine.

```ts
NonNullable<RequestHost['readFile']>
```

A posting tool consumes the screenshot while the session is open. [D14](decisions.md#d14) requires an actual byte-transfer seam for served receivers; this host callback does not supply one.

Today [src/requests.ts:406](../src/requests.ts#L406). Target **changes**.

<a id="name-type-readonly"></a>

### Readonly

This TypeScript utility prevents assignment to properties through the given type. The caller and handler share this type through their request declaration.

```ts
Readonly<{ dir: string }>
```

A handler can read the supplied directory without replacing it on the context.

Today [src/requests.ts:396](../src/requests.ts#L396). Target **same**.

<a id="name-reads"></a>

### reads

Lists earlier step reports that enter a later prompt. The workflow compiler supplies report names to the engine.

```ts
{ reads?: readonly string[] }
```

The writer receives a builder's report after a parallel group finishes.

Today [src/workflow.ts:25](../src/workflow.ts#L25). Target **changes**.

<a id="name-reason"></a>

### reason

Explains a refused request, and names the local command schema bundle that adds a required why field. The engine and the observing plugin exchange this field.

```ts
{ reason: string }
type ChangeWithReason = Pick<RunView,'id'|'instance'> & { key: string; why: string }
```

An unknown CLI command yields a readable refusal.

Today [src/requests.ts:15](../src/requests.ts#L15). Target **changes**.

<a id="name-type-record"></a>

### Record

This TypeScript utility describes values indexed by keys of a specified type. The caller and handler share this type through their request declaration.

```ts
Record<string,string[]>
```

Command flags map each flag name to its supplied values.

Today [src/requests.ts:396](../src/requests.ts#L396). Target **same**.

<a id="name-type-redacted-redacted"></a>

### Redacted.Redacted

An Effect wrapper keeps a secret's plain value out of ordinary display. The caller and handler share this type through their request declaration.

```ts
Redacted.Redacted<string>
```

The credential provider returns a protected secret to the runner.

Today [src/requests.ts:396](../src/requests.ts#L396). Target **same**.

<a id="name-ref"></a>

### ref

A session upload uses a temporary reference; a git operation can use a separate revision reference. The declaring plugin and engine use this contract when exchanging typed requests.

```ts
{ ref: string }
```

On upload the server creates a random file reference and gives it to the agent.

Today [src/tools.ts:94](../src/tools.ts#L94). Target **changes**.

<a id="name-type-refused"></a>

### Refused

A declared failure explains why a request could not be accepted. The plugin and engine use this contract at registration or dispatch.

```ts
type Failure = { reason: string; busy?: true }
```

The example CLI rejects an unknown command with its name in the reason.

Today [src/requests.ts:15](../src/requests.ts#L15). Target **changes**. [Target declaration](types.ts#L21).

<a id="name-registered"></a>

### registered

Brands the value returned by registration with a private unique symbol. The declaration helper returns this marker to the plugin loader.

```ts
{ readonly [registered]: true }
```

A registered counts plugin carries the registration brand.

Closest current operation [src/define.ts:169](../src/define.ts#L169). Target **new**.

<a id="name-type-reply"></a>

### Reply

A handler returns a promise for one answer or an asynchronous sequence of chunks. The plugin and engine use this contract at registration or dispatch.

```ts
type Response<R> = [Rpc.SuccessChunk<R>] extends [never] ? Promise<Rpc.Success<R>> : AsyncIterable<Rpc.SuccessChunk<R>>
```

A count resolves once while a test process streams lines.

Today [src/requests.ts:376](../src/requests.ts#L376). Target **same**. [Target declaration](types.ts#L6).

<a id="name-request"></a>

### request

Identifies the RPC that implements a tool. The plugin declares the field for the engine's loader.

```ts
{ request: PluginRequest }
```

Count invokes the same request as the page.

Closest current operation [src/define.ts:106](../src/define.ts#L106). Target **new**.

<a id="name-type-requestcontext"></a>

### RequestContext

The engine gives each handler its caller, operation, scoped settings, files and cancellation signal. The plugin and engine use this contract at registration or dispatch.

```ts
type Context<S> = {
  settings: S; caller: string; operation: string
  session?: { run: RunView; id: string }; signal: AbortSignal
  files: { dir: string }; env: RequestContext<S>['env']
  log(line: string): void
  call: RequestContext<S>['call']
}
```

A tracker checks its deliveries and calls the engine.

Today [src/requests.ts:380](../src/requests.ts#L380). Target **changes**. [Target declaration](types.ts#L8).

<a id="name-type-requestcontext-call"></a>

### RequestContext.call

Sends a schema-checked payload and returns its typed reply or stream. The plugin and engine use this contract at registration or dispatch.

```ts
<R extends PluginRequest>(request: R, input: Rpc.Payload<R>) => Promise<Awaited<Reply<R>>>
```

A tracker calls the engine to deliver the user's text.

Today [src/requests.ts:386](../src/requests.ts#L386). Target **changes**. [Target declaration](types.ts#L17).

<a id="name-type-requestcontext-files"></a>

### RequestContext.files

A plugin receives a private state directory for durable receipts and settings-related files. The engine provides the location to the plugin.

```ts
type Files = RequestContext['files']
```

The tracker saves the thread associated with its run.

Today [src/requests.ts:387](../src/requests.ts#L387). Target **same**.

<a id="name-type-requestcontext-signal"></a>

### RequestContext.signal

Cancels work scoped to the current request. The engine supplies the value to the handling plugin.

```ts
type Cancellation = RequestContext['signal']
```

A canceled page read releases the resources it opened.

Today [src/requests.ts:390](../src/requests.ts#L390). Target **same**.

<a id="name-result-changed"></a>

### result.changed

Delivers one saved workflow check entry to the result observer. The engine calls the registered plugin.

```ts
(input: { run: RunView; key: string; entry: typeof entry.Type }) => Promise<void>
```

The observer publishes the reason the readability check skipped.

Closest current operation [src/record.ts:199](../src/record.ts#L199). Target **new**. [Target declaration](requests.ts#L41).

<a id="name-type-rpc"></a>

### Rpc

The Effect RPC library describes named calls and derives their TypeScript interfaces. The caller and handler share this type through their request declaration.

```ts
typeof Rpc.make
```

The engine declares the start request with input, success and failure schemas.

Today [src/requests.ts:3](../src/requests.ts#L3). Target **same**.

<a id="name-type-rpc-anywithprops"></a>

### Rpc.AnyWithProps

The shared Effect base type represents an RPC declaration together with its schemas. The caller and handler share this type through their request declaration.

```ts
type Request = Rpc.AnyWithProps
```

The registry accepts both command and streaming declarations.

Today [src/requests.ts:21](../src/requests.ts#L21). Target **same**.

<a id="name-type-rpc-payload"></a>

### Rpc.Payload

The input type comes from the declaration of a particular request. The caller and handler share this type through their request declaration.

```ts
type StartInput = Rpc.Payload<typeof engine.startRun>
```

A start request includes the instance, workflow, key and text.

Today [src/requests.ts:386](../src/requests.ts#L386). Target **same**.

<a id="name-type-rpc-success"></a>

### Rpc.Success

The success type comes from the request declaration. The caller and handler share this type through their request declaration.

```ts
type Started = Rpc.Success<typeof engine.startRun>
```

A successful start returns a public run view.

Today [src/requests.ts:377](../src/requests.ts#L377). Target **same**.

<a id="name-type-rpc-successchunk"></a>

### Rpc.SuccessChunk

The item type of a streaming call comes from its success schema. The caller and handler share this type through their request declaration.

```ts
type Output = Rpc.SuccessChunk<typeof runner.exec>
```

A runner sends a line chunk and then an exit chunk.

Today [src/requests.ts:376](../src/requests.ts#L376). Target **same**.

<a id="name-run"></a>

### run

The shared run selector pairs a run ID with its instance. In a notice it instead contains the public run, and in a workflow action it is the argument list to execute. The engine supplies the value to the handling plugin.

```ts
type Selector = Pick<RunView,'id'|'instance'>
type Action = { run: readonly string[] }
type Notice = { run: RunView }
```

A page reads the selected repair run by instance and ID.

Today [src/requests.ts:174](../src/requests.ts#L174). Target **changes**.

<a id="name-run-archive"></a>

### run.archive

Sets whether a run is archived. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; id: string; key: string; archived: boolean }) => Promise<RunView>
```

The operator restores an archived run by sending false.

Today [src/requests.ts:266](../src/requests.ts#L266). Target **changes**. [Target declaration](requests.ts#L23).

<a id="name-run-check"></a>

### run.check

Queues named workflow checks without another agent attempt. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; id: string; key: string; checks: [string, ...string[]] }) => Promise<RunView>
```

After updating a pull request branch, its owner asks the engine to rerun tests.

Closest current operation [src/run/pull/follow.ts:222](../src/run/pull/follow.ts#L222). Target **new**. [Target declaration](requests.ts#L24).

<a id="name-run-history"></a>

### run.history

Reads saved check entries and trace events together. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; id: string }) => Promise<{ checks: (typeof entry.Type)[]; trace: unknown[] }>
```

A results page reads the reason a final test skipped.

Closest current operation [src/page.ts:39](../src/page.ts#L39). Target **new**. [Target declaration](requests.ts#L27).

<a id="name-run-list"></a>

### run.list

Lists the public records in one instance. A source, operator or plugin calls the engine.

```ts
(input: { instance: string }) => Promise<RunView[]>
```

The count tool counts the entries returned for its selected project.

Today [src/requests.ts:279](../src/requests.ts#L279). Target **changes**. [Target declaration](requests.ts#L26).

<a id="name-run-move"></a>

### run.move

Asks the engine to pass a step or send the run back. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; id: string; key: string; why: string; move: 'pass' | 'back' }) => Promise<RunView>
```

An operator sends the review step back with a reason.

Today [src/requests.ts:263](../src/requests.ts#L263). Target **changes**. [Target declaration](requests.ts#L18).

<a id="name-run-read"></a>

### run.read

Returns the public record of a single run. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; id: string }) => Promise<RunView>
```

A page opens the repair run selected from its listing.

Today [src/requests.ts:268](../src/requests.ts#L268). Target **changes**. [Target declaration](requests.ts#L25).

<a id="name-run-restart"></a>

### run.restart

Restarts a run, optionally at a named step. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; id: string; key: string; step?: string }) => Promise<RunView>
```

The operator restarts repair at the writer step.

Today [src/requests.ts:264](../src/requests.ts#L264). Target **changes**. [Target declaration](requests.ts#L22).

<a id="name-run-resume"></a>

### run.resume

Asks the engine to continue a parked run. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; id: string; key: string }) => Promise<RunView>
```

An operator resumes after fixing a workspace error.

Today [src/requests.ts:265](../src/requests.ts#L265). Target **changes**. [Target declaration](requests.ts#L21).

<a id="name-run-start"></a>

### run.start

Starts a workflow once for a delivery key and returns the saved run. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; workflow: string; key: string; text: string }) => Promise<RunView>
```

A plugin chooses when to start repair and supplies the key and input text.

Today [src/requests.ts:237](../src/requests.ts#L237). Target **changes**. [Target declaration](requests.ts#L16).

<a id="name-run-stop"></a>

### run.stop

Ends the workflow and records why. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; id: string; key: string; why: string }) => Promise<RunView>
```

An operator stops a repair that is no longer needed.

Today [src/requests.ts:262](../src/requests.ts#L262). Target **changes**. [Target declaration](requests.ts#L19).

<a id="name-run-answer"></a>

### run.answer

Proposed name for [run.tell](#name-run-tell). It matches the engine verb. See the [input request name](decisions.md#d46-input-request-name).

<a id="name-run-input"></a>

### run.input

Proposed name for [run.tell](#name-run-tell). It describes the text the caller supplies. See the [input request name](decisions.md#d46-input-request-name).

<a id="name-pendingcalls"></a>

### pendingCalls

The engine saves `{ pendingCalls: true }` on an ended run with a queued call. The scheduler checks the run again. <!-- code: src/engine.ts src/run/instruction.ts src/run/sync.ts -->

<a id="name-answer"></a>

### answer

The engine handles [run.tell](#name-run-tell) with this verb. The text can answer a human wait. <!-- code: src/engine.ts src/run/instruction.ts src/run/sync.ts -->

<a id="name-cancel"></a>

### cancel

The engine handles [session.end](#name-session-end) with this verb. It interrupts the attempt and asks how to continue. <!-- code: src/engine.ts src/run/instruction.ts src/run/sync.ts -->

<a id="name-run-tell"></a>

### run.tell

Delivers text to an existing run under a stable key. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; id: string; key: string; text: string }) => Promise<RunView>
```

A tracker forwards a person's release-note answer to the waiting review step.

Today [src/requests.ts:257](../src/requests.ts#L257). Target **changes**. [Target declaration](requests.ts#L17).

<a id="name-run-unarchive"></a>

### run.unarchive

Restores a run to the active listing through a separate command today. A source, operator or plugin calls the engine.

```ts
(input: Rpc.Payload<typeof engine.unarchiveRun>) => Promise<RunView>
```

The operator brings a finished repair back into view.

Today [src/requests.ts:267](../src/requests.ts#L267). Target **removed**.

<a id="name-type-runnerhost"></a>

### RunnerHost

The current runner factory receives its data directory and optional image and cache settings. The engine supplies the value to the handling plugin.

```ts
type Location = RunnerHost['data']
```

A runner uses its data directory when allocating a workspace.

Today [src/define.ts:46](../src/define.ts#L46). Target **removed**.

<a id="name-runs-restore"></a>

### runs.restore

Offers saved checkpoints for restoring an instance. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; runs?: Checkpoint[] }) => Promise<{ needed: boolean }>
```

A tracker supplies its saved run checkpoints after a restart.

Today [src/requests.ts:252](../src/requests.ts#L252). Target **removed**.

<a id="name-schema"></a>

### schema

Validates settings and determines their TypeScript type. The plugin declares the field for the engine's loader.

```ts
{ schema: Schema.Top }
```

A plugin can require a path in its settings.

Today [src/define.ts:92](../src/define.ts#L92). Target **changes**.

<a id="name-type-schema"></a>

### Schema

The Effect schema library describes values and validates them at runtime. The caller and handler share this type through their request declaration.

```ts
typeof Schema.String
```

The loader checks the type of each required setting.

Today [src/requests.ts:2](../src/requests.ts#L2). Target **same**.

<a id="name-type-schema-top"></a>

### Schema.Top

The settings parameter can accept any supported schema. The caller and handler share this type through their request declaration.

```ts
type SettingsSchema = Schema.Top
```

The limits plugin supplies a schema with a numeric spending ceiling.

Today [src/define.ts:92](../src/define.ts#L92). Target **same**.

<a id="name-type-schema-undefined"></a>

### Schema.Undefined

The default settings schema describes a plugin with no settings. The caller and handler share this type through their request declaration.

```ts
type NoSettings = typeof Schema.Undefined.Type
```

The access plugin registers without a settings block.

Closest current operation [src/requests.ts:380](../src/requests.ts#L380). Target **new**.

<a id="name-session"></a>

### session

A harness session is an agent conversation that can resume on a later attempt. In the target, command execution and replay use a session ID. The handler context pairs that ID with the public run. The engine supplies the value to the plugin handling the call.

```ts
{ session: string }
type Scope = RequestContext['session']
```

Replay requests output for the interrupted session.

Today [src/requests.ts:350](../src/requests.ts#L350). Target **changes**.

<a id="name-session-checked"></a>

### session.checked

Asks the admission plugin whether work may proceed and which usage ceilings apply. The engine calls the registered plugin.

```ts
(input: { run: RunView; usage: typeof usage.Type }) => Promise<{ wait?: string; maximum?: Partial<typeof usage.Type> }>
```

Before launching the builder, the limits plugin compares reported spending with the configured cap and can return a reason to wait.

Today [src/requests.ts:176](../src/requests.ts#L176). Target **changes**. [Target declaration](requests.ts#L42).

<a id="name-session-end"></a>

### session.end

Interrupts the current execution attempt. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; id: string; key: string; why: string }) => Promise<RunView>
```

An operator cancels a hung test command.

Today [src/requests.ts:261](../src/requests.ts#L261). Target **changes**. [Target declaration](requests.ts#L20).

<a id="name-type-sessionhook"></a>

### SessionHook

The older API plan uses this name for a callback that decides whether a session can proceed. The baseline registers that callback against its request tag. The declaring plugin and engine use this contract when exchanging typed requests.

```ts
type Admission = Requests['session.checked']
```

The limits plugin returns a wait reason when spending blocks execution.

Today [src/requests.ts:176](../src/requests.ts#L176). Target **removed**.

<a id="name-settings"></a>

### settings

Carries the handler's validated configuration for the current scope. The engine supplies the value to the plugin handling the call.

```ts
{ settings: S }
```

A plugin reads its settings for the selected instance.

Today [src/requests.ts:380](../src/requests.ts#L380). Target **changes**.

<a id="name-setup"></a>

### setup

Runs once at registration to bind requests to implementations. The plugin and engine use this contract at registration or dispatch.

```ts
(handle: <R extends PluginRequest>(request: R, run: (input: Rpc.Payload<R>, context: RequestContext) => Reply<R>) => void) => void
```

The Docker plugin binds the workspace open request.

Closest current operation [src/define.ts:202](../src/define.ts#L202). Target **new**. [Target declaration](types.ts#L32).

<a id="name-signal"></a>

### signal

Carries cancellation from the host to the handler. The engine supplies the value to the plugin handling the call.

```ts
{ signal: AbortSignal }
```

Canceling the builder interrupts the Docker command.

Today [src/requests.ts:390](../src/requests.ts#L390). Target **same**.

<a id="name-run-change-hook"></a>

### Run change hook names

`run.statusChanged`, `run.changed` and `on.runChanged` are options for the engine hook that reports a run's status and step. See the [naming decision](decisions.md#d47-word-names).

<a id="name-status-changed"></a>

### status.changed

Today the engine sends the current run and optional previous status and step. In the target sketch one observer receives the saved run with a notification ID (inferred).

```ts
(input: { run: RunView; key: string }) => Promise<void>
```

The tracker looks up the saved thread and posts the new waiting state.

Today [src/requests.ts:118](../src/requests.ts#L118). Target **changes**. [Target declaration](requests.ts#L40).

<a id="name-stream"></a>

### stream

This flag declares a sequence of typed chunks. The runner declares it, and the engine consumes the output sequence.

```ts
{ stream: true }
```

A runner sends test output before the process exits.

Today [src/requests.ts:319](../src/requests.ts#L319). Target **same**.

<a id="name-strings"></a>

### strings

The local schema accepts an array of nonempty strings. Page and CLI plugins receive argument lists from the host.

```ts
type Values = readonly string[]
```

A page action supplies ordered arguments.

Today [src/requests.ts:296](../src/requests.ts#L296). Target **changes**.

<a id="name-type-struct"></a>

### Struct

The Effect object utilities transform a set of named schema fields. The caller and handler share this type through their request declaration.

```ts
typeof Struct.map
```

The admission ceiling makes every field in measured usage optional.

Today [src/define.ts:2](../src/define.ts#L2). Target **same**.

<a id="name-success"></a>

### success

The schema specifies a successful reply or stream item. The request author declares it, and the engine validates the handler's reply.

```ts
type Success = Rpc.Success<typeof engine.readRun>
```

Reading a run returns its public fields.

Today [src/requests.ts:24](../src/requests.ts#L24). Target **same**.

<a id="name-tag"></a>

### tag

A request's tag is the string name the registry uses to find its handler. The declaring plugin and engine use this contract when exchanging typed requests.

```ts
type Tag = PluginRequest['_tag']
```

The registry finds the workspace opener for a command session.

Today [src/dispatch.ts:35](../src/dispatch.ts#L35). Target **same**.

<a id="name-text"></a>

### text

Carries start input, an answer, check output or printable page and CLI output. The caller supplies the field and the receiving engine command checks it.

```ts
{ text: string }
```

The tracker forwards the reviewer's release-note answer.

Today [src/requests.ts:258](../src/requests.ts#L258). Target **changes**.

<a id="name-title"></a>

### title

Names a page or a table shown on it. The plugin declares the field for the engine's loader.

```ts
{ title: string }
```

The counts page uses the title Run count.

Today [src/define.ts:179](../src/define.ts#L179). Target **same**.

<a id="name-token"></a>

### token

An access token is the credential checked by the example authentication plugin. The declaring plugin and engine use this contract when exchanging typed requests.

```ts
(token: string) => Promise<string | undefined>
```

The access plugin refuses a visitor whose token fails verification.

Today [src/requests.ts:336](../src/requests.ts#L336). Target **same**.

<a id="name-tools"></a>

### tools

Declares agent-visible tools, or the session endpoint used to reach them on a command. The plugin declares the field for the engine's loader.

```ts
{ tools: Record<string,{ description: string; request: PluginRequest }> }
```

The counts plugin binds count to its count request.

Today [src/define.ts:192](../src/define.ts#L192). Target **changes**.

<a id="name-trace"></a>

### trace

Contains the run's ordered history of recorded facts. The engine and the observing plugin exchange this field.

```ts
{ trace: readonly unknown[] }
```

A page reads past deliveries alongside check results.

Today [src/page.ts:39](../src/page.ts#L39). Target **changes**.

<a id="name-trace-write"></a>

### trace.write

Appends keyed evidence to a run's history. A source, operator or plugin calls the engine.

```ts
(input: { instance: string; id: string; key: string; data: unknown }) => Promise<void>
```

A plugin records the receipt for delivering a result.

Today [src/requests.ts:270](../src/requests.ts#L270). Target **changes**. [Target declaration](requests.ts#L32).

<a id="name-type-type"></a>

### Type

An Effect schema exposes its decoded TypeScript value type through this member. The caller and handler share this type through their request declaration.

```ts
type Result = typeof CheckResult.Type
```

A stored skipped result needs a reason.

Today [src/requests.ts:384](../src/requests.ts#L384). Target **same**.

<a id="name-upload"></a>

### upload

A session upload transfers image bytes under a temporary one-use reference. An agent sends the image to the engine's tool server.

```ts
(source: AsyncIterable<Uint8Array>, signal: AbortSignal) => Promise<string>
```

An agent uploads a screenshot for a tool running in the same session. Under [D14](decisions.md#d14), the engine keeps only temporary transfer data; the runner and receiving plugin choose their own file retention. Existing archives remain under [D55](decisions.md#d55).

Today [src/tools.ts:73](../src/tools.ts#L73). Target **changes**.

<a id="name-usage"></a>

### usage

Reports spending, elapsed time and token counts for admission or a command exit. The engine and the observing plugin exchange this field.

```ts
{ usage: { usd: number; minutes: number; input: number; output: number } }
```

The limits plugin compares reported dollars against its cap.

Today [src/requests.ts:103](../src/requests.ts#L103). Target **changes**.

<a id="name-usd"></a>

### usd

Measures spending in dollars. The engine and the observing plugin exchange this field.

```ts
{ usd: number }
```

The limits example waits when reported spending reaches the configured amount.

Today [src/requests.ts:104](../src/requests.ts#L104). Target **same**.

<a id="name-wait"></a>

### wait

Explains why the engine should defer a session. The engine and the observing plugin exchange this field.

```ts
{ wait: string | undefined }
```

A plugin returns a spending-cap reason.

Today [src/requests.ts:160](../src/requests.ts#L160). Target **same**.

<a id="name-watch"></a>

### watch

Lists notifications that should refresh a page. The plugin declares the field for the engine's loader.

```ts
{ watch: readonly string[] | undefined }
```

The counts page watches saved status changes. Today the reply to a run status hook also uses `watch`. There it gives the engine measures and a pass condition. The engine calls that plugin again when the condition changes between passing and failing.

Today [src/define.ts:182](../src/define.ts#L182). Target **same**.

<a id="name-what"></a>

### what

Summarizes what a command does in help output. The plugin declares the field for the engine's loader.

```ts
{ what: string }
```

Count describes itself as counting runs.

Today [src/define.ts:82](../src/define.ts#L82). Target **same**.

## Plugin kinds

<a id="name-after"></a>

### after

Selects the last consumed offset for replay. The engine and workspace runner exchange this field.

```ts
{ after: number }
```

A reconnect after offset seven requests later chunks.

Closest current operation [streamed process output](../src/plugins/runners/serve.ts#L27). Target **new**.

<a id="name-args"></a>

### args

Carries CLI arguments in order, or the usage hint in the command declaration. The caller and the named plugin exchange this field.

```ts
{ args: readonly string[] }
```

Count receives an empty list when invoked without arguments.

Today [src/define.ts:44](../src/define.ts#L44). Target **changes**.

<a id="name-argv"></a>

### argv

Lists the executable followed by its arguments. The engine and workspace runner exchange this field.

```ts
{ argv: readonly [string,...string[]] }
```

A test check launches npm with the test argument.

Today [src/requests.ts:296](../src/requests.ts#L296). Target **same**.

<a id="name-actions"></a>

### Actions

Studio's HTTP request group. The browser asks Studio for a run or sends a label change through this group. Plugins call the engine through a separate request group. [HTTP requests](../src/actions.ts) and [plugin requests](../src/requests.ts).

<a id="name-daemon"></a>

### daemon

A process that keeps running after the command that started it returns. The loop can already detach. A separately started Studio would need a way to find the running engine and reconnect (inferred). [CLI launcher](../bin/run.ts).

<a id="name-middleware"></a>

### middleware

A function that checks an incoming request before it reaches its handler. In the chain option, each check can stop the request or pass it to the next check (inferred). See [visitor access](unsures.md#visitor-access).

<a id="name-published-port"></a>

### published port

A network address where clients can reach a plugin's server. In the target the plugin chooses how visitors sign in (inferred). The current container settings describe the image and network but have no port mapping. [Container host](../src/serve.ts).

<a id="name-auth"></a>

### auth

The example access plugin verifies a Studio token. The example plugin supplies this value to the engine.

```ts
ReturnType<typeof definePlugin>
```

An invalid token returns a refusal message.

Today [src/requests.ts:336](../src/requests.ts#L336). Target **changes**.

<a id="name-base"></a>

### base

The base identifies the revision or branch on which work is based. The git owner supplies the base to workspace consumers.

```ts
{ base: string }
```

Catch-up notices when the base branch moves.

Today [src/types.ts:7](../src/types.ts#L7). Target **changes**.

<a id="name-base64"></a>

### base64

Encodes workspace file bytes for transfer. The engine and workspace runner exchange this field.

```ts
{ base64: string }
```

The engine transfers the bytes of input.txt to the remote workspace.

Closest current operation [src/types.ts:11](../src/types.ts#L11). Target **new**.

<a id="name-body"></a>

### body

Carries the external message text before it becomes engine input. The caller and the named plugin exchange this field.

```ts
{ body: string }
```

A trusted comment's body answers the waiting review question.

Today [src/event.ts:43](../src/event.ts#L43). Target **changes**.

<a id="name-branch"></a>

### branch

A checkout or pull result can identify its git branch. The git owner supplies a branch to its caller.

```ts
{ branch?: string }
```

The pull plugin chooses the branch to update.

Today [src/record.ts:36](../src/record.ts#L36). Target **changes**.

<a id="name-call-place"></a>

### call.place

Finds the issue and run to receive a command. The engine asks the configured tracker.

```ts
(input: Rpc.Payload<typeof PlaceCall>) => Promise<{ issue: number; on?: number; run?: string }>
```

A comment on a pull request is routed to its repair run.

Today [src/plugins/place/requests.ts:9](../src/plugins/place/requests.ts#L9). Target **removed**.

<a id="name-checklogin"></a>

### checkLogin

This is the example or declaration name for the request. Decides whether to admit a Studio visitor, display login or refuse access. Studio asks an authentication plugin.

```ts
(input: { url: string; headers: Record<string,string>; form?: Record<string,string> }) => Promise<{ user: string } | { login: string } | { refuse: string }>
```

The access plugin checks the authorization header and returns the user or a reason.

Today [src/requests.ts:336](../src/requests.ts#L336). Target **changes**.

<a id="name-checkout-base"></a>

### checkout.base

Chooses a base and branch for a workflow checkout. The engine asks the configured tracker.

```ts
(input: Rpc.Payload<typeof ReadBase>) => Promise<Rpc.Success<typeof ReadBase>>
```

A stacked repair starts from its parent's branch.

Today [src/subjects.ts:91](../src/subjects.ts#L91). Target **changes**.

<a id="name-checkout-token"></a>

### checkout.token

Provides credentials needed to access a checkout. The git plugin asks the tracker.

```ts
() => Promise<Record<string,string>>
```

The git plugin obtains credentials for fetching the repository.

Today [src/subjects.ts:124](../src/subjects.ts#L124). Target **changes**.

<a id="name-chunk"></a>

### chunk

A streamed command item has an offset and either output text or terminal usage and exit code. The engine and plugin share this vocabulary at the execution boundary.

```ts
type Item = { offset: number; line: string } | { offset: number; exit: number; usage: typeof usage.Type }
```

A runner ends the stream with the test exit code.

Today [src/requests.ts:314](../src/requests.ts#L314). Target **changes**.

<a id="name-command"></a>

### command

Identifies the requested CLI operation or the operation behind a page action. The runner uses a separate compound command schema for process execution. The caller and the named plugin exchange this field.

```ts
{ command: string }
type Execution = Rpc.Payload<typeof runner.exec>
```

The counts plugin recognizes count.

Today [src/define.ts:78](../src/define.ts#L78). Target **changes**.

<a id="name-command-inputs"></a>

### command inputs

The shared command schema gathers everything the runner needs to launch a process. The engine supplies the input to the workspace runner.

```ts
type Input = Rpc.Payload<typeof runner.exec>
```

The runner receives an argument vector, environment, tool access and a timeout.

Today [src/requests.ts:294](../src/requests.ts#L294). Target **changes**.

<a id="name-command-env"></a>

### command.env

Command environment overrides are plain string values. The harness supplies the values for the runner.

```ts
Record<string,string>
```

A harness supplies nonsecret environment variables for the builder command.

Today [src/requests.ts:310](../src/requests.ts#L310). Target **same**.

<a id="name-command-replay"></a>

### command.replay

Reads command output after a saved offset. The engine calls the runner that opened the directory.

```ts
(input: { dir: string; session: string; after: number }) => AsyncIterable<typeof chunk.Type>
```

After reconnecting the engine asks for output after the last stored line.

Closest current operation [streamed process output](../src/plugins/runners/serve.ts#L27). Target **new**. [Target declaration](requests.ts#L78).

<a id="name-command-run"></a>

### command.run

The engine asks the sandbox runner that opened the workspace to execute one process. The runner streams its output and exit record.

```ts
(input: Rpc.Payload<typeof runner.exec>) => AsyncIterable<typeof chunk.Type>
```

The runner streams test lines followed by the exit code and resource use.

Today [src/requests.ts:294](../src/requests.ts#L294). Target **changes**. [Target declaration](requests.ts#L77).

<a id="name-command-tools"></a>

### command.tools

A command can be given a protected tool endpoint. The engine supplies the endpoint to the runner.

```ts
{ url: string; credential: string }
```

The runner connects a shell step to agent tools.

Today [src/requests.ts:308](../src/requests.ts#L308). Target **changes**.

<a id="name-comment"></a>

### comment

A tracker event may carry the discussion message it refers to. The tracker sends the event to the current engine.

```ts
{ comment?: Comment }
```

An issue reply carries the reviewer's text.

Today [src/event.ts:83](../src/event.ts#L83). Target **changes**.

<a id="name-container"></a>

### container

Configuration for a managed group can select a container host. The operator supplies host settings to the loader.

```ts
{ container?: object }
```

The loader launches the group in its configured container.

Today [src/plugin.ts:141](../src/plugin.ts#L141). Target **changes**.

<a id="name-containers"></a>

### containers

The example runner delegates requests to this set of container operations. The example plugin supplies this value to the engine.

```ts
type Methods = keyof typeof runner
```

The Docker handler forwards a command and its cancellation signal to the container service.

Closest current operation [src/runner.ts:38](../src/runner.ts#L38). Target **new**.

<a id="name-countruns"></a>

### countRuns

This is the example or declaration name for the request. Counts the runs in one instance for the example tool, command and page. Each entry point calls the counts plugin.

```ts
(input: { instance: string }) => Promise<number>
```

The example count command returns the length of the engine's list.

Closest current operation [src/requests.ts:279](../src/requests.ts#L279). Target **new**.

<a id="name-counts"></a>

### counts

The example exposes one instance run count through three entry points. The example plugin supplies this value to the engine.

```ts
ReturnType<typeof definePlugin>
```

The command, tool and page each call the count request.

Closest current operation [examples/plugins/run-count.ts:3](../examples/plugins/run-count.ts#L3). Target **new**.

<a id="name-counts-cli-run"></a>

### counts.cli.run

Removed. The counts example's `count` command calls [counts.read](#name-counts-read) directly, the same request its tool uses (D6).

Today [src/define.ts:35](../src/define.ts#L35). Target **removed**.

<a id="name-counts-page-read"></a>

### counts.page.read

This is the example or declaration name for the request. Reads one plugin's page for the selected instance, with its registered name in place of OWNER. Studio asks the named page plugin.

```ts
(input: { instance: string }) => Promise<{ views: ({ text: string } | { title: string; rows: Record<string,string>[] } | { label: string; command: string; args: string[] })[] }>
```

The counts page displays the selected project's run count.

Today [src/define.ts:178](../src/define.ts#L178). Target **changes**.

<a id="name-counts-read"></a>

### counts.read

Counts the runs in one instance for the example tool, command and page. Each entry point calls the counts plugin.

```ts
(input: { instance: string }) => Promise<number>
```

The example count command returns the length of the engine's list.

Closest current operation [src/requests.ts:279](../src/requests.ts#L279). Target **new**.

<a id="name-cpus"></a>

### cpus

Caps the CPU allocation for the command. The engine and workspace runner exchange this field.

```ts
{ cpus: number }
```

A test command can be limited to one CPU.

Today [src/exec.ts:31](../src/exec.ts#L31). Target **same**.

<a id="name-credential"></a>

### credential

Identifies the credential for the session tool endpoint. The engine and workspace runner exchange this field.

```ts
{ credential: string }
```

The runner connects a command to its protected tool service.

Closest current operation [src/requests.ts:308](../src/requests.ts#L308). Target **new**.

<a id="name-credential-read"></a>

### credential.read

Resolves a credential reference to a redacted secret. The runner asks a credential plugin.

```ts
(input: { reference: string }) => Promise<Redacted.Redacted<string>>
```

A runner resolves an environment credential before launching a command.

Today [src/requests.ts:330](../src/requests.ts#L330). Target **changes**. [Target declaration](requests.ts#L88).

<a id="name-credentials"></a>

### credentials

Maps environment names to secret references. The engine and workspace runner exchange this field.

```ts
{ credentials: Record<string,string> }
```

The runner resolves a credential reference before launching the builder.

Today [src/requests.ts:311](../src/requests.ts#L311). Target **same**.

<a id="name-definesandbox"></a>

### defineSandbox

The earlier design name referred to a runner factory registered on a plugin. The example plugin supplies this value to the engine.

```ts
type Factory = NonNullable<typeof PluginFile.Type.runner>
```

The shipped local plugin supplies its runner through its declaration.

Today [src/define.ts:77](../src/define.ts#L77). Target **removed**.

<a id="name-detail"></a>

### detail

Describes what went wrong during execution. The engine and workspace runner exchange this field.

```ts
{ detail: string }
```

A runner reports which command timed out.

Today [src/exec.ts:37](../src/exec.ts#L37). Target **same**.

<a id="name-dir"></a>

### dir

Locates the working directory, or the plugin's state directory inside handler context. The engine and workspace runner exchange this field.

```ts
{ dir: string }
```

The engine sends the directory back to its opener for cleanup.

Today [src/types.ts:6](../src/types.ts#L6). Target **changes**.

<a id="name-docker"></a>

### docker

The example runner registers the six workspace operations. The example plugin supplies this value to the engine.

```ts
ReturnType<typeof definePlugin>
```

It passes the request signal to its container command implementation.

Today [src/plugins/runners.ts:7](../src/plugins/runners.ts#L7). Target **changes**.

<a id="name-executionerror"></a>

### executionError

A runner may refuse a request or report a host, timeout or infrastructure failure. The engine and plugin share this vocabulary at the execution boundary.

```ts
type ErrorReply = Refused | { failure: 'infra'|'host'|'timeout'; detail: string }
```

A broken runner connection reports infrastructure failure.

Today [src/exec.ts:36](../src/exec.ts#L36). Target **changes**.

<a id="name-exit"></a>

### exit

Carries the final process or CLI exit code. The engine and workspace runner exchange this field.

```ts
{ exit: number }
```

The counts command exits with zero after printing the count.

Today [src/requests.ts:316](../src/requests.ts#L316). Target **changes**.

<a id="name-failure"></a>

### failure

Classifies an execution failure for the caller. The engine and workspace runner exchange this field.

```ts
{ failure: 'infra' | 'host' | 'timeout' }
```

A timed-out test command returns timeout.

Today [src/exec.ts:36](../src/exec.ts#L36). Target **changes**.

<a id="name-file-read"></a>

### file.read

Returns workspace file bytes encoded as base64 text. The engine calls the runner that opened the directory.

```ts
(input: { dir: string; path: string }) => Promise<string>
```

The engine reads result.txt from a remote runner.

Closest current operation [src/runner.ts:28](../src/runner.ts#L28). Target **new**. [Target declaration](requests.ts#L84).

<a id="name-file-write"></a>

### file.write

Writes base64-encoded bytes to a workspace path. The engine calls the runner that opened the directory.

```ts
(input: { dir: string; path: string; base64: string }) => Promise<void>
```

The engine transfers input.txt before the remote command starts.

Closest current operation [src/runner.ts:28](../src/runner.ts#L28). Target **new**. [Target declaration](requests.ts#L85).

<a id="name-flags"></a>

### flags

Groups supplied CLI flag values by name, or lists accepted names in the command declaration. The caller and the named plugin exchange this field.

```ts
{ flags: Record<string,string[]> }
```

A tracker export command receives its patch destination through a flag.

Today [src/define.ts:44](../src/define.ts#L44). Target **changes**.

<a id="name-folder"></a>

### folder

The example discovery plugin turns Markdown files into keyed starts. The example plugin supplies this value to the engine.

```ts
ReturnType<typeof definePlugin>
```

It reads the inbox and uses each filename as the start key.

Today [examples/plugins/trackers/folder.ts:1](../examples/plugins/trackers/folder.ts#L1). Target **changes**.

<a id="name-form"></a>

### form

Carries submitted login fields. The caller and the named plugin exchange this field.

```ts
{ form: Record<string,string> | undefined }
```

A password plugin reads a submitted secret.

Today [src/requests.ts:340](../src/requests.ts#L340). Target **same**.

<a id="name-git-owned-requests"></a>

### git-owned requests

The git plugin owns repository version, diff and workspace snapshot operations. The workspace or pull integration calls the git plugin.

```ts
typeof import('../src/plugins/git/requests.ts').saveWorkspace
```

The owner can save a version before rebasing a pull branch.

Today [src/plugins/git/requests.ts:25](../src/plugins/git/requests.ts#L25). Target **changes**.

<a id="name-git-readhead"></a>

### git.readHead

The git plugin resolves a reference to its commit. A watcher could compare the saved base head with this reply before asking for checks (inferred).

```ts
(input: { ref: string }) => Promise<string>
```

Today [src/plugins/git/requests.ts](../src/plugins/git/requests.ts). Target **same** as a private operation under [git-owned requests](#name-git-owned-requests) (inferred).

<a id="name-github"></a>

### github

The example tracker checks trust, forwards the delivery and records its destination. The example plugin supplies this value to the engine.

```ts
ReturnType<typeof definePlugin>
```

A trusted reply becomes an answer to the run saved beside its thread.

Today [src/plugins/starts.ts:156](../src/plugins/starts.ts#L156). Target **changes**.

<a id="name-github-setfield"></a>

### github.setField

Sets or clears a field on a project board. The board observer asks the GitHub plugin.

```ts
(input: { project: string; field: string; value: string | null }) => Promise<void>
```

The board plugin sets a project's status field when the run finishes.

Today [src/plugins/github/requests.ts:5](../src/plugins/github/requests.ts#L5). Target **changes**.

<a id="name-group"></a>

### group

The loader uses a group name to start plugins in one managed host. The operator configures a group for the engine loader.

```ts
{ group: string }
```

Two configured plugins can share one process.

Today [src/plugin.ts:146](../src/plugin.ts#L146). Target **changes**.

<a id="name-harness"></a>

### harness

Groups agent command preparation and output interpretation. The engine and plugin share this vocabulary at the execution boundary.

```ts
type Adapter = keyof typeof harness
```

After running the builder, the engine asks its harness to interpret the exit.

Today [src/harnesses.ts:24](../src/harnesses.ts#L24). Target **changes**.

<a id="name-harness-input"></a>

### harness input

The harness receives the input and output strings for session preparation. The engine calls the harness.

```ts
{ input: string; output: string }
```

The builder adapter constructs the command that consumes the prepared input.

Today [src/harnesses.ts:30](../src/harnesses.ts#L30). Target **changes**.

<a id="name-harness-finish"></a>

### harness.finish

This is the TypeScript member for [session.finish](#name-session-finish). Interprets a process exit and output as a result, a question or a rejection. The engine calls the harness plugin that understands the agent's command and output.

```ts
(input: { run: RunView; session: string; exit: number; output: string }) => Promise<{ result: string } | { question: string } | { rejected: string }>
```

A harness turns a rejected credential into a reason the run cannot proceed.

Today [src/run/execute.ts:378](../src/run/execute.ts#L378). Target **changes**. [Target declaration](requests.ts#L119).

<a id="name-harness-prepare"></a>

### harness.prepare

This is the TypeScript member for [session.prepare](#name-session-prepare). Builds the command, environment and credential references for an agent session. The engine calls the harness plugin that understands the agent's command and output.

```ts
(input: { run: RunView; session: string; input: string; output: string }) => Promise<{ argv: string[]; env: Record<string,string>; credentials: Record<string,string> }>
```

The builder's harness prepares its argument list before the runner launches it.

Today [src/run/execute.ts:326](../src/run/execute.ts#L326). Target **changes**. [Target declaration](requests.ts#L114).

<a id="name-head"></a>

### head

The head identifies the current work revision. The git owner supplies the revision to its caller.

```ts
{ head?: string }
```

A pull update checks the proposed head before publishing.

Today [src/types.ts:8](../src/types.ts#L8). Target **changes**.

<a id="name-headers"></a>

### headers

Carries request headers for Studio authentication. The caller and the named plugin exchange this field.

```ts
{ headers: Record<string,string> }
```

The access plugin inspects the authorization header.

Today [src/requests.ts:339](../src/requests.ts#L339). Target **changes**.

<a id="name-image"></a>

### image

Selects the execution image if one is needed. The engine and workspace runner exchange this field.

```ts
{ image: string | undefined }
```

The Docker runner opens the image selected for a builder.

Today [src/define.ts:46](../src/define.ts#L46). Target **changes**.

<a id="name-inbox"></a>

### inbox

Names the directory for incoming files in the example. The caller and the named plugin exchange this field.

```ts
{ inbox: string }
```

Closest current operation [src/define.ts:92](../src/define.ts#L92). Target **new**.

<a id="name-type-issuestatus"></a>

### IssueStatus

The tracker chooses an external status to display for an issue. The tracker supplies this fact to its caller.

```ts
type DisplayStatus = typeof Status.Type
```

A waiting repair updates the tracker status.

Today [src/plugins/status.ts:19](../src/plugins/status.ts#L19). Target **changes**.

<a id="name-label"></a>

### label

Names a page action or supplies the example count prefix from settings. The caller and the named plugin exchange this field.

```ts
{ label: string }
```

The count page prints its configured label before the number.

Today [src/page.ts:26](../src/page.ts#L26). Target **changes**.

<a id="name-limits"></a>

### limits

Sets command resource bounds. In the examples, limits also names the admission plugin that checks spending. The engine and workspace runner exchange this field.

```ts
{ limits: { memoryBytes: number; cpus: number } | undefined }
```

Docker limits the builder's CPU and memory.

Today [src/requests.ts:307](../src/requests.ts#L307). Target **changes**.

<a id="name-limits-plugin"></a>

### limits plugin

The admission plugin compares usage with policy settings. The example plugin supplies this value to the engine.

```ts
ReturnType<typeof definePlugin>
```

It asks the engine to wait when the configured budget is reached.

Today [src/plugins/limits.ts:75](../src/plugins/limits.ts#L75). Target **changes**.

<a id="name-limits-usd"></a>

### limits.usd

The example admission plugin configures a spending ceiling in dollars. The operator supplies the policy setting to the limits plugin.

```ts
{ usd: number }
```

Reaching its configured amount makes the example return a wait reason.

Today [src/plugins/limits.ts:75](../src/plugins/limits.ts#L75). Target **changes**.

<a id="name-line"></a>

### line

Carries one line of streamed process output. The engine and workspace runner exchange this field.

```ts
{ line: string }
```

The runner yields a test failure line.

Today [src/requests.ts:315](../src/requests.ts#L315). Target **changes**.

<a id="name-login"></a>

### login

Supplies the login location for a visitor needing authentication. The caller and the named plugin exchange this field.

```ts
{ login: string }
```

The authentication plugin returns a login URL.

Today [src/requests.ts:344](../src/requests.ts#L344). Target **changes**.

<a id="name-login-check"></a>

### login.check

Decides whether to admit a Studio visitor, display login or refuse access. Studio asks an authentication plugin.

```ts
(input: { url: string; headers: Record<string,string>; form?: Record<string,string> }) => Promise<{ user: string } | { login: string } | { refuse: string }>
```

The access plugin checks the authorization header and returns the user or a reason.

Today [src/requests.ts:336](../src/requests.ts#L336). Target **changes**. [Target declaration](requests.ts#L93).

<a id="name-memorybytes"></a>

### memoryBytes

Caps the command's memory in bytes. The engine and workspace runner exchange this field.

```ts
{ memoryBytes: number }
```

A runner applies the configured byte limit at launch.

Today [src/exec.ts:19](../src/exec.ts#L19). Target **changes**.

<a id="name-network"></a>

### network

Selects the command's network access mode. The engine and workspace runner exchange this field.

```ts
{ network: 'none' | 'proxy' | 'open' }
```

A shell check can run with network access disabled.

Today [src/requests.ts:305](../src/requests.ts#L305). Target **same**.

<a id="name-nextdelivery"></a>

### nextDelivery

The example tracker reads its next private delivery, if any. The example plugin supplies this value to the engine.

```ts
(dir: string, instance: string) => Promise<{ key: string; thread: string; body: string; trusted: boolean; run?: string } | undefined>
```

It finds a reply addressed to an existing repair run.

Closest current operation [src/plugins/starts.ts:156](../src/plugins/starts.ts#L156). Target **new**.

<a id="name-offset"></a>

### offset

Identifies a chunk's position in retained command output. The engine and workspace runner exchange this field.

```ts
{ offset: number }
```

The engine checkpoints the last printed line before disconnecting.

Closest current operation [src/requests.ts:315](../src/requests.ts#L315). Target **new**.

<a id="name-owner"></a>

### owner

Names the plugin supplying a page or CLI request. The example plugin supplies this value to the engine.

```ts
(owner: string) => PluginRequest
```

The counts plugin constructs its own page request.

Today [src/define.ts:177](../src/define.ts#L177). Target **changes**.

<a id="name-type-owner-cli-run"></a>

### OWNER.cli.run

Removed. A plugin's CLI command names the typed request it calls, `cli: { review: { description, request, args } }`, and the CLI decodes the command line with that request's schema ([D6](decisions.md#d6)).

Today [src/define.ts:35](../src/define.ts#L35). Target **removed**.

<a id="name-type-owner-page-read"></a>

### OWNER.page.read

Reads one plugin's page for the selected instance, with its registered name in place of OWNER. Studio asks the named page plugin.

```ts
(input: { instance: string }) => Promise<{ views: ({ text: string } | { title: string; rows: Record<string,string>[] } | { label: string; command: string; args: string[] })[] }>
```

The counts page displays the selected project's run count.

Today [src/define.ts:178](../src/define.ts#L178). Target **changes**. [Target declaration](requests.ts#L99).

<a id="name-path"></a>

### path

Names a file within the workspace. The engine and workspace runner exchange this field.

```ts
{ path: string }
```

A runner reads result.txt after the writer exits.

Closest current operation [src/types.ts:6](../src/types.ts#L6). Target **new**.

<a id="name-prepare"></a>

### prepare

The current command host prepares work on demand. A command plugin calls the engine's command host.

```ts
type Preparation = CliHost['prepare']
```

A request for changes prepares work before posting the review.

Today [src/define.ts:39](../src/define.ts#L39). Target **changes**.

<a id="name-provider"></a>

### provider

A model provider supplies access and readiness for supported harnesses. The provider supplies this to the harness host.

```ts
type ModelProvider = Pick<Provider,'name'|'harnesses'|'ready'>
```

A harness needs a ready provider before launching the builder.

Today [src/harnesses.ts:38](../src/harnesses.ts#L38). Target **changes**.

<a id="name-pull-export"></a>

### pull.export

Exports a patch from the tracker to a checkout. A tracker command asks the pull provider.

```ts
(input: Rpc.Payload<typeof PullExport>) => Promise<{ ref: string; base: string; stat: string } | { why: string } | undefined>
```

A review command writes a reviewed patch to a local checkout.

Today [src/plugins/pulls.ts:30](../src/plugins/pulls.ts#L30). Target **same**.

<a id="name-pull-merge"></a>

### pull.merge

Merges a pull request and returns its branch and commit references. The pull plugin asks the tracker.

```ts
(input: { branch?: string }) => Promise<{ base: string; head: string; branch: string }>
```

An approved change is merged into its base branch.

Today [src/plugins/pulls.ts:24](../src/plugins/pulls.ts#L24). Target **same**.

<a id="name-pull-read"></a>

### pull.read

Reads the number and diff of a matching pull request. The tracker uses its own pull reader.

```ts
(input: { branch?: string }) => Promise<{ number: number; diff: string } | undefined>
```

The tracker reads the change under review.

Today [src/plugins/pulls.ts:9](../src/plugins/pulls.ts#L9). Target **same**.

<a id="name-pull-review"></a>

### pull.review

Submits a review and an optional line position in its comment. A tracker command calls the pull provider.

```ts
(input: Rpc.Payload<typeof PullReview>) => Promise<void>
```

A review command requests changes to one line in a patch.

Today [src/plugins/pulls.ts:15](../src/plugins/pulls.ts#L15). Target **same**.

<a id="name-readcount"></a>

### readCount

The example caller reads an instance count through its request context. The example plugin supplies this value to the engine.

```ts
(ctx: RequestContext, instance: string) => Promise<number>
```

A plugin asks how many repairs its instance contains.

Closest current operation [examples/plugins/run-count.ts:8](../examples/plugins/run-count.ts#L8). Target **new**.

<a id="name-readcredential"></a>

### readCredential

This is the example or declaration name for the request. Resolves a credential reference to a redacted secret. The runner asks a credential plugin.

```ts
(input: { reference: string }) => Promise<Redacted.Redacted<string>>
```

A runner resolves an environment credential before launching a command.

Today [src/requests.ts:330](../src/requests.ts#L330). Target **changes**.

<a id="name-readonly"></a>

### readonly

Indicates whether the workspace must prevent writes. The engine and workspace runner exchange this field.

```ts
{ readonly: boolean }
```

A check can open work read-only.

Today [src/requests.ts:306](../src/requests.ts#L306). Target **changes**.

<a id="name-readpage"></a>

### readPage

This factory constructs the named request for one plugin. Reads one plugin's page for the selected instance, with its registered name in place of OWNER. Studio asks the named page plugin.

```ts
(owner: string) => PluginRequest
```

The counts page displays the selected project's run count.

Today [src/define.ts:178](../src/define.ts#L178). Target **changes**.

<a id="name-ready"></a>

### ready

A provider tests whether it can run with the given image and environment. The provider supplies this to the harness host.

```ts
type Probe = Provider['ready']
```

A model provider checks whether the selected environment can supply access.

Today [src/harnesses.ts:42](../src/harnesses.ts#L42). Target **changes**.

<a id="name-receipt"></a>

### receipt

Records the run and thread for a handled delivery or the reason for skipping it. The example plugin supplies this value to the engine.

```ts
type Receipt = { run: string; thread: string } | { skipped: string }
```

An untrusted delivery is checkpointed with its skip reason.

Closest current operation [src/plugins/replies.ts:14](../src/plugins/replies.ts#L14). Target **new**.

<a id="name-recorddelivery"></a>

### recordDelivery

The example tracker checkpoints a processed event or its skip reason. The example plugin supplies this value to the engine.

```ts
(dir: string, instance: string, key: string, receipt: { run: string; thread: string } | { skipped: string }) => Promise<void>
```

After starting repair the tracker saves its run ID and thread.

Closest current operation [src/plugins/replies.ts:14](../src/plugins/replies.ts#L14). Target **new**.

<a id="name-reference"></a>

### reference

Identifies a secret for the credential provider to resolve. The caller and the named plugin exchange this field.

```ts
{ reference: string }
```

The runner requests a redacted value for its model credential.

Today [src/requests.ts:331](../src/requests.ts#L331). Target **same**.

<a id="name-refuse"></a>

### refuse

Explains why the visitor cannot enter Studio. The caller and the named plugin exchange this field.

```ts
{ refuse: string }
```

The access plugin rejects an invalid token.

Today [src/requests.ts:345](../src/requests.ts#L345). Target **changes**.

<a id="name-rejected"></a>

### rejected

Explains why the harness could not finish normally. The caller and the named plugin exchange this field.

```ts
{ rejected: string }
```

The harness identifies rejected model access after a command exits.

Today [src/run/execute.ts:378](../src/run/execute.ts#L378). Target **changes**.

<a id="name-rows"></a>

### rows

Contains the records to render in a page table. The caller and the named plugin exchange this field.

```ts
{ rows: Record<string,string>[] }
```

A run summary can list one row per workflow.

Today [src/page.ts:22](../src/page.ts#L22). Target **changes**.

<a id="name-runcli"></a>

### runCli

This factory constructs the named request for one plugin. Invokes a command supplied by the named plugin. The CLI asks the named command plugin.

```ts
(owner: string) => PluginRequest
```

The counts command prints the number of runs and exits successfully.

Today [src/define.ts:35](../src/define.ts#L35). Target **changes**.

<a id="name-sandbox-runner"></a>

### Sandbox runner

The plugin that opens the workspace, runs a command and streams its output and exit. See [where commands run](README.md#where-commands-run) and the [runner requests](#name-runner).

<a id="name-runner"></a>

### runner

Groups workspace, command, replay and file requests. The engine and plugin share this vocabulary at the execution boundary.

```ts
type RunnerOperations = keyof typeof runner
```

The Docker registration binds each of the six operations.

Today [src/runner.ts:38](../src/runner.ts#L38). Target **changes**.

<a id="name-runner-close"></a>

### runner.close

This is the TypeScript member for [workspace.close](#name-workspace-close). Releases a directory through its original runner. The engine calls the runner that opened the directory.

```ts
(input: { dir: string }) => Promise<void>
```

After a canceled command the engine asks the opener to clean up.

Today [src/requests.ts:328](../src/requests.ts#L328). Target **changes**. [Target declaration](requests.ts#L76).

<a id="name-runner-exec"></a>

### runner.exec

This is the TypeScript member for [command.run](#name-command-run). The engine asks the sandbox runner that opened the workspace to execute one process. The runner streams its output and exit record.

```ts
(input: Rpc.Payload<typeof runner.exec>) => AsyncIterable<typeof chunk.Type>
```

The runner streams test lines followed by the exit code and resource use.

Today [src/requests.ts:294](../src/requests.ts#L294). Target **changes**. [Target declaration](requests.ts#L77).

<a id="name-runner-open"></a>

### runner.open

This is the TypeScript member for [workspace.open](#name-workspace-open). The engine asks the selected runner for a workspace. The reply gives its directory reference and a tool relay address reachable from the workspace (inferred).

```ts
(input: Rpc.Payload<typeof runner.open>) => Promise<Rpc.Success<typeof runner.open>>
```

The runner returns `{ dir, relay }` or refuses with the unsupported requirement.

Today [src/requests.ts:322](../src/requests.ts#L322). Target **changes**. [Target declaration](requests.ts#L71).

<a id="name-runner-read"></a>

### runner.read

This is the TypeScript member for [file.read](#name-file-read). Returns workspace file bytes encoded as base64 text. The engine calls the runner that opened the directory.

```ts
(input: { dir: string; path: string }) => Promise<string>
```

The engine reads result.txt from a remote runner.

Closest current operation [src/runner.ts:28](../src/runner.ts#L28). Target **new**. [Target declaration](requests.ts#L84).

<a id="name-runner-replay"></a>

### runner.replay

This is the TypeScript member for [command.replay](#name-command-replay). Reads command output after a saved offset. The engine calls the runner that opened the directory.

```ts
(input: { dir: string; session: string; after: number }) => AsyncIterable<typeof chunk.Type>
```

After reconnecting the engine asks for output after the last stored line.

Closest current operation [streamed process output](../src/plugins/runners/serve.ts#L27). Target **new**. [Target declaration](requests.ts#L78).

<a id="name-runner-write"></a>

### runner.write

This is the TypeScript member for [file.write](#name-file-write). Writes base64-encoded bytes to a workspace path. The engine calls the runner that opened the directory.

```ts
(input: { dir: string; path: string; base64: string }) => Promise<void>
```

The engine transfers input.txt before the remote command starts.

Closest current operation [src/runner.ts:28](../src/runner.ts#L28). Target **new**. [Target declaration](requests.ts#L85).

<a id="name-saved"></a>

### saved

The current checkout can reference a previously saved version. The workspace owner returns this field to its caller.

```ts
{ saved?: string }
```

A git owner can restore work before a repeated check.

Today [src/types.ts:12](../src/types.ts#L12). Target **changes**.

<a id="name-session-finish"></a>

### session.finish

Interprets a process exit and output as a result, a question or a rejection. The engine calls the harness plugin that understands the agent's command and output.

```ts
(input: { run: RunView; session: string; exit: number; output: string }) => Promise<{ result: string } | { question: string } | { rejected: string }>
```

A harness turns a rejected credential into a reason the run cannot proceed.

Today [src/harnesses.ts:34](../src/harnesses.ts#L34). Target **changes**. [Target declaration](requests.ts#L119).

<a id="name-session-prepare"></a>

### session.prepare

Builds the command, environment and credential references for an agent session. The engine asks the harness that understands the chosen agent.

```ts
(input: { run: RunView; session: string; input: string; output: string }) => Promise<{ argv: string[]; env: Record<string,string>; credentials: Record<string,string> }>
```

The builder's harness prepares its argument list before the runner launches it.

Today [src/harnesses.ts:30](../src/harnesses.ts#L30). Target **changes**. [Target declaration](requests.ts#L114).

<a id="name-skipped"></a>

### skipped

Stores the reason the example tracker did not deliver an event. The caller and the named plugin exchange this field.

```ts
{ skipped: string }
```

An untrusted sender produces a durable skip receipt.

Closest current operation [src/plugins/starts.ts:156](../src/plugins/starts.ts#L156). Target **new**.

<a id="name-subject-close"></a>

### subject.close

Closes associated work items and returns their numbers. The engine asks the configured tracker.

```ts
(input: { branch?: string }) => Promise<number[]>
```

Pull completion closes the linked issue.

Today [src/subjects.ts:172](../src/subjects.ts#L172). Target **removed**.

<a id="name-subject-context"></a>

### subject.context

Builds prompt context from the issue, discussion and current run. The engine asks the configured tracker.

```ts
(input: Rpc.Payload<typeof ReadContext>) => Promise<{ context: string; need?: number[] }>
```

Before a builder session the tracker supplies new discussion text.

Today [src/subjects.ts:27](../src/subjects.ts#L27). Target **removed**.

<a id="name-subject-findwrite"></a>

### subject.findWrite

Finds the existing receipt for a proposed write. The tracker invokes its own write lookup.

```ts
(input: Rpc.Payload<typeof FindWrite>) => Promise<Applied | undefined>
```

A retry looks for the comment already posted by the same operation.

Today [src/plugins/subjects.ts:43](../src/plugins/subjects.ts#L43). Target **changes**.

<a id="name-subject-read"></a>

### subject.read

Reads one bound work item, including its title, body and events. The subject identifies the tracker and its local item ID, so the caller sends no additional payload. The engine asks the configured tracker.

```ts
(input: void) => Promise<Issue & { events: Event[] }>
```

For issue 7 the GitHub tracker returns the issue title, body and events when the engine reads the starting context.

Today [src/subjects.ts:21](../src/subjects.ts#L21). Target **removed**.

<a id="name-subject-say"></a>

### subject.say

Posts text to the bound work item. The engine asks the configured tracker.

```ts
(input: { text: string }) => Promise<void>
```

A command posts a progress note on issue 7.

Today [src/subjects.ts:168](../src/subjects.ts#L168). Target **removed**.

<a id="name-subject-setheader"></a>

### subject.setHeader

Updates the summary at the top of a work item. The status publisher uses the tracker.

```ts
(input: { header: string; runs?: Checkpoint[] }) => Promise<void>
```

A tracker writes the latest run summary to issue 7.

Today [src/plugins/status.ts:27](../src/plugins/status.ts#L27). Target **changes**.

<a id="name-subject-setstatus"></a>

### subject.setStatus

Publishes an external status with optional label names. The status publisher uses the tracker.

```ts
(input: Rpc.Payload<typeof SetStatus>) => Promise<void>
```

The tracker applies the label for a human wait.

Today [src/plugins/status.ts:22](../src/plugins/status.ts#L22). Target **changes**.

<a id="name-subject-settle"></a>

### subject.settle

Applies a batch of writes with their operation identities. The engine asks the configured tracker.

```ts
(input: Rpc.Payload<typeof SettleSubject>) => Promise<Rpc.Success<typeof SettleSubject>>
```

The engine settles a step's approved writes after checks pass.

Today [src/subjects.ts:149](../src/subjects.ts#L149). Target **removed**.

<a id="name-subject-start"></a>

### subject.start

Selects a workflow from tracker events and configured triggers. The engine asks the configured tracker.

```ts
(input: Rpc.Payload<typeof PickStart>) => Promise<{ workflow?: string }>
```

A ready label on issue 7 selects its repair workflow.

Today [src/plugins/start/requests.ts:8](../src/plugins/start/requests.ts#L8). Target **removed**.

<a id="name-subject-status"></a>

### subject.status

Computes the external issue status for a run. The status observer asks the status provider.

```ts
(input: { run: RunView }) => Promise<IssueStatus | undefined>
```

A waiting repair is mapped to a tracker status.

Today [src/plugins/status.ts:293](../src/plugins/status.ts#L293). Target **changes**.

<a id="name-subject-view"></a>

### subject.view

Builds issue views for a set of runs. The engine asks the configured tracker.

```ts
(input: { runs: Run[] }) => Promise<(Issue & { events?: Event[]; diff?: string })[]>
```

An issue listing includes discussion and diff text supplied by the tracker.

Today [src/plugins/subjects/requests.ts:9](../src/plugins/subjects/requests.ts#L9). Target **removed**.

<a id="name-subject-write"></a>

### subject.write

Applies one proposed external write and returns its receipt. The engine asks the configured tracker.

```ts
(input: Rpc.Payload<typeof WriteSubject>) => Promise<Rpc.Success<typeof WriteSubject>>
```

After a passing step the tracker posts an approved response.

Today [src/subjects.ts:140](../src/subjects.ts#L140). Target **removed**.

<a id="name-subjects-events"></a>

### subjects.events

Reads tracker activity from a cursor. The engine asks the configured tracker.

```ts
(input: { cursor: string }) => Promise<Event[]>
```

A poll retrieves newly delivered issue comments.

Today [src/plugins/requests.ts:10](../src/plugins/requests.ts#L10). Target **removed**.

<a id="name-subjects-find"></a>

### subjects.find

Searches the tracker's work items using filters. The engine asks the configured tracker.

```ts
(filter: Rpc.Payload<typeof FindSubjects>) => Promise<Issue[]>
```

The engine requests open issues when building its listing.

Today [src/subjects.ts:78](../src/subjects.ts#L78). Target **removed**.

<a id="name-thread"></a>

### thread

Keeps the tracker's private reply destination. The caller and the named plugin exchange this field.

```ts
{ thread: string }
```

After starting issue 7 the tracker saves its thread beside the returned run ID.

Today [src/plugins/replies.ts:25](../src/plugins/replies.ts#L25). Target **changes**.

<a id="name-timeoutms"></a>

### timeoutMs

Limits the duration of a command in milliseconds. The engine and workspace runner exchange this field.

```ts
{ timeoutMs: number }
```

A stalled test command times out.

Today [src/requests.ts:312](../src/requests.ts#L312). Target **same**.

<a id="name-tool-call"></a>

### tool.call

Bridges a session tool invocation to its implementation. The session tool host calls the provider.

```ts
typeof CallTool
```

An agent invokes the count tool in its session.

Today [src/requests.ts:349](../src/requests.ts#L349). Target **changes**.

<a id="name-tracker"></a>

### tracker

In the target a tracker is an ordinary plugin (inferred). It reads its work items, calls the engine and saves delivery state in its own files. Today the host binds a selected work-item provider.

```ts
{ tracker?: typeof TrackerBinding.Type }
```

A routed read falls back to the configured tracker.

Today [src/requests.ts:391](../src/requests.ts#L391). Target **changes**.

<a id="name-tracker-notes"></a>

### tracker.notes

Returns the tracker's setup notes. The CLI asks the tracker.

```ts
() => Promise<string[]>
```

The command line displays notes from tracker setup.

Today [src/plugins/subjects.ts:38](../src/plugins/subjects.ts#L38). Target **changes**.

<a id="name-tracker-read"></a>

### tracker.read

Describes the repository origin and optional local mirror and push destination. The engine asks the configured tracker.

```ts
() => Promise<{ origin: string; mirror?: string; push?: string; links?: true; local?: true }>
```

Checkout setup obtains the repository origin.

Today [src/subjects.ts:129](../src/subjects.ts#L129). Target **removed**.

<a id="name-trusted"></a>

### trusted

Records whether the tracker accepts the external sender. The caller and the named plugin exchange this field.

```ts
{ trusted: boolean }
```

The GitHub example records a skip for an untrusted delivery.

Today [src/event.ts:81](../src/event.ts#L81). Target **changes**.

<a id="name-url"></a>

### url

Locates a session tool endpoint or the requested Studio login address. The engine and workspace runner exchange this field.

```ts
{ url: string }
```

Studio passes the requested URL to its access plugin.

Today [src/requests.ts:338](../src/requests.ts#L338). Target **same**.

<a id="name-user"></a>

### user

Identifies the admitted Studio visitor. The caller and the named plugin exchange this field.

```ts
{ user: string }
```

A valid token resolves to its user.

Today [src/requests.ts:343](../src/requests.ts#L343). Target **same**.

<a id="name-verifytoken"></a>

### verifyToken

The example authentication plugin checks a token and resolves a user. The example plugin supplies this value to the engine.

```ts
(token: string) => Promise<string | undefined>
```

An unknown token leaves the visitor unidentified.

Closest current operation [src/requests.ts:336](../src/requests.ts#L336). Target **new**.

<a id="name-views"></a>

### views

Contains the pieces of a plugin page in display order. The caller and the named plugin exchange this field.

```ts
{ views: readonly ({ text: string } | { title: string; rows: Record<string,string>[] } | { label: string; command: string; args: string[] })[] }
```

The count page returns one text view.

Today [src/page.ts:34](../src/page.ts#L34). Target **changes**.

<a id="name-workspace-close"></a>

### workspace.close

Releases a directory through its original runner. The engine calls the runner that opened the directory.

```ts
(input: { dir: string }) => Promise<void>
```

After a canceled command the engine asks the opener to clean up.

Today [src/requests.ts:328](../src/requests.ts#L328). Target **changes**. [Target declaration](requests.ts#L76).

<a id="name-requirements"></a>

### requirements

The graph settings the runner checks before it allocates a workspace. See [WorkspaceRequirements](#name-workspace-requirements) (inferred).

<a id="name-sessions"></a>

### sessions

Whether setup or agent sessions need model access. See [WorkspaceRequirements](#name-workspace-requirements) (inferred).

<a id="name-offlinecommands"></a>

### offlineCommands

Whether any command needs to run with network access blocked. See [WorkspaceRequirements](#name-workspace-requirements) (inferred).

<a id="name-sdk"></a>

### SDK

The software development kit provides the schemas, types and helpers a plugin author imports. See the [package boundary](README.md#sdk) and its [exports](sdk.ts) (inferred).

<a id="name-checkonly"></a>

### checkOnly

This field belonged to the discarded startup check. The target uses [workspace.open](#name-workspace-open) for every open (U21).

<a id="name-checked"></a>

### checked

This field belonged to the discarded startup check. The target uses [workspace.open](#name-workspace-open) for every open (U21).

<a id="name-whyrefused"></a>

### whyRefused

The direct startup check returns a reason when the runner cannot serve the graph. The proposal moves refusal to workspace.open. See [where commands run](README.md#where-commands-run) (inferred).

<a id="name-box-tool-replay"></a>

### Replay

The box runner uses this interface to collect tool calls from a reply and execute them after the session. The proposal requires a reachable relay instead. See [where commands run](README.md#where-commands-run) (inferred).

<a id="name-workspace-requirements"></a>

### WorkspaceRequirements

The engine describes the graph to the runner (inferred). It sends the requested image, graph and step limits, network policy, whether setup or agent sessions need model access (`sessions`), and whether commands need a closed network (`offlineCommands`). See the [schema](types.ts).

<a id="name-relay"></a>

### relay

The runner returns this address when it opens a workspace. A process in that workspace can reach tools there (inferred).

<a id="name-workspace-open"></a>

### workspace.open

The engine asks the selected runner for a workspace. The reply gives its directory reference and a tool relay address reachable from the workspace (inferred).

```ts
(input: Rpc.Payload<typeof runner.open>) => Promise<Rpc.Success<typeof runner.open>>
```

The runner returns `{ dir, relay }` or refuses with the unsupported requirement.

Today [src/requests.ts:322](../src/requests.ts#L322). Target **changes**. [Target declaration](requests.ts#L71).
