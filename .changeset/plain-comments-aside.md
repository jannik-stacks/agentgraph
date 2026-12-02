---
'@jannik-stacks/agi': patch
---

Plain comments, review bodies and line comments from trusted people on a run's issue or pull request now always reach one aside per batch, also after merge or close and after the run ended. The aside may reply, file a linked follow-up issue, send an open pull request back to work, or stay silent.

A follow-up comments only on an open follow-up with its title, label and source issue, never on another issue or pull request. Retros file graph issues only. A failed batch is retried as the same batch, reread by id, and stops after two failures until a new comment arrives. Each reply names the comment it answers and is posted where that comment was said. An aside that cannot run, for example at the usd-per-run limit, posts one short reply with the reason instead of buying a session. A step that keeps failing on the engine posts its pause notice once.
