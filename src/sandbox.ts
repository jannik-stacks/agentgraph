import { Context, Effect, Layer, Stream, type Scope } from 'effect';
import type { Rpc } from 'effect/rpc';
import type { Graph } from './folder.ts';
import { type RunCommandCall, readCommandLines, makeRequestError } from './command.ts';
import type { CloseWorkspace, OpenWorkspace } from './requests.ts';
import { type Checkout, type SandboxCommand, type CommandExit, type SandboxError, makeInfraError } from './types.ts';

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

export class Sandbox extends Context.Service<
  Sandbox,
  {
    tools?: (
      dir: string
    ) => Effect.Effect<{ subnet: string } & Pick<NonNullable<SandboxCommand['tools']>, 'host'>, SandboxError>;
    readBranches: () => Effect.Effect<string[], SandboxError>;
    readHead: (ref: string) => Effect.Effect<string, SandboxError>;
    removeBranch: (branch: string, base: string | undefined, head?: string) => Effect.Effect<void, SandboxError>;
    writeGraph: (dir: string) => Effect.Effect<string, SandboxError>;
    saveWorkspace: (at: { run: string; workspace: Checkout; tree?: string }) => Effect.Effect<void, SandboxError>;
    readSnapshot: (work: Checkout, at?: string) => Effect.Effect<string, SandboxError>;
    restoreWorkspace: (work: Checkout, to: string) => Effect.Effect<void, SandboxError>;
    moveWorkspace: (
      work: Checkout,
      onto: string,
      head?: string,
      since?: string
    ) => Effect.Effect<{ from: string; files: string[]; same: boolean }, SandboxError>;
    readDiff: (work: Checkout, from: string, to?: string, names?: boolean) => Effect.Effect<string, SandboxError>;
    readLog: (work: Checkout, from: string, to: string) => Effect.Effect<string, SandboxError>;
    readSavedWork: (work: Checkout) => Effect.Effect<{ from: string; head: string } | undefined, SandboxError>;
    checkout: (
      at: Rpc.Payload<typeof OpenWorkspace>,
      graph?: Pick<Graph, 'image' | 'network' | 'toolchain' | 'setup'> &
        Partial<Pick<Graph, 'repo' | 'workflows'>> & { readonly?: boolean }
    ) => Effect.Effect<Checkout, SandboxError, Scope.Scope>;
    exec: (command: SandboxCommand) => Effect.Effect<CommandExit, SandboxError, Scope.Scope>;
    lines: (
      command: SandboxCommand
    ) => Stream.Stream<string | Pick<CommandExit, 'code' | 'used'>, SandboxError, Scope.Scope>;
  }
>()('agentgraph/Sandbox') {}

export type RunnerCheckout = Pick<Sandbox['Service'], 'lines' | 'tools'> & Omit<Checkout, keyof typeof Checkout.Type>;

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

const outputLimit = 64 << 10;

export const makeSandbox = (o: {
  workspaces: Effect.Effect<
    Omit<Sandbox['Service'], 'tools' | 'checkout' | 'exec' | 'lines'> & {
      open: (at: Rpc.Payload<typeof OpenWorkspace>, signal: AbortSignal) => Promise<typeof Checkout.Type>;
      close: (at: Rpc.Payload<typeof CloseWorkspace>) => Promise<void>;
    }
  >;
  run: RunCommandCall;
}): Layer.Layer<Sandbox, never, Runner> =>
  Layer.effect(
    Sandbox,
    Effect.gen(function* () {
      const runner = yield* Runner;
      const { open, close, ...workspaces } = yield* o.workspaces;
      const opened = new Map<string, Pick<RunnerCheckout, 'tools'>>();

      const checkout: Sandbox['Service']['checkout'] = (at, graph) =>
        Effect.gen(function* () {
          let opening: Promise<typeof Checkout.Type> | undefined;
          const work = yield* Effect.acquireRelease(
            Effect.tryPromise({ try: signal => (opening = open(at, signal)), catch: makeRequestError('workspace.open') }),
            work => Effect.promise(() => close({ work: work.dir })),
            { interruptible: true }
          ).pipe(Effect.onInterrupt(() => Effect.sync(() => opening?.then(w => close({ work: w.dir }), () => {}))));
          const { lines: _, tools, ...found } = yield* runner.open(work, graph);
          yield* Effect.acquireRelease(
            Effect.sync(() => opened.set(work.dir, { ...(tools && { tools }) })),
            () => Effect.sync(() => opened.delete(work.dir))
          );
          return Object.assign(work, found);
        });

      const find = (dir: string) =>
        Effect.suspend(() => Effect.fromNullishOr(opened.get(dir))).pipe(
          Effect.mapError(() => makeInfraError(`${dir} is not a checkout of this sandbox`))
        );

      const lines = (c: SandboxCommand) => Stream.unwrap(Effect.as(find(c.dir), readCommandLines(o.run, c)));

      return {
        ...workspaces,
        checkout,
        lines,
        tools: dir =>
          Effect.flatMap(find(dir), box => box.tools?.(dir) ?? makeInfraError('this runner cannot serve host tools')),
        exec: c =>
          Effect.scoped(
            Stream.runFold(
              lines(c),
              (): CommandExit => ({ code: 0, output: '' }),
              (exit, piece) =>
                typeof piece === 'string'
                  ? { ...exit, output: (exit.output + piece + '\n').slice(-outputLimit) }
                  : { ...exit, ...piece }
            )
          ),
      };
    })
  );
