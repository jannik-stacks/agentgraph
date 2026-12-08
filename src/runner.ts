import type { Effect, Scope, Stream } from 'effect';
import type { GraphKeys } from './keys.ts';
import type { Agent, Check, GraphSettings, SkillFile } from './schemas.ts';
import type { Doc, Workflow } from './workflow.ts';
import type { Workspace } from './types.ts';
import type { SandboxCommand, CommandExit, SandboxError } from './exec.ts';

export type SandboxGraph = Omit<typeof GraphSettings.Type, 'plugins'> & {
  dir: string;
  repo: string;
  keys: GraphKeys;
  sha: string;
  trust?: string[];
  agents: Record<string, Doc<Agent> & { readonly?: true; package?: string }>;
  skills: Record<string, Doc<typeof SkillFile.Type>>;
  checks: Record<string, Doc<Check> & { version: string }>;
  workflows: Record<string, Workflow>;
};

export type Replay = {
  brief: (endpoint: { url: string; secret: string }) => Effect.Effect<string, SandboxError>;
  take: (
    reply: string,
    endpoint: Parameters<Replay['brief']>[0]
  ) => Effect.Effect<{ refused: readonly string[]; reply: string }, SandboxError>;
};

export type RunnerCheckout = Omit<Workspace, keyof typeof Workspace.Type> & {
  lines: (
    command: SandboxCommand
  ) => Stream.Stream<string | Pick<CommandExit, 'code' | 'used'>, SandboxError, Scope.Scope>;
  tools?: (
    dir: string
  ) => Effect.Effect<{ subnet: string } & Pick<NonNullable<SandboxCommand['tools']>, 'host'>, SandboxError>;
  replay?: Replay;
};

export type SandboxRunner = {
  open: (
    work: typeof Workspace.Type,
    graph?: Pick<SandboxGraph, 'image' | 'network' | 'toolchain' | 'setup'> &
      Partial<Pick<SandboxGraph, 'repo' | 'workflows'>> & { readonly?: boolean }
  ) => Effect.Effect<RunnerCheckout, SandboxError, Scope.Scope>;
  whyRefused?: (graph: SandboxGraph) => string | undefined;
};
