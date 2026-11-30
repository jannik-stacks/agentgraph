---
'@jannik-stacks/agi': patch
---

GitHub is the default tracker. The tracker is the one tracker plugin in the plugin list, or the one whose env is set; `--tracker`, `AGENTGRAPH_TRACKER` and the `tracker` field in `instance.yaml` are gone. `AGENTGRAPH_TRACKER_DIR` points the folder tracker at another folder, and picks it when GitHub is listed too. An `instance.yaml` that still has `tracker` fails to load with the instance name and the field; delete the field by hand. Plugin verbs come from the config the instance uses.
The folder tracker moved to `examples/plugins/trackers/` and is still exported from `@jannik-stacks/agi/trackers`. List it with `examples/plugins/trackers/agentgraph.config.ts`.
Plugins can add CLI verbs with `cli`. The folder tracker adds `open`, `say`, `review`, `merge`, `export` and `close`; `agi start "<text>"` is now `agi open "<text>"`, and `agi start` takes `--issue` and `--workflow`.
