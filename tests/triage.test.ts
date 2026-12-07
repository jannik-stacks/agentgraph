import { engine } from '../src/requests.ts';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigProvider, Deferred, Effect, Fiber, Layer, Stream } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { scanIssuesAndRunningRuns } from '../src/run/scan.ts';
import { syncIssue } from '../src/run/sync.ts';
import { isDeliveredTo } from '../src/run/events.ts';

import { readIssueNumber } from '../src/event.ts';
import { type Event } from '../src/plugins/events.ts';
import type { Proposal } from '../src/plugins/proposal.ts';
import { type Graph } from '../src/folder.ts';
import { Sandbox } from '../src/sandbox.ts';
import { makeInfraError } from '../src/exec.ts';
import type { Session } from '../src/session.ts';
import { fileStore, Store } from '../src/store.ts';
import { begin as beginWorkflow } from '../src/workflow.ts';
import { hostSandbox } from './doubles/sandbox.ts';
import { replaySession } from './doubles/session.ts';
import {
  findSubjects,
  makeOpenListing,
  readSubject,
  writeSubject,
  Subjects,
  type TrackerError,
} from '../src/subjects.ts';
import { harnesses, makeCliCall, reply, seeded, start, makeTell, loadShippedGraph, spySubjects } from './fixtures.ts';
import { makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import { appendIssueAt, findStatus, git, issuePath, writeIssueAt, makeIssueSubject } from './kit.ts';
import { type Run } from '../src/record.ts';
import { type SessionEvent } from '../src/schemas.ts';
import { graph as plain, makeTestEvent, readTrace, services, takeStarts } from './world.ts';
import { readOwner, startParts } from '../src/run/start.ts';
import { getSha } from '../src/hash.ts';
import { readCheckoutWait } from '../src/plugins/checkout.ts';
import { makeSubjectHandlers } from '../src/plugins/subjects.ts';
import type { RequestHost } from '../src/define.ts';

const graph = await Effect.runPromise(
  loadShippedGraph(join(import.meta.dirname, '..', 'examples', 'sandbox'), harnesses)
);
const begin: typeof beginWorkflow = (...args) => ({ ...beginWorkflow(...args), definition: graph.definition! });

const unbounded = { ...graph, checks: { ...graph.checks, sized: { ...graph.checks.sized!, run: 'true' } } };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const at = (s: number) => `2026-10-16T00:00:${String(s).padStart(2, '0')}.000Z`;

const world = (issues: [number, string, number?][] = [[1, 'morgan']]) => {
  const { root, data } = seeded('triage', { 'README.md': 'demo\n' }, 'tracker/origin.git');
  dirs.push(root);
  const tracker = join(root, 'tracker');
  for (const [n, author, parent] of issues)
    writeIssueAt(
      issuePath(tracker, n),
      `---\ntitle: Issue ${n}\nstate: open\nauthor: ${author}\nlabels: []\n${parent ? `parent: ${parent}\n` : ''}---\n\nMake the package do ${n} things.\n`
    );
  const label = (issue: number) =>
    appendIssueAt(
      issuePath(tracker, issue, 'events.jsonl'),
      `${JSON.stringify(makeTestEvent({ issue, kind: 'label', label: 'triage', actor: 'morgan', trusted: true, at: at(issue) }))}\n`
    );
  return { origin: join(tracker, 'origin.git'), tracker, data, label };
};

const turn = (...proposals: Parameters<typeof reply>): SessionEvent[] => [start('s'), reply(...proposals)];

const part = (title: string, size: string, more: object = {}) => ({
  kind: 'issue',
  relation: 'part',
  title,
  body: `Change ${title}.\n\n## Done when\n\n- the tests cover ${title}`,
  size,
  ...more,
});

const follow = (title: string) => ({
  kind: 'issue',
  relation: 'follow-up',
  title,
  body: `Change ${title}.\n\n## Done when\n\n- it is changed`,
});

const splitIntoPartsAndDocsFollowUp = () => [
  turn(
    { kind: 'label', add: ['size/XL'] },
    part('the parser', 'M'),
    part('the printer', 'L', { stacks_on: 1 }),
    follow('the docs')
  ),
];

const run = async <A, E>(
  where: ReturnType<typeof world>,
  turns: SessionEvent[][],
  effect: Effect.Effect<A, E, Subjects | Store | Session | Sandbox>,
  sandbox: Layer.Layer<Sandbox> = hostSandbox(where.origin),
  spy?: Parameters<typeof spySubjects>[0]
) => {
  const folder = makeFolderLayer(where.tracker);
  const subjects = spy ? spySubjects(spy).pipe(Layer.provideMerge(folder)) : folder;
  const layer = Layer.mergeAll(subjects, fileStore(where.data), sandbox, replaySession(turns));
  await takeStarts(where, services(where, []).run, graph);
  return Effect.runPromise(
    effect.pipe(
      Effect.provide(layer),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnv({ env: { ...process.env, AGENTGRAPH_DATA: where.data } })
      )
    )
  ).then(value => ({ value }));
};

const issues = (where: ReturnType<typeof world>) =>
  Effect.runPromise(findSubjects().pipe(Effect.provide(makeFolderLayer(where.tracker))));
const issue = (where: ReturnType<typeof world>, n: number) =>
  Effect.runPromise(readSubject(n).pipe(Effect.provide(makeFolderLayer(where.tracker))));
const runs = (where: ReturnType<typeof world>) =>
  Effect.runPromise(Effect.flatMap(Store, s => s.list()).pipe(Effect.provide(fileStore(where.data))));

const readRefusals = async (where: ReturnType<typeof world>) => {
  const [first] = await runs(where);
  return readFileSync(join(where.data, first!.id, 'trace.jsonl'), 'utf8')
    .split('\n')
    .flatMap(line =>
      line && JSON.parse(line).sessionEvent?.type === 'text' ? [JSON.parse(line).sessionEvent.text] : []
    );
};

const countFiledIssues = async (body: string) => {
  const where = world();
  where.label(1);
  const proposed = turn({ kind: 'label', add: ['size/S'] }, { ...follow('Tidy the README'), body });
  await run(where, Array(3).fill(proposed), syncIssue(unbounded));
  return (await issues(where)).length;
};

