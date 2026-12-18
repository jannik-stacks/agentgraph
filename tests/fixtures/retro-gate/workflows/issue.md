---
on: { issues: { label: agent:ready } }
branch: agentgraph/{issue}
steps:
  implement: { agent: implementor }
  gate: { run: 'true' }
  merge: { wait: human, back: implement }
---
One issue becomes one pull request.
