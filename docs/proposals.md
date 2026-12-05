# Proposals

```agentgraph
{"kind":"tell","issue":1,"verb":"answer","input":{"text":"Please include the test result."}}
```

A session ends its reply with an `agentgraph` block. It can return one JSON object, an array, or one object per line. On a runner that shares the output folder, `/output/result.json` takes precedence. The engine rejects symlinks, files over 1 MiB and invalid JSON. On `box`, use the reply block. <!-- code: src/run/attempt.ts#proposalExamples src/run/attempt.ts#parseProposals src/run/execute.ts#readOutput src/read.ts#readFileUnder src/plugins/runners/remote.ts#boxRunner -->

## Kinds

| `kind` | Fields | Effect |
| --- | --- | --- |
| `comment` | `body`, optional `under` | Reply where a person addressed the run, else on its open pull request or issue. Use the first review comment's ID for a thread reply. |
| `label` | Optional lists `add`, `remove` | Change issue labels. Only a person can change a workflow trigger label or an `agent:` label through a work run. |
| `push` | `branch`, `message` | Commit and push regular files. |
| `pull_request` | `branch`, `base`, `title`, `body` | Open or update the pull request for the run's branch. |
| `merge` | `number`, `head` | Merge the run's pull request at this head commit. |
| `issue` | `relation`, `title`, `body` and part fields below | File an issue. |
| `ask` | `question` or `runner` | Ask a person and wait. `runner` names what in the sandbox or tools blocks the agent. A conflict workflow, which stops at a question, parks a `runner` ask as an engine problem that a person can resume. |
| `back` | `why` | Return to the configured step with feedback. |
| `run` | `workflow`, `issue`, optional `step` | Start a child and wait. [Dispatch](workflows.md#dispatch) |
| `tell` | `issue`, `verb`, `input`, optional `workflow` | Send a verb call to a live run. |

An agent's `returns` grants proposal kinds. It can also ask or use a configured return step. A script step proposes through the tools its `tools` lists, so a block from a script is refused. The host can also write `react`, `field` and `rebase` proposals. <!-- code: src/proposal.ts#AgentProposal src/proposal.ts#Proposal src/run/attempt.ts#findUngranted src/run/check.ts#runStepChecks src/run/settle.ts#writeProposals -->

## Proposal order

The engine checks grants before it acts. A question skips checks and other writes. Otherwise checks run first. A blocking failure retries the step. A successful `back` returns without writes. The engine validates dispatch and tell targets, delivers tells, applies pushes, hands the other tracker writes with a push receipt to the tracker, files issues, then starts the child. The tracker decides where each comment lands. The engine records successful writes so a retry can reuse them. A failed push can still deliver a thread reply that reports the failure. <!-- code: src/run/attempt.ts#pickTryOutcome src/run/attempt.ts#runAttempt src/run/settle.ts#writeOnce src/run/settle.ts#writeProposals src/plugins/posts.ts#pickCommentPlaces -->

## Pushes

Use the run's `agentgraph/` branch and the base in its prompt. A stacked pull request targets its parent's branch. A changed remote head can cause a push refusal. A step granted `pull_request` needs an open or proposed pull request to pass unless it asks, returns, splits the issue or completes an answer-only request. <!-- code: src/run/attempt.ts#pickTryOutcome src/run/pull/branch.ts#findStackBase src/plugins/github.ts#makeGithub -->

The tracker holds changes under `.github/` or `.git/`, and changes that need nonregular file modes. The first refusal for a path marks the push incomplete even if other files landed. The result lists the paths in `held`. File size limits belong in a graph check. [Size check](../examples/agentgraph/checks/size.md) <!-- code: src/plugins/git.ts#whyUnpushable src/plugins/posts.ts#makePushResult -->

## Issue filing

| `relation` | Result |
| --- | --- |
| `part` | Sub-issue with a required `size` of `XS`, `S`, `M`, `L` or `XL` and a matching `size/<size>` label. |
| `follow-up`, `graph` | Separate issue with the relation as its label and a link to the source issue. An open issue with the same title and label gets a comment instead; a follow-up also needs the same source issue. Pull requests never do. |

Each body must contain a `## Done when` heading. The engine hands the batch to the tracker with one operation key per issue, and the tracker checks it before filing. It refuses withheld source text, a part with an existing open title, a split three levels deep or an invalid reference to an earlier issue. It posts a task list of parts to the parent and names the eligible `XL` parts, on which the engine starts the workflow. <!-- code: src/run/start.ts#createSubjects src/plugins/subjects.ts#createIssues src/plugins/subjects.ts#deepest -->

### Stacks on and depends on

A part can use `stacks_on` for one earlier issue and `depends_on` for a list, by position in the filing batch starting at 1. Issue bodies can also contain `Stacks on #n` and `Depends on #n`. For workflows with a branch, an open dependency holds the run. With `stacks: true`, a child waits for the parent's pull request and builds on its branch. A parent closed without a merge holds the child. <!-- code: src/plugins/subjects.ts#parseIssueLinks src/plugins/subjects.ts#createIssues src/run/pull/branch.ts#findHold -->

When the parent's head changes, the engine rebases the child from its fork point. After the parent merges, the child follows the parent's base and the engine updates its pull request target. A conflict can require a manual update. [Base and graph changes](workflows.md#base-and-graph-changes) <!-- code: src/run/pull/follow.ts#runFollow -->
