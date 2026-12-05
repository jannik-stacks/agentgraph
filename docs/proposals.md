# Proposals

A session proposes by calling tools. Each call drafts a proposal under the current attempt, and the engine acts on the drafts when the step passes. A tool name without its plugin, such as `comment`, names the one plugin tool of that name; when a harness tool or a second plugin tool has the same name, the graph asks for the qualified name. On `box`, which cannot reach the tools, the session ends its reply with a fenced `tools` block that holds a JSON array of `{ "tool": name, "input": { ... } }` calls, with nothing after it. The engine makes the calls when the session ends and leaves the block out of the reply. <!-- code: src/plugins/drafts.ts#makeDraftTool src/folder.ts#loadGraph src/plugins/runners/replay.ts#makeBlockReplay src/plugins/runners/remote.ts#boxRunner -->

## Kinds

The kinds a step may write follow from its tools. See `ProposalKind` in src/proposal.ts.

| `kind`         | Tool             | Fields                                                                  | Effect                                                                                                                                                                                                   |
| -------------- | ---------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `comment`      | `comment`        | `body`, optional `under`                                                | Reply where a person addressed the run, else on its open pull request or issue. Use the first review comment's ID for a thread reply.                                                                    |
| `label`        | `label`          | Optional lists `add`, `remove`                                          | Change issue labels. Only a person can change a workflow trigger label or an `agent:` label through a work run.                                                                                          |
| `push`         | `git.push`       | `message`                                                               | Commit and push regular files to the run branch.                                                                                                                                                         |
| `pull_request` | `openPr`         | `title`, `body`                                                         | Open or update the pull request from the run branch into its base.                                                                                                                                       |
| `merge`        | `merge`          | `number`, `head`                                                        | Merge the run's pull request at this head commit.                                                                                                                                                        |
| `issue`        | `issue`          | `relation`, `title`, `body`, optional `milestone` and part fields below | File an issue.                                                                                                                                                                                           |
| `ask`          | `workflow.ask`   | `question` or `runner`                                                  | Ask a person and wait. `runner` names what in the sandbox or tools blocks the agent. A conflict workflow, which stops at a question, parks a `runner` ask as an engine problem that a person can resume. |
| `back`         | `workflow.back`  | `why`                                                                   | Return to the configured step with feedback.                                                                                                                                                             |
| `run`          | `workflow.start` | `workflow`, `issue`, optional `step`                                    | Start a child and wait. [Dispatch](workflows.md#dispatch)                                                                                                                                                |
| `tell`         | `workflow.tell`  | `issue`, `verb`, `input`, optional `workflow`                           | Send a verb call to a live run.                                                                                                                                                                          |

An agent's `tools` grant proposal kinds, and so do a script step's `tools`. Every session can call `workflow.ask`, and a step with a return target can call `workflow.back`. The host can also write `react`, `field` and `rebase` proposals. <!-- code: src/proposal.ts#Drafted src/proposal.ts#Proposal src/workflow.ts#getStepKinds src/run/check.ts#runStepChecks src/run/settle.ts#writeProposals -->

## Proposal order

The engine checks grants before it acts. A question skips checks and other writes. Otherwise checks run first. A blocking failure retries the step. A successful `back` returns without writes. The engine validates dispatch and tell targets, delivers tells, applies pushes, hands the other tracker writes with a push receipt to the tracker, files issues, then starts the child. The tracker decides where each comment lands. The engine records successful writes so a retry can reuse them. A failed push can still deliver a thread reply that reports the failure. <!-- code: src/run/attempt.ts#pickTryOutcome src/run/attempt.ts#runAttempt src/run/settle.ts#writeOnce src/run/settle.ts#writeProposals src/plugins/posts.ts#pickCommentPlaces -->

## Pushes

A push goes to the run's `agentgraph/` branch and a pull request into the run's base. A stacked pull request targets its parent's branch. A changed remote head can cause a push refusal. A step granted `pull_request` needs an open or proposed pull request to pass unless it asks, returns, splits the issue or completes an answer-only request. <!-- code: src/run/attempt.ts#pickTryOutcome src/run/pull/branch.ts#findStackBase src/plugins/github.ts#makeGithub -->

The tracker holds changes under `.github/` or `.git/`, and changes that need nonregular file modes. The first refusal for a path marks the push incomplete even if other files landed. The result lists the paths in `held`. File size limits belong in a graph check. [Size check](../examples/agentgraph/checks/size.md) <!-- code: src/plugins/git.ts#whyUnpushable src/plugins/posts.ts#makePushResult -->

## Issue filing

| `relation`           | Result                                                                                                                                                                                                                  |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `part`               | Sub-issue with a required `size` of `XS`, `S`, `M`, `L` or `XL` and a matching `size/<size>` label.                                                                                                                     |
| `follow-up`, `graph` | Separate issue with the relation as its label and a link to the source issue. An open issue with the same title and label gets a comment instead; a follow-up also needs the same source issue. Pull requests never do. |

Each body must contain a `## Done when` heading. The engine hands the batch to the tracker with one operation key per issue, and the tracker checks it before filing. It refuses withheld source text, a part with an existing open title, a split three levels deep or an invalid reference to an earlier issue. It posts a task list of parts to the parent and names the eligible `XL` parts, on which the engine starts the workflow. <!-- code: src/run/start.ts#startParts src/plugins/subjects.ts#fileIssues src/plugins/subjects.ts#deepest -->

### Stacks on and depends on

A part can use `stacks_on` for one earlier issue and `depends_on` for a list, by position in the filing batch starting at 1. Issue bodies can also contain `Stacks on #n` and `Depends on #n`. For workflows with a branch, an open dependency holds the run. With `stacks: true`, a child waits for the parent's pull request and builds on its branch. A parent closed without a merge holds the child. <!-- code: src/plugins/subjects.ts#parseIssueLinks src/plugins/subjects.ts#fileIssues src/run/pull/branch.ts#findHold -->

When the parent's head changes, the engine rebases the child from its fork point. After the parent merges, the child follows the parent's base and the engine updates its pull request target. A conflict can require a manual update. [Base and graph changes](workflows.md#base-and-graph-changes) <!-- code: src/run/pull/follow.ts#runFollow -->
