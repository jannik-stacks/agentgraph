# Engine

```ts
export default {
  harnesses: [opencode(), claude(), pi(), makeCodexHarness()],
  providers: makeProviders(),
  plugins: [
    github(),
    folder(),
    local(),
    box(),
    none(),
    token(),
    password(),
    pulls(),
    comments(),
    defaults(),
    eyes(),
    board(),
    limits(),
    schedule(),
  ],
} satisfies HarnessSettings;
```

The host imports these factories in `agentgraph.config.ts`. A plugin is a named entry that can supply a tracker, a runner, comment syntax, request handlers, triggers, a watch, tools, hooks or a page. The table below shows where each runs. The engine builds a registry from this list and calls hooks in list order. `AGENTGRAPH_CONFIG` selects another config file. The graph folder supplies the workflow and the values its plugins read. <!-- code: agentgraph.config.ts src/harnesses.ts#readConfigFile src/plugin.ts#readPlugins src/folder.ts#loadGraph -->

## Run

| Part              | Input                                      | Work                                                                                                                     |
| ----------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Graph loader      | Graph files and plugin registry            | Check keys and references. Compile each workflow into ordered steps and transitions.                                     |
| Scheduler         | Tracker scan, inbox events and stored runs | Find work by issue. Start or wake a run. Keep one drive per run in the loop and limit concurrent checkouts and sessions. |
| Run state machine | Workflow, current run and step outcome     | Choose the next step and status. Set `running`, `waiting`, `done` or `stopped`.                                          |
| Run driver        | Current step                               | Open the checkout, run the agent or command, evaluate checks and apply allowed proposals. Save the transition.           |
| Store             | Run updates, checks and trace lines        | Replace `run.json` and append to `checks.jsonl` and `trace.jsonl`. Read the saved state on the next drive.               |

<!-- code: src/workflow.ts#compileWorkflow src/main.ts#start src/run/scan.ts#scanInbox src/run/pool.ts#syncTracker src/workflow.ts#transition src/run/steps.ts#runSteps src/run/execute.ts#waitForSlot src/run/settle.ts#writeProposals src/store.ts#fileStore -->

## Where plugin code runs

| Plugin field            | Where it runs              | Examples                                                                                   |
| ----------------------- | -------------------------- | ------------------------------------------------------------------------------------------ |
| `tracker`               | Runs in engine             | `github`, `folder` read issues and apply writes.                                           |
| `runner`                | Runs in engine             | `local`, `box` open the sandbox workspace for a checkout.                                  |
| `command.run` handler   | Runs where the plugin runs | `local`, `box` run each command and stream its lines.                                      |
| `login.check` handler   | Runs where the plugin runs | `token`, `password`, `none` decide who can use Studio.                                     |
| `branches.read` handler | Runs where the plugin runs | `pulls` finds the branch and pull requests of each run.                                    |
| `syntax`                | Runs in engine             | `comments` parses and formats commands.                                                    |
| `triggers`              | Runs in engine             | `match` returns a call, `move` selects a review response, `columns` requests tracker data. |
| `watch`                 | Runs in engine             | The selected tracker watches for changes.                                                  |
| `events` hook           | Runs where the plugin runs | `schedule` sends events for a workflow and issue.                                          |
| `tools`                 | Runs in engine             | An agent calls the tools its role selects.                                                 |
| `on` hooks              | Runs where the plugin runs | `eyes` reacts to deliveries, `board` updates fields, `limits` checks spend and time.       |
| `page.read`             | Runs in engine             | The example config adds `dashboard`. Studio renders its reply.                             |

A plugin runs in the engine process unless its `plugins` entry sets `group` or `container`; then it runs in a group process or container next to the engine and serves its requests and hooks over a socket. See [containers](plugins.md#containers). Bench and Results use readers and views in Studio. <!-- code: src/plugins/index.ts src/plugin.ts#readPlugins src/serve.ts#startGroup src/services.ts#pickTracker studio/auth.ts#readStudioAuth examples/plugins/agentgraph.config.ts studio/plugins.ts#readStudioPages -->

## Terms

| Term             | Meaning                                                                                                                          |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Graph            | Settings, agents, skills, checks, workflows and scripts read together.                                                           |
| Workflow, run    | A workflow defines steps and event rules. A run executes one workflow on an issue.                                               |
| Step, try        | A step names an agent, a command or a human wait. A try is one attempt at the step.                                              |
| Agent, skill     | An agent file selects model settings, tools, allowed proposals and instructions. A skill supplies instructions an agent can use. |
| Harness, session | A harness runs the model program. A session holds one conversation and its history.                                              |
| Proposal         | An action an agent asks the engine to take.                                                                                      |
| Check, result    | A script or judge produces a result. Its pass rule and mode control what happens next.                                           |
| Sync, trace      | A sync reads changes and drives runs. A trace records what happened in one run.                                                  |
| Retro            | A workflow that runs in response to `feedback`.                                                                                  |

<!-- code: src/folder.ts#Graph src/folder.ts#SkillFile src/workflow.ts#Step src/types.ts#Agent src/session.ts#Session src/proposal.ts#AgentProposal src/types.ts#Check src/types.ts#Run src/types.ts#Trace src/run/events.ts#isRetro -->

## Documentation

- Define a graph with the [file reference](reference.md), [workflow rules](workflows.md), [checks](checks.md) and [proposals](proposals.md).
- Review the [plugin interfaces](plugins.md), [sandbox and harnesses](sandbox.md), [stored runs](runs.md) and [Bench](bench.md).
- Run an instance with the [local guide](local.md), [CLI](cli.md), [GitHub tracker](github.md) or [hosting guide](hosting.md).
- Work on the repository with the [development tools](patterns.md).
