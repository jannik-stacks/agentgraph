import { Context, Effect, Layer, Record, Stream, Struct, type Scope } from 'effect';
import type { Rpc } from 'effect/rpc';
import type { RequestHost } from './define.ts';
import type { SandboxRunner, RunnerCheckout, Replay } from './runner.ts';
import { type RunCommandCall, readCommandLines, makeRequestError } from './command.ts';
import * as git from './plugins/git/requests.ts';
import { OpenCheckout, CloseCheckout } from './plugins/git/checkout/requests.ts';
import { startHeartbeat } from './owner.ts';
import { Store, StoreError } from './store.ts';
import type { Graph } from './folder.ts';
import { CloseWorkspace, OpenWorkspace, type PluginRequest, type RunCommand, type ReplayCommand } from './requests.ts';
import { runRunnerCall } from './plugins/runners/serve.ts';
import { type Checkout, type Workspace } from './types.ts';
import { type SandboxCommand, type CommandExit, type SandboxError, makeInfraError } from './exec.ts';

export const sandboxPaths = {
  work: '/work',
  home: '/home/agent',
  tmp: '/tmp',
  scratch: '/scratch',
  graph: '/graph',
  cache: '/cache',
  input: '/input',
  output: '/output',
};

type GitCalls = {
  [K in keyof typeof git]: (
    input: Rpc.Payload<(typeof git)[K]>
  ) => Effect.Effect<Rpc.Success<(typeof git)[K]>, SandboxError>;
};

export class Sandbox extends Context.Service<
  Sandbox,
  GitCalls &
    Pick<RunnerCheckout, 'tools'> & {
      lines: (command: SandboxCommand, work?: Workspace, session?: string) => ReturnType<RunnerCheckout['lines']>;
      readOutput?: (
        work: Workspace,
        session: string,
        after: number
      ) => Stream.Stream<Rpc.SuccessChunk<typeof ReplayCommand>, SandboxError, Scope.Scope>;
      replay?: (dir: string) => Effect.Effect<Replay | undefined, SandboxError>;
      open: (
        at: Omit<Rpc.Payload<typeof OpenWorkspace>, 'owner' | 'restore'>,
        graph?: Parameters<SandboxRunner['open']>[1] & Pick<Graph, 'registry'>
      ) => Effect.Effect<
        Rpc.Success<typeof OpenWorkspace> & Omit<Workspace, keyof typeof Workspace.Type>,
        SandboxError | StoreError,
        Scope.Scope | Store
      >;
      checkout: (
        at: Omit<Rpc.Payload<typeof OpenCheckout>, 'owner'>,
        graph?: Parameters<SandboxRunner['open']>[1]
      ) => Effect.Effect<Checkout, SandboxError, Scope.Scope>;
      exec: (command: SandboxCommand, work?: Workspace) => Effect.Effect<CommandExit, SandboxError, Scope.Scope>;
    }
>()('agentgraph/Sandbox') {}

