# Local installation

```sh
npm install -g @jannik-stacks/agi
```

Use Node 24 or later. Run the local Docker runner as a non-root user with access to Docker. Set `git config user.name` for the local tracker identity. You can also run `npx @jannik-stacks/agi <verb>`. To install from a clone, run `npm ci && npm run build && npm link`. <!-- code: package.json src/instance.ts#ensureInstance src/plugins/runners/docker.ts#ensureDockerHost -->

## Models

Pass `--provider <name> --save` on the first start to save a model provider for the instance. Claude and ChatGPT subscriptions support interactive login. For the local LiteLLM stack, export the values in `infra/local/.keys.env.local` and select `--provider litellm`. [Providers](sandbox.md#providers) lists the credentials and supported harnesses. <!-- code: bin/run.ts#pickProvider harnesses/providers.ts#makeProviders -->

## First run

```sh
cp -R "$(npm root -g)/@jannik-stacks/agi/examples/starter" .agentgraph
agi check --dir .agentgraph
agi start "Handle an empty string in padStart"
agi show
agi review 1 changes "also cover length zero"
agi merge 1
git merge agentgraph/1
```

Run these commands in the target repository. Review the copied graph before starting. The starter implements the issue, runs the repository's npm test script if present, asks for review, and waits for a human to merge. With a clone, copy `examples/starter`. With `npx`, a missing graph error prints the installed starter path. [Graph selection](reference.md#graph-selection). <!-- code: examples/starter/workflows/issue.md examples/starter/checks/tests.md src/instance.ts#ensureGraph -->

`start` creates an instance under `~/.agentgraph` and files a labelled issue in the folder tracker. The example assumes the first issue has number 1. Keep the instance outside temporary folders. <!-- code: src/main.ts#writeTriggeringIssue src/main.ts#findTemporaryPaths -->

## Local runs

`start`, `say` and `review changes` drive the issue until the run ends or waits. When a loop holds the checkout, the commands post the change for the loop. Ctrl-C interrupts a drive. The next sync resumes it. Use `show` for errors and trace paths. <!-- code: bin/run.ts#runOnInstance bin/run.ts#runIssueInForeground src/owner.ts#readLoopHolder -->

The folder tracker exports the pull request branch into your repository and leaves the working tree and index alone. It skips automatic export if you moved, deleted or checked out the branch. Use `export --as` to choose another branch. Use `--read-only` to save an instance that writes no repository refs and `export --patch` to retrieve a change. <!-- code: src/plugins/folder.ts#writePullToRepo src/instance.ts#ensureInstance -->

`merge` advances the instance base and closes the issue associated with the branch. Merge the exported branch into your own checkout separately. The initial base follows the checkout branch, then the remote default for a detached HEAD, then `main`. Use `--base` for one command. When the two bases diverge, the CLI prints the commit to merge. <!-- code: src/plugins/folder.ts#mergePull src/instance.ts#ensureBase bin/run.ts -->

## Named instances and settings

`--instance <name>` selects a record under the data root. The default name is the checkout basename. To create a named instance, supply `--repo` as well. Each name identifies one checkout. Flags override settings in the instance env file, then the instance record, shell and provider defaults in that order. [Instance fields](runs.md#instanceyaml). <!-- code: src/instance.ts#readPickedInstance src/instance.ts#ensureInstance src/main.ts#readInstanceEnv -->

## Loop controls

```sh
agi loop --detach --instance a --instance b
agi loop stop --instance a --instance b
agi loop restart --instance a --instance b
```

One loop can serve several instances. Each checkout has one lock under `AGENTGRAPH_STATE`. Each instance has its own slots. `--parallel` limits sandbox commands across instances. Outside a checkout, `loop` selects records with `loop: true`. Worktrees use separate instances. <!-- code: bin/run.ts#loop src/owner.ts#createLoopLock src/run/pool.ts#makeDrivePool -->

Multi-instance loops and Studio ignore shell App ID and key settings, tracker selection, repository, trust, graph and provider. Use each instance's env file or record. A failed instance reports its error. The loop continues serving the others and exits with status 1 when it ends. <!-- code: src/main.ts#removeShellSettings bin/run.ts#loop studio/served.ts -->

`--detach` prints the PID and log path under the data root's `logs/`. Name every instance a process serves when stopping it. Stop sends SIGINT and waits for lock release. `--force` sends SIGTERM. Restart starts a detached loop. With no names, both select the current checkout. Outside a checkout, stop selects all loops and restart selects records with `loop: true`. <!-- code: bin/run.ts#stopLoops bin/run.ts#detach -->

## The studio

```sh
agi studio
npm --prefix studio run dev -- --instance a --instance b
```

Use a clone for Studio. The first command installs its dependencies and opens the selected instance. The second uses the clone's Studio launcher after its dependencies are installed. With no selection, that launcher lists all instances under the data root. Give it `--dir <graph> --data <store>` for a standalone graph. Studio reserves the instance names `plugins` and `runs`. <!-- code: bin/run.ts#openStudio studio/dev.ts -->

Studio listens at `127.0.0.1:5182`. Set `AGI_HOST` and `AGI_PORT` to change it. `AGI_ALLOWED_HOSTS` accepts a comma-separated list of hostnames. The launcher restarts when engine source changes. [Studio auth](plugins.md#auth). <!-- code: studio/vite.config.ts#server studio/watch.ts#restart -->

`/runs` lists runs across instances. Filter by `?instance=<name>` or by runs waiting for people. Open a row for its trace and checks. Instance URLs start with `/<name>/`. Studio reloads the graph and page list when watched graph files change. [Studio pages](plugins.md#studio-pages). <!-- code: studio/src/runs/RunsPage.tsx#RunsPage studio/plugins.ts#makeStudioPagesPlugin studio/served.ts#readInstanceServed -->
