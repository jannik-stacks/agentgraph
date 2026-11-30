---
'@jannik-stacks/agi': patch
---

Tracker reads go through the `subject.read`, `subjects.find`, `subjects.events` and `checkout.base` requests, which the tracker plugins handle. A custom tracker plugin handles them too, for example with `makeSubjectHandlers` or by passing on the shipped tracker's handlers. Tools and hooks search issues with `ctx.need('subjects.find', { query })` instead of `ctx.tracker.searchIssues`.
