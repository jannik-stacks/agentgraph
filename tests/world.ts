import { existsSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ConfigProvider, Effect, Layer } from 'effect';
import type { Rpc } from 'effect/rpc';
import { onTestFinished } from 'vitest';
import { comments } from '../examples/plugins/comments.ts';
import { folder, makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import type { RunLink } from '../src/event.ts';
import type { Event } from '../src/plugins/events.ts';
import type { Proposal } from '../src/plugins/proposal.ts';
import { Sandbox } from '../src/sandbox.ts';
import { Session } from '../src/session.ts';
import { fileStore, Store } from '../src/store.ts';
import type { Graph } from '../src/folder.ts';
import { begin } from '../src/workflow.ts';
import { hostSandbox } from './doubles/sandbox.ts';
import { replaySession } from './doubles/session.ts';
import { makeTestGraph, result, seeded, start } from './fixtures.ts';
import { findSubjects, type Subjects, TrackerError } from '../src/subjects.ts';
import { removeIdleMirrorBranches } from '../src/plugins/git.ts';
import type { removeIdleBranches } from '../src/plugins/git/requests.ts';
import { makePluginFiles, readPlugins } from '../src/plugin.ts';
import { findUnansweredCalls } from '../src/run/events.ts';
import { runInstruction } from '../src/run/instruction.ts';
import { syncIssue } from '../src/run/sync.ts';
import type { ServedInstance } from '../src/run/served.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { runSteps } from '../src/run/steps.ts';
import { appendIssueAt, issuePath, writeIssueAt, makeIssueSubject } from './kit.ts';
import { type CheckEntry, type Run, type Trace } from '../src/record.ts';
import { type SessionEvent, type SessionSpec } from '../src/schemas.ts';
import { type SandboxCommand } from '../src/exec.ts';

export const replyHint = 'To answer, run `agi answer 7` and your answer. To end the run, run `agi stop 7`.';
export const graph = makeTestGraph('kit', {
  types: { run: '! grep -q TODO hello.txt' },
  safety: { run: '! test -e secret.txt' },
  claims: { agent: 'claim-checker' },
});
export const w = graph.workflows.issue!;

export const removeAfter = (dir: string) => onTestFinished(() => rmSync(dir, { recursive: true, force: true }));

export const world = () => {
  const { root, data } = seeded(
    'run',
    {
      'README.md': 'demo\n',
      'package.json': JSON.stringify({ scripts: { test: '! grep -q TODO hello.txt' } }),
    },
    'tracker/origin.git'
  );
  removeAfter(root);
  const tracker = join(root, 'tracker');
  writeIssueAt(
    issuePath(tracker, 7),
    '---\ntitle: Add a greeting\nstate: open\nauthor: morgan\nlabels: []\n---\n\nAdd hello.txt.\n'
  );
  const human = (body: string, at: string) =>
    appendIssueAt(
      issuePath(tracker, 7, 'events.jsonl'),
      `${JSON.stringify({ id: at, issue: 7, kind: 'comment', actor: 'morgan', bot: false, trusted: true, at, comment: { id: at, author: 'morgan', body, at } })}\n`
    );
  human('/agent', '2026-10-16T00:00:00.000Z');
  return { root, origin: join(tracker, 'origin.git'), tracker, data, human };
};

export const push = { kind: 'push', branch: 'agentgraph/7', message: 'Add hello' } satisfies Proposal;
export const pull = {
  kind: 'pull_request',
  branch: 'agentgraph/7',
  base: 'main',
  title: 'Add hello',
  body: 'Closes #7',
} satisfies Proposal;
export const judged: SessionEvent[] = [
  start('j'),
  { type: 'usage', input: 4, output: 2, usd: 0.25 },
  result({ pass: true, why: 'no claims' }),
];

let failWrite: ((p: Proposal) => boolean) | undefined;
export const failing = <A, E, R>(effect: Effect.Effect<A, E, R>, fails: (p: Proposal) => boolean) =>
  Effect.acquireUseRelease(
    Effect.sync(() => void (failWrite = fails)),
    () => effect,
    () => Effect.sync(() => void (failWrite = undefined))
  );

export const services = (
  where: Pick<ReturnType<typeof world>, 'origin' | 'tracker' | 'data'> & { subjects?: Layer.Layer<Subjects> },
  turns: SessionEvent[][],
  opened: (spec: SessionSpec) => unknown = () => undefined,
  as?: string
) => {
  const specs: SessionSpec[] = [];
  const commands: SandboxCommand[] = [];
  const order: (SessionSpec | SandboxCommand)[] = [];
  const marks: [Proposal['kind'], RunLink | undefined][] = [];
  const recording = Layer.effect(
    Session,
    Effect.map(Session, s => ({
      open: (spec: SessionSpec) => (specs.push(spec), order.push(spec), opened(spec), s.open(spec)),
    }))
  ).pipe(Layer.provide(replaySession(turns)));
  const sandbox = Layer.effect(
    Sandbox,
    Effect.gen(function* () {
      const s = yield* Sandbox;
      return {
        ...s,
        exec: (c: SandboxCommand) => (commands.push(c), order.push(c), s.exec(c)),
        removeIdleBranches: payload => Effect.orDie(removeIdleIn(s, where.origin, payload)) as Effect.Effect<void>,
      };
    })
  ).pipe(Layer.provide(hostSandbox(where.origin, where.data)));
  const named =
    where.subjects ??
    makeFolderLayer(where.tracker, as, undefined, (payload, _, send) =>
      Effect.andThen(
        Effect.andThen(
          Effect.yieldNow,
          Effect.sync(() => marks.push([payload.proposal.kind, payload.link]))
        ),
        failWrite?.(payload.proposal) ? Effect.fail(new TrackerError({ message: 'down' })) : send
      )
    );
  const layer = Layer.mergeAll(named, fileStore(where.data), sandbox, recording);
  const started: Promise<unknown>[] = [];
  const ended = new AbortController();
  onTestFinished(async () => {
    const settled = Promise.allSettled(started);
    ended.abort();
    await settled;
  });
  const run = <A, E>(effect: Effect.Effect<A, E, Subjects | Store | Session | Sandbox>) => {
    const ran = Effect.runPromise(
      effect.pipe(
        Effect.provide(layer),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { ...process.env, AGENTGRAPH_DATA: where.data } })
        )
      ),
      { signal: ended.signal }
    );
    started.push(ran);
    return ran;
  };
  return { specs, commands, order, marks, run };
};