export const makeSandbox = (o: {
  openRequests: (signal?: AbortSignal) => Pick<RequestHost, 'call'>;
  run: RunCommandCall;
  readOutput?: (payload: Rpc.Payload<typeof ReplayCommand>, signal: AbortSignal) => Promise<unknown>;
  runner: SandboxRunner;
}): Layer.Layer<Sandbox> => {
  const send = <R extends PluginRequest>(request: R, input: Rpc.Payload<R>) =>
    Effect.tryPromise({
      try: signal => o.openRequests(signal).call(request, input) as Promise<Rpc.Success<R>>,
      catch: makeRequestError(request._tag),
    });
  return Layer.sync(Sandbox, () => {
    const opened = new Map<string, RunnerCheckout>();
    const authority = Symbol('workspace');

    const open = <W extends typeof Workspace.Type>(
      acquired: Effect.Effect<W, SandboxError>,
      close: (work: W) => Effect.Effect<void, SandboxError>,
      graph?: Parameters<SandboxRunner['open']>[1]
    ) =>
      Effect.gen(function* () {
        const work = yield* Effect.acquireRelease(acquired, work => Effect.orDie(close(work)), { interruptible: true });
        const found = { ...(yield* o.runner.open(work, graph)) };
        const result = Object.assign({ ...work, [authority]: found }, Struct.omit(found, ['lines', 'tools', 'replay']));
        yield* Effect.addFinalizer(() => Effect.sync(() => opened.get(work.dir) === found && opened.delete(work.dir)));
        opened.set(work.dir, found);
        return result;
      });

    const find = (dir: string) =>
      Effect.suspend(() => Effect.fromNullishOr(opened.get(dir))).pipe(
        Effect.mapError(() => makeInfraError(`${dir} is not a checkout of this sandbox`))
      );

    const lines = (c: SandboxCommand, work?: Workspace, session?: string) =>
      Stream.unwrap(
        Effect.gen(function* () {
          if (!work) return yield* makeInfraError('the command has no live workspace receipt');
          const capability = (work as Effect.Success<ReturnType<typeof open>>)[authority];
          if (!capability || opened.get(work.dir) !== capability || c.dir !== work.dir)
            return yield* makeInfraError('the command has no live workspace receipt');
          return readCommandLines(
            (payload, signal) =>
              Promise.resolve(
                runRunnerCall(
                  capability,
                  signal,
                  () => o.run(payload, signal) as Promise<AsyncIterable<Rpc.SuccessChunk<typeof RunCommand>>>
                )
              ),
            c,
            session
          );
        })
      );

    return {
      ...(Record.map(git, request => (input: never) => send(request, input)) as GitCalls),
      open: (at, graph) => {
        const acquire = (restore?: string) =>
          open(
            send(OpenWorkspace, { ...at, ...(restore && { restore }), owner: startHeartbeat() }),
            work => send(CloseWorkspace, { work: work.dir, lease: work.lease }),
            graph
          );
        if (at.run === undefined) return acquire();
        if (!graph) return makeInfraError('a saved workspace requires its run graph');
        const id = at.run;
        return Effect.gen(function* () {
          const store = yield* Store;
          const run = yield* store.getRecord(id);
          const failed = (message: string) => new StoreError({ path: id, cause: new Error(message) });
          if (!run) return yield* failed('the run is missing');
          const owner = graph.registry.handlers.get(OpenWorkspace._tag)?.plugin;
          if (!owner || graph.registry.handlers.get(CloseWorkspace._tag)?.plugin !== owner)
            return yield* failed('one workspace opener must own both open and close');
          const expected = run.workspace?.owner ?? run.opener;
          if (expected !== undefined && expected !== owner)
            return yield* failed(`saved workspace owner ${expected} is not configured`);
          const work = yield* acquire(run.workspace?.dir);
          if (run.workspace && run.workspace.dir !== work.dir)
            return yield* failed('the opener returned another workspace');
          const { opener: _, ...ready } = run;
          yield* store.put({ ...ready, workspace: { owner, dir: work.dir } });
          return work;
        });
      },
      checkout: (at, graph) =>
        open(
          send(OpenCheckout, { ...at, owner: startHeartbeat() }),
          work => send(CloseCheckout, { work: work.dir }),
          graph
        ),
      lines,
      readOutput: (work, session, after) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const capability = (work as Effect.Success<ReturnType<typeof open>>)[authority];
            if (!capability || opened.get(work.dir) !== capability || !o.readOutput)
              return yield* makeInfraError('the runner cannot replay this workspace');
            const controller = new AbortController();
            yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()));
            return Stream.fromAsyncIterable(
              runRunnerCall(
                capability,
                controller.signal,
                () =>
                  o.readOutput!({ dir: work.dir, session, after }, controller.signal) as Promise<
                    AsyncIterable<Rpc.SuccessChunk<typeof ReplayCommand>>
                  >
              ),
              makeRequestError('command.replay')
            );
          })
        ),
      tools: dir =>
        Effect.flatMap(
          find(dir),
          box =>
            box.tools?.(dir) ??
            (box.replay
              ? Effect.succeed({ host: '127.0.0.1', subnet: '127.0.0.0/8' })
              : makeInfraError('this runner cannot serve host tools'))
        ),
      replay: dir => Effect.map(find(dir), box => box.replay),
      exec: (c, work) =>
        Effect.scoped(
          Stream.runFold(
            lines(c, work),
            (): CommandExit => ({ code: 0, output: '' }),
            (exit, piece) =>
              typeof piece === 'string'
                ? { ...exit, output: (exit.output + piece + '\n').slice(-(64 << 10)) }
                : { ...exit, ...piece }
          )
        ),
    };
  });
};
