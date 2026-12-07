# Contract closure

These declarations describe the target, not shipped runtime behavior. The committed `setup(handle)` syntax remains a temporary baseline; [D56](decisions.md#d56) is open. [D8](decisions.md#d8) remains open too: admission must finish before every chargeable session, preserve all blockers and the current step, and reject at equality. No live interrupt mechanism is selected here. The workflow extensibility choice in [D53](decisions.md#d53) is still open.

## Run identity

`Subject` is the pair `{ plugin, id }`. `run.start` accepts an optional subject, `run.list` filters by that complete pair, and `RunView` preserves it. A folder item `7` and a GitHub item `7` are different subjects. Omitting the filter lists all runs in the instance; omitting the subject starts a run whose result remains in engine history. The caller must be authorized for the subject before any effect.

An optional `parent` on `run.start` names an existing waiting run in the same instance and with the same subject. A child of a subjectless parent is subjectless too. Acceptance validates these conditions under the parent lock. The engine saves the association and delivers the child's saved outcome through that association; integration policy decides whether to request a child. [D45](decisions.md#d45) and [D54](decisions.md#d54) remain the authority for these invariants.

## Saved definitions

Each private run record stores a `DefinitionSnapshot`: its content hash, entry file path and exact file contents. This is part of the run's authoritative record, with no second registry required. `RunView` exposes only its hash and entry path. It includes the workflow and all referenced instructions and workflow-owned scripts required to interpret and execute that workflow. Paths are relative to the definition root. Installed plugin binaries, credentials, command interpreters and files supplied as task input remain outside this snapshot.

Recovery uses the saved files even when their source files have changed or disappeared. A missing or hash-mismatched snapshot is a visible refusal requiring migration or operator action; it never falls back to the current definition. Referenced files outside the definition root must be copied into the definition before accepting a new run.

`run.restart` without `definition` keeps the saved snapshot. An explicit `definition` is the content hash of a definition loaded by the current process. The engine must resolve, validate and save its exact contents before accepting the restart; an unknown hash is refused. This proposed hash spelling supplies the deliberate version choice in [D18](decisions.md#d18), not automatic adoption during recovery.
