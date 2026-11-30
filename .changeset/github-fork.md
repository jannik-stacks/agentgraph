---
'@jannik-stacks/agi': patch
---

The GitHub tracker can work from a fork: set `AGENTGRAPH_FORK` beside `AGENTGRAPH_REPO` to read issues upstream with your user token, push `agentgraph/` branches to the fork and open pull requests upstream. Other writes upstream are not sent and say so. A tracker's `tracker.read` answer may name a `push` remote that checkouts fetch `agentgraph/` branches from. A permission GitHub hides (403) now leaves a person untrusted instead of failing the read.
