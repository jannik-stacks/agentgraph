import { Context, Data, Redacted, type Effect, type Stream, type Scope } from 'effect';
import type { Graph } from './folder.ts';
import { type Checkout, type SandboxCommand, type CommandExit } from './types.ts';

export class SandboxError extends Data.TaggedError('SandboxError')<{
  reason: 'timeout' | 'infra' | 'host';
  detail: string;
}> {
  override get message() {
    return this.detail || this.reason;
  }
}

export const sandboxImage = 'agentgraph-sandbox:local';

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

export const makeSandboxEnv = (c: SandboxCommand, home: string, more: Record<string, string> = {}) => ({
  TMPDIR: sandboxPaths.tmp,
  HOME: home,
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'safe.directory',
  GIT_CONFIG_VALUE_0: '*',
  ...more,
  ...c.env,
  ...(c.graph && { AGENTGRAPH_DIR: sandboxPaths.graph }),
});

export const readSecretValues = (secrets: SandboxCommand['secrets']) =>
  Object.fromEntries(Object.entries(secrets ?? {}).map(([key, value]) => [key, Redacted.value(value)]));

export class Sandbox extends Context.Service<
  Sandbox,
  {
    tools?: (
      dir: string
    ) => Effect.Effect<{ subnet: string } & Pick<NonNullable<SandboxCommand['tools']>, 'host'>, SandboxError>;
    readBranches: () => Effect.Effect<string[], SandboxError>;
    readHead: (ref: string) => Effect.Effect<string, SandboxError>;
    removeBranch: (branch: string, base: string | undefined, head?: string) => Effect.Effect<void, SandboxError>;
    checkout: (
      ref: string | undefined,
      branch?: string,
      keep?: string,
      graph?: Pick<Graph, 'image' | 'network' | 'toolchain' | 'setup'> &
        Partial<Pick<Graph, 'repo' | 'workflows'>> & { readonly?: boolean }
    ) => Effect.Effect<Checkout, SandboxError, Scope.Scope>;
    exec: (command: SandboxCommand) => Effect.Effect<CommandExit, SandboxError, Scope.Scope>;
    lines: (
      command: SandboxCommand
    ) => Stream.Stream<string | Pick<CommandExit, 'code' | 'used'>, SandboxError, Scope.Scope>;
  }
>()('agentgraph/Sandbox') {}

export type RunnerCheckout = Pick<Sandbox['Service'], 'lines' | 'tools'> &
  Pick<Checkout, 'ready' | 'env' | 'written' | 'image'>;

export class Runner extends Context.Service<
  Runner,
  {
    open: (
      work: Omit<Checkout, keyof RunnerCheckout>,
      graph?: Parameters<Sandbox['Service']['checkout']>[3]
    ) => Effect.Effect<RunnerCheckout, SandboxError, Scope.Scope>;
    whyRefused?: (graph: Graph) => string | undefined;
  }
>()('agentgraph/Runner') {}
