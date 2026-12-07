# Workflow field retirement

This inventory was checked against runtime `fe20d7a6`. “Keep” means a reader is present. “Candidate” means no engine reader was found, but a plugin or saved user workflow may own the field. “No-reader-unproven” means the exact field shape or its external use is not known well enough to remove. A field marked “deprecate” still has a reader; removal needs a later migration.

## Inventory

| Field and location | Status | Reader or search result | Replacement and error behavior |
| --- | --- | --- | --- |
| `branch` and `base` in workflow frontmatter | Keep | `WorkflowFrontmatter` accepts them; checkout and place-owner plugins use workflow branch policy. [workflow.ts](../src/workflow.ts#L72), [checkout.ts](../src/plugins/checkout.ts#L18), [place/owner.ts](../src/plugins/place/owner.ts#L10) | No replacement. Keep the fields and their current validation. |
| `needs` in `steps.<name>` | Keep | `StepFile` reads it; `compileWorkflow` stores it as step report reads. [workflow.ts](../src/workflow.ts#L40), [workflow.ts](../src/workflow.ts#L136), [workflow.ts](../src/workflow.ts#L171) | No replacement. Removing it would hide earlier reports and change parallel-step grouping. |
| `feedback` in saved run state | Keep; not a workflow input | `RunRecord` persists it; transitions create and consume it across retries and replies. [record.ts](../src/record.ts#L96), [workflow.ts](../src/workflow.ts#L197), [workflow.ts](../src/workflow.ts#L328) | No config replacement. Treat it as engine state, not an old workflow field. |
| `milestone` in an issue proposal | Keep | The proposal schema accepts it and the GitHub plugin resolves and writes the milestone. [proposal.ts](../src/plugins/proposal.ts#L34), [github.ts](../src/plugins/github.ts#L1341) | No replacement. An unknown milestone is refused with a reason. |
| `session` in agent frontmatter | Keep | `Agent` accepts `fresh` or `same`; graph loading checks parallel use and transitions preserve a same session. [schemas.ts](../src/schemas.ts#L11), [folder.ts](../src/folder.ts#L378), [workflow.ts](../src/workflow.ts#L266) | No replacement. Invalid values fail schema decoding. |
| `returns` in check frontmatter | Keep | `Check` accepts its result shape; check execution decodes and uses it. [schemas.ts](../src/schemas.ts#L26), [run/check.ts](../src/run/check.ts#L160), [run/check.ts](../src/run/check.ts#L231) | No replacement. Invalid shapes fail graph loading or result decoding. |
| `reads` in agent or check frontmatter | Keep | `Agent` and `Check` accept `traces`; check execution uses it to choose trace input. [schemas.ts](../src/schemas.ts#L11), [schemas.ts](../src/schemas.ts#L30), [run/check.ts](../src/run/check.ts#L235) | No replacement. Invalid values fail schema decoding. This is separate from step `needs`. |
| `agent` in workflow frontmatter | Candidate | No engine field exists in `WorkflowFrontmatter`; a workflow with one agent gets the implicit single-agent step. Workflow keys can also be claimed by plugins. [workflow.ts](../src/workflow.ts#L72), [workflow.ts](../src/workflow.ts#L99), [keys.ts](../src/keys.ts#L53) | Prefer `steps.<name>.agent`. Without a plugin claim, unknown keys fail with the workflow path. Check plugin claims and existing workflow files before removal. |
| `reads` or `returns` in `steps.<name>` | No-reader-unproven | Neither is in `StepFile`; `needs` is the engine field that supplies earlier step reports. A plugin may claim step keys. [workflow.ts](../src/workflow.ts#L40), [workflow.ts](../src/workflow.ts#L171), [keys.ts](../src/keys.ts#L53) | For prior reports use `needs`; for a check result schema use `checks.<name>.returns`. Otherwise no replacement is established. Unclaimed keys fail with their workflow path. |
| `auth` in `settings.yaml` | No-reader-unproven | `GraphSettings` has no root `auth` field. Plugin settings are claimed under `plugins`; harness provider `auth` is a separate active setting. [schemas.ts](../src/schemas.ts#L143), [plugin.ts](../src/plugin.ts#L234), [harnesses.ts](../src/harnesses.ts#L32) | Put plugin settings under `plugins.<name>` or use the provider setting if that is the intended credential. A root key without a plugin claim fails loading. Identify the old shape and check plugin claims before removal. |

No row is marked **deprecate** yet: the reviewed runtime does not establish a removal that should retain a temporary compatibility reader. Do not treat “no engine reader” as proof that no user workflow or plugin depends on a key.

## Acceptance before removal

1. Name the exact file path, key and owner. Search the runtime, tests, examples, docs and plugin key claims at the commit under review.
2. Record a replacement, or state that the field has none. Confirm the replacement preserves the intended behavior.
3. Confirm unclaimed input fails with the file path and field name. Unknown input must not be silently ignored or defaulted.
4. Update repository workflows and examples. Add a narrow load test for both the replacement and the old key's error.
5. Promote a row to **remove** only after these checks. This page proposes no runtime removal.
