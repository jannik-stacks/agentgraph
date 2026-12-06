# Graph files

```yaml
limits:
  minutes: 30
  parallel: 1
plugins:
  limits:
    usd-per-run: 5
```

The starter graph sets command limits in `settings.yaml`. The nested block sets a spend limit for the `limits` plugin. Markdown files in `agents/`, `skills/`, `checks/` and `workflows/` hold YAML frontmatter and a text body. Scripts go in `scripts/` and test inputs can go in `fixtures/`. [Starter graph](../examples/starter) <!-- code: examples/starter/settings.yaml src/folder.ts#loadGraph -->

## Graph selection

Select a directory with `--dir`, `AGENTGRAPH_DIR` or the instance's `graph` field to include working edits. Without one, the engine reads the committed `.agentgraph/` tree from the instance base. If the base has no graph, it reads the checkout's `.agentgraph/`. A missing graph produces copy instructions. A committed graph with symlinks or submodules fails to load. <!-- code: src/instance.ts#ensureGraph -->

`agi show graph` shows the selected files. `agi check --dir <dir>` reports problems by file and field, including unknown keys, missing references and unused roles, skills or checks. Sessions see the graph read-only at `AGENTGRAPH_DIR`. <!-- code: bin/instance.ts#formatGraphName src/folder.ts#compile src/folder.ts#loadGraph src/sandbox.ts#sandboxPaths -->

## settings.yaml

