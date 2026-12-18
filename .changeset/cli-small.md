---
'@jannik-stacks/agi': patch
---

`--config <file>` picks the config file, over `AGENTGRAPH_CONFIG`.
`agi answer` queues the answer on a work run parked by an engine error, so it waits there while another driver holds the run.
