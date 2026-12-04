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
    defaults(),
    eyes(),
    board(),
    limits(),
    schedule(),
  ],
} satisfies HarnessSettings;
```

The host imports these factories in `agentgraph.config.ts`. At this HEAD, the list contains both `definePlugin` plugins and the old `makePlugin` form. The engine builds a registry from this list and calls hooks in list order. `AGENTGRAPH_CONFIG` selects another config file. The graph folder supplies the workflow and the values its plugins read. <!-- code: agentgraph.config.ts src/harnesses.ts#readConfigFile src/plugin.ts#readPlugins src/folder.ts#loadGraph -->

## Run

| Part              | Input                                                   | Work                                                                                                                     |
| ----------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Graph loader      | Graph files and plugin registry                         | Check keys and references. Compile each workflow into ordered steps and transitions.                                     |
| Scheduler         | Tracker scan, [inbox events](events.md) and stored runs | Find work by issue. Start or wake a run. Keep one drive per run in the loop and limit concurrent checkouts and sessions. |
| Run state machine | Workflow, current run and step outcome                  | Choose the next step and status. Set `running`, `waiting`, `done` or `stopped`.                                          |
| Run driver        | Current step                                            | Open the checkout, run the agent or command, evaluate checks and apply allowed proposals. Save the transition.           |
| Store             | Run updates, checks and trace lines                     | Replace `run.json` and append to `checks.jsonl` and `trace.jsonl`. Read the saved state on the next drive.               |

<!-- code: src/workflow.ts#compileWorkflow src/main.ts#start src/run/scan.ts#scanInbox src/run/pool.ts#syncTracker src/workflow.ts#transition src/run/steps.ts#runSteps src/run/execute.ts#waitForSlot src/run/settle.ts#writeProposals src/store.ts#fileStore -->

## Plugins

| Author form      | Field                                    | Execution                                                                    |
| ---------------- | ---------------------------------------- | ---------------------------------------------------------------------------- |
| `definePlugin`   | `keys`                                   | Declare settings and workflow key schemas. The loader checks them.           |
| `definePlugin`   | `handles`, `hooks`                       | Serve request contracts and engine hooks in the plugin's process.            |
| `definePlugin`   | `hooks.events`                           | Current watch stream. `schedule` calls engine commands and yields no events. |
| Old `makePlugin` | `runner`                                 | Open sandbox workspaces in the engine process.                               |
| Old `makePlugin` | `syntax` and trigger `move`              | Interpret events and choose review responses in the engine process.          |
| Old `makePlugin` | `watch`                                  | Watch tracker changes in the engine process.                                 |
| Old `makePlugin` | `tools`, `page.read`, `cli`              | Supply agent tools, Studio pages and CLI verbs in the engine process.        |
| Old `makePlugin` | `on.delivery`, `on.status`, `on.session` | React through the engine's existing run hooks.                               |

`definePlugin` plugins run in the engine process unless their `plugins` entry sets `group` or `container`. A group serves requests and hooks over a socket. Only `definePlugin` plugins support groups at this HEAD. The old fields above describe the current implementation. See [plugin interfaces](plugins.md) and [planned changes](plugins.md#planned-changes). <!-- code: src/define.ts#definePlugin src/plugin.ts#makePlugin src/plugin.ts#readPlugins src/serve.ts#startGroup src/plugins/schedule.ts -->

The selected tracker handles `subject.read`. `command.run` handlers execute commands and stream their lines. `login.check` handlers decide who can use Studio. These are request handlers. The example config also adds a dashboard page. Bench and Results use readers and views in Studio. <!-- code: src/services.ts#pickTracker src/requests.ts#RunCommand src/requests.ts#CheckLogin src/plugins/index.ts studio/auth.ts#readStudioAuth examples/plugins/agentgraph.config.ts studio/plugins.ts#readStudioPages -->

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
| Retro            | A workflow that looks back at earlier runs, for example on `closed` or `schedule`.                                               |

<!-- code: src/folder.ts#Graph src/folder.ts#SkillFile src/workflow.ts#Step src/types.ts#Agent src/session.ts#Session src/proposal.ts#AgentProposal src/types.ts#Check src/types.ts#Run src/types.ts#Trace -->

## Documentation

- Define a graph with the [file reference](reference.md), [workflow rules](workflows.md), [checks](checks.md) and [proposals](proposals.md).
- Review [events and inbox](events.md), the [plugin interfaces](plugins.md), [sandbox and harnesses](sandbox.md), [stored runs](runs.md) and [Bench](bench.md).
- Run an instance with the [local guide](local.md), [CLI](cli.md), [GitHub tracker](github.md) or [hosting guide](hosting.md).
- Work on the repository with the [development tools](patterns.md).
