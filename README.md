# agentgraph

agentgraph runs agent workflows on repository issues. Markdown graphs define agents, checks and steps; runners execute commands. Start with the [starter example](examples/starter).

## Quickstart

See [installation requirements](docs/local.md) and [Models](docs/local.md#models) for setup and login.

Inside your repository, install and copy the starter:

```sh
npm install -g @jannik-stacks/agi
cp -R "$(npm root -g)/@jannik-stacks/agi/examples/starter" .agentgraph
agi check --dir .agentgraph
AGENTGRAPH_APP_ENV=~/.config/agentgraph/<slug>/app.env AGENTGRAPH_REPO=<owner>/<repo> agi loop
```

Open an issue on GitHub and add the `agent:ready` label. The starter implements, tests and reviews the change, opens a pull request, then waits for you to merge it. [GitHub tracker](docs/github.md) creates the App and its `app.env`.

Before starting, read and edit the copied graph for your repository. See [First run](docs/local.md#first-run).

### From source

See [Local](docs/local.md) for source installation and `agi studio` requirements.

## Docs

Start with the [engine overview](docs/index.md) for the run state machine, what a plugin can supply (a tracker, a runner, tools, hooks and more) and where each runs.

## Examples

[Starter](examples/starter), [sandbox](examples/sandbox), [agentgraph](examples/agentgraph), [Bench graph](examples/bench) and [dashboard](examples/dashboard).

[Tune](docs/bench.md#tune) tests candidate graphs through Bench.

## Development

`npm run check` runs everything CI runs. See [Development tools](docs/patterns.md) and [STYLE.md](STYLE.md).

## License

MIT, see [LICENSE](LICENSE).
