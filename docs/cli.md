# CLI

```sh
agi --version
agi start --help
agi check --dir examples/starter
```

Unknown commands or misplaced flags exit with code 2. Outside a repository, `show` lists instances and `check --dir` validates a graph. Inside a repository, the check uses the instance's provider settings. <!-- code: bin/cli.ts#readArgs bin/run.ts#checkGraph -->

## Verbs

| Command | Action |
| --- | --- |
| `start "<text>"` | File an issue. Use the first line as its title. Drive it until it waits or ends. |
| `start --workflow <name> --issue <n> ["<text>"]` | Start that workflow on an existing issue. |
| `answer <n> "<text>"` | Answer the live run or start a run if none is live. |
| `stop <n> ["<why>"]`, `cancel <n>` | Stop the run, or interrupt its session and wait for an answer. |
| `restart <n> [<step>]`, `resume <run id>` | Start another run of the same workflow, or queue a run parked by an engine error. A loop drives queued runs. |
| `say <n> "<text>"` | Post a comment and drive the issue. |
| `review <n> approve`, `review <n> changes "<why>"` | Approve the pull request, or request changes with pending line comments and drive the issue. |
| `merge <n>`, `close <n>` | Fast-forward the instance base and close the issue, or close the issue and its open pull request without merging. |
| `export <n>` | Export the branch again. |
| `show [n]`, `show graph` | Show the issues that need attention, one timeline and diff, or the selected graph and files. |
| `studio` | Open [Studio](local.md#the-studio) for the instance. |
| `loop`, `loop stop`, `loop restart` | Drive instances, stop their loops, or restart a loop in the background. |
| `check`, `check <name>... --runs` | Validate the graph or repeat checks on ended runs. |
| `prune-logs` | Count check logs that no run references. |
| `label <run id> [k=v\|k-]...` | Set or remove labels and print them. |
| `import <commit>\|<patch> [<issue file>]` | Record a change as an ended run and print its ID. |

The folder tracker supports local issue creation, comments, reviews, merges, closes and exports. With the GitHub tracker, use GitHub for those writes. The CLI can still start a workflow on an existing issue with `--issue`. <!-- code: bin/cli.ts#readArgs bin/run.ts#runOnInstance src/run/instruction.ts#runInstruction src/plugins/folder.ts#findPull -->

## Flags

| Commands | Flags |
| --- | --- |
| Instance selection | `--instance <name>`, `--data <root>`, `--repo <checkout>`, `--base <branch>`, `--dir <graph>`, `--tracker <plugin-or-folder>`, `--runner <name>`, `--config <file>`. |
| Instance settings | `--read-only` saves the restriction on repository writes. `--logs all\|failed\|off` sets check log retention. |
| Models | `--provider <name>`, `--save`, `--harness <name>`, `--model <name>`. Explicit harness and model choices override agent settings. |
| `start`, `say` | Repeat `--label <label>` to add issue labels. Use `say --line <path>:<line>` for a pull request line comment. |
| `start` | `--workflow <name>` selects a workflow. `--issue <n>` selects an existing issue and accepts `--step <name>`. Repeat `--run-label <key>=<value>` on a foreground start that files an issue. |
| `export` | `--as <agentgraph/branch>` exports to another branch. `--patch <file>` writes to a new file. |
| `loop` | `--once` runs one sync. `--detach` runs in the background. Repeat `--instance` to serve several instances. `--parallel <n>` limits concurrent sandbox commands in a continuous loop. |
| `loop stop`, `loop restart` | `--force` sends SIGTERM. |
| `resume`, `check --runs` | `resume --parked` queues all runs parked by engine errors. Filter end checks with `--issue` or `--workflow`. |
| `prune-logs`, `import` | `--apply` deletes the reported logs. For imports, `--from <commit>` sets the base and `--meta <file>` reads JSON into `meta.engine.origin.input`. |

<!-- code: bin/cli.ts#readArgs bin/run.ts#runOnInstance src/instance.ts#writeImportedRun -->

## Provider selection

Set `--provider`, the instance env file, `instance.yaml` or the shell, in that order. Without a selection the CLI checks each provider's readiness and login detection. It saves a single match. For several matches it prompts in a terminal or asks for an explicit choice. `--save` retains an explicit selection. <!-- code: bin/run.ts#pickProvider bin/run.ts#connect -->

## Environment

| Settings | Purpose |
| --- | --- |
| `AGENTGRAPH_DATA`, `AGENTGRAPH_TRACKER`, `AGENTGRAPH_TRACKER_DIR`, `AGENTGRAPH_REPO`, `AGENTGRAPH_TRUST`, `AGENTGRAPH_DIR` | [Instance settings](local.md#named-instances-and-settings). |
| `AGENTGRAPH_FORK` | [Working from a fork](github.md#working-from-a-fork). |
| `AGENTGRAPH_CONFIG` | File that exports harnesses, providers and the [plugin list](plugins.md). `--config` overrides it. |
| `AGENTGRAPH_EVERY`, `AGENTGRAPH_STUDIO_URL` | Minutes between sweeps and the [base URL for run links](runs.md#run-links). |
| `AGENTGRAPH_RUNNER`, `AGENTGRAPH_SANDBOX_URL`, `AGENTGRAPH_IMAGE` | Runner, remote box URL and [command image](sandbox.md#runners). |
| `AGENTGRAPH_COMPRESS_DAYS`, `AGENTGRAPH_CHECK_LOGS` | [Store compression](runs.md#the-data-folder) and [check log retention](runs.md#check-logs). |

See [App credentials](github.md#the-key), [model settings](sandbox.md#settings), [disk](sandbox.md#disk), [script variables](checks.md#script-variables) and [Studio auth](plugins.md#auth). <!-- code: src/services.ts#readSettings src/main.ts#readInstanceEnv src/harnesses.ts#harnessChoice -->
