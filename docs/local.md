# Local installation

```sh
npm install -g @jannik-stacks/agi
```

Use Node 24 or later. Run the local Docker runner as a non-root user with access to Docker. Set `git config user.name` for the instance owner. You can also run `npx @jannik-stacks/agi <verb>`. To install from a clone, run `npm ci && npm run build && npm link`. <!-- code: package.json src/instance.ts#ensureInstance src/plugins/runners/docker.ts#ensureDockerHost -->

## Models

Pass `--provider <name> --save` on the first start to save a model provider for the instance. Claude and ChatGPT subscriptions support interactive login. For the local LiteLLM stack, export the values in `infra/local/.keys.env.local` and select `--provider litellm`. [Providers](sandbox.md#providers) lists the credentials and supported harnesses. <!-- code: bin/run.ts#pickProvider harnesses/providers.ts#makeProviders -->

## First run

```sh
cp -R "$(npm root -g)/@jannik-stacks/agi/examples/starter" .agentgraph
agi check --dir .agentgraph
export AGENTGRAPH_APP_ENV=~/.config/agentgraph/<slug>/app.env AGENTGRAPH_REPO=<owner>/<repo>
agi loop
agi show
```

Run these commands in the target repository after [GitHub App setup](github.md). Review the copied graph before starting. Open an issue on GitHub and add the `agent:ready` label. The starter implements the issue, runs the repository's npm test script if present, opens a pull request, asks for review, and waits for a human to merge. With a clone, copy `examples/starter`. With `npx`, a missing graph error prints the installed starter path. [Graph selection](reference.md#graph-selection). <!-- code: examples/starter/workflows/issue.md examples/starter/checks/tests.md src/instance.ts#ensureGraph -->

The first command in a repository creates an instance under `~/.agentgraph`. Keep the instance outside temporary folders. The tracker is the one tracker plugin in the [plugin list](plugins.md#trackers). The [folder tracker](plugins.md#the-folder-tracker) keeps issues on disk instead of GitHub. <!-- code: src/instance.ts#ensureInstance src/main.ts#findTemporaryPaths src/services.ts#makeTrackerSetup -->

## Local runs

`answer` drives the issue until the run ends or waits. `start --issue <n> --workflow <name>` and `resume` only queue the run, and say that `agi loop` runs it. When a loop holds the checkout, the commands post the change for the loop. Ctrl-C interrupts a drive. The next sync resumes it. Use `show` for errors and trace paths. <!-- code: bin/run.ts#runOnInstance bin/run.ts#runIssueInForeground src/owner.ts#readLoopHolder -->

The initial base follows the checkout branch, then the remote default for a detached HEAD, then `main`. Use `--base` for one command. When the two bases diverge, the CLI prints the commit to merge. <!-- code: src/instance.ts#ensureBase bin/run.ts -->

## Plain workflows

A workflow folder can run without a source or Git repository. Select a configuration with no source plugin:

```ts
import { local } from '@jannik-stacks/agi/runners';

export default { harnesses: [], plugins: [local()] };
```

This uses the Docker runner. Plain execution supports script steps, file checks using scripts or judges and command-based slicers, agent steps and human waits. The configuration above needs no harness for scripts; add the selected harness for agent steps. Give each command the
same `--dir`, `--config` and `--data`; the data path is this workflow's run store.

```sh
agi start --workflow plain --dir ./workflow --config ./plain.config.ts --data ./.agi
agi show <run> --dir ./workflow --config ./plain.config.ts --data ./.agi
agi answer <run> 'Keep reviewing' --dir ./workflow --config ./plain.config.ts --data ./.agi
agi move <run> pass --dir ./workflow --config ./plain.config.ts --data ./.agi
agi check <check> --runs --workflow plain --dir ./workflow --config ./plain.config.ts --data ./.agi
agi loop --once --dir ./workflow --config ./plain.config.ts --data ./.agi
```

`show` reads retained output and input without starting discovery hooks. `answer` records input and preserves a human
wait. `move` exposes the existing engine move command: a person explicitly chooses `pass` or `back`, because input alone
does not resolve the gate. `check --runs` checks ended runs against their saved workflow, with file checks running read-only. Each run keeps its saved workflow after files change; a fresh start loads the current files.
Foreground loops and `--once` are supported. Detached loops and loop stop/restart controls remain separate work. Restart, archive and unarchive use the same
commands as other runs. A restart creates a fresh child workspace using the parent's saved workflow; its files remain
with the parent. Script and agent steps can call ordinary custom tools, including served plugins. Workflow `ask` waits for input to resume the same step; configured `back` runs only after checks pass and respects its round limit. Input does not pass a human wait or bypass monitoring gates. Source drafts and source-bound workflow `start` and `tell` remain unsupported.
<!-- code: bin/run.ts#runPlainFolder bin/run.ts#instructed bin/cli.ts bin/instance.ts#readInstanceVerbs src/run/served.ts#findServedInstance -->

## Named instances and settings

`--instance <name>` selects a record under the data root. The default name is the checkout basename. To create a named instance, supply `--repo` as well. Each name identifies one checkout. Flags override settings in the instance env file, then the instance record, shell and provider defaults in that order. [Instance fields](runs.md#instanceyaml). <!-- code: src/instance.ts#readPickedInstance src/instance.ts#ensureInstance src/main.ts#readInstanceEnv -->

## Loop controls

```sh
agi loop --detach --instance a --instance b
agi loop stop --instance a --instance b
agi loop restart --instance a --instance b
```

One loop can serve several instances. Each checkout has one lock under `AGENTGRAPH_STATE`. Each instance has its own slots. `--parallel` limits sandbox commands across instances. Outside a checkout, `loop` selects records with `loop: true`. Worktrees use separate instances. <!-- code: bin/run.ts#loop src/owner.ts#createLoopLock src/run/pool.ts#makeDrivePool -->

Multi-instance loops and Studio ignore the shell's tracker folder, repository, trust, graph and provider. Use each instance's env file or record. The GitHub plugin reads its App settings from its own process environment, so all instances in one process share one App. A failed instance reports its error. The loop continues serving the others and exits with status 1 when it ends. <!-- code: src/main.ts#removeShellSettings bin/run.ts#loop studio/served.ts -->

`--detach` prints the PID and log path under the data root's `logs/`. Name every instance a process serves when stopping it. Stop sends SIGINT and waits for lock release. `--force` sends SIGTERM. Restart starts a detached loop. With no names, both select the current checkout. Outside a checkout, stop selects all loops and restart selects records with `loop: true`. <!-- code: bin/run.ts#stopLoops bin/run.ts#detach -->

## The studio

```sh
agi studio
npm --prefix studio run dev -- --instance a --instance b
```

Use a clone for Studio. The first command installs its dependencies and opens the selected instance. The second uses the clone's Studio launcher after its dependencies are installed. With no selection, that launcher lists all instances under the data root. Give it `--dir <graph> --data <store>` for a standalone graph. Studio reserves the instance names `plugins` and `runs`. <!-- code: bin/run.ts#openStudio studio/dev.ts -->

Studio listens at `127.0.0.1:5182`. Use `agi studio --port 5197` to change the port, or `--host <address>` to change the host. `AGI_HOST` and `AGI_PORT` provide environment overrides; flags take precedence. `AGI_ALLOWED_HOSTS` accepts a comma-separated list of hostnames. The launcher restarts when engine source changes. [Studio auth](plugins.md#auth). <!-- code: studio/dev.ts studio/vite.config.ts#server studio/watch.ts#restart -->

`/runs` lists runs across instances. Filter by `?instance=<name>` or by runs waiting for people. Open a row for its trace and checks. Instance URLs start with `/<name>/`. Studio reloads the graph and page list when watched graph files change. [Studio pages](plugins.md#studio-pages). <!-- code: studio/src/runs/RunsPage.tsx#RunsPage studio/plugins.ts#makeStudioPagesPlugin studio/served.ts#readInstanceServed -->
