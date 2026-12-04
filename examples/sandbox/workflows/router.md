---
on: { issue_comment: {} }
concurrency: queue
steps:
  router: { agent: router }
---
A maintainer calls `agi answer <issue> "<message>"`. The router reads the message and decides: start
triage on the issue, file a new issue for something else the message asks for, or just reply. When
the triage it started settles, the router hears how and tells the maintainer what comes next.