export const takeStarts = async (
  where: Pick<ReturnType<typeof world>, 'data' | 'tracker'>,
  run: ReturnType<typeof services>['run'],
  graph: Graph,
  drive: ServedInstance['drive'] = instruction => run(runInstruction(graph, instruction, true)),
  afterReady?: () => Promise<void>
) => {
  const { instancesChanged } = await readPlugins([folder(), comments()]);
  const name = basename(dirname(where.data));
  await makePluginFiles(where.data, 'folder').write(`${name}/cursor`, '2000-01-01T00:00:00.000Z');
  const watching = makeWatchHost();
  await watching.serve({
    name,
    repo: 'acme/app',
    every: Infinity,
    dir: where.tracker,
    data: where.data,
    graph,
    tracker: 'folder',
    instancesChanged: { folder: more => instancesChanged.folder!({ data: where.data, env: {}, ...more }) },
    drive,
  });
  try {
    await afterReady?.();
  } finally {
    await watching.stop();
  }
};

export const syncWithStarts = async (
  where: ReturnType<typeof world>,
  run: ReturnType<typeof services>['run'],
  graph: Graph,
  options: Parameters<typeof syncIssue>[1] = {}
) => {
  await takeStarts(where, run, graph);
  return run(syncIssue(graph, options));
};

const readLines = <A>(path: string) =>
  existsSync(path)
    ? readFileSync(path, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as A)
    : [];

export const readTrace = (data: string, id: string) => readLines<Trace>(join(data, id, 'trace.jsonl'));

export const readChecks = (data: string, id: string) => readLines<CheckEntry>(join(data, id, 'checks.jsonl'));

export const reactions = (data: string, id: string) =>
  readTrace(data, id).flatMap(t =>
    'applied' in t && t.applied.proposal.kind === 'react'
      ? [t.applied.ok]
      : 'plugin' in t && (t.data as { kind?: string }).kind === 'react'
        ? [true]
        : []
  );

