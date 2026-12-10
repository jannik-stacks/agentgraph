# Checks and results

```yaml
mode: warn
each: node "$AGENTGRAPH_DIR/scripts/tests.mjs" list
run: node "$AGENTGRAPH_DIR/scripts/tests.mjs" run "$AGENTGRAPH_ITEM"
```

This check runs once per changed test file. The engine records the fraction that pass as `share`. A step runs its checks in parallel and collects their findings before it moves. [Example check](../examples/bench/checks/tests-share.md) and [graph fields](reference.md#checks). <!-- code: src/run/check.ts#runOneCheck src/run/check.ts#runStepChecks -->

| Mode | Effect on the step |
| --- | --- |
| `info` | Record a measurement. The check takes no `pass` condition. |
| `warn` | Record a failure and continue. |
| `block` | Fail the try and send the findings back to the step. |
| `stop` | Stop the run on failure. |

## Results

A script check uses its exit code by default. Zero passes and the output supplies the findings. With `returns`, the script writes a JSON object on its last line. The engine validates the value against `returns` and tests it against `pass`. A nonzero exit still fails a script check that can fail. The default condition requires `pass` to be true. A result can include findings in `why`. <!-- code: src/result.ts#readScriptResult src/result.ts#defaultReturns src/result.ts#defaultPass src/run/check.ts#runOneCheck -->

An unreadable result counts as `empty`. The Results page omits it from averages. An empty item list passes with a reason. A slicer error or a list over `max` yields an unreadable result. A check with `each` records a passing share only when every item gave a result and the mode can fail. <!-- code: src/run/check.ts#runOneCheck studio/src/results/result.ts -->

A plain check can set `each` to a command that prints one item per line. Script checks receive each item in
`AGENTGRAPH_ITEM`; judges receive it in their prompt. The existing `max`, empty-list, failure and `share` rules apply.
End checks run both the slicer and item commands read-only. An accepted saved summary prevents recovery from repeating
its slicer and items. A crash before that summary can rerun them, so commands must be safe to repeat. The reserved
`files`, `hunks` and `merged` selectors require a Git checkout and report a failed check when it is absent.
<!-- code: src/run/checkout.ts#findFanOutItems src/run/check.ts#runOneCheck src/run/check.ts#runPendingChecks -->

## Judges

A check with `agent` gives the judge the script output, the item or the diff. The judge calls the `result` tool. On runners that mount `/output`, the judge can write `/output/result.json`, which takes precedence. The engine retries a failed judge session once and asks a judge with a session ID for a missing result once. A missing result on a blocking or stopping check enters the engine's failure retry path. On an informational or warning check it records an empty result. <!-- code: src/run/check.ts#runOneCheck src/run/execute.ts#runJudge src/result.ts#makeResultServer src/run/steps.ts#runSteps -->

Plain workspaces support file judges without a source or Git repository. The driver saves a same-session judge checkpoint across failed checks and question replies. End and accepted manual checks request a read-only workspace session; they recover a saved aggregate result without starting another judge. A crash before that result is saved can repeat the judge. Plain judges run again after file changes; without a saved work version they do not reuse cached passes. Command-based check slicers also work on plain files. Git selectors and trace reads remain unsupported without their corresponding workspace or source. <!-- code: src/run/check.ts#runOneCheck src/run/check.ts#reopen src/run/steps.ts#runSteps src/schemas.ts#SessionSpec src/harnesses.ts#harnessSession -->

The engine can reuse a passing judgment for the same run, prompt, diff and judge settings. Trace reads and custom result schemas require a new judgment. [Judge sessions](reference.md#sessions). <!-- code: src/run/check.ts#runOneCheck -->

## Script variables

| Variable | Value in the sandbox |
| --- | --- |
| `AGENTGRAPH_BASE`, `AGENTGRAPH_DIR` | Base commit and mounted graph directory. Setup and step scripts can use them too. |
| `AGENTGRAPH_ISSUE`, `AGENTGRAPH_FROM` | Issue number when present and previous base during [base changes](workflows.md#base-and-graph-changes). |
| `AGENTGRAPH_CONTEXT`, `AGENTGRAPH_REPLY` | Paths to the issue context with answers, and the step reply. |
| `AGENTGRAPH_DRAFTS` | Path to the drafts plugin tools made in this attempt, in JSON, each `{ plugin, draft }`. |
| `AGENTGRAPH_ITEM` | Current item from `each`. |
| `AGENTGRAPH_TRACES`, `AGENTGRAPH_RUN_TRACE` | Issue transcript and this run's trace. |

<!-- code: src/run/check.ts#makeScriptEnv src/run/check.ts#getCheckFiles src/run/checkout.ts#runSetup src/sandbox.ts -->

## Reading traces

A check on an issue receives read-only trace files. The transcript includes prompts, calls, replies, checks and outcomes from the issue's runs. It gives line numbers for citations, shortens long entries and redacts known secrets. The run trace contains one JSON object per line. <!-- code: src/run/check.ts#writeTraces src/context.ts#transcript src/run/attempt.ts#runAttempt -->

## End checks

Workflow-level checks accept `info` and `warn`. The engine reopens the saved change in a temporary checkout. A check with `reads: traces` can inspect the trace without a saved change. The engine records `na` with a reason if a required change or session trace is missing. The drafts file holds what the attempt on the run record froze before its step checks, kept in the run folder as `frozen/<attempt>.json`, readable only by its owner. A check fails with `the checked attempt froze no proposals or drafts, an earlier attempt did` when that attempt has no snapshot and another attempt of the run has one. A run that never froze gives an empty file. End checks leave the run's status in place. [Check records](runs.md#the-check-record). <!-- code: src/run/check.ts#runChecksOnEndedRun src/workflow.ts#transition src/folder.ts#loadGraph -->

`agi check <name>... --runs` checks ended runs. Filter with `--workflow` or `--issue`. Without an issue filter, this includes ended runs without a source; records owned by another source remain excluded. The engine skips a check if its current version already has a summary at or after run end. It keeps `info`, runs other modes as `warn` and marks the result `later`. <!-- code: src/run/check.ts#runLaterChecks bin/run.ts -->

Before running manual checks, the engine saves the accepted names and a result-log cursor with the run. Recovery continues them in their original mode and reuses a saved summary even if the process stopped before removing its pending name. Pending manual checks keep the run's saved work exclusive; workflow commands and new starts of that workflow on the same item wait until recovery finishes. Imported artifacts recover through the same scan using the check definition saved at acceptance. Once the request finishes, a new explicit check on an import can use the current definition. For a sourced run, the accepted request stays saved until completion status is acknowledged. A restart can therefore finish publication after computation without running the check again. Recovery only drives runs owned by the configured source plugin. <!-- code: src/record.ts#Run src/run/check.ts#runPendingChecks src/run/check.ts#runLaterChecks src/run/settle.ts#runEndChecks src/run/scan.ts#readIssueScan src/run/instruction.ts#dispatchInstruction src/run/start.ts#startWorkflowRun -->

Checks in this recovery path must be safe to run again. A crash before the aggregate summary is saved can repeat a script or judge. External effects need their own idempotency keys or receipts. Completion status can also repeat after a lost acknowledgment, so status handlers must accept retries. <!-- code: src/run/check.ts#runPendingChecks src/run/check.ts#runOneCheck src/run/live.ts#runStatusHooks -->

## The Results tab

Studio serves `/results` for each instance, even if graph validation fails. Each cell uses the latest summary for the current check version. An `older` marker identifies the fallback when only another version exists. Group by labels or chart a field over time. The page hides ended issue runs with neither a session start nor a passing step by default. <!-- code: studio/plugins.ts#readResultsPage bin/results.ts#readRunResults src/trace.ts#findLatestChecks studio/src/results/ResultsPage.tsx#ResultsPage -->

The `humans` result counts distinct human comments, reviews, label changes and review requests. It measures time waiting for people in `waitSeconds` and the ongoing wait in `openWaitSeconds`. Missing or partial input history marks these measurements empty. <!-- code: src/plugins/interactions.ts#sumHumanInteractions src/record.ts#isWaitingOnPeople bin/results.ts#readRunResults -->
