# Workspace and runtime boundaries

D40 refinement, proposed, not implemented. A workspace is the logical files for a run; a runtime is one container or sandbox that can access them. The default workflow runtime runs the harness, checks and commands. An optional command override may require stricter isolation or another runtime. Every requested image, network, read-only, memory, CPU and time constraint must be enforced or refused with a reason.

A runtime path is not a workspace identity. Moving between runtimes does not imply copying: a verified shared mount may suffice; otherwise an explicit, complete transfer is needed. Provider creation, credentials, mounts, snapshots and transfer mechanisms belong to their plugins, not a universal provider API. Credentials do not belong in checkpoints.

## Existing and missing seams

At runtime commit `fe20d7a6`, `SandboxRunner.open(work, graph)` returns a scoped checkout with `lines`, optional tools and replay. `SandboxCommand` carries environment, secrets, network, timeout, read-only and optional limits. Docker starts command containers with mounts and resource settings; the remote box syncs Git trees and refuses unsupported CPU or memory limits. That sync is Git-specific, not a generic handoff contract.

The [target declarations](requests.ts) at `21417534` sketch these requests; they are not proof of implementation:

| Request | Already sketched | Missing for a workspace that moves |
| --- | --- | --- |
| `runner.open` | Opens a location with requirements, returning `dir` and `relay`. | Durable workspace and runtime identities, original opener, reconnect/restore and binding another runtime. |
| `runner.exec` and `runner.replay` | Command environment, credentials, network, timeout, limits and numbered output. | Route to a selected runtime after handoff; specify and enforce stricter command constraints. The target places read-only on `open`, and requires both limit fields when `limits` is present. |
| `runner.read` and `runner.write` | Individual file access. | Complete tree semantics, dirty changes, deletions, metadata, destination receipt and recovery. Multiple writes alone are not an atomic checkpoint. |
| `runner.close` | Cleanup of an opened location. | Route cleanup through the original opener after restart; preserve the authoritative dirty copy and receipts until handoff is acknowledged. |

## Proposed handoff

These illustrative names are proposed additions, not existing requests or a new provider framework. The existing runner requests remain the execution and file boundary. The workspace preparation owner defines the selected file set and its version; the engine records opaque bindings and progress without interpreting Git or provider state.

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

const checkpoint = await checkpointWorkspace(source);
const destination = await openRuntime({ requirements: stricterRequirements });
const receipt = await handoffWorkspace({ source, destination, checkpoint, access: 'write' });
await saveHandoff({ source, destination, checkpoint, receipt });
await call(runner.exec, { ...command, dir: destination.dir });
```

`workspaceId` stays stable across locations; `runtimeId` names one execution location and `openerId` routes recovery and close. A checkpoint version identifies the complete selected state, including dirty changes; the owner verifies the opaque receipt. A Git branch or runtime path is insufficient. Define inclusion of untracked files, deletions, permissions and symlinks before calling a transfer complete. The example omits the existing command fields for readability; the actual request still needs them. The exact additions and durable operation boundary remain to be designed with D9 and D10.

Before handoff, quiesce writers and save intent. The handoff either verifies a shared mount and version visibility or transfers and verifies all selected bytes. Persist the destination's receipt for that version before execution. Keep the source authoritative until the receipt is durable; refuse partial transfers, mismatches and conflicting dirty destinations. Permit only one writer at a time: transfer write authority only after completion, and return it only after the resulting state has been checkpointed and received. Read-only consumers need a stable version and verified visibility. A read-only mount limits writes through that mount only, not scratch, other mounts or network; check nested mount behavior too.

After a crash, use saved intent, opener, version and receipts to reconnect, resume or visibly refuse. Never infer completion from an opened directory or command exit. D14's receiver-owned complete-byte receipt and temporary-buffer cleanup still apply. The mechanics of durable writer ownership, recovery and conflict resolution are unproved.

## Two workflows

1. **Same host mount.** The default runtime pauses workspace writes. A stricter read-only check mounts the same host directory, verifies the intended version and runs with its requested constraints. The default runtime remains the only writer and resumes after the consistent read completes. No copy is needed; a remote host cannot assume access to that mount.
2. **Cross-provider transfer.** The default runtime has dirty edits. Stop its writers, checkpoint the full selected state, explicitly transfer it to the stricter runtime and save a verified receipt before execution. For a writing command, checkpoint and transfer the result back, verify receipt and return writer authority before the harness resumes. Interruption blocks execution or handback and preserves the source and progress. Native snapshots are usable only when the destination can consume them.

Prove plain files and dirty changes, concurrent-writer refusal, interrupted transfer and restart, byte/version mismatch, read-only limits, unsupported constraints, reconnect and original-opener cleanup. These journeys and full migration remain pending.

## Provider evidence

Documentation illustrates why the generic contract needs explicit capability checks; it does not prove adapter parity.

| Provider | Relevant documented distinction |
| --- | --- |
| Docker | Container resource limits and daemon-host bind mounts differ from per-command exec; read-only submount behavior has limits. [Exec](https://docs.docker.com/reference/cli/docker/container/exec/), [resources](https://docs.docker.com/engine/containers/resource_constraints/), [mounts](https://docs.docker.com/engine/storage/bind-mounts/), [copy](https://docs.docker.com/reference/cli/docker/container/cp/) |
| Daytona | Commands accept environment and timeout; network policy varies by tier. Volumes, snapshots and recovery have sandbox-class and lifecycle limits. [Process](https://www.daytona.io/docs/en/typescript-sdk/process/), [network](https://www.daytona.io/docs/en/network-limits/), [persistence](https://www.daytona.io/docs/en/persistence/), [recovery](https://www.daytona.io/docs/en/troubleshooting/) |
| exe.dev | SSH and file transfer work with persistent VM disks; VM resource sizing is documented, while provider-level per-command enforcement and shared mounts are unproved here. [Customization](https://exe.dev/docs/customization), [size](https://exe.dev/docs/new-vm-size), [persistence](https://blog.exe.dev/persistent) |
| Modal | Sandboxes have resource and network settings; Volume visibility requires commit and reload, and snapshots and reconnect have lifecycle limits. [Resources](https://modal.com/docs/guide/resources), [network](https://modal.com/docs/guide/sandbox-networking), [files](https://modal.com/docs/guide/sandbox-files), [persistence](https://modal.com/docs/guide/sandbox-persistence) |
