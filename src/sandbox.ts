import { Context, Effect, Layer, Stream, type Scope } from 'effect';
import type { Graph } from './folder.ts';
import { type RunCommandCall, readCommandLines } from './command.ts';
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
    saveWorkspace: (at: { run: string; workspace: Workspace; tree?: string }) => Effect.Effect<void, SandboxError>;
    readSnapshot: (work: Workspace, at?: string) => Effect.Effect<string, SandboxError>;
    restoreWorkspace: (work: Workspace, to: string) => Effect.Effect<void, SandboxError>;
    mergeWorkspace: (
      work: Workspace,
      onto: string,
      head?: string,
      from?: string
    ) => Effect.Effect<{ to: string; files: string[] }, SandboxError>;
    readFork: (work: Workspace, a: string, b: string) => Effect.Effect<string, SandboxError>;
    readDiff: (work: Workspace, from: string, to?: string, names?: boolean) => Effect.Effect<string, SandboxError>;
    readLog: (work: Workspace, from: string, to: string) => Effect.Effect<string, SandboxError>;
    readChangeId: (work: Workspace, from: string, to?: string) => Effect.Effect<string, SandboxError>;
    readSavedWork: (work: Workspace) => Effect.Effect<{ from: string; head: string } | undefined, SandboxError>;
    checkout: (
      ref: string | { run: string } | undefined,
      branch?: string,
      run?: string,
      graph?: Pick<Graph, 'image' | 'network' | 'toolchain' | 'setup'> &
        Partial<Pick<Graph, 'repo' | 'workflows'>> & { readonly?: boolean }
    ) => Effect.Effect<Checkout, SandboxError, Scope.Scope>;
    exec: (command: SandboxCommand) => Effect.Effect<CommandExit, SandboxError, Scope.Scope>;
    lines: (
      command: SandboxCommand
    ) => Stream.Stream<string | Pick<CommandExit, 'code' | 'used'>, SandboxError, Scope.Scope>;
  }
>()('agentgraph/Sandbox') {}

export type Workspace = Omit<Checkout, 'ready' | 'env' | 'written' | 'image'>;

export type RunnerCheckout = Pick<Sandbox['Service'], 'lines' | 'tools'> & Omit<Checkout, keyof Workspace>;

export type Workspaces = {
  prepareWorkspace: (
    ref: Parameters<Sandbox['Service']['checkout']>[0],
    branch?: string,
    run?: string
  ) => Effect.Effect<Workspace, SandboxError, Scope.Scope>;
} & Omit<Sandbox['Service'], 'tools' | 'checkout' | 'exec' | 'lines'>;

export class Runner extends Context.Service<
  Runner,
  {
    open: (
      work: Workspace,
      graph?: Parameters<Sandbox['Service']['checkout']>[3]
    ) => Effect.Effect<RunnerCheckout, SandboxError, Scope.Scope>;
    whyRefused?: (graph: Graph) => string | undefined;
  }
>()('agentgraph/Runner') {}

const outputLimit = 64 << 10;

export const makeSandbox = (o: {
  workspaces: Effect.Effect<Workspaces>;
  run: RunCommandCall;
}): Layer.Layer<Sandbox, never, Runner> =>
  Layer.effect(
    Sandbox,
    Effect.gen(function* () {
      const runner = yield* Runner;
      const { prepareWorkspace, ...workspaces } = yield* o.workspaces;
      const opened = new Map<string, Pick<RunnerCheckout, 'tools'>>();

      const checkout: Sandbox['Service']['checkout'] = (ref, branch, run, graph) =>
        Effect.gen(function* () {
          const work = yield* prepareWorkspace(ref, branch, run);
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
