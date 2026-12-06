---
title: Reference docs describe the current shape
status: accepted
check: review-docs
human: audit of the dogfood round 5 migration pull request
---
A reference page in `docs/` describes the fields as they are now. It never mentions
a removed or renamed field, not even to say what replaced it. An old field just fails as unknown,
and the graphs get updated in the same change.

Bad:

```md
`tools` replaces the old `returns` field and lists what an agent may call.
```

Good:

```md
`tools` lists what an agent may call.
```
