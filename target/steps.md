# Steps

| Step kind today | Input and execution | What the engine receives |
| --- | --- | --- |
| Agent | Agent name, optional skill, earlier reports and feedback. The engine grants the agent's tools and opens or resumes a harness session. Agents that run together can each produce a report. | Reports, tool proposals or a question. The engine checks the work and settles proposals before moving on. |
| Command | A script and its allowed tools. The engine runs the script in the checkout with a tool endpoint when needed. | Output and exit code. The engine saves the log and check result. A failed exit fails the attempt. A successful script can still face workflow checks. |
| Human wait | The engine enters the step in a waiting state. It opens no harness session and grants no tools. | An accepted move passes the step or takes its configured route back. The engine carries answer text forward when handling run input. |

The engine records the current step and attempts. A failed attempt carries feedback into the next try. At the try limit the engine saves a question. The workflow sets the checks, the retry limit and the allowed route back. <!-- code: src/workflow.ts src/run/attempt.ts src/run/steps.ts src/record.ts -->

## Step contract

This exploratory design pairs a request name with a schema for the step input (inferred). The workflow supplies a step name, the registered kind and its input. The name identifies the step when several steps use the same kind.

[StepSpec](names.md#name-step-spec) takes the kind and input type from the registered request. A workflow entry for the example below has this shape.

```ts
{ name: 'approval', kind: 'release.confirm', input: { version: 'v2' } }
```

| Default registration (inferred) | Input | Handler |
| --- | --- | --- |
| `step.agent` | `{ agent: string; skill?: string }` | Prepare the harness session, collect its report and return an outcome. |
| `step.command` | `{ run: readonly string[] }` | Ask the sandbox runner to execute the command. Map the exit and output to an outcome. |
| `step.humanWait` | `{ ask: string }` | Return a wait with the question. On resume, pass the answer forward. |

Each handler registers once with `setup(handle)`. For example, the three default handlers could use these registrations (inferred).

```ts
handle(makeStepRequest('step.agent', agentInput), runAgent)
handle(makeStepRequest('step.command', commandInput), runCommand)
handle(makeStepRequest('step.humanWait', questionInput), waitForAnswer)
```

[makeStepRequest and StepOutcome](types.ts) give each kind the same start and resume events. The engine supplies the saved run and validated input. A wait returns a question and releases the handler. The engine saves the wait and later calls the same kind with the answer. Canceling active work aborts the handler through [RequestContext.signal](names.md#name-type-requestcontext-signal). The engine owns checks, retries and the final move.

The [release plugin](examples.ts) registers `release.confirm` through the usual `setup(handle)`. It asks for approval on start and checks the answer on resume. This is a proposed alternative to today's closed set of workflow kinds (inferred).

Three built-ins let the compiler check every kind up front. Plugin kinds would let a workflow use a new operation with its own input schema. The engine would need to validate the kind when loading the workflow and find the same handler after a restart. See [the step decision](unsures.md#execution-and-storage).
