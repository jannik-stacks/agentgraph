---
'@jannik-stacks/agi': patch
---

Plugins now come from one `plugins` list in `agentgraph.config.ts`. Built-ins are factories such as `github()` and `limits()`; list order sets hook order, and leaving one out turns it off. The engine no longer loads plugins from a graph's `plugins/` folder, `--plugins`, `AGENTGRAPH_PLUGINS`, `instance.yaml` or a `config.ts` in the data dir.
