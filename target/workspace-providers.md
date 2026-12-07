# Workspace providers

D40 refinement, proposed, not implemented. Evidence compares runtime commit `fe20d7a6` with the target declarations at `21417534`. The default workflow runtime runs the harness, checks and commands. A command may request stricter isolation; the runner must enforce every requested constraint or refuse with a reason. A stricter runtime is not necessarily on the same host, and no copy is implied by choosing one.

## Provider evidence

The table describes documented provider capabilities, not verified agentgraph adapters. An empty or unproved capability must not be treated as support.

| Provider | Execution and constraints | Files, movement and lifecycle |
| --- | --- | --- |
| Docker | `exec` accepts environment and working directory in a running container; resource limits apply to containers, so a stricter command may need another container. [Exec](https://docs.docker.com/reference/cli/docker/container/exec/), [resources](https://docs.docker.com/engine/containers/resource_constraints/) | Bind mounts can be read-only; recursive read-only submounts depend on host support. Bind sources live on the daemon host. Volumes persist separately; `cp` transfers files or tar streams. A stopped or restarted container does not restart an exec process. [Mounts](https://docs.docker.com/engine/storage/bind-mounts/), [volumes](https://docs.docker.com/engine/storage/volumes/), [copy](https://docs.docker.com/reference/cli/docker/container/cp/), [exec](https://docs.docker.com/reference/cli/docker/container/exec/) |
| Daytona | Command execution takes cwd, environment and timeout. Sandbox network policies depend on organization tier; resource and network settings are sandbox capabilities, not evidence of per-process isolation. [Process](https://www.daytona.io/docs/en/typescript-sdk/process/), [network](https://www.daytona.io/docs/en/network-limits/), [architecture](https://www.daytona.io/docs/en/architecture/) | Persistent volumes mount at creation; sandboxes persist by default, except ephemeral classes such as GPU. Cold and hot snapshot availability depends on sandbox class; recovery may restore a prior backup, and automatic lifecycle settings can interrupt work or remove a sandbox. [Volumes](https://www.daytona.io/docs/volumes/), [persistence](https://www.daytona.io/docs/en/persistence/), [recovery](https://www.daytona.io/docs/en/troubleshooting/) |
| exe.dev | SSH runs commands and supports ordinary shell environment setup. VM CPU, memory and disk sizes are configurable; no provider-level per-command network or resource enforcement is established here. [SSH and files](https://exe.dev/docs/customization), [VM size](https://exe.dev/docs/new-vm-size) | Persistent VM disks survive reboot; SSH, scp and rsync move files. VM copying is documented, but no shared persistent mount, consistent snapshot, or command-output replay guarantee is established here. Reconnect through SSH while the VM remains available. [Persistence](https://blog.exe.dev/persistent), [documentation](https://exe.dev/docs/all) |
| Modal | Sandboxes execute commands and set CPU and memory requests or limits. Network blocking and outbound policies are sandbox-level, with different lifetime rules. Per-command equivalents need proof or refusal. [Sandboxes](https://modal.com/docs/guide/sandboxes), [resources](https://modal.com/docs/guide/resources), [network](https://modal.com/docs/guide/sandbox-networking) | Sandboxes support filesystem access, Volumes and bucket mounts. Volume visibility requires attention to commit and reload; mounted files are not proof of immediate cross-sandbox visibility. Filesystem snapshots and lookup by sandbox ID support forms of restoration or reconnect, with documented limitations and expiry. [Files](https://modal.com/docs/guide/sandbox-files), [snapshots](https://modal.com/docs/guide/sandbox-snapshots), [persistent sandboxes](https://modal.com/docs/guide/sandbox-persistence) |
| boat | Unresolved provider name, spoken as “boat”. Await clarification; no API or capabilities assumed. | No persistence, transfer, isolation or lifecycle claims. |

## Existing boundaries and missing guarantees

At `fe20d7a6`, `SandboxRunner.open(work, graph)` returns a scoped `RunnerCheckout` with `lines`, optional tools and replay; `SandboxCommand` carries argv, environment, secrets, network, timeout, read-only and optional limits. Scope finalization closes it. Docker starts command containers with mounts and resource settings. The remote box already syncs Git trees before and after commands, tracks unfinished work and refuses CPU or memory limits it cannot enforce. That implementation is Git-specific and is not a generic cross-provider receipt or recovery contract.

At the documentation baseline, [target requests](requests.ts) propose `runner.open`, `runner.exec` (`command.run`), `runner.replay`, `runner.read`, `runner.write` and `runner.close`; [requirements](types.ts) contain image, limits, network and session needs. These are declarations, not runtime proof.

| Existing operation | What it covers | What is missing for this refinement |
| --- | --- | --- |
| `open` | Opens a default location with requirements and returns `dir` and `relay`. | Stable workspace identity separate from runtime identity; saved opener and reconnect/restore binding; selecting a second runtime and binding it to the same workspace. A path is local to its runtime. |
| `exec` and `replay` | Command environment, credentials, network, timeout, limits and numbered output are sketched. | Route to the selected runtime, express stricter per-command read-only or image constraints where required, prove enforcement or refuse, and wait for a completed handoff before execution. Replay and an exit receipt do not prove file transfer. |
| `read` and `write` | Individual file access; callers can build a small explicit transfer. | Complete tree semantics, dirty files and metadata, deletion, consistency, byte receipt and recovery are not specified. A sequence of file writes is not an atomic workspace checkpoint. |
| `close` | Requests cleanup of an opened location. | Route cleanup to its original opener after restart; retain the authoritative dirty workspace and transfer receipts until acknowledged. Closing a runtime must not silently discard the only copy. |

The `limits` fields in the current target command sketch are both required when `limits` is present, and read-only is on `open`, not `exec`. Their exact refinement is open. Do not silently drop unsupported image, network, read-only, memory, CPU or time requirements. A read-only workspace mount only prevents writes through that mount: it does not make other mounts, scratch space, network or the entire runtime read-only. Verify nested mounts and provider visibility semantics separately.

## Smallest proposed additions

These are illustrative types and operations, not existing exports or a universal provider API. Keep provider creation, auth, credentials, native mounts and snapshot formats inside the owning runner or workspace plugin. Do not persist credentials in workspace checkpoints. The engine records opaque identities and progress, not provider-specific configuration. The workspace preparation owner remains responsible for Git or plain-file semantics.

```ts
type WorkspaceBinding = {
  workspaceId: string;
  openerId: string;
  runtimeId: string;
  dir: string;
};

type WorkspaceCheckpoint = {
  workspaceId: string;
  version: string;
  receipt: string;
};

type WorkspaceHandoff = {
  source: WorkspaceBinding;
  destination: WorkspaceBinding;
  checkpoint: WorkspaceCheckpoint;
  access: 'read' | 'write';
};
```

A stable `workspaceId` identifies the logical files across runtimes; `runtimeId` identifies one concrete execution location and `openerId` routes reconnect and close. A checkpoint version identifies the complete selected file state, including dirty changes, and its opaque receipt lets the owner verify and recover it. Neither a Git branch nor a runtime path is a sufficient version. The exact versioning, tree encoding and conflict policy belong to the preparation/transfer owner; define inclusion of untracked files, deletions, permissions and symlinks before claiming a complete transfer.

Only add an explicit handoff operation when a second runtime is actually requested. It must either bind a proven shared mount or export/import a checkpoint through the owners' existing file/command facilities or a provider-specific bulk path. Its successful result is a destination receipt for the same version, persisted before execution; it fails visibly on partial transfer, mismatch or unavailable recovery. The source remains authoritative until that receipt is durable. One writable runtime holds the workspace at a time; stop or quiesce its writers, checkpoint, transfer, verify and release/acquire ownership before starting a new writer. Read-only consumers require a stable version and provider visibility confirmation. Reject conflicting dirty destinations rather than overwrite them. On crash, use saved intent and receipts to resume or refuse; never infer completion from an opened directory. Exact durable operation and lease mechanics remain to be designed with D9/D10.

## Two workflows

1. **Same host, shared mount.** Open the default Docker runtime and prepare the workspace. A check needs less network and a read-only workspace. Quiesce writes and record a version; start a second container on the same daemon host with the same host directory mounted read-only and its own enforceable constraints. Confirm the mount refers to the intended version before running the check. The default runtime remains the only writer; release the read-only consumer before writes resume if it needs a consistent view. No file copy is needed. A bind mount cannot be assumed usable by a remote daemon.
2. **Cross-provider sync.** The default runtime on Daytona has dirty edits; a command must run on Modal with stricter constraints. Stop writers, checkpoint the complete selected workspace and persist its version and receipt. Explicitly transfer to a Modal runtime, verify the destination receipt, then run. If it writes, checkpoint and transfer its resulting state back, verify receipt and hand writer ownership back before the default harness resumes. A failed or interrupted transfer blocks execution or handback and preserves the source and progress for recovery. A native snapshot is an optimization only when both sides can actually consume it; provider snapshots are not assumed portable.

Prove these journeys with plain files and dirty changes, concurrent-writer refusal, interrupted transfer and restart, byte/version mismatch, read-only escape boundaries, unsupported constraints, reconnect and original-opener cleanup. D14's receiver-owned complete-byte receipt and temporary-buffer cleanup still apply; a workspace checkpoint is not a substitute for delivery confirmation. Provider documentation alone does not establish adapter behavior or cross-provider parity.
