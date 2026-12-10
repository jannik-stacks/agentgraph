import { Effect, Data } from 'effect';
import type { Graph } from '../folder.ts';
import { Store } from '../store.ts';
import { pickUsed } from '../trace.ts';
import { formatSqueezed } from '../context.ts';
import { Sandbox } from '../sandbox.ts';
import { runShell } from './execute.ts';
import { type Run } from '../record.ts';
import { type Checkout, type Workspace } from '../types.ts';
import { makeInfraError, type SandboxCommand } from '../exec.ts';

export const runSetup = (
  graph: Graph,
  work: Workspace & Partial<Pick<Checkout, 'base'>>,
  run: Pick<Run, 'id' | 'step'>
) =>
  Effect.gen(function* () {
    if (work.env)
      yield* Effect.flatMap(Store, s =>
        s.trace(run.id, { at: new Date().toISOString(), step: run.step, env: work.env! })
      );

    if (!graph.setup || work.ready) return;
    const started = Date.now();
    const out = yield* runShell(
      graph.setup,
      graph,
      work.dir,
      work.base !== undefined ? { AGENTGRAPH_BASE: work.base } : {},
      'proxy'
    );
    const setup = { ms: Date.now() - started, exit: out.code, ...pickUsed(out) };
    yield* Effect.flatMap(Store, s => s.trace(run.id, { at: new Date().toISOString(), step: run.step, setup }));
    if (out.code !== 0) return yield* makeInfraError(`setup exited ${out.code}: ${formatSqueezed(out.output)}`);
  });

export const readCheckoutDiff = (work: Checkout, names?: boolean, from = work.base, to?: string) =>
  Effect.flatMap(Sandbox, s => s.readDiff({ work, from, to, names }));

export const defaultEachMax = 20;

export class EachFailed extends Data.TaggedError('EachFailed')<{ detail: string }> {}

const lines = (text: string) => text.split('\n').filter(line => line.trim());

const splitHunks = (diff: string) =>
  diff
    .split(/^(?=diff --git )/m)
    .filter(Boolean)
    .flatMap(file => {
      const [head = '', ...hunks] = file.split(/^(?=@@ )/m);
      return hunks.map(hunk => `${head}${hunk}`.trimEnd());
    });

export const findFanOutItems = (
  each: string,
  graph: Graph,
  work: (Workspace | Checkout) & Pick<SandboxCommand, 'readonly'>,
  env: Record<string, string> = 'base' in work ? { AGENTGRAPH_BASE: work.base } : {}
) => {
  if (each === 'hunks' || each === 'merged' || each === 'files') {
    if (!('git' in work)) return Effect.fail(new EachFailed({ detail: `${each} requires a Git checkout` }));
    const from = env.AGENTGRAPH_FROM;
    if (each === 'hunks') return Effect.map(readCheckoutDiff(work), splitHunks);
    if (each === 'files') return Effect.map(readCheckoutDiff(work, true), lines);
    return from ? Effect.map(readCheckoutDiff(work, false, from, work.base), splitHunks) : Effect.succeed([]);
  }
  return Effect.flatMap(
    runShell(each, graph, work.dir, env, 'none', undefined, work.readonly ? { readonly: true } : {}),
    out =>
      out.code === 0 ? Effect.succeed(lines(out.output)) : Effect.fail(new EachFailed({ detail: out.output.trim() }))
  );
};