describe('triage', () => {
  it('labels an issue of size L or smaller and files nothing', async () => {
    const where = world();
    where.label(1);
    const { value } = await run(where, [turn({ kind: 'label', add: ['size/S'] })], syncIssue(graph));
    expect(value.map(r => [r.workflow, readIssueNumber(r.subject), r.status])).toEqual([['triage', 1, 'done']]);
    expect((await issues(where)).map(t => [t.number, t.labels])).toEqual([[1, ['size/S']]]);
    expect(findStatus(where.tracker, 1)).toBe('done');
  });

  it('does not end done on a comment alone', async () => {
    const where = world();
    where.label(1);
    const { value } = await run(where, Array(3).fill(turn({ kind: 'comment', body: 'small' })), syncIssue(graph));
    expect(value[0]).toMatchObject({ subject: { id: '1' }, status: 'waiting' });
    expect(value[0]!.reason).toContain('sized: No size label proposed');
    expect((await issue(where, 1)).events.filter(m => m.comment?.body === 'small')).toEqual([]);
  });

  it('treats an actor outside the trust list as untrusted in the tracker folder', async () => {
    const where = world([[1, 'morgan']]);
    where.label(1);
    const read = (trust: string[]) =>
      Effect.runPromise(readSubject(1).pipe(Effect.provide(makeFolderLayer(where.tracker, undefined, trust))));
    expect((await read(['morgan'])).events[0]).toMatchObject({ trusted: true });
    expect((await read(['ana'])).events[0]).toMatchObject({ trusted: false });
    expect((await read(['ana'])).title).toMatch(/withheld/);
  });

  it('posts each part and follow-up once when the engine stopped after posting and before recording it', async () => {
    const where = world([
      [1, 'morgan'],
      [2, 'morgan'],
    ]);
    writeIssueAt(
      issuePath(where.tracker, 2),
      '---\ntitle: the docs\nstate: open\nauthor: agentgraph[bot]\nlabels: [follow-up]\n---\n\nDocs.\n\nFound while working on #1\n'
    );
    where.label(1);
    await takeStarts(where, services(where, []).run, unbounded);
    const crash = (after: (p: Proposal) => boolean) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const posted = yield* Deferred.make<'posted'>();
          const stopping = makeFolderLayer(where.tracker, undefined, undefined, (payload, _, send) =>
            send.pipe(
              Effect.tap(() =>
                after(payload.proposal) ? Effect.andThen(Deferred.succeed(posted, 'posted'), Effect.never) : Effect.void
              )
            )
          );
          const layer = Layer.mergeAll(
            stopping,
            fileStore(where.data),
            hostSandbox(where.origin),
            replaySession(splitIntoPartsAndDocsFollowUp())
          );
          return yield* Effect.raceFirst(Effect.provide(syncIssue(unbounded), layer), Deferred.await(posted));
        })
      );
    expect(await crash(p => p.kind === 'issue' && p.title === 'the printer')).toBe('posted');
    expect(await crash(p => p.kind === 'comment' && p.body.startsWith('Change the docs'))).toBe('posted');
    await run(where, splitIntoPartsAndDocsFollowUp(), syncIssue(unbounded));
    const children = (await issues(where)).filter(t => t.parent === 1);
    expect(children.map(t => t.title)).toEqual(['the parser', 'the printer']);
    const docs = (await issue(where, 2)).events.flatMap(m => (m.comment ? [m.comment.body] : []));
    expect(docs.filter(b => b.startsWith('Change the docs'))).toHaveLength(1);
  });

  it('splits an XL issue into stacked children with labels, lines and a task list, and triages the XL child again', async () => {
    const where = world();
    where.label(1);
    const turns = [
      turn(
        { kind: 'label', add: ['size/XL'] },
        part('the parser', 'M'),
        part('the printer', 'L', { stacks_on: 1 }),
        part('the docs', 'XL', { stacks_on: 2, depends_on: [1] })
      ),
    ];
    await run(where, turns, syncIssue(unbounded));
    const all = await issues(where);
    const children = all.filter(t => t.parent === 1);
    expect(children.map(t => [t.number, t.title, t.labels])).toEqual([
      [2, 'the parser', ['size/M']],
      [3, 'the printer', ['size/L']],
      [4, 'the docs', ['size/XL']],
    ]);
    expect(children[0]!.body).not.toMatch(/stacks on|depends on/i);
    expect(children[1]!.body).toMatch(/\n\nStacks on #2$/);
    expect(children[2]!.body).toMatch(/\n\nStacks on #3\nDepends on #2$/);
    expect(all.find(t => t.number === 1)!.labels).toContain('size/XL');
    const said = (await issue(where, 1)).events.flatMap(m => (m.comment ? [m.comment.body] : []));
    expect(said).toContain('Split into:\n\n- [ ] #2\n- [ ] #3\n- [ ] #4');
    expect((await runs(where)).map(r => [r.workflow, readIssueNumber(r.subject), r.status]).sort()).toEqual([
      ['triage', 1, 'done'],
      ['triage', 4, 'running'],
    ]);
  });

  it('starts the XL child under an id its filing names, so a second start after a crash starts nothing', async () => {
    const where = world();
    where.label(1);
    await run(where, [turn({ kind: 'label', add: ['size/XL'] }, part('the docs', 'XL'))], syncIssue(unbounded));
    const [parent] = (await runs(where)).filter(r => readIssueNumber(r.subject) === 1);
    const [operation] = readTrace(where.data, parent!.id).flatMap(t =>
      'applied' in t && t.applied.proposal.kind === 'issue' ? [t.applied.operation!] : []
    );
    const children = async () => (await runs(where)).filter(r => readIssueNumber(r.subject) === 2).map(r => r.id);
    expect(await children()).toEqual([`triage-2-${getSha(operation!, 12)}`]);
    const again = Effect.provide(
      startParts(unbounded, unbounded.workflows.triage!, [{ issue: 2, operation: operation! }]),
      Layer.mergeAll(makeFolderLayer(where.tracker), fileStore(where.data))
    );
    expect(await Effect.runPromise(again)).toEqual([undefined]);
    expect(await children()).toHaveLength(1);
  });

  it('files a follow-up as a plain issue, and starts no run on it or on the bot own label or comment', async () => {
    const where = world();
    where.label(1);
    await run(where, [turn({ kind: 'label', add: ['size/S'] }, follow('Tidy the README'))], syncIssue(unbounded));
    const filed = await issue(where, 2);
    expect([filed.title, filed.parent, filed.labels]).toEqual(['Tidy the README', undefined, ['follow-up']]);
    expect(filed.body).toMatch(/## Done when[\s\S]*\n\nFound while working on #1$/);
    expect((await issue(where, 1)).events.some(m => m.comment?.body.startsWith('Split into'))).toBe(false);

    const bot = Layer.mergeAll(makeFolderLayer(where.tracker), fileStore(where.data));
    await Effect.runPromise(
      Effect.all([
        writeSubject(2, { kind: 'label', add: ['triage'] }),
        writeSubject(2, { kind: 'comment', body: '/agent' }),
      ]).pipe(Effect.provide(bot))
    );
    expect((await run(where, [], syncIssue(graph))).value).toEqual([]);
    expect((await run(where, [], scanIssuesAndRunningRuns(graph))).value).toEqual([]);
    expect((await runs(where)).map(r => [r.workflow, readIssueNumber(r.subject), r.status])).toEqual([
      ['triage', 1, 'done'],
    ]);
  });

  it('files a follow-up only under the "## Done when" heading triage-brief reads, CRLF or not', async () => {
    const counts = [];
    for (const body of [
      'Tidy it.\n\n### Done when\n\n- it is tidy',
      'Tidy it.\r\n\r\n## Done when\r\n\r\n- it is tidy',
    ])
      counts.push(await countFiledIssues(body));
    expect(counts).toEqual([1, 2]);
  });

  it('files a graph change like a follow-up, labelled graph', async () => {
    const where = world();
    where.label(1);
    const graphIssue = { ...follow('Check that new fields are documented'), relation: 'graph' };
    await run(where, [turn({ kind: 'label', add: ['size/S'] }, graphIssue)], syncIssue(unbounded));
    const filed = await issue(where, 2);
    expect([filed.title, filed.parent, filed.labels]).toEqual([
      'Check that new fields are documented',
      undefined,
      ['graph'],
    ]);
    expect(filed.body).toMatch(/\n\nFound while working on #1$/);
    expect((await runs(where)).map(r => readIssueNumber(r.subject))).toEqual([1]);
  });

  it('adds a follow-up or graph change to the open issue of its title, which the agent sees listed', async () => {
    const where = world([
      [1, 'morgan'],
      [2, 'morgan'],
    ]);
    where.label(1);
    const two = issuePath(where.tracker, 2);
    writeFileSync(two, readFileSync(two, 'utf8').replace('labels: []', 'labels: [graph]'));
    const again = { ...follow('Issue 2'), relation: 'graph' };
    await run(where, [turn({ kind: 'label', add: ['size/S'] }, again)], syncIssue(unbounded));
    expect((await issues(where)).map(t => t.number)).toEqual([1, 2]);
    const said = (await issue(where, 2)).events.flatMap(m => (m.comment ? [m.comment.body] : []));
    expect(said).toEqual(['Change Issue 2.\n\n## Done when\n\n- it is changed\n\nFound while working on #1']);
    const [triage] = await runs(where);
    const opened = readFileSync(join(where.data, triage!.id, 'trace.jsonl'), 'utf8');
    expect(opened).toContain(
      'Open follow-up and graph issues. To add to one, propose an issue with its exact title:\\n- #2 Issue 2'
    );
  });

  it('refuses a label that starts a workflow', async () => {
    const where = world();
    where.label(1);
    const marked = await run(
      where,
      Array(3).fill(turn({ kind: 'label', add: ['size/S', 'triage'] })),
      syncIssue(graph)
    );
    expect(marked.value[0]).toMatchObject({ status: 'waiting' });
    expect((await readRefusals(where)).join('\n')).toContain('only a human adds or removes triage');
    expect((await issues(where)).map(t => t.number)).toEqual([1]);
  });

  it('refuses adding or removing an agent: label', async () => {
    const proposals = [
      { kind: 'label', add: ['size/S', 'agent:usd-per-run:99'] },
      { kind: 'label', remove: ['agent:minutes:5'] },
    ];
    const marked = [];
    for (const p of proposals) {
      const where = world();
      where.label(1);
      await run(where, Array(3).fill(turn(p)), syncIssue(graph));
      marked.push((await readRefusals(where)).join('\n'));
    }
    expect(marked.map(m => m.match(/only a human adds or removes [^\n.]*/)?.[0])).toEqual([
      'only a human adds or removes agent:usd-per-run:99',
      'only a human adds or removes agent:minutes:5',
    ]);
  });

  it('files no children from an issue three levels deep, and begins no triage on an XL child at the cap', async () => {
    const where = world([
      [1, 'morgan'],
      [2, 'morgan', 1],
      [3, 'morgan', 2],
      [4, 'morgan', 3],
    ]);
    where.label(4);
    const { value } = await run(where, Array(3).fill(turn(part('a part', 'S'))), syncIssue(unbounded, { issue: 4 }));
    expect(value[0]).toMatchObject({ subject: { id: '4' }, status: 'waiting' });
    expect(value[0]!.reason).toContain('#4 sits 3 issues deep');
    expect((await issues(where)).map(t => t.number)).toEqual([1, 2, 3, 4]);

    where.label(3);
    await run(where, [turn(part('a big part', 'XL'))], syncIssue(unbounded, { issue: 3 }));
    expect((await issues(where)).filter(t => t.parent === 3).map(t => [t.number, t.labels])).toEqual([
      [4, []],
      [5, ['size/XL']],
    ]);
    expect((await runs(where)).some(r => readIssueNumber(r.subject) === 5)).toBe(false);
  });

  it('files nothing from an outsider issue, whatever the agent proposes, and refuses positions that are not earlier', async () => {
    const where = world([
      [1, 'mallory[bot]'],
      [2, 'morgan'],
    ]);
    where.label(1);
    const { value } = await run(where, Array(3).fill(turn(part('spam', 'S'))), syncIssue(graph, { issue: 1 }));
    expect(value[0]!.reason).toContain('#1 is withheld text from an outsider');
    expect(await issue(where, 1)).toMatchObject({
      body: '(issue text by @mallory[bot] withheld: not a collaborator)',
      withheld: true,
    });

    where.label(2);
    const late = await run(
      where,
      Array(3).fill(turn(part('one', 'S', { stacks_on: 1 }))),
      syncIssue(graph, { issue: 2 })
    );
    expect(late.value[0]!.reason).toContain('one: stacks_on and depends_on name an earlier issue here by position');
    expect((await issues(where)).map(t => t.number)).toEqual([1, 2]);
  });
});

describe('ordering', () => {
  it('holds a stacked run while the issue it stacks on has no pull request, and reports it closed without one', async () => {
    const where = world([
      [1, 'morgan'],
      [2, 'morgan'],
    ]);
    appendIssueAt(issuePath(where.tracker, 2), '\nStacks on #1\n');
    const implement = graph.workflows.issue!;
    const waiting = begin(implement, { id: 'issue-2', subject: makeIssueSubject(2), started: at(5) });
    await Effect.runPromise(Effect.flatMap(Store, s => s.put(waiting)).pipe(Effect.provide(fileStore(where.data))));
    const { value } = await run(where, [], syncIssue(graph, { issue: 2, marked: true }));
    expect(value).toHaveLength(1);
    expect(
      (await runs(where)).map(r => [
        r.id,
        r.step,
        r.status,
        r.waiting && 'why' in r.waiting ? r.waiting.why : r.reason,
        r.tries,
      ])
    ).toEqual([['issue-2', 'implement', 'waiting', 'until #1 has a pull request', 0]]);
    expect((await issue(where, 2)).events.some(m => m.comment?.body.includes('until #1 has a pull request'))).toBe(
      true
    );

    writeIssueAt(issuePath(where.tracker, 1), '---\ntitle: Issue 1\nstate: closed\nauthor: morgan\n---\n\nDone.\n');
    const after = await run(where, [], syncIssue(graph, { issue: 2, marked: true }));
    expect(after.value).toHaveLength(1);
    expect(
      (await runs(where)).map(r => [r.status, r.waiting && 'why' in r.waiting ? r.waiting.why : r.reason, r.checkout])
    ).toEqual([['waiting', '#1, which it stacks on, closed without a merged pull request', undefined]]);
  });

  it('drives a stacked run on the base once the work it stacks on is merged', async () => {
    const where = world([
      [1, 'morgan'],
      [2, 'morgan'],
    ]);
    appendIssueAt(issuePath(where.tracker, 2), '\nStacks on #1\n');
    writeIssueAt(issuePath(where.tracker, 1), '---\ntitle: Issue 1\nstate: closed\nauthor: morgan\n---\n\nDone.\n');
    writeIssueAt(
      issuePath(where.tracker, 3),
      '---\ntitle: Fix 1\nstate: merged\nauthor: agentgraph[bot]\n---\n\nCloses #1\n'
    );
    writeIssueAt(
      issuePath(where.tracker, 3, 'pull.json'),
      JSON.stringify({ branch: 'agentgraph/1', base: 'main', head: 'abc' })
    );
    const waiting = begin(graph.workflows.issue!, { id: 'issue-2', subject: makeIssueSubject(2), started: at(5) });
    await Effect.runPromise(Effect.flatMap(Store, s => s.put(waiting)).pipe(Effect.provide(fileStore(where.data))));
    const question = 'Which implementation should I use?';
    const { value } = await run(where, [turn({ kind: 'ask', question })], syncIssue(graph, { issue: 2, marked: true }));
    expect(
      value.map(r => [r.status, r.waiting && 'why' in r.waiting ? r.waiting.why : r.reason, r.checkout?.base])
    ).toEqual([['waiting', question, 'main']]);
  });

  it('drives a run that says "Stacks on" an open issue when the graph does not stack', async () => {
    const where = world([
      [1, 'morgan'],
      [2, 'morgan'],
    ]);
    appendIssueAt(issuePath(where.tracker, 2), '\nStacks on #1\n');
    const waiting = begin(graph.workflows.issue!, { id: 'issue-2', subject: makeIssueSubject(2), started: at(5) });
    await Effect.runPromise(Effect.flatMap(Store, s => s.put(waiting)).pipe(Effect.provide(fileStore(where.data))));
    const question = 'Which implementation should I use?';
    const { value } = await run(
      where,
      [turn({ kind: 'ask', question })],
      syncIssue({ ...graph, stacks: false }, { issue: 2, marked: true })
    );
    expect(
      value.map(r => [r.id, r.status, r.waiting && 'why' in r.waiting ? r.waiting.why : r.reason, r.checkout?.base])
    ).toEqual([['issue-2', 'waiting', question, 'main']]);
  });

  it('drives a run that stacks on nothing on the base, whatever pull requests are open', async () => {
    const where = world([[1, 'morgan']]);
    writeIssueAt(issuePath(where.tracker, 2), '---\ntitle: Odd\nstate: open\nauthor: morgan\n---\n\nOdd branch\n');
    writeIssueAt(
      issuePath(where.tracker, 2, 'pull.json'),
      JSON.stringify({ branch: 'agentgraph/undefined', base: 'main', head: 'abc' })
    );
    const waiting = begin(graph.workflows.issue!, { id: 'issue-1', subject: makeIssueSubject(1), started: at(5) });
    await Effect.runPromise(Effect.flatMap(Store, s => s.put(waiting)).pipe(Effect.provide(fileStore(where.data))));
    const question = 'Which implementation should I use?';
    const { value } = await run(where, [turn({ kind: 'ask', question })], syncIssue(graph, { issue: 1, marked: true }));
    expect(value.map(r => [r.status, r.stackBase, r.checkout?.base])).toEqual([['waiting', undefined, 'main']]);
  });

  it('waits on a "Depends on" issue until it is closed, even once it has a pull request', async () => {
    const where = world([
      [1, 'morgan'],
      [2, 'morgan'],
    ]);
    appendIssueAt(issuePath(where.tracker, 2), '\nDepends on #1\n');
    writeIssueAt(
      issuePath(where.tracker, 3),
      '---\ntitle: Fix 1\nstate: open\nauthor: agentgraph[bot]\n---\n\nCloses #1\n'
    );
    writeIssueAt(
      issuePath(where.tracker, 3, 'pull.json'),
      JSON.stringify({ branch: 'agentgraph/1', base: 'main', head: 'abc' })
    );
    const implement = graph.workflows.issue!;
    const waiting = begin(implement, { id: 'issue-2', subject: makeIssueSubject(2), started: at(5) });
    await Effect.runPromise(Effect.flatMap(Store, s => s.put(waiting)).pipe(Effect.provide(fileStore(where.data))));
    const { value } = await run(where, [], syncIssue(graph, { issue: 2, marked: true }));
    expect(value).toHaveLength(1);
    expect((await runs(where)).map(r => (r.waiting && 'why' in r.waiting ? r.waiting.why : r.reason))).toEqual([
      'until #1 closes',
    ]);
  });

  it('keeps driving the other runs while many runs wait on open issues, and drives each once it is free', async () => {
    const where = world([
      [1, 'morgan'],
      [2, 'morgan'],
      [3, 'morgan'],
      [4, 'morgan'],
      [5, 'morgan'],
    ]);
    for (const n of [2, 3, 4]) appendIssueAt(issuePath(where.tracker, n), '\nDepends on #1\nDepends on #5\n');
    const implement = graph.workflows.issue!;
    const held = [2, 3, 4].map(n =>
      begin(implement, { id: `issue-${n}`, subject: makeIssueSubject(n), started: at(n) })
    );
    const free = begin(implement, { id: 'issue-5', subject: makeIssueSubject(5), started: at(9) });
    await Effect.runPromise(
      Effect.forEach([...held, free], r => Effect.flatMap(Store, s => s.put(r))).pipe(
        Effect.provide(fileStore(where.data))
      )
    );
    const question = 'Which way?';
    const first = await run(
      where,
      [turn({ kind: 'ask', question })],
      scanIssuesAndRunningRuns({ ...graph, limits: { ...graph.limits, parallel: 1 } })
    );
    expect(first.value.map(r => [r.id, r.status])).toEqual([
      ['issue-2', 'waiting'],
      ['issue-3', 'waiting'],
      ['issue-4', 'waiting'],
      ['issue-5', 'waiting'],
    ]);
    expect(
      (await runs(where)).map(r => [r.id, r.status, r.waiting && 'why' in r.waiting ? r.waiting.why : r.reason])
    ).toEqual([
      ['issue-2', 'waiting', 'until #1, #5 close'],
      ['issue-3', 'waiting', 'until #1, #5 close'],
      ['issue-4', 'waiting', 'until #1, #5 close'],
      ['issue-5', 'waiting', question],
    ]);

    for (const n of [1, 5])
      writeIssueAt(
        issuePath(where.tracker, n),
        `---\ntitle: Issue ${n}\nstate: closed\nauthor: morgan\n---\n\nDone.\n`
      );
    const after = await run(
      where,
      Array(3).fill(turn({ kind: 'ask', question })),
      scanIssuesAndRunningRuns({ ...graph, limits: { ...graph.limits, parallel: 1 } })
    );
    expect(after.value.map(r => [r.id, r.status, r.waiting && 'why' in r.waiting ? r.waiting.why : r.reason])).toEqual([
      ['issue-2', 'waiting', question],
      ['issue-3', 'waiting', question],
      ['issue-4', 'waiting', question],
    ]);
  });
});

describe('dispatch', () => {
  const mention = (where: ReturnType<typeof world>, body: string) =>
    appendIssueAt(
      issuePath(where.tracker, 1, 'events.jsonl'),
      `${JSON.stringify(makeTestEvent({ issue: 1, kind: 'comment', actor: 'morgan', trusted: true, at: at(1), comment: { id: 'c1', author: 'morgan', body, at: at(1) } }))}\n`
    );

  it('starts triage from the router, which waits on it quietly and decides once it is done', async () => {
    const where = world();
    mention(where, '/agent size this');
    const first = await run(where, [turn({ kind: 'run', workflow: 'triage', issue: 1 })], syncIssue(graph));
    const router = first.value[0]!;
    const [child] = (await runs(where)).filter(r => r.workflow === 'triage');
    expect(child).toMatchObject({ subject: { id: '1' }, status: 'running', parent: router.id });
    expect(router).toMatchObject({ workflow: 'router', status: 'waiting', waiting: { on: 'run', id: child!.id } });

    await run(where, [turn({ kind: 'label', add: ['size/S'] })], syncIssue(graph));
    expect((await runs(where)).find(r => r.id === child!.id)!.status).toBe('done');
    const last = await run(
      where,
      [turn({ kind: 'comment', body: 'Sized S; agent:ready builds it.' })],
      syncIssue(graph)
    );
    expect(last.value.map(r => [r.workflow, r.status])).toEqual([['router', 'done']]);

    const said = (await issue(where, 1)).events.flatMap(m => (m.comment && !m.trusted ? [m.comment.body] : []));
    expect(said.some(b => b.includes('waiting on'))).toBe(false);
    expect(said).toContain('Sized S; agent:ready builds it.');
    const trace = await Effect.runPromise(
      Effect.flatMap(Store, s => Stream.runCollect(s.read(router.id))).pipe(Effect.provide(fileStore(where.data)))
    );
    expect(trace.flatMap(t => ('outcome' in t ? [t.outcome] : []))).toContainEqual({
      kind: 'answer',
      text: 'triage on #1 is done',
    });
  });

  it('tells the router a run it started waits for review when that run waits without a question', async () => {
    const where = world();
    mention(where, '/agent size this');
    const first = await run(where, [turn({ kind: 'run', workflow: 'triage', issue: 1 })], syncIssue(graph));
    const router = first.value[0]!;
    const child = (await runs(where)).find(r => r.workflow === 'triage')!;
    await Effect.runPromise(
      Effect.flatMap(Store, s => s.put({ ...child, status: 'waiting' })).pipe(Effect.provide(fileStore(where.data)))
    );
    await run(where, [turn({ kind: 'comment', body: 'Sized; over to you.' })], syncIssue(graph));
    const trace = await Effect.runPromise(
      Effect.flatMap(Store, s => Stream.runCollect(s.read(router.id))).pipe(Effect.provide(fileStore(where.data)))
    );
    expect(trace.flatMap(t => ('outcome' in t ? [t.outcome] : []))).toContainEqual({
      kind: 'answer',
      text: 'triage on #1 waits for a person',
    });
  });

  it('hands /agent beside a live triage to the router, which tells the triage to stop', async () => {
    const where = world();
    const triage = {
      ...begin(graph.workflows.triage!, { id: 'triage-1', subject: makeIssueSubject(1), started: at(0) }),
      status: 'waiting' as const,
      reason: 'Which size?',
    };
    await Effect.runPromise(Effect.flatMap(Store, s => s.put(triage)).pipe(Effect.provide(fileStore(where.data))));
    mention(where, '/agent stop the triage, it is not needed');
    const first = await run(where, [turn(makeTell(1, ':stop not needed'))], syncIssue(graph));
    expect(first.value.map(r => [r.workflow, r.status])).toEqual([['router', 'done']]);
    const trace = await Effect.runPromise(
      Effect.flatMap(Store, s => Stream.runCollect(s.read('triage-1'))).pipe(Effect.provide(fileStore(where.data)))
    );
    expect(trace.flatMap(t => ('call' in t && t.call.source.origin === 'run' ? [t.call] : []))).toMatchObject([
      { source: { actor: first.value[0]!.id }, verb: 'stop', input: { why: 'not needed' } },
    ]);
    await run(where, [], syncIssue(graph));
    expect((await runs(where)).find(r => r.id === 'triage-1')).toMatchObject({ status: 'stopped' });
  });

  it('tells a live triage with no tracker listing beyond the sync pass', async () => {
    const where = world();
    const triage = {
      ...begin(graph.workflows.triage!, { id: 'triage-1', subject: makeIssueSubject(1), started: at(0) }),
      status: 'waiting' as const,
      reason: 'Which size?',
    };
    await Effect.runPromise(Effect.flatMap(Store, s => s.put(triage)).pipe(Effect.provide(fileStore(where.data))));
    mention(where, '/agent stop the triage, it is not needed');
    const asked: string[] = [];
    const counted = syncIssue(graph).pipe(Effect.provide(spySubjects(tag => void asked.push(tag))));
    await run(where, [turn(makeTell(1, ':stop not needed'))], counted);
    expect(asked.filter(tag => tag === 'subjects.find').length).toBe(2);
  });

  it('tells the owner of a pull request opened by a write earlier in the same pass', async () => {
    const where = world([
      [1, 'morgan'],
      [2, 'morgan'],
      [7, 'morgan'],
    ]);
    const owner = {
      ...begin(graph.workflows.issue!, { id: 'issue-7', subject: makeIssueSubject(7), started: at(0) }),
      step: 'merge',
      status: 'waiting' as const,
      checkout: { branch: 'agentgraph/7', base: 'main' },
    };
    await Effect.runPromise(Effect.flatMap(Store, s => s.put(owner)).pipe(Effect.provide(fileStore(where.data))));
    mention(where, '/agent say hello');
    appendIssueAt(
      issuePath(where.tracker, 2, 'events.jsonl'),
      `${JSON.stringify(makeTestEvent({ issue: 2, kind: 'comment', actor: 'morgan', trusted: true, at: at(2), comment: { id: 'c2', author: 'morgan', body: '/agent stop the pull request', at: at(2) } }))}\n`
    );
    const openPull = () => {
      writeIssueAt(
        issuePath(where.tracker, 8),
        '---\ntitle: Add hello\nstate: open\nauthor: agentgraph[bot]\n---\n\nCloses #7\n'
      );
      writeIssueAt(
        issuePath(where.tracker, 8, 'pull.json'),
        JSON.stringify({ branch: 'agentgraph/7', base: 'main', head: 'x', baseSha: 'b1' })
      );
    };
    const openOnWrite = Layer.effect(
      Subjects,
      Effect.map(Subjects, s =>
        Subjects.of({
          ...s,
          send: (request, payload, subject, operation) =>
            Effect.tap(s.send(request, payload, subject, operation), landed =>
              Effect.sync(() => JSON.stringify(landed).includes('"ok":true') && openPull())
            ),
        })
      )
    );
    const one = { ...graph, limits: { ...graph.limits, parallel: 1 } };
    const turns = [turn({ kind: 'comment', body: 'Hello.' }), turn(makeTell(8, ':stop not needed', ['issue']))];
    await run(where, turns, syncIssue(one).pipe(Effect.provide(openOnWrite)));
    expect(readTrace(where.data, 'issue-7').flatMap(t => ('call' in t ? [t.call.verb] : []))).toEqual(['stop']);
  });

  it('tells the owner of a pull request opened while the listing was being fetched', async () => {
    const where = world([
      [1, 'morgan'],
      [7, 'morgan'],
    ]);
    const owner = {
      ...begin(graph.workflows.issue!, { id: 'issue-7', subject: makeIssueSubject(7), started: at(0) }),
      step: 'merge',
      status: 'waiting' as const,
      checkout: { branch: 'agentgraph/7', base: 'main' },
    };
    await Effect.runPromise(Effect.flatMap(Store, s => s.put(owner)).pipe(Effect.provide(fileStore(where.data))));
    const fetching = Effect.runSync(Deferred.make<void>());
    const release = Effect.runSync(Deferred.make<void>());
    let finds = 0;
    const deferred = Layer.effect(
      Subjects,
      Effect.map(Subjects, s =>
        Subjects.of({
          ...s,
          find: filter =>
            Effect.suspend(() =>
              ++finds === 2
                ? Effect.tap(s.find(filter), () =>
                    Effect.andThen(Deferred.succeed(fetching, undefined), Deferred.await(release))
                  )
                : s.find(filter)
            ),
        })
      )
    );
    const land = (cached: Subjects['Service']) =>
      Effect.provideService(writeSubject(1, { kind: 'comment', body: 'Noted.' }), Subjects, cached);
    const owned = Effect.gen(function* () {
      const { listing, cached } = yield* makeOpenListing();
      yield* listing;
      yield* land(cached);
      const tell = yield* Effect.forkChild(readOwner(graph, makeCliCall('stop', { issue: 8 }), listing));
      yield* Deferred.await(fetching);
      writeIssueAt(
        issuePath(where.tracker, 8),
        '---\ntitle: Add hello\nstate: open\nauthor: agentgraph[bot]\n---\n\nCloses #7\n'
      );
      writeIssueAt(
        issuePath(where.tracker, 8, 'pull.json'),
        JSON.stringify({ branch: 'agentgraph/7', base: 'main', head: 'x', baseSha: 'b1' })
      );
      yield* land(cached);
      yield* Deferred.succeed(release, undefined);
      return (yield* Fiber.join(tell)).call;
    });
    const layer = Layer.mergeAll(deferred.pipe(Layer.provide(makeFolderLayer(where.tracker))), fileStore(where.data));
    expect(await Effect.runPromise(owned.pipe(Effect.provide(layer)))).toMatchObject({ issue: 7, on: 8 });
  });

  it('refuses a tell where no run is live', async () => {
    const where = world();
    mention(where, '/agent tell the triage to stop');
    const { value } = await run(where, Array(3).fill(turn(makeTell(1, ':stop'))), syncIssue(graph));
    expect(value[0]!.reason).toContain('no live run on #1 to tell');
  });

  it('restarts the live triage beside a waiting router once, and leaves the router waiting', async () => {
    const where = world();
    const put = (r: Run) =>
      Effect.runPromise(Effect.flatMap(Store, s => s.put(r)).pipe(Effect.provide(fileStore(where.data))));
    await put({
      ...begin(graph.workflows.router!, { id: 'router-1', subject: makeIssueSubject(1), started: at(0) }),
      status: 'waiting',
      reason: 'Which size?',
    });
    await put({
      ...begin(graph.workflows.triage!, { id: 'triage-1', subject: makeIssueSubject(1), started: at(1) }),
      status: 'waiting',
      reason: 'Which size?',
    });
    sayOn(where, command(1, '/agent:restart', 2));
    await run(where, [turn({ kind: 'label', add: ['size/S'] })], syncIssue(graph));
    await run(where, [turn({ kind: 'label', add: ['size/S'] })], syncIssue(graph));
    const after = (await runs(where)).toSorted((a, b) => a.started.localeCompare(b.started));
    expect(after.map(r => [r.id === 'router-1' || r.id === 'triage-1' ? r.id : r.workflow, r.status])).toEqual([
      ['router-1', 'waiting'],
      ['triage-1', 'stopped'],
      ['triage', 'done'],
    ]);
  });

  it('restarts the waiting triage, not a newer waiting router', async () => {
    const where = world();
    const put = (r: Run) =>
      Effect.runPromise(Effect.flatMap(Store, s => s.put(r)).pipe(Effect.provide(fileStore(where.data))));
    await put({
      ...begin(graph.workflows.triage!, { id: 'triage-1', subject: makeIssueSubject(1), started: at(0) }),
      status: 'waiting',
      reason: 'Which size?',
    });
    await put({
      ...begin(graph.workflows.router!, { id: 'router-1', subject: makeIssueSubject(1), started: at(1) }),
      status: 'waiting',
      reason: 'Which size?',
    });
    sayOn(where, command(1, '/agent:restart', 2));
    await run(where, [turn({ kind: 'label', add: ['size/S'] })], syncIssue(graph));
    const after = (await runs(where)).toSorted((a, b) => a.started.localeCompare(b.started));
    expect(after.map(r => [r.id === 'router-1' || r.id === 'triage-1' ? r.id : r.workflow, r.status])).toEqual([
      ['triage-1', 'stopped'],
      ['router-1', 'waiting'],
      ['triage', 'done'],
    ]);
  });

  const tell = async (
    commands: NonNullable<Graph['commands']>,
    status: 'waiting' | 'running',
    text = ':stop',
    g: Graph = graph
  ) => {
    const where = world();
    const triage = {
      ...begin(graph.workflows.triage!, { id: 'triage-1', subject: makeIssueSubject(1), started: at(0) }),
      status,
      reason: 'Which size?',
    };
    await Effect.runPromise(Effect.flatMap(Store, s => s.put(triage)).pipe(Effect.provide(fileStore(where.data))));
    mention(where, '/agent stop the triage');
    const driven = status === 'running' ? [turn({ kind: 'ask', question: 'Which size?' })] : [];
    const told = Array(3).fill(turn(makeTell(1, text)));
    await run(where, [...driven, ...told], syncIssue({ ...g, commands }));
    const after = await runs(where);
    return [after.find(r => r.workflow === 'router')!.reason, after.find(r => r.id === 'triage-1')!.status];
  };

  it('refuses a tell the commands turn off or keep to logins, to a waiting run and to one driven in the same tick', async () => {
    expect([await tell({ stop: false }, 'waiting'), await tell({ stop: ['morgan'] }, 'running')]).toEqual([
      ['tell failed: stop is turned off here.', 'waiting'],
      ['tell failed: Only morgan may use stop.', 'waiting'],
    ]);
  });

  it('refuses a tell naming a workflow when only a run of another workflow is live, even for a step only it has', async () => {
    const triage = graph.workflows.triage!;
    const plan = {
      ...triage,
      name: 'plan',
      on: { issue_comment: {} },
      steps: [{ ...triage.steps[0]!, name: 'plan-only' }],
    };
    const planned = { ...graph, workflows: { ...graph.workflows, plan } };
    expect([
      await tell({}, 'waiting', ':plan:restart:plan-only', planned),
      await tell({}, 'waiting', ':plan size it', planned),
    ]).toEqual([
      ['tell failed: no live run on #1 to tell', 'waiting'],
      ['tell failed: no live run on #1 to tell', 'waiting'],
    ]);
  });

  it('refuses a run of a workflow without on: dispatch, and a run from an agent without the start tool', async () => {
    const where = world();
    mention(where, '/agent build this');
    const { value } = await run(where, [turn({ kind: 'run', workflow: 'issue', issue: 1 })], syncIssue(graph));
    expect(value[0]!.reason).toContain('run failed: issue is not a workflow with on: dispatch');

    const other = world();
    other.label(1);
    await run(other, Array(3).fill(turn({ kind: 'run', workflow: 'triage', issue: 1 })), syncIssue(unbounded));
    expect((await readRefusals(other)).join('\n')).toContain('start refused');
    expect((await runs(other)).map(r => r.workflow)).toEqual(['triage']);
  });
});

const putRun = (where: ReturnType<typeof world>, r: Run) =>
  Effect.runPromise(Effect.flatMap(Store, s => s.put(r)).pipe(Effect.provide(fileStore(where.data))));
const shut = (where: ReturnType<typeof world>, n: number, state: 'closed' | 'merged') => {
  const file = issuePath(where.tracker, n);
  writeFileSync(file, readFileSync(file, 'utf8').replace('state: open', `state: ${state}`));
};
const openPull = (where: ReturnType<typeof world>, n: number, branch: string) => {
  writeIssueAt(issuePath(where.tracker, n), `---\ntitle: Pull ${n}\nstate: open\nauthor: morgan\n---\n\nCloses #1\n`);
  writeIssueAt(
    issuePath(where.tracker, n, 'pull.json'),
    JSON.stringify({ branch, base: 'main', head: 'x', baseSha: 'b1' })
  );
};
const sayOn = (where: ReturnType<typeof world>, m: Parameters<typeof makeTestEvent>[0]) =>
  appendIssueAt(issuePath(where.tracker, m.issue, 'events.jsonl'), `${JSON.stringify(makeTestEvent(m))}\n`);
const command = (issue: number, body: string, s: number): Event =>
  makeTestEvent({
    issue,
    kind: 'comment',
    actor: 'morgan',
    trusted: true,
    at: at(s),
    comment: { id: `c${s}`, author: 'morgan', body, at: at(s) },
  });
const ended = (workflow: 'issue' | 'triage', issue: number, s: number): Run => ({
  ...begin(graph.workflows[workflow]!, {
    id: `${workflow}-${issue}`,
    subject: makeIssueSubject(issue),
    started: at(s),
  }),
  status: 'done',
});
const filed = turn({ kind: 'comment', body: 'Filed a follow-up.' });

describe('/agent after a close or merge', () => {
  it('starts the router on a command on a closed issue', async () => {
    const where = world([
      [1, 'morgan'],
      [2, 'morgan'],
    ]);
    shut(where, 1, 'closed');
    await putRun(where, ended('triage', 2, 0));
    sayOn(where, command(1, '/agent file a follow-up for the docs', 5));
    const { value } = await run(where, [filed], scanIssuesAndRunningRuns(graph));
    expect(value.map(r => [r.workflow, readIssueNumber(r.subject), r.status])).toEqual([['router', 1, 'done']]);
  });

  it('starts the router on a command on a merged pull request whose run is done', async () => {
    const where = world();
    openPull(where, 2, 'agentgraph/1');
    shut(where, 1, 'closed');
    shut(where, 2, 'merged');
    await putRun(where, ended('issue', 1, 0));
    sayOn(where, { issue: 2, kind: 'merged', actor: 'morgan', trusted: true, at: at(3) });
    sayOn(where, command(2, '/agent file a follow-up for the docs', 5));
    const { value } = await run(where, [filed], scanIssuesAndRunningRuns(graph));
    expect(value.map(r => [r.workflow, readIssueNumber(r.subject), r.status])).toEqual([['router', 2, 'done']]);
  });

  it('starts the router on a command on an open pull request no run works on', async () => {
    const where = world();
    openPull(where, 2, 'feature/docs');
    git(where.origin, 'branch', 'feature/docs', 'main');
    await putRun(where, ended('triage', 1, 0));
    sayOn(where, command(2, '/agent file a follow-up for the docs', 5));
    const { value } = await run(where, [filed], scanIssuesAndRunningRuns(graph));
    expect(value.map(r => [r.workflow, readIssueNumber(r.subject), r.status])).toEqual([['router', 2, 'done']]);
  });

  it('hands a command said before the merge to the router once the merge ends the run', async () => {
    const where = world();
    openPull(where, 2, 'agentgraph/1');
    await putRun(where, {
      ...begin(graph.workflows.issue!, { id: 'issue-1', subject: makeIssueSubject(1), started: at(0) }),
      step: 'merge',
      status: 'waiting',
    });
    sayOn(where, command(2, '/agent file a follow-up for the docs', 5));
    sayOn(where, { issue: 2, kind: 'merged', actor: 'morgan', trusted: true, at: at(6) });
    sayOn(where, { issue: 1, kind: 'closed', actor: 'morgan', trusted: true, at: at(6) });
    shut(where, 1, 'closed');
    shut(where, 2, 'merged');
    const { value } = await run(where, [filed], scanIssuesAndRunningRuns(graph));
    expect(value.map(r => [r.workflow, readIssueNumber(r.subject), r.status]).toSorted()).toEqual([
      ['issue', 1, 'done'],
      ['router', 2, 'done'],
    ]);
    expect(value.find(r => r.workflow === 'router')!.replyTo).toEqual([{ issue: 2 }]);
  });
});

describe('router input', () => {
  it('opens on the review comment that asked, after its thread, without the engine labels', async () => {
    const where = world();
    openPull(where, 2, 'agentgraph/1');
    git(where.origin, 'branch', 'agentgraph/1', 'main');
    await putRun(where, ended('issue', 1, 0));
    const inline = (id: string, actor: string, body: string, s: number): Event =>
      makeTestEvent({
        issue: 2,
        kind: 'comment',
        actor,
        trusted: !actor.endsWith('[bot]'),
        at: at(s),
        comment: {
          id,
          author: actor,
          body,
          at: at(s),
          path: 'docs/x.md',
          line: 8,
          ...(id !== 'r0' && { under: 'r0' }),
        },
      });
    sayOn(where, inline('r0', 'morgan', 'what is slot?', 2));
    sayOn(where, inline('b1', 'agentgraph[bot]', 'Slot is the index.', 3));
    sayOn(where, {
      issue: 1,
      kind: 'label',
      actor: 'agentgraph[bot]',
      trusted: false,
      at: at(4),
      label: 'agent:needs-review',
    });
    sayOn(where, inline('r1', 'morgan', '/agent handle all five review comments', 5));
    const { value } = await run(where, [filed], scanIssuesAndRunningRuns(graph));
    const router = value.find(r => r.workflow === 'router')!;
    const trace = await Effect.runPromise(
      Effect.flatMap(Store, s => Stream.runCollect(s.read(router.id))).pipe(Effect.provide(fileStore(where.data)))
    );
    const prompt = trace.flatMap(t => ('prompt' in t ? [t.prompt.prompt] : []))[0]!;
    expect(prompt).toMatch(
      /^## What you were asked\n\n@morgan on docs\/x.md:8, id r0: \/agent handle all five review comments\n\nEarlier in its review thread:\n\n@morgan on docs\/x.md:8, id r0: what is slot\?\n\n@agentgraph\[bot\] on docs\/x.md:8, id r0: Slot is the index.\n\n/
    );
    expect(prompt).not.toContain('agent:needs-review');
  });
});

describe('a run parked by an engine error', () => {
  const retried = 'Tried again after an engine error. Go on from where the run was.';
  it.each([
    ['tries again once the wait is over', 0, () => at(9), 'done'],
    ['waits ten minutes, doubled with each try', 1, () => new Date(Date.now() - 900_000).toISOString(), 'waiting'],
    ['stops trying after five tries', 5, () => at(9), 'waiting'],
  ])('%s', async (_, tries, last, status) => {
    const where = world();
    await putRun(where, {
      ...begin(graph.workflows.router!, { id: 'router-1', subject: makeIssueSubject(1), started: at(0) }),
      status: 'waiting',
      waiting: { on: 'engine' },
      retried: true,
    });
    const step = 'router';
    const lines = [
      ...Array.from({ length: tries }, () => ({
        at: at(1),
        step,
        outcome: { kind: 'answer' as const, text: retried, retried: true as const },
        run: { step, status: 'running' as const, tries: 0, rounds: {} },
      })),
      { at: last(), step, saved: { status: 'waiting' as const } },
    ];
    await Effect.runPromise(
      Effect.flatMap(Store, s => s.trace('router-1', ...lines)).pipe(Effect.provide(fileStore(where.data)))
    );
    await run(where, [turn({ kind: 'comment', body: 'Routed.' })], scanIssuesAndRunningRuns(graph));
    expect((await runs(where)).find(r => r.id === 'router-1')!.status).toBe(status);
  });
});

describe('a pass', () => {
  it('looks at issues with live runs before the rest, so a slow look elsewhere does not hold them', async () => {
    const where = world([
      [1, 'morgan'],
      [2, 'morgan'],
    ]);
    await putRun(where, {
      ...begin(graph.workflows.router!, { id: 'router-2', subject: makeIssueSubject(2), started: at(0) }),
      status: 'waiting',
      waiting: { on: 'engine' },
    });
    await Effect.runPromise(
      Effect.flatMap(Store, s => s.trace('router-2', { at: at(9), step: 'router', saved: { status: 'waiting' } })).pipe(
        Effect.provide(fileStore(where.data))
      )
    );
    const slowLook = Effect.runSync(Deferred.make<void>());
    const stalled = spySubjects((tag, subject) =>
      tag === 'subject.read' && subject?.id === '1'
        ? Effect.andThen(Deferred.succeed(slowLook, undefined), Effect.never)
        : undefined
    ).pipe(Layer.provideMerge(makeFolderLayer(where.tracker)));
    const layer = Layer.mergeAll(
      stalled,
      fileStore(where.data),
      hostSandbox(where.origin),
      replaySession([turn({ kind: 'comment', body: 'Routed.' })])
    );
    const one = { ...graph, limits: { ...graph.limits, parallel: 1 } };
    await Effect.runPromise(
      Effect.raceFirst(scanIssuesAndRunningRuns(one), Deferred.await(slowLook)).pipe(
        Effect.ignore,
        Effect.provide(layer)
      )
    );
    expect((await runs(where)).find(r => r.id === 'router-2')!.status).toBe('done');
  });

  it('reads the tracker again after a write in the pass, so later looks see it', async () => {
    const where = world([
      [1, 'morgan'],
      [2, 'morgan'],
      [3, 'morgan'],
    ]);
    where.label(1);
    where.label(2);
    const asked: string[] = [];
    const counted = spySubjects(tag => void asked.push(tag)).pipe(Layer.provideMerge(makeFolderLayer(where.tracker)));
    const layer = Layer.mergeAll(
      counted,
      fileStore(where.data),
      hostSandbox(where.origin),
      replaySession([turn({ kind: 'label', add: ['size/S'] }), turn({ kind: 'label', add: ['size/M'] })])
    );
    await takeStarts(where, services(where, []).run, graph);
    const one = { ...graph, limits: { ...graph.limits, parallel: 1 } };
    const done = await Effect.runPromise(scanIssuesAndRunningRuns(one).pipe(Effect.provide(layer)));
    expect(done.map(r => [readIssueNumber(r.subject), r.status])).toEqual([
      [1, 'done'],
      [2, 'done'],
    ]);
    expect({
      finds: asked.filter(tag => tag === 'subjects.find').length,
      reads: asked.filter(tag => tag === 'subject.read').length,
    }).toEqual({ finds: 3, reads: 10 });
  });
});

describe('who hears a comment directly', () => {
  it.each([
    ['with a router, its runs hear a comment', graph, 'router', true],
    ['with a router, other workflows hear a comment only through it', graph, 'issue', false],
    ['without a router, every workflow hears a comment', plain, 'issue', true],
  ] as const)('%s', (_, g, name, heard) => {
    expect(isDeliveredTo(g, name)).toBe(heard);
  });
});

describe('checkout preparation', () => {
  const question = 'Which way?';
  const put = (where: ReturnType<typeof world>, ...rs: Run[]) =>
    Effect.runPromise(
      Effect.forEach(rs, r => Effect.flatMap(Store, s => s.put(r))).pipe(Effect.provide(fileStore(where.data)))
    );
  const earlier = (id: string, s: number, branch?: string, workflow = 'issue', n = 2): Run => ({
    ...begin(graph.workflows[workflow]!, { id, subject: makeIssueSubject(n), started: at(s) }),
    status: 'done',
    ...(branch && { checkout: { base: 'main', branch } }),
  });
  const pullAt = (where: ReturnType<typeof world>, n: number, branch: string, state = 'closed') => {
    writeIssueAt(
      issuePath(where.tracker, n),
      `---\ntitle: Pull ${n}\nstate: ${state}\nauthor: agentgraph[bot]\n---\n\nCloses #2\n`
    );
    writeIssueAt(issuePath(where.tracker, n, 'pull.json'), JSON.stringify({ branch, base: 'main', head: 'abc' }));
  };
  const drive = async (
    where: ReturnType<typeof world>,
    g: Graph = graph,
    more: Partial<Run> = {},
    sandbox?: Layer.Layer<Sandbox>,
    spy?: Parameters<typeof spySubjects>[0]
  ) => {
    await put(where, {
      ...begin(g.workflows.issue!, { id: 'issue-2', subject: makeIssueSubject(2), started: at(5) }),
      ...more,
    });
    await run(where, [turn({ kind: 'ask', question })], syncIssue(g, { issue: 2, marked: true }), sandbox, spy);
    return (await runs(where)).find(r => r.id === 'issue-2')!;
  };
  const two = () =>
    world([
      [1, 'morgan'],
      [2, 'morgan'],
    ]);

  it('keeps a branch the run already checked out, even when its pull request closed and the ref exists', async () => {
    const where = two();
    git(where.origin, 'branch', 'agentgraph/2', 'main');
    pullAt(where, 5, 'agentgraph/2');
    await put(where, earlier('old', 1, 'agentgraph/2'));
    const r = await drive(where, graph, { checkout: { base: 'main', branch: 'agentgraph/2' } });
    expect([r.status, r.checkout?.branch, r.feedback]).toEqual(['waiting', 'agentgraph/2', undefined]);
  });

  it('reuses the branch of an earlier attempt whose pull request is still open', async () => {
    const where = two();
    pullAt(where, 5, 'agentgraph/2-5', 'open');
    await put(where, earlier('old', 1, 'agentgraph/2-5'));
    const r = await drive(where);
    expect([r.status, r.checkout]).toEqual(['waiting', { base: 'main', branch: 'agentgraph/2-5' }]);
  });

  it('skips suffixes a run, a subject or a ref already uses after a closed pull request', async () => {
    const where = two();
    pullAt(where, 5, 'agentgraph/2');
    pullAt(where, 6, 'agentgraph/2-3', 'merged');
    git(where.origin, 'branch', 'agentgraph/2-4', 'main');
    await put(where, earlier('old', 1, 'agentgraph/2'), earlier('other', 2, 'agentgraph/2-2', 'triage', 1));
    const r = await drive(where);
    expect(r.checkout).toEqual({ base: 'main', branch: 'agentgraph/2-5' });
  });

  it('keeps the closed pull request decision while it tries suffixes, reading it once through the engine', async () => {
    const where = two();
    pullAt(where, 5, 'agentgraph/2');
    git(where.origin, 'branch', 'agentgraph/2-2', 'main');
    await put(where, earlier('old', 1, 'agentgraph/2'));
    const reopening = Layer.effect(
      Sandbox,
      Effect.map(Sandbox, s => ({
        ...s,
        readHead: (input: Parameters<typeof s.readHead>[0]) =>
          Effect.tap(s.readHead(input), () => Effect.sync(() => pullAt(where, 5, 'agentgraph/2', 'open'))),
      }))
    ).pipe(Layer.provide(hostSandbox(where.origin)));
    const reads: string[] = [];
    const r = await drive(where, graph, {}, reopening, (tag, subject) => {
      if (tag === 'subject.read' && subject?.id === '5') reads.push(subject.id);
    });
    const prompt = readTrace(where.data, r.id).flatMap(t => ('prompt' in t ? [t.prompt.prompt] : []))[0];
    expect([
      r.checkout,
      prompt?.includes('Pull request #5 from agentgraph/2 was closed without merging'),
      reads,
    ]).toEqual([{ base: 'main', branch: 'agentgraph/2-3' }, true, ['5']]);
  });

  it('counts a ref read that fails as a free suffix', async () => {
    const where = two();
    pullAt(where, 5, 'agentgraph/2');
    git(where.origin, 'branch', 'agentgraph/2-2', 'main');
    await put(where, earlier('old', 1, 'agentgraph/2'));
    const failing = Layer.effect(
      Sandbox,
      Effect.map(Sandbox, s => ({ ...s, readHead: () => Effect.fail(makeInfraError('no ref')) }))
    ).pipe(Layer.provide(hostSandbox(where.origin)));
    const r = await drive(where, graph, {}, failing);
    expect(r.checkout).toEqual({ base: 'main', branch: 'agentgraph/2-2' });
  });

  it('takes the template branch without a ref test when no earlier attempt exists', async () => {
    const where = two();
    git(where.origin, 'branch', 'agentgraph/2', 'main');
    const r = await drive(where);
    expect([r.status, r.checkout]).toEqual(['waiting', { base: 'main', branch: 'agentgraph/2' }]);
  });

  it('picks the newest earlier attempt of the same workflow that started before and has a branch', async () => {
    const where = two();
    await put(
      where,
      earlier('a', 1, 'other/2', 'triage'),
      earlier('b', 2, 'agentgraph/2-6'),
      earlier('c', 3, 'agentgraph/2-7'),
      earlier('d', 4),
      earlier('e', 9, 'agentgraph/2-9')
    );
    const r = await drive(where);
    expect(r.checkout).toEqual({ base: 'main', branch: 'agentgraph/2-7' });
  });

  it('reads no extra open listing for a run that stacks on nothing when the graph stacks', async () => {
    const countListings = async (g: Graph) => {
      let listings = 0;
      const r = await drive(two(), g, {}, undefined, (tag, _, filter) => {
        if (tag === 'subjects.find' && JSON.stringify(filter) === '{"state":"open"}') listings++;
      });
      return [r.status, listings];
    };
    expect(await countListings(graph)).toEqual(await countListings({ ...graph, stacks: false }));
  });

  it.each([
    ['without a default branch read', { find: () => Effect.succeed([]) }, 'agentgraph/{issue}'],
    ['without a subject lookup when no branch is named', {}, undefined],
  ])('prepares a checkout from the workflow base %s, reading no default branch', async (_, more, template) => {
    let bases = 0;
    const handlers = makeSubjectHandlers({
      read: () => Effect.die('unused'),
      ...(template === undefined && {
        base: () => Effect.sync(() => void bases++).pipe(Effect.as('main')),
      }),
      ...more,
    });
    const prepared = await handlers['checkout.base']!.hook(
      {
        workflow: 'issue',
        run: 'issue-2',
        stacks: false,
        ...(template && { template }),
        base: 'dev',
        issue: { number: 2, title: 'Two', body: '', state: 'open', labels: [], author: 'morgan', url: 'u' },
        runs: [],
        taken: [],
        issues: [],
        tried: [],
      },
      { subject: makeIssueSubject(2) } as RequestHost
    );
    expect([prepared, bases]).toEqual([{ base: 'dev', ref: 'dev', ...(template && { branch: 'agentgraph/2' }) }, 0]);
  });

  it('checks out from the base the workflow sets', async () => {
    const where = two();
    git(where.origin, 'branch', 'dev', 'main');
    const g = { ...graph, workflows: { ...graph.workflows, issue: { ...graph.workflows.issue!, base: 'dev' } } };
    const r = await drive(where, g);
    expect([r.status, r.checkout]).toEqual(['waiting', { base: 'dev', branch: 'agentgraph/2' }]);
  });
});

describe('holds', () => {
  const hold = async (where: ReturnType<typeof world>, g: Graph = graph, more: Partial<Run> = {}, n = 2) => {
    const waiting = {
      ...begin(g.workflows.issue!, { id: `issue-${n}`, subject: makeIssueSubject(n), started: at(5) }),
      ...more,
    };
    await Effect.runPromise(Effect.flatMap(Store, s => s.put(waiting)).pipe(Effect.provide(fileStore(where.data))));
    await run(where, [turn({ kind: 'ask', question: 'Which way?' })], syncIssue(g, { issue: n, marked: true }));
    const r = (await runs(where)).find(r => r.id === `issue-${n}`)!;
    return [r.status, r.waiting && 'why' in r.waiting ? r.waiting.why : r.reason];
  };
  const issueAt = (where: ReturnType<typeof world>, n: number, state: string, body = '') =>
    writeIssueAt(
      issuePath(where.tracker, n),
      `---\ntitle: Issue ${n}\nstate: ${state}\nauthor: morgan\n---\n\n${body}\n`
    );
  const pullAt = (where: ReturnType<typeof world>, n: number, branch: string, state: string) => {
    writeIssueAt(
      issuePath(where.tracker, n),
      `---\ntitle: Pull ${n}\nstate: ${state}\nauthor: agentgraph[bot]\n---\n\nWork.\n`
    );
    writeIssueAt(issuePath(where.tracker, n, 'pull.json'), JSON.stringify({ branch, base: 'main', head: 'abc' }));
  };
  const done = (id: string, workflow: string, s: number, branch: string): Run => ({
    ...begin(graph.workflows[workflow]!, { id, subject: makeIssueSubject(1), started: at(s) }),
    status: 'done',
    checkout: { base: 'main', branch },
  });

  it('holds nothing without a branch template or when the subject is not open', async () => {
    const where = world([
      [1, 'morgan'],
      [2, 'morgan'],
      [3, 'morgan'],
    ]);
    appendIssueAt(issuePath(where.tracker, 2), '\nDepends on #1\n');
    const plainIssue = { ...graph.workflows.issue! };
    delete plainIssue.branch;
    expect(await hold(where, { ...graph, workflows: { ...graph.workflows, issue: plainIssue } })).toEqual([
      'waiting',
      'Which way?',
    ]);
    issueAt(where, 3, 'closed', 'Depends on #1');
    expect(await hold(where, graph, {}, 3)).toEqual(['waiting', 'Which way?']);
  });

  it('counts a stack parent that is itself a merged pull request as landed', async () => {
    const where = world([[2, 'morgan']]);
    appendIssueAt(issuePath(where.tracker, 2), '\nStacks on #1\n');
    pullAt(where, 1, 'feature', 'merged');
    expect(await hold(where)).toEqual(['waiting', 'Which way?']);
  });

  it('looks up the newest run of any workflow on a closed stack parent', async () => {
    const where = world([[2, 'morgan']]);
    appendIssueAt(issuePath(where.tracker, 2), '\nStacks on #1\n');
    issueAt(where, 1, 'closed', 'Done.');
    pullAt(where, 3, 'agentgraph/1', 'closed');
    pullAt(where, 4, 'other/1', 'merged');
    await Effect.runPromise(
      Effect.forEach([done('old', 'issue', 1, 'agentgraph/1'), done('new', 'triage', 2, 'other/1')], r =>
        Effect.flatMap(Store, s => s.put(r))
      ).pipe(Effect.provide(fileStore(where.data)))
    );
    expect(await hold(where)).toEqual(['waiting', 'Which way?']);
  });

  it('counts a stack parent it cannot read as landed', async () => {
    const where = world([[2, 'morgan']]);
    appendIssueAt(issuePath(where.tracker, 2), '\nStacks on #99\n');
    expect(await hold(where)).toEqual(['waiting', 'Which way?']);
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('boom');
      },
    ],
    ['dies', () => Effect.die('boom')],
  ])('counts a stack parent as landed when its branch lookup %s', async (_, find) => {
    const makeIssue = (n: number, state: 'open' | 'closed', more = {}) => ({
      number: n,
      title: `Issue ${n}`,
      body: '',
      state,
      labels: [],
      author: 'morgan',
      url: `https://example.com/${n}`,
      ...more,
    });
    const r = begin(graph.workflows.issue!, { id: 'issue-2', subject: makeIssueSubject(2), started: at(5) });
    const holds = await readCheckoutWait(
      { run: { id: r.id, instance: 'app' }, spend: { usd: 0, input: 0, output: 0 }, minutes: 1 },
      {
        subject: r.subject,
        tracker: { plugin: 'folder' },
        call: async request => {
          if (request._tag === engine.readInstances._tag)
            return [{ name: 'app', branches: { issue: 'agentgraph/{issue}' }, stacks: true }] as never;
          if (request._tag === engine.readRun._tag) return { run: r } as never;
          if (request._tag === engine.listRuns._tag) return [r] as never;
          throw new Error(`unexpected request ${request._tag}`);
        },
      },
      () => ({
        read: n =>
          Effect.succeed({ ...makeIssue(n, n === 1 ? 'closed' : 'open', n === 2 ? { stacksOn: 1 } : {}), events: [] }),
        find: filter =>
          filter.branch
            ? (find() as Effect.Effect<never, TrackerError>)
            : Effect.succeed([makeIssue(2, 'open', { stacksOn: 1 })]),
      })
    );
    expect(holds).toBeUndefined();
  });

  it('keeps a dependency hold after checkout but drops the stack hold', async () => {
    const where = world([
      [1, 'morgan'],
      [2, 'morgan'],
      [3, 'morgan'],
    ]);
    appendIssueAt(issuePath(where.tracker, 2), '\nDepends on #1\nStacks on #3\n');
    expect(await hold(where, graph, { checkout: { base: 'main', branch: 'agentgraph/2' } })).toEqual([
      'waiting',
      'until #1 closes',
    ]);
  });

  it('joins reasons with "and" inside the wait and "; " after it', async () => {
    const where = world([
      [1, 'morgan'],
      [2, 'morgan'],
      [3, 'morgan'],
      [4, 'morgan'],
    ]);
    appendIssueAt(issuePath(where.tracker, 2), '\nDepends on #1\nStacks on #3\n');
    expect(await hold(where)).toEqual(['waiting', 'until #1 closes and #3 has a pull request']);
    issueAt(where, 5, 'closed', 'Done.');
    appendIssueAt(issuePath(where.tracker, 4), '\nDepends on #1\nStacks on #5\n');
    expect(await hold(where, graph, {}, 4)).toEqual([
      'waiting',
      'until #1 closes; #5, which it stacks on, closed without a merged pull request',
    ]);
  });
});
