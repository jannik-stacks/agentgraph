# Engine features

Start with the action you use. Follow its names to compare the current contract with the target. Lines count the whole owning primitive in the [map](../primitives/primitives.json), including code shared by other rows. They cannot be added or read as savings. “Fold into a plugin” includes keeping an existing plugin as the sole owner. Verdicts are recommendations (inferred).

Use the global Claude skill `primitives-map` to generate, check and view the map. See the [commands](../AGENTS.md#primitives-map).

## Command line

[Built-in verbs](../bin/cli.ts) and [folder verbs](../examples/plugins/trackers/folder-cli.ts). The map measures the shared CLI dispatcher. It does not give the folder verbs individual line counts.

| Feature | What happens today | Current or target boundary | Mapped lines (owner) | Verdict |
| --- | --- | --- | --- | --- |
| start | Drive a named workflow on an existing issue until it waits or ends. | [run.start](names.md#name-run-start), [Workflow](names.md#name-type-workflow) | 262 (starting runs) | keep |
| answer | Deliver text to a live run or start a run when none is live. | [run.tell](names.md#name-run-tell), [run.start](names.md#name-run-start) | 265 (event delivery) | simplify |
| stop | End the live workflow with a reason. | [run.stop](names.md#name-run-stop), [RunView](names.md#name-type-runview) | 2023 (command line) | keep |
| cancel | Interrupt the active session and wait for an answer. | [session.end](names.md#name-session-end), [wait](names.md#name-wait) | 2023 (command line) | keep |
| restart | Start the workflow again, optionally at a named step. | [run.restart](names.md#name-run-restart), [step](names.md#name-step) | 262 (starting runs) | keep |
| resume | Queue one parked run or all parked runs. | [run.resume](names.md#name-run-resume), [RunRecord.state](names.md#name-type-runrecord-state) | 515 (command line reports) | keep |
| archive | Mark an ended run and trigger archive workflows. | [run.archive](names.md#name-run-archive), [archived](names.md#name-archived) | 2023 (command line) | simplify |
| unarchive | Clear that mark. | [run.unarchive](names.md#name-run-unarchive), [archived](names.md#name-archived) | 2023 (command line) | simplify |
| show | List instances or issues needing attention, inspect one timeline and diff, or show graph files. | [run.list](names.md#name-run-list), [subject.view](names.md#name-subject-view), [Graph](names.md#name-type-graph) | 515 (command line reports) | simplify |
| check | Validate a graph and report invalid settings before execution. | [Graph](names.md#name-type-graph), [Workflow](names.md#name-type-workflow) | 1301 (graph folder) | keep |
| check --runs | Repeat named checks on ended runs. | [run.check](names.md#name-run-check), [CheckResult](names.md#name-type-checkresult) | 481 (run checks) | keep |
| label | Set, remove or print run labels. | [label](names.md#name-label), [RunView](names.md#name-type-runview) | 515 (command line reports) | keep |
| import | Turn a commit or patch into an ended run for checks. | [RunRecord](names.md#name-type-runrecord), [saved](names.md#name-saved) | 515 (command line reports) | fold into a plugin |
| prune-logs | Count unreferenced check logs or delete them on request. | [run.history](names.md#name-run-history), [CheckResult](names.md#name-type-checkresult) | 2023 (command line) | keep |
| studio | Serve the selected instance and print its URL. | [instance](names.md#name-instance), [login.check](names.md#name-login-check) | 794 (dev server and auth) | keep |
| loop | Drive one or more instances continuously or for one pass, with a bound on parallel commands. | [instances.changed](names.md#name-instances-changed), [due](names.md#name-due) | 566 (run scheduler) | simplify |
| loop stop | Stop the loop and wait for it to release its lock. | [instance](names.md#name-instance), [signal](names.md#name-signal) | 2023 (command line) | keep |
| loop restart | Stop the loop and start it in the background. | [instance](names.md#name-instance), [signal](names.md#name-signal) | 2023 (command line) | keep |
| open | Create a folder issue and drive it. | [folder](names.md#name-folder), [subject.start](names.md#name-subject-start) | 2023 (command line) | fold into a plugin |
| say | Comment on a folder issue and drive it. | [folder](names.md#name-folder), [subject.say](names.md#name-subject-say) | 2023 (command line) | fold into a plugin |
| review | Record a review on the local pull request. | [folder](names.md#name-folder), [pull.review](names.md#name-pull-review) | 2023 (command line) | fold into a plugin |
| merge | Merge the local pull request and close the issue. | [folder](names.md#name-folder), [pull.merge](names.md#name-pull-merge) | 2023 (command line) | fold into a plugin |
| export | Write the local issue branch back to the repository. | [folder](names.md#name-folder), [pull.export](names.md#name-pull-export) | 2023 (command line) | fold into a plugin |
| close | Close the local issue. | [folder](names.md#name-folder), [subject.close](names.md#name-subject-close) | 2023 (command line) | fold into a plugin |
| Help and version | Print available commands, their flags or the package version. | [cli](names.md#name-cli), [flags](names.md#name-flags) | 2023 (command line) | keep |
| Instance and provider selection | Select the checkout, graph, runner and model. Save an explicit model choice. | [instance](names.md#name-instance), [provider](names.md#name-provider), [ready](names.md#name-ready) | 265 (instance) | keep |

## Studio

[Routes](../studio/src/App.tsx), [plugin pages](../studio/plugins.ts) and [source display](../studio/src/source/highlight.tsx).

| Feature | What happens today | Current or target boundary | Mapped lines (owner) | Verdict |
| --- | --- | --- | --- | --- |
| Graph | Inspect workflow steps, edges, checks and agent definitions. | [Graph](names.md#name-type-graph), [Workflow.steps](names.md#name-type-workflow-steps) | 2131 (graph view) | keep |
| Runs | Inspect the timeline, trace, attempts and controls for a run. | [run.read](names.md#name-run-read), [run.history](names.md#name-run-history), [run.move](names.md#name-run-move) | 1727 (runs view) | keep |
| Across instances | List runs from several served instances and open one in its instance. | [instance](names.md#name-instance), [run.list](names.md#name-run-list) | 455 (app shell) | keep |
| Run links | Locate a run and trace position from a tracker URL or comment ID. | [thread](names.md#name-thread), [trace](names.md#name-trace), [run.read](names.md#name-run-read) | 1727 (runs view) | fold into a plugin |
| Live refresh | Refresh graph and page data when their watched files change. | [watch](names.md#name-watch), [Graph](names.md#name-type-graph), [views](names.md#name-views) | 611 (data pages from plugins) | keep |
| Docs | Browse linked Markdown pages and their headings. | [page](names.md#name-page), [title](names.md#name-title) | 98 (docs view) | keep |
| Source viewer | Open graph source files from the graph view. | [Graph](names.md#name-type-graph), [path](names.md#name-path) | 88 (source view) | keep |
| Results | Compare check outcomes, measures and skip reasons across runs. | [CheckResult](names.md#name-type-checkresult), [measures](names.md#name-measures) | 753 (results view) | keep |
| Bench | Compare cost and quality by arm, case and labels. Inspect or exclude runs. | [usage](names.md#name-usage), [label](names.md#name-label), [CheckResult](names.md#name-type-checkresult) | 1085 (bench view) | fold into a plugin |
| Plugin data pages | Display plugin-supplied rows and refresh on watched data changes. | [OWNER.page.read](names.md#name-type-owner-page-read), [views](names.md#name-views), [watch](names.md#name-watch) | 611 (data pages from plugins) | fold into a plugin |

## Extensions and execution

[Plugin registration](../src/define.ts), [shipped plugins](../src/plugins/index.ts), [harness selection](../src/harnesses.ts) and [session uploads](../src/tools.ts).

| Feature | What happens today | Current or target boundary | Mapped lines (owner) | Verdict |
| --- | --- | --- | --- | --- |
| Trigger plugins | Register a workflow start or move rule and reject unclaimed trigger keys at graph load. | [on](names.md#name-on), [Workflow](names.md#name-type-workflow) | 612 (what a plugin can add: hooks) | fold into a plugin |
| Folder tracker | Keep issues and reviews locally and drive the same workflow from files. | [folder](names.md#name-folder), [Subject](names.md#name-type-subject), [run.start](names.md#name-run-start) | 487 (trackers) | fold into a plugin |
| GitHub tracker | Read issues and pull requests, withhold untrusted text and deliver work. | [github](names.md#name-github), [trusted](names.md#name-trusted), [Subject](names.md#name-type-subject) | 2751 (github tracker) | fold into a plugin |
| Trigger debounce | Coalesce bursts per issue and retry events the engine has not yet accepted. Keep the cursor across downtime. | [due](names.md#name-due), [key](names.md#name-key), [files.dir](names.md#name-files-dir) | 301 (webhook and polling) | fold into a plugin |
| Plugin containers | Group services in a container with scoped environment, mounts and resource settings. | [group](names.md#name-group), [container](names.md#name-container), [env](names.md#name-env) | 8093 (plugin system) | keep |
| Plugin state files | Give each plugin a data folder for its own cursors, receipts and experiment formats. | [files.dir](names.md#name-files-dir), [receipt](names.md#name-receipt) | 612 (what a plugin can add: hooks) | keep |
| Event delivery | Consume a webhook or poll the tracker for activity. | [subjects.events](names.md#name-subjects-events), [Event](names.md#name-type-event) | 301 (webhook and polling) | fold into a plugin |
| Commands from plugins | Expose named verbs, flags, output and exit codes to the CLI. | [CliHost](names.md#name-type-clihost), [OWNER.cli.run](names.md#name-type-owner-cli-run) | 2023 (command line) | keep |
| Agent tools | Grant named tools to agents and scripts. Refuse ambiguous bare names. | [tool.call](names.md#name-tool-call), [definePlugin.tools](names.md#name-defineplugin-tools) | 341 (what a plugin can add: tools) | keep |
| Settings extensions | Register schemas for settings at configured levels and validate graph input. | [definePlugin.settings](names.md#name-defineplugin-settings), [schema](names.md#name-schema) | 119 (what a plugin can add: keys) | keep |
| Plugin requests | Call a registered handler with checked input and reply. | [PluginRequest](names.md#name-type-pluginrequest), [RequestContext.call](names.md#name-type-requestcontext-call) | 408 (what a plugin can add: requests) | keep |
| Plugin hooks | Discover work, publish state and check admission during the run lifecycle. | [instances.changed](names.md#name-instances-changed), [status.changed](names.md#name-status-changed), [session.checked](names.md#name-session-checked) | 612 (what a plugin can add: hooks) | simplify |
| Served plugins | Run extension code across a process boundary. | [mode](names.md#name-mode), [PluginRequest](names.md#name-type-pluginrequest), [signal](names.md#name-signal) | 140 (plugin host) | keep |
| Runners | Register a provider for creating, using and closing a workspace. | [defineSandbox](names.md#name-definesandbox), [workspace.open](names.md#name-workspace-open), [workspace.close](names.md#name-workspace-close) | 50 (what a plugin can add: runners) | simplify |
| Docker execution | Run a command in an isolated checkout with resource and network settings. | [command.run](names.md#name-command-run), [limits](names.md#name-limits), [network](names.md#name-network) | 708 (docker runner) | keep |
| Remote execution | Send commands to a remote box and replay output after a disconnect. | [command.run](names.md#name-command-run), [command.replay](names.md#name-command-replay), [offset](names.md#name-offset) | 371 (remote runner) | keep |
| Dependency cache | Pin and reclaim cached build folders as disk space changes. | [dir](names.md#name-dir), [image](names.md#name-image) | 441 (disk cache) | keep |
| Claude harness | Translate prompts and session output for Claude. | [session.prepare](names.md#name-session-prepare), [session.finish](names.md#name-session-finish) | 205 (claude harness) | keep |
| Codex harness | Translate prompts and session output for Codex. | [session.prepare](names.md#name-session-prepare), [session.finish](names.md#name-session-finish) | 140 (codex harness) | keep |
| OpenCode harness | Translate prompts and session output for OpenCode. | [session.prepare](names.md#name-session-prepare), [session.finish](names.md#name-session-finish) | 199 (opencode harness) | keep |
| Pi harness | Translate prompts and session output for Pi. | [session.prepare](names.md#name-session-prepare), [session.finish](names.md#name-session-finish) | 157 (pi harness) | keep |
| Model providers | Detect readiness and select credentials for the chosen harness. | [provider](names.md#name-provider), [ready](names.md#name-ready), [credential.read](names.md#name-credential-read) | 182 (providers) | keep |
| Studio authentication | Use token, password or open access for Studio requests and live connections. | [login.check](names.md#name-login-check), [AuthResult](names.md#name-type-authresult) | 36 (auth choices) | fold into a plugin |
| Git workspaces | Open at the right base, save work and publish through the git provider. | [git-owned requests](names.md#name-git-owned-requests), [Checkout](names.md#name-type-checkout), [saved](names.md#name-saved) | 1020 (git plugin) | fold into a plugin |
| Session uploads | Pass a PNG or JPEG to a tool through a one-read handle. A hashed copy persists on disk. | [upload](names.md#name-upload), [readFile](names.md#name-readfile), [hash](names.md#name-hash) | 341 (what a plugin can add: tools) | question |

## Workflow execution

[Workflow compiler](../src/workflow.ts), [step driver](../src/run/steps.ts), [check execution](../src/run/check.ts) and [trigger rules](../docs/workflows.md#run-starts).

| Feature | What happens today | Current or target boundary | Mapped lines (owner) | Verdict |
| --- | --- | --- | --- | --- |
| Agent step | Run a role with granted tools, input and feedback. | [Workflow.steps](names.md#name-type-workflow-steps), [agent](names.md#name-agent), [feedback](names.md#name-feedback) | 484 (step execution) | keep |
| Skills | Attach reusable instructions to an agent step. | [skill](names.md#name-skill), [agent](names.md#name-agent) | 113 (agents) | keep |
| Session reuse | Continue or fork agent context across turns according to workflow settings. | [session](names.md#name-session), [harness](names.md#name-harness) | 416 (harness interface) | keep |
| Script step | Run a command, expose its granted tools and use its exit code. | [command.run](names.md#name-command-run), [exit](names.md#name-exit), [tools](names.md#name-tools) | 484 (step execution) | keep |
| Human wait | Ask a question and continue when an answer arrives. | [ask](names.md#name-ask), [run.tell](names.md#name-run-tell), [RunRecord.state](names.md#name-type-runrecord-state) | 568 (step driver) | keep |
| Parallel reviews | Run adjacent read-only agents with matching dependencies against one checkout. | [Workflow.steps](names.md#name-type-workflow-steps), [needs](names.md#name-needs) | 410 (workflows) | simplify |
| Report inputs | Pass reports from named earlier steps to later steps. | [needs](names.md#name-needs), [reads](names.md#name-reads) | 410 (workflows) | simplify |
| Retries | Retry a failed attempt with findings, then wait when tries run out. | [tries](names.md#name-tries), [feedback](names.md#name-feedback), [RunView.tries](names.md#name-type-runview-tries) | 537 (attempts) | keep |
| Bounded return | Go back to a named step and count rounds. | [back](names.md#name-back), [rounds](names.md#name-rounds), [run.move](names.md#name-run-move) | 410 (workflows) | keep |
| Child dispatch | Start a child and wait for its outcome before the parent continues. | [child](names.md#name-child), [run.start](names.md#name-run-start), [outcome](names.md#name-outcome) | 262 (starting runs) | keep |
| Routing | Forward a command to another live run and fail a tell with no recipient. | [call.place](names.md#name-call-place), [run.tell](names.md#name-run-tell) | 265 (event delivery) | fold into a plugin |
| Input files | Attach relative-path files when starting a run so the agent can read them. | [run.start](names.md#name-run-start), [files](names.md#name-files) | 262 (starting runs) | keep |
| Live news | Deliver new input during work so the session can take another turn. | [run.tell](names.md#name-run-tell), [session](names.md#name-session) | 455 (live watching) | keep |
| Asides | Answer comments at a human wait or after completion in a separate session. Discard its edits. | [run.tell](names.md#name-run-tell), [thread](names.md#name-thread), [session.checked](names.md#name-session-checked) | 568 (step driver) | question |
| Checks on imported runs | Run end checks on a saved change even when no session or external issue exists. | [saved](names.md#name-saved), [run.check](names.md#name-run-check) | 481 (run checks) | keep |
| Step checks | Run scripts before accepting a step and retain passed, failed or skipped results. | [Workflow.checks](names.md#name-type-workflow-checks), [CheckResult](names.md#name-type-checkresult) | 481 (run checks) | keep |
| Judges | Have an agent assess work and record findings and measures. | [judge](names.md#name-judge), [measures](names.md#name-measures), [CheckResult](names.md#name-type-checkresult) | 481 (run checks) | keep |
| End checks | Run final checks and store their results for inspection and repeat runs. | [endChecks](names.md#name-endchecks), [CheckResult](names.md#name-type-checkresult) | 481 (run checks) | keep |
| Reactive totals | Fold new trace and check entries into measures. Recheck a policy when its pass condition changes. | [measures](names.md#name-measures), [watch](names.md#name-watch), [session.checked](names.md#name-session-checked) | 92 (run totals) | keep |
| Published status watches | Refresh issue status on a saved transition, process restart or failed publication. | [status.changed](names.md#name-status-changed), [watch](names.md#name-watch) | 316 (issue status) | fold into a plugin |
| Start replay | Reuse an earlier start key and finish an interrupted initialization. | [key](names.md#name-key), [pendingStart](names.md#name-pendingstart), [run.start](names.md#name-run-start) | 262 (starting runs) | keep |
| Automatic error recovery | Retry a failed engine operation, then park the run with a reason when the failure persists. | [RunRecord.state](names.md#name-type-runrecord-state), [why](names.md#name-why), [run.resume](names.md#name-run-resume) | 568 (step driver) | keep |
| Run history and totals | Save trace events, aggregate usage and expose check records. | [trace.write](names.md#name-trace-write), [run.history](names.md#name-run-history), [usage](names.md#name-usage) | 92 (run totals) | keep |
| Store and restore | Read saved checkpoints and recover interrupted work at startup. | [RunRecord](names.md#name-type-runrecord), [runs.restore](names.md#name-runs-restore) | 426 (run store) | keep |
| Retro workflows | Review stored traces when an issue closes, a run is archived or a slot is due. | [reads](names.md#name-reads), [trace](names.md#name-trace), [Workflow](names.md#name-type-workflow) | 461 (default triggers) | fold into a plugin |
| Per-item work | Split work by file, hunk or command output before running the agent. | [Workflow.steps](names.md#name-type-workflow-steps), [agent](names.md#name-agent) | 484 (step execution) | keep |
| Per-item checks | Run a script or judge per selected item and report passing share when available. | [Workflow.checks](names.md#name-type-workflow-checks), [measures](names.md#name-measures) | 481 (run checks) | keep |
| Check severity | Record information, warn, retry a failed try or stop the run according to check mode. | [Workflow.checks](names.md#name-type-workflow-checks), [outcome](names.md#name-outcome) | 481 (run checks) | keep |
| Structured check results | Validate the reported object against declared fields and a pass condition. | [CheckResult](names.md#name-type-checkresult), [schema](names.md#name-schema), [measures](names.md#name-measures) | 208 (checks) | keep |
| Judge reuse | Reuse a passing judgment when the run, prompt, diff and judge settings match. | [judge](names.md#name-judge), [CheckResult](names.md#name-type-checkresult) | 481 (run checks) | keep |
| Read-only agents | Restrict edits and shared-checkout permissions during execution. | [readonly](names.md#name-readonly), [workspace.open](names.md#name-workspace-open) | 2785 (sandbox) | keep |
| Execution slots | Bound command and session concurrency separately and prioritize waiting or ended work. | [session](names.md#name-session), [command.run](names.md#name-command-run) | 566 (run scheduler) | keep |
| Graph reload | Detect changed settings, roles, skills and scripts when checking a waiting run. | [Graph](names.md#name-type-graph), [version](names.md#name-version) | 1301 (graph folder) | question |
| Branch templates | Choose a base and run branch or omit the branch for detached work. | [branch](names.md#name-branch), [base](names.md#name-base), [Checkout](names.md#name-type-checkout) | 1020 (git plugin) | fold into a plugin |
| Setup and toolchain | Prepare the graph's environment before running the agent and checks. | [image](names.md#name-image), [command.run](names.md#name-command-run) | 697 (sandbox environment) | keep |
| Network policy | Select the model network or configured egress routes for a command. | [network](names.md#name-network), [command.run](names.md#name-command-run) | 708 (docker runner) | keep |
| Read-only instance | Persist the instance restriction on repository writes. | [instance](names.md#name-instance), [readonly](names.md#name-readonly) | 265 (instance) | keep |
| Trace and check log retention | Retain or compress stored run evidence according to configured policy. | [trace](names.md#name-trace), [run.history](names.md#name-run-history) | 426 (run store) | keep |
| Scoped tool grants | Check that a step can call the requested tool before allowing its write. | [tools](names.md#name-tools), [tool.call](names.md#name-tool-call) | 529 (outcome tools) | keep |
| Trusted inputs | Withhold untrusted tracker text and require permission for a start or command. | [trusted](names.md#name-trusted), [run.start](names.md#name-run-start) | 2751 (github tracker) | fold into a plugin |
| Fork publication | Publish from the configured fork while retaining the upstream base. | [branch](names.md#name-branch), [base](names.md#name-base), [git-owned requests](names.md#name-git-owned-requests) | 2751 (github tracker) | fold into a plugin |
| Exclusive execution | Serialize work on the same run and refuse a busy caller. | [run lock](names.md#name-run-lock), [Refused](names.md#name-type-refused) | 166 (run lock) | keep |
| Session limits | Apply time and spending limits and trusted overrides. Recheck a wait before execution. | [session.checked](names.md#name-session-checked), [maximum](names.md#name-maximum), [wait](names.md#name-wait) | 114 (limits plugin) | keep |
| Schedule | Start the latest due interval or cron slot after a restart. | [due](names.md#name-due), [run.start](names.md#name-run-start), [key](names.md#name-key) | 58 (schedule plugin) | fold into a plugin |
| Review authorization | Restrict command and workflow use to configured logins, including archive-triggered starts. | [user](names.md#name-user), [run.archive](names.md#name-run-archive), [run.start](names.md#name-run-start) | 177 (verbs) | keep |
| Issue gestures | Start or stop on label changes and reopen events. | [on](names.md#name-on), [Event](names.md#name-type-event), [run.start](names.md#name-run-start) | 461 (default triggers) | fold into a plugin |
| Board triggers | Start when an eligible card enters a configured column. | [on](names.md#name-on), [trusted](names.md#name-trusted) | 461 (default triggers) | fold into a plugin |
| Comment triggers | Interpret a trusted comment according to the workflow. | [on.comment](names.md#name-on-comment), [run.tell](names.md#name-run-tell) | 461 (default triggers) | fold into a plugin |
| Review gestures | Pass or return from a human wait on review or merge. | [pull.review](names.md#name-pull-review), [run.move](names.md#name-run-move) | 107 (pull requests) | fold into a plugin |
| Close triggers | Start configured workflows when a worked issue closes. | [subject.close](names.md#name-subject-close), [run.start](names.md#name-run-start) | 461 (default triggers) | fold into a plugin |
| Conflict recovery | Run a resolver or return to a step when following the base conflicts. | [saved](names.md#name-saved), [run.start](names.md#name-run-start), [back](names.md#name-back) | 266 (pull request follow-up) | fold into a plugin |
| Base catch-up | Follow a changed base and rerun checks even after the run has finished. | [git-owned requests](names.md#name-git-owned-requests), [run.check](names.md#name-run-check) | 266 (pull request follow-up) | simplify |
| Stacked changes | Wait for dependencies and retarget a child after the parent merges. | [parent](names.md#name-parent), [branch](names.md#name-branch), [base](names.md#name-base) | 1020 (git plugin) | fold into a plugin |
| Issue status | Publish the run state in labels and an issue header. | [subject.status](names.md#name-subject-status), [subject.setHeader](names.md#name-subject-setheader) | 316 (issue status) | fold into a plugin |
| Board updates | Publish a field value on the project board. | [github.setField](names.md#name-github-setfield), [status.changed](names.md#name-status-changed) | 26 (board plugin) | fold into a plugin |
| Draft settlement | Collect proposed writes, check grants and apply on pass with replay receipts. | [drafts.freeze](names.md#name-drafts-freeze), [subject.settle](names.md#name-subject-settle), [Applied](names.md#name-type-applied) | 215 (settling runs) | simplify |
| Required outcomes | Enforce configured tracker results such as an open pull request or comment. | [tools](names.md#name-tools), [subject.write](names.md#name-subject-write) | 529 (outcome tools) | fold into a plugin |
| Thread replies | Post under the originating issue, pull request or review comment. | [thread](names.md#name-thread), [subject.say](names.md#name-subject-say) | 35 (reply targets) | fold into a plugin |
| Labels | Add or remove permitted issue labels. | [label](names.md#name-label), [subject.write](names.md#name-subject-write) | 529 (outcome tools) | fold into a plugin |
| Push | Publish allowed files to the run branch and report held paths. | [branch](names.md#name-branch), [git-owned requests](names.md#name-git-owned-requests) | 1020 (git plugin) | fold into a plugin |
| Pull request creation | Open or update the run pull request against its base. | [branch](names.md#name-branch), [base](names.md#name-base), [subject.write](names.md#name-subject-write) | 529 (outcome tools) | fold into a plugin |
| Issue filing | Create parts or linked follow-ups with retry receipts and dependency checks. | [subject.write](names.md#name-subject-write), [receipt](names.md#name-receipt), [parent](names.md#name-parent) | 529 (outcome tools) | fold into a plugin |

## Experiments

[Bench stages](../bin/bench.ts), [slot recovery](../bench/start-runs.ts) and [Tune commands](../bin/tune.ts).

| Feature | What happens today | Current or target boundary | Mapped lines (owner) | Verdict |
| --- | --- | --- | --- | --- |
| Bench matrix | Preview and schedule the combinations still missing from a set. Lock the driver and report stale slots. | [key](names.md#name-key), [run.list](names.md#name-run-list), [label](names.md#name-label) | 1129 (bench runs) | fold into a plugin |
| Graph-size comparisons | Attach graph word counts and script or check line counts for use as chart axes. | [label](names.md#name-label), [measures](names.md#name-measures) | 1129 (bench runs) | fold into a plugin |
| Overnight queues | Retry a queue of experiment commands and record completed lines. | [command](names.md#name-command), [exit](names.md#name-exit) | 4944 (bench and tune scripts) | fold into a plugin |
| Bench import | Import the human patch or starting tree for a reference score. | [RunRecord](names.md#name-type-runrecord), [saved](names.md#name-saved) | 1129 (bench runs) | fold into a plugin |
| Bench run | Drive one agent arm from the reference base with its selected graph and model. | [run.start](names.md#name-run-start), [key](names.md#name-key), [files](names.md#name-files) | 1129 (bench runs) | fold into a plugin |
| Bench score | Apply hidden tests, build and suite checks against reference changes. | [CheckResult](names.md#name-type-checkresult), [measures](names.md#name-measures) | 4944 (bench and tune scripts) | fold into a plugin |
| Bench judge | Collect blind comparisons from the configured panel. | [judge](names.md#name-judge), [CheckResult](names.md#name-type-checkresult) | 4944 (bench and tune scripts) | fold into a plugin |
| Tune init | Initialize the experiment, case split and model point. | [files](names.md#name-files), [provider](names.md#name-provider) | 4944 (bench and tune scripts) | fold into a plugin |
| Tune propose | Submit a graph variant and its rationale. | [Graph](names.md#name-type-graph), [files](names.md#name-files) | 4944 (bench and tune scripts) | fold into a plugin |
| Tune step | Evaluate one iteration against the incumbent through Bench. | [run.start](names.md#name-run-start), [CheckResult](names.md#name-type-checkresult) | 4944 (bench and tune scripts) | fold into a plugin |
| Tune run | Repeat iterations up to the configured stop condition. | [run.start](names.md#name-run-start), [usage](names.md#name-usage) | 4944 (bench and tune scripts) | fold into a plugin |
| Tune checkpoint | Measure the incumbent on the held-out test cases. | [CheckResult](names.md#name-type-checkresult), [measures](names.md#name-measures) | 4944 (bench and tune scripts) | fold into a plugin |
| Tune status | Report experiment progress from saved variant records. | [files](names.md#name-files), [run.history](names.md#name-run-history) | 4944 (bench and tune scripts) | fold into a plugin |

<!-- code: bin/cli.ts bin/bench.ts bin/tune.ts studio/src/App.tsx src/workflow.ts src/run/aside.ts src/plugins/schedule.ts -->
