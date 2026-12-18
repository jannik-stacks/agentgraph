# Bench

```sh
node bench/start-runs.ts <set> --points opencode:luna --arms v2,floor --repeats 3 --dry
node bench/start-runs.ts <set> --points opencode:luna --arms v2,floor --repeats 3 --keys <keys-file>
```

A case pairs an issue with its merged change. An arm selects the workflow to test. A point selects its harness and model. The first command prints how many runs remain. The second checks model readiness and runs each combination listed for the set. Use `--cases` to select cases, `--repos` to locate their clones and `--graph` to select a graph. <!-- code: bench/start-runs.ts bin/bench.ts#whyPointUnready -->

## Cases and arms

| Set file | Contents |
| --- | --- |
| `set.json` | List of cases with `id` and `repo`. A case with `split: gate` also needs `use` to enter the queue. |
| `cases/<id>/case.json` | Repository, `base` and `merged` commits, case labels and optional `image`. Case commands override the repository recipe for `setup`, `test`, `suite`, `typecheck` and `build`. |
| `cases/<id>/issue.md`, `merged.diff` | Issue text for the agent and reference patch for the scorer. An optional `hidden.relaxed.diff` adjusts the hidden tests. |
| `attempts/<n>/`, `data/` | Private tracker for each attempt and one shared run store for the set. Agent attempts also have their own graph. |

The `human` arm imports the merged change and `base` imports the starting tree. Both provide reference scores. The `v2` arm uses the selected graph or a matching example, with [the Bench graph](../examples/bench/settings.yaml) as fallback. The `floor` arm uses one agent session without checks or review. Both agent arms start at base. A scripted maintainer answers one question. A second question ends the attempt. <!-- code: bin/bench.ts#engineArm bin/bench.ts#writeAttemptImport bin/bench.ts#writeArmGraph bench/runs.ts#getBenchSlot -->

The scorer requires the reference patch to apply. Hidden tests must fail on base and pass on the human change. It checks setup, suite and typecheck where configured. A case with `hasTests: false` records a reason for skipping hidden tests and can still receive a judge score. A control case can alter an added comparison (`bug`) or add trivial tests (`padded`). <!-- code: bin/bench.ts#readBenchCase bin/bench.ts#invalid bin/bench.ts#score -->

The case image takes precedence over the graph image, then the host fallback. Bench saves the Docker image ID per case and comparison label so a resumed attempt uses the same image. [Disk limits](sandbox.md#disk). <!-- code: bin/bench.ts#readCaseImage src/plugins/runners/docker.ts#readImage -->

## Commands

```sh
node bin/bench.ts import human <case> <set> --repo <clone>
node bin/bench.ts run v2 <case> <set> --repo <clone> --point opencode:luna --repeat 1
node bin/bench.ts score v2 <case> <set> --repo <clone> --point opencode:luna --repeat 1
node bin/bench.ts judge v2 <case> <set> --point opencode:luna --repeat 1
```

Run these stages separately from the clone. Scorers append `bench/*` check results. Judges compare the two changes without their authors' names. `--judges opus:1,sonnet:2` selects the panel, and `none` skips it. Paid steps respect `--max-codex` and `--max-claude-calls`. <!-- code: bin/bench.ts#runArm bin/bench.ts#score bin/bench.ts#judge -->

Bench stores the case, arm, repeat and optional point, graph, labels and attempt in its own `<data>/<run id>/bench.json`. A slot groups the same case, arm, repeat, point, graph and comparison labels. Restart the driver to finish missing stages. It skips finished slots and reports version differences. Use `--label key=value` to run another comparison after a version change. One driver holds the set lock at a time. <!-- code: bench/runs.ts#BenchRun bench/runs.ts#makeEngineHost bench/runs.ts#isBenchRunDone bench/start-runs.ts#formatStaleSlots -->

In the clone, `makeEngineHost(configs, true)` accepts submissions for named stores. It validates labels and either starts a workflow on an issue or imports a change, then writes the bench input beside each run. Studio uses a read-only Bench host to get runs, labels and latest checks from the configured stores. <!-- code: bench/runs.ts#makeEngineHost bench/runs.ts#Submission bench/runs.ts#makeSetHost bin/bench.ts#submitBenchRun -->

`sh bin/overnight.sh <queue>` retries a queue of commands and records completed lines. <!-- code: bin/overnight.sh -->

## Cost against quality

```sh
AGENTGRAPH_CONFIG=examples/plugins/agentgraph.config.ts agi studio
```

Studio serves Bench at `/<instance>/plugins/bench` when the graph loads and its config has a `bench` entry. The example uses `bench: { sets: [] }` to show only the instance's runs. To include another set, list its absolute folder path in `sets`. The page reads and watches the instance store and each set's `data/` folder. <!-- code: examples/plugins/agentgraph.config.ts studio/plugins.ts#readBenchPages bench/runs.ts#makeSetHost bench/runs.ts#readBenchData -->

Each point averages repeats within a case, then averages cases. Filters and grouping use labels. Case sets and cases scored only by judges stay separate. Weights control hidden tests, blind votes, suite and typecheck results, and penalties for severe findings and maintainer help. No change scores zero. Infrastructure failures have a separate count and an option to score them as zero. Arm cost excludes scoring. The staircase connects the best quality at each increasing cost. <!-- code: bench/score.ts#quality bench/score.ts#summarise studio/src/bench/BenchPage.tsx#BenchPage -->

Choose a numeric field or label for the horizontal axis if every scored row has a finite value. `node bench/graph-size.ts <set>` adds graph word, check and script line counts or reports why it skipped a graph. Open a run from its row. The Exclude control adds an `exclude` label with a reason. For an external store, Studio copies an `agi label` command. The Excluded list lets you include those runs in Bench again. <!-- code: bench/score.ts#findBenchNumericFields bench/score.ts#isBenchMatch bench/graph-size.ts#writeGraphSizeLabels studio/src/bench/Forest.tsx#BenchExcludeButton -->

## Tune

`node bin/tune.ts propose <tune-dir> --from <graph-dir> --why <text>` submits a candidate graph to a Tune experiment. Tune tests graph changes through Bench in the clone. <!-- code: bin/tune.ts#propose -->

Tune keeps each variant in its own `<data>/<run id>/variant.json`. Proposal and decision checks remain on the run. <!-- code: tune/runs.ts#Variant tune/runs.ts#writeVariantRun tune/runs.ts#readTuneSteps -->
