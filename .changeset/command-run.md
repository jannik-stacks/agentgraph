---
'@jannik-stacks/agi': patch
---

Commands run through the `command.run` request, and Studio auth through `login.check`. `command.run` streams line frames and one exit frame, and an aborted signal stops the command. Runner plugins handle it with `makeRunnerPlugin`. Auth plugins handle `login.check` and no longer set an `auth` field. `AGENTGRAPH_RUNNER` and `AGENTGRAPH_AUTH` pick the one handler when several plugins offer a request. Stream requests work in process and across the plugin service.