export const readPendingKeys = (data: string, id: string) => {
  const held = join(data, 'plugins', 'folder', basename(dirname(data)), 'starts', 'taken.json');
  const waiting = existsSync(held) ? (JSON.parse(readFileSync(held, 'utf8')) as { waiting: Event[] }).waiting : [];
  return [
    ...waiting.flatMap(m => (m.kind === 'comment' ? [`${m.issue}:${m.comment!.id}`] : [])),
    ...findUnansweredCalls({ id }, readTrace(data, id)).flatMap(m => (m.verb === 'answer' ? [m.id] : [])),
  ];
};

export const bodies = (t: { events: Event[] }) => t.events.flatMap(m => (m.comment ? [m.comment.body] : []));

export const driveStored = (flow: typeof w, r: Run, h: Graph) =>
  Effect.andThen(
    Effect.flatMap(Store, s => s.put({ ...r, definition: h.definition! })),
    Effect.map(
      runSteps(flow, { ...r, definition: h.definition! }, { ...h, workflows: { ...h.workflows, [flow.name]: flow } }),
      result => result.run
    )
  );

export const settleLongAgo = (id: string) =>
  Effect.flatMap(Store, s => Effect.flatMap(s.get(id), r => s.put({ ...r!, ended: '2026-10-16T00:00:02.000Z' })));

const readTemplates = (graph: Graph) =>
  Object.fromEntries(Object.entries(graph.workflows).flatMap(([name, w]) => (w.branch ? [[name, w.branch]] : [])));

const removeIdleIn = (
  sandbox: Sandbox['Service'],
  mirror: string,
  { branches, fetched }: Pick<Rpc.Payload<typeof removeIdleBranches>, 'branches' | 'fetched'>
) =>
  Effect.flatMap(Store, store =>
    removeIdleMirrorBranches({
      mirror,
      branches,
      fetched,
      readBranches: sandbox.readBranches(),
      removeBranch: sandbox.removeBranch,
      listRuns: store.list(),
      findPulls: branch => findSubjects({ branch }),
    })
  );

export const removeIdle = (graph: Graph, mirror: string) =>
  Effect.flatMap(Sandbox, sandbox => removeIdleIn(sandbox, mirror, { branches: readTemplates(graph), fetched: [] }));

export const fresh = (): Run => ({
  ...begin(w, { id: 'run-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' }),
  definition: graph.definition!,
});

export const makeTestEvent = (m: Omit<Event, 'id' | 'bot'> & Partial<Pick<Event, 'id' | 'bot'>>): Event => ({
  id: m.comment?.id ?? `${m.kind}-${m.issue}-${m.at}-${m.label ?? ''}`,
  bot: m.actor.endsWith('[bot]'),
  ...m,
});

export const say = (where: ReturnType<typeof world>, m: Parameters<typeof makeTestEvent>[0]) =>
  appendIssueAt(issuePath(where.tracker, m.issue, 'events.jsonl'), `${JSON.stringify(makeTestEvent(m))}\n`);

export const comment = (issue: number, actor: string, trusted: boolean, body: string, at: string): Event =>
  makeTestEvent({
    issue,
    kind: 'comment',
    actor,
    trusted,
    at,
    comment: { id: at, author: actor, body, at },
  });
export const closing = (issue: number, at: string): Event =>
  makeTestEvent({ issue, kind: 'closed', actor: 'morgan', trusted: true, at });
export const check = (issue: number, name: string, conclusion: string, at: string): Event =>
  makeTestEvent({
    issue,
    kind: 'check',
    actor: 'ci',
    trusted: false,
    at,
    check: { name, conclusion },
  });

export const pullRequest = (where: ReturnType<typeof world>, base = 'b1') => {
  writeIssueAt(
    issuePath(where.tracker, 8),
    '---\ntitle: Add hello\nstate: open\nauthor: agentgraph[bot]\n---\n\nCloses #7\n'
  );
  writeIssueAt(
    issuePath(where.tracker, 8, 'pull.json'),
    JSON.stringify({ branch: 'agentgraph/7', base: 'main', head: 'x', baseSha: base })
  );
};