| Field | Meaning and default |
| --- | --- |
| `setup`, `toolchain` | Optional shell commands for dependencies and tool installs. [Environments](sandbox.md#environments) |
| `image`, `network` | Command image and network policy. Defaults are `agentgraph-sandbox:local` and `egress`. The other network policy is `models`. |
| `stacks` | Use a parent's open pull request as a base. Defaults to false. [Stacks](proposals.md#stacks-on-and-depends-on) |
| `commands` | Map a verb, `archive`, `unarchive` or a comment workflow name to true, false or a list of logins. [Commands](workflows.md#commands-and-gestures) |
| `plugins.github.status`, `plugins.folder.status` | Map issue statuses to display names, or use false to turn off display. [Issue status](workflows.md#status-on-the-issue) |
| `plugins` | Settings for plugins in the config list. [Plugin keys](plugins.md#settings) |
| `limits-max` | Highest `usd-per-run` and `minutes` that the `limits` plugin accepts from keys and labels. Without it, `usd-per-run` has no ceiling and `minutes` stops at `limits.minutes`. [Limits on an issue](workflows.md#limits-on-an-issue) |
| `limits.memory`, `limits.cpus` | Docker command limits. Memory accepts `6m` through `64g` and defaults to `4g`. CPUs accept 0.01 through 64 and default to 1.5. |
| `limits.minutes` | Positive command timeout in minutes. Defaults to 30. |
| `limits.parallel`, `limits.sessions` | Positive command and session slot counts. Each defaults to 2. [Scheduling](workflows.md#order-and-limits) |

<!-- code: src/plugins/status.ts#StatusSettings src/schemas.ts#GraphSettings src/schemas.ts#Limits src/exec.ts#CommandLimits src/plugins/runners/docker.ts#limits src/exec.ts#sandboxImage -->

## Workflows

| Field in `workflows/<name>.md` | Meaning and default |
| --- | --- |
| `on` | Required plugin key or map of keys and settings. [Run starts](workflows.md#run-starts) and [review events](workflows.md#review-events) |
| `branch`, `base` | Branch templates can use `{issue}` and `{parent}`. Omit `branch` for a detached checkout. Omit `base` for the instance or repository base. |
| `steps` | Ordered step map. Without it, the workflow body prompts one step named after the file, run by the graph's only agent. |
| `checks` | End checks. Each uses mode `info` or `warn`. |
| `plugins` | Plugin values for this workflow. |

<!-- code: src/workflow.ts#WorkflowFrontmatter src/workflow.ts#compileWorkflow src/workflow.ts#formatTemplate src/harnesses.ts#getSettings src/keys.ts#splitWorkflowKeys -->

## Steps

| Field | Meaning and default |
| --- | --- |
| `agent`, `run`, `wait` | Choose exactly one. Name an agent, give a shell command or set `wait: human`. |
| `tools` | Plugin tools a `run` step may call with `agi tool`. An agent lists its tools in its file. |
| `skill` | An agent uses the named skill or a skill matching the step name. |
| `needs` | Earlier steps whose replies this step receives, one `## What the <step> step reported` section each, in `needs` order. It must include the step before it or equal that step's `needs`. Adjacent steps with the same `needs` run together. |
| `checks`, `tries` | Check names and attempt count. A step with checks gets three tries. Other steps and waits get one. A wait inherits the script-only checks of its `back` step unless it lists its own. |
| `back`, `until`, `rounds` | Return to this or an earlier step. An agent with `back` requires a sentence in `until`. The default return cap is three, with no cap at a human wait. |
| `each` | Split agent work by `files`, `hunks` or a command's output. Above 20 items the agent receives all items together. |
| `limits`, `plugins` | Override command `memory` or `cpus` for the step and its checks, or set step-specific plugin values. |
| `follow`, `conflict` | At a human wait, choose `merge` (default), `rebase` or `none` for base changes. Resolve conflicts with a named conflict workflow, `back` or `ask`. [Base and graph changes](workflows.md#base-and-graph-changes) |

<!-- code: src/workflow.ts#StepFile src/workflow.ts#compileWorkflow src/run/attempt.ts#runAttempt src/run/checkout.ts#defaultEachMax -->

## Agents

An agent's body supplies its system prompt. Set `harness` and `model` to choose how it runs. A forced harness takes precedence. Otherwise an agent without a harness uses the first configured harness in provider order. `tools` defaults to an empty list. A plugin tool is named with its plugin, as in `github.openPr`, or by its own name when only one plugin offers it. The plugin tools an agent lists are what it may write; see [proposals](proposals.md#kinds). Use `reads: traces` with a file-reading tool to inspect run history. [Harnesses](sandbox.md#harnesses) <!-- code: src/schemas.ts#Agent src/folder.ts#compile src/harnesses.ts#readHarnessFile -->

### Sessions

| `session` | Reuse within a run |
| --- | --- |
| Omitted | A step reuses its session for retries, answers and returns. Forward entry starts a new session. A step or judge that splits work starts a fresh session per item. Other judges start fresh on each check. |
| `same` | Keep a session per step or judge across entries and tries. Process items in sequence. |
| `fresh` | Start a session for each attempt. A judge missing its result may resume once. |

If a resume fails before the harness starts, the engine can retry once with the full prompt in a fresh session. <!-- code: src/run/execute.ts#runSession src/run/attempt.ts#runAttempt src/run/check.ts#runOneCheck src/workflow.ts#transition -->

## Checks

| Field in `checks/<name>.md` | Meaning |
| --- | --- |
| `mode` | Required. One of `info`, `warn`, `block` and `stop`. [Checks and results](checks.md) |
| `run`, `agent` | Shell command, judge agent or both. The body describes the check. |
| `each`, `max` | Check `files`, `hunks`, `merged` hunks gained from the base, or items from a command. The default cap is 20 items. |
| `reads` | Set to `traces` to read stored runs. |
| `returns`, `pass` | Describe the result and its passing values. The default result requires `pass` and allows `why`. An `info` check omits the pass condition. |

Both schema roots accept `type: object`, `properties` and `required`. Fields can use `type`, `enum`, `const` and `description`. Objects use `properties` and `required`, arrays use `items`, and numeric fields use `minimum` and `maximum`. A numeric display `unit` can be `usd`, `minutes`, `seconds`, `tokens` or `share`. <!-- code: src/schemas.ts#Check src/schemas.ts#ResultRoot src/result.ts#ResultType src/result.ts#findMismatch -->

## Skills

Use `skills/<name>.md` or `skills/<name>/SKILL.md`. The body gives instructions. Optional `description` names their purpose. Optional `uses` lists other skills to append in order. The loader reads only those two frontmatter fields. <!-- code: src/schemas.ts#SkillFile src/folder.ts#compile -->
