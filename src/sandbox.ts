import { Context, Effect, Layer, Record, Stream, type Scope } from 'effect';
import type { Rpc } from 'effect/rpc';
import type { RequestHost } from './define.ts';
import type { Graph } from './folder.ts';
import { type RunCommandCall, readCommandLines, makeRequestError } from './command.ts';
import * as git from './plugins/git/requests.ts';
import { startHeartbeat } from './owner.ts';
import { CloseWorkspace, OpenWorkspace, type PluginRequest } from './requests.ts';
import { type Checkout } from './types.ts';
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
  GitCalls & {
    tools?: (
      dir: string
    ) => Effect.Effect<{ subnet: string } & Pick<NonNullable<SandboxCommand['tools']>, 'host'>, SandboxError>;
    replay?: (dir: string) => Effect.Effect<Replay | undefined, SandboxError>;
    checkout: (
      at: Omit<Rpc.Payload<typeof OpenWorkspace>, 'owner'>,
      graph?: Pick<Graph, 'image' | 'network' | 'toolchain' | 'setup'> &
        Partial<Pick<Graph, 'repo' | 'workflows'>> & { readonly?: boolean }
    ) => Effect.Effect<Checkout, SandboxError, Scope.Scope>;
    exec: (command: SandboxCommand) => Effect.Effect<CommandExit, SandboxError, Scope.Scope>;
    lines: (
      command: SandboxCommand
    ) => Stream.Stream<string | Pick<CommandExit, 'code' | 'used'>, SandboxError, Scope.Scope>;
  }
>()('agentgraph/Sandbox') {}

type Endpoint = { url: string; secret: string };

export type Replay = {
  brief: (endpoint: Endpoint) => Effect.Effect<string, SandboxError>;
  take: (
    reply: string,
    endpoint: Endpoint
  ) => Effect.Effect<{ refused: readonly string[]; reply: string }, SandboxError>;
};

export type RunnerCheckout = Pick<Sandbox['Service'], 'lines' | 'tools'> & { replay?: Replay } & Omit<
    Checkout,
    keyof typeof Checkout.Type
  >;

export class Runner extends Context.Service<
  Runner,
  {
    open: (
      work: typeof Checkout.Type,
      graph?: Parameters<Sandbox['Service']['checkout']>[1]
    ) => Effect.Effect<RunnerCheckout, SandboxError, Scope.Scope>;
    whyRefused?: (graph: Graph) => string | undefined;
  }
>()('agentgraph/Runner') {}

export const makeSandbox = (o: {
  openRequests: (signal?: AbortSignal) => Pick<RequestHost, 'call'>;
  run: RunCommandCall;
}): Layer.Layer<Sandbox, never, Runner> =>
  Layer.effect(
    Sandbox,
    Effect.gen(function* () {
      const runner = yield* Runner;
      const send = <R extends PluginRequest>(request: R, input: Rpc.Payload<R>) =>
        Effect.tryPromise({
          try: signal => o.openRequests(signal).call(request, input) as Promise<Rpc.Success<R>>,
          catch: makeRequestError(request._tag),
        });
      const opened = new Map<string, Pick<RunnerCheckout, 'tools' | 'replay'>>();

      const checkout: Sandbox['Service']['checkout'] = (at, graph) =>
        Effect.gen(function* () {
          const work = yield* Effect.acquireRelease(
            send(OpenWorkspace, { ...at, owner: startHeartbeat() }),
            work => Effect.orDie(send(CloseWorkspace, { work: work.dir })),
            { interruptible: true }
          );
          const { lines: _, tools, replay, ...found } = yield* runner.open(work, graph);
          yield* Effect.addFinalizer(() => Effect.sync(() => opened.delete(work.dir)));
          opened.set(work.dir, { ...(tools && { tools }), ...(replay && { replay }) });
          return Object.assign(work, found);
        });

      const find = (dir: string) =>
        Effect.suspend(() => Effect.fromNullishOr(opened.get(dir))).pipe(
          Effect.mapError(() => makeInfraError(`${dir} is not a checkout of this sandbox`))
        );

      const lines = (c: SandboxCommand) => Stream.unwrap(Effect.as(find(c.dir), readCommandLines(o.run, c)));

      return {
        ...(Record.map(git, request => (input: never) => send(request, input)) as GitCalls),
        checkout,
        lines,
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
        exec: c =>
          Effect.scoped(
            Stream.runFold(
              lines(c),
              (): CommandExit => ({ code: 0, output: '' }),
              (exit, piece) =>
                typeof piece === 'string'
                  ? { ...exit, output: (exit.output + piece + '\n').slice(-(64 << 10)) }
                  : { ...exit, ...piece }
            )
          ),
      };
    })
  );
