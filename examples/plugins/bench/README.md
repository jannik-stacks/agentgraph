# Bench page

This example plugin supplies the [Bench studio page](../../../docs/bench.md#cost-against-quality).
The runner and scorer live separately in the engine clone at `bin/bench.ts` and `bench/`. Run this plugin from the clone; its imports require that layout.

The [examples config](../agentgraph.config.ts) lists it. Run the studio with that config:
`AGENTGRAPH_CONFIG=examples/plugins/agentgraph.config.ts agi studio`.
The page is `/<instance>/plugins/bench` and reads that instance.

To add bench sets, pass them in the config:

```ts
bench({ sets: ['/abs/path/to/set'] })
```

Each set's `data` store joins the instance's runs. Paths must be absolute.
