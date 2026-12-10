import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Effect, Stream } from 'effect';
import { describe, expect, it } from 'vitest';
import { makeIssueSubject } from './kit.ts';
import { fileStore, Store } from '../src/store.ts';
import type * as TraceModule from '../studio/src/runs/trace.ts';
import { studioDir, studioModule } from './studio.ts';
import { type Run, type Trace } from '../src/record.ts';

type Row = {
  key?: string;
  at?: string;
  summary?: unknown;
  body?: { props: { r: ServedRun } };
  children?: Row[];
  raw?: unknown;
  open?: boolean;
  target?: boolean;
};
type ServedRun = {
  fixture: string;
  repo: string;
  labels: Record<string, string>;
  run: Run;
  trace: Trace[];
  pull?: string;
  branch?: string;
  data?: string;
};
Object.assign(globalThis, { location: new URL('http://localhost/runs') });
const rows = await studioModule<{
  runRow: (r: ServedRun, open?: boolean, expand?: boolean, target?: Trace) => Row;
}>('runs/rows.tsx');
const { findLineAt, findTraceLinks, makeLocatedLink, isGitHubRef, makeRunSummary, formatOutcome } =
  await studioModule<typeof TraceModule>('runs/trace.ts');
const runRow = (r: ServedRun, ...rest: [open?: boolean, expand?: boolean, target?: Trace]) =>
  rows.runRow({ ...r, ...makeRunSummary(r.run as never, r.trace) }, ...rest);
const dependency = <T>(name: string) =>
  import(
    /* @vite-ignore */ pathToFileURL(createRequire(join(studioDir, 'package.json')).resolve(name)).href
  ) as Promise<T>;
const { renderToStaticMarkup } = await dependency<{ renderToStaticMarkup: (node: unknown) => string }>(
  'react-dom/server'
);
const text = (row: Row | undefined) => renderToStaticMarkup(row?.summary).replace(/<[^>]+>/g, ' ');

const at = '2026-10-16T05:00:00.000Z';
const run: Run = {
  id: 'issue-1',
  subject: makeIssueSubject(1),
  started: at,
  workflow: 'issue',
  step: 'review',
  status: 'running',
  tries: 0,
  rounds: {},
} as Run;
const trace = [
  {
    at,
    step: 'implement',
    sessionEvent: { type: 'start', session: 's1', harness: 'pi', provider: 'litellm', model: 'gpt-6.1-sol' },
  },
  { at, step: 'implement', sessionEvent: { type: 'text', text: 'done' } },
  { at, step: 'implement', session: { id: 's1', resumed: false, ended: 'stop', usd: 0.1 } },
  { at, step: 'implement', check: { check: 'tests', pass: true, ms: 5 } },
  {
    at,
    step: 'implement',
    outcome: { kind: 'pass' },
    run: { step: 'review', status: 'running', tries: 0, rounds: {} },
  },
  { at, step: 'review', saved: { step: 'review' } },
  { at, step: 'review', sessionEvent: { type: 'start', session: 's2', harness: 'pi', model: 'smart' } },
] as Trace[];

const renderSourceRun = (subject: Run['subject']) =>
  renderToStaticMarkup(
    runRow({ fixture: 'kit/issue', repo: 'o/r', labels: {}, run: { ...run, subject } as Run, trace, branch: 'b' })
      .summary as never
  );

describe('a run as rows', () => {
  it.each([
    [{ triage: 'Edit hello.txt' }, 'Edit hello.txt'],
    [{ 'review-a': 'finding A', 'review-b': 'finding B' }, 'review-a: finding A\nreview-b: finding B'],
  ])('shows what a pass reported: %o', (reported, shown) => {
    expect(formatOutcome({ kind: 'pass', reported })).toBe(shown);
  });

  const row = runRow({ fixture: 'kit/issue', repo: 'o/r', labels: {}, run, trace }, true);

  it('labels an empty check skipped even when it does not block the workflow', () => {
    const skipped = runRow(
      {
        fixture: 'kit/issue',
        repo: 'o/r',
        labels: {},
        run,
        trace: trace.map(line =>
          'check' in line
            ? { ...line, check: { check: 'tests', pass: true, ms: 5, empty: true, findings: 'no files' } }
            : line
        ),
      },
      true
    );
    expect(text(skipped.children?.[0]?.children?.[1])).toContain('skipped');
    expect(text(skipped.children?.[0]?.children?.[1])).not.toContain('pass');
  });

  it('keeps the rows of a visit no new line reached, so only the newest visit renders again', () => {
    const make = (lines: Trace[]) => runRow({ fixture: 'kit/issue', repo: 'o/r', labels: {}, run, trace: lines }, true);
    const before = make(trace);
    const after = make([...trace, { at, step: 'review', sessionEvent: { type: 'text', text: 'more' } } as Trace]);
    expect(after.children?.[0]).toBe(before.children?.[0]);
    expect(after.children?.[1]).not.toBe(before.children?.[1]);
  });

  it('opens to its visits, each holding its sessions and the other lines, with the run in its body', () => {
    expect(row.raw).toBeUndefined();
    expect(row.body?.props.r.run).toBe(run);
    expect(row.children?.map(v => v.children?.length)).toEqual([3, 2]);
    expect(row.children?.[0]?.children?.[0]?.children?.map(c => c.raw)).toEqual(trace.slice(0, 2));
    expect(row.children?.[0]?.children?.[0]?.raw).toBe(trace[2]);
  });

  it('keeps the running session open and every trace line inspectable as raw', () => {
    const [, review] = row.children!;
    expect(review?.children?.[1]?.open).toBe(true);
    expect(row.children?.[0]?.children?.slice(1).map(c => c.raw)).toEqual(trace.slice(3, 5));
  });

  it('names the harness, provider and model a session started on', () => {
    expect(text(row.children?.[0]?.children?.[0])).toContain('pi, litellm, gpt-6.1-sol');
  });
});

describe("a run's pull request and branch", () => {
  const pr = 'https://github.com/o/r/pull/8';
  const wrote = (proposal: object, url?: string) =>
    ({ at, step: 'implement', applied: { proposal, ok: true, ...(url && { url }) } }) as Trace;

  it('is the pull request the run opened, else the one an update names, and the branch it last wrote', () => {
    const opened = wrote({ kind: 'pull_request', branch: 'agentgraph/1', base: 'main', title: 't', body: 'b' }, pr);
    expect(findTraceLinks([...trace, opened])).toEqual({ pull: pr, branch: 'agentgraph/1' });
    const status = wrote({ kind: 'comment', body: `Done.\n\nPull request: ${pr}` });
    const pushed = wrote({ kind: 'push', branch: 'agentgraph/2', message: 'm' }, 'https://github.com/o/r/commit/1');
    expect(findTraceLinks([status, pushed])).toEqual({ pull: pr, branch: 'agentgraph/2' });
    expect(
      findTraceLinks([{ ...pushed, applied: { ...(pushed as { applied: object }).applied, ok: false } } as Trace])
    ).toEqual({});
    expect(findTraceLinks(trace)).toEqual({});
  });

  it('links both from the run line, on the list and the run page', () => {
    const row = runRow({ fixture: 'kit/issue', repo: 'o/r', labels: {}, run, trace, pull: pr, branch: 'agentgraph/1' });
    const head = renderToStaticMarkup(row.summary as never);
    expect(head).toContain(`href="${pr}"`);
    expect(head).toContain('href="https://github.com/o/r/tree/agentgraph/1"');
    expect(
      renderToStaticMarkup(runRow({ fixture: 'kit/issue', repo: 'o/r', labels: {}, run, trace }).summary as never)
    ).not.toMatch(/pull\/|tree\//);
  });

  it('only links a source issue to GitHub when the saved source is GitHub', () => {
    expect(renderSourceRun({ plugin: 'github', id: '1' })).toContain('href="https://github.com/o/r/issues/1"');
    const folder = renderSourceRun(makeIssueSubject(1));
    expect(folder).not.toContain('github.com/o/r/issues/1');
    expect(folder).toContain('href="https://github.com/o/r/tree/b"');
  });

  it('shows the spend against usd-per-run, with the label that set it', () => {
    const label = { name: 'agent:usd-per-run:40', actor: 'morgan' };
    const limited = { ...run, costNote: 'of $40' };
    const lines = [...trace, { at, step: 'implement', plugin: 'limits', data: { usdPerRun: { value: 40, label } } }];
    const head = renderToStaticMarkup(
      runRow({ fixture: 'kit/issue', repo: 'o/r', labels: {}, run: limited, trace: lines }).summary as never
    );
    expect(head).toContain('of $40');
    expect(head).toContain('usd-per-run from agent:usd-per-run:40, added by morgan');
  });

  it('shows the run labels on the run line', () => {
    const labels = { arm: 'v2', model: 'luna' };
    const head = renderToStaticMarkup(
      runRow({ fixture: 'kit/issue', repo: 'o/r', labels, run, trace }).summary as never
    );
    expect(head).toMatch(/arm=v2.*model=luna/);
  });

  it('keeps the bench data dir a run was read from on its links', () => {
    const head = renderToStaticMarkup(
      runRow({ fixture: 'bench/issue', repo: '', labels: {}, run, trace, data: '/b/c/v2/data' }).summary as never
    );
    expect(head).toContain('href="/runs/issue-1?data=%2Fb%2Fc%2Fv2%2Fdata"');
  });

  it('links only web addresses, so a local tracker path stays text', () => {
    const head = renderToStaticMarkup(
      runRow({ fixture: 'kit/issue', repo: '', labels: {}, run, trace, pull: '/data/forge/1.md' }).summary as never
    );
    expect(head).toContain('/data/forge/1.md');
    expect(head).not.toContain('href="/data/forge/1.md"');
  });
});

const real = readFileSync(join(import.meta.dirname, 'fixtures', 'two-runs-trace.jsonl'), 'utf8')
  .trim()
  .split('\n')
  .map(line => JSON.parse(line) as Trace);
const findSessionRows = (trace: Trace[]) =>
  runRow({ fixture: 'kit/issue', repo: 'o/r', labels: {}, run: { ...run, status: 'done' }, trace }, true)
    .children!.flatMap(visit => visit.children!)
    .filter(row => !row.raw || 'session' in (row.raw as object));

const getLineKind = (line: object) => ['prompt', 'sessionEvent', 'session'].find(k => k in line);

describe('sessions in a trace', () => {
  it('ties each prompt, its events and its end together in an older trace without keys', () => {
    const sessions = findSessionRows(real);
    expect(sessions.map(s => s.children?.map(c => getLineKind(c.raw as object)))).toEqual([
      ['prompt', 'sessionEvent', 'sessionEvent', 'sessionEvent', 'sessionEvent'],
      ['prompt', 'sessionEvent', 'sessionEvent', 'sessionEvent', 'sessionEvent'],
      ['prompt'],
      ['prompt'],
    ]);
    expect(text(sessions[0])).toMatch(/aside .*implementor [^,]*smart .*ended stop, exit 0, \$0\.05/);
    expect(text(sessions[2])).toContain('ended before it started: provider');
    expect(text(sessions[0]).match(/ses_aside0001/g)).toHaveLength(1);
    expect(sessions[0]?.raw).toBe(real.find(l => 'session' in l));
  });

  it('says why a resume was dropped on the fresh session that replaced it', () => {
    const at = '2026-10-16T00:00:01.000Z';
    const sessions = findSessionRows([
      { at, step: 'implement', key: 'k1', prompt: { ...real.flatMap(l => ('prompt' in l ? [l.prompt] : []))[0]! } },
      {
        at,
        step: 'implement',
        key: 'k1',
        session: { id: 'g', resumed: false, dropped: 'no session f', ended: 'stop', usd: 0 },
      },
    ]);
    expect(text(sessions[0])).toContain('resume dropped: no session f');
  });

  it('reads a stored trace and shows every tool call under its session', async () => {
    const stored = await Effect.runPromise(
      Effect.flatMap(Store, store => Stream.runCollect(store.read('issue-6'))).pipe(
        Effect.provide(fileStore(join(import.meta.dirname, 'fixtures', 'session-trace')))
      )
    );
    const [session] = findSessionRows(stored);
    expect(session?.children?.map(c => getLineKind(c.raw as object))).toEqual(
      stored.map(getLineKind).filter(k => k && k !== 'session')
    );
    expect(
      session?.children?.filter(c => (c.raw as { sessionEvent?: { type: string } }).sessionEvent?.type === 'tool')
    ).toHaveLength(10);
    expect(text(session)).toMatch(/implementor [^,]*smart .*10 tool calls .*ended stop, exit 0, \$0\.04/);
  });

  it('keeps sessions that ran at once apart by their key', () => {
    const audit = real.slice(real.findIndex(l => 'prompt' in l && l.prompt.agent === 'auditor'));
    const own = audit.slice(0, audit.findIndex(l => 'session' in l) + 1).filter(l => !('check' in l));
    const judged = (key: string, check: string) =>
      own.map(l => ({ ...l, key, ...('prompt' in l && { prompt: { ...l.prompt, check }, item: `${check}.ts` }) }));
    const [a, b] = [judged('a', 'names'), judged('b', 'scope')];
    const ended = { ...own.at(-1)!, key: 'c' } as Trace;
    const sessions = findSessionRows([...a.flatMap((line, i) => [line, b[i]!]), ended] as Trace[]);
    expect(sessions).toHaveLength(3);
    expect(
      sessions
        .slice(0, 2)
        .map(s => s.children?.filter(c => c.raw !== undefined).map(c => (c.raw as { key: string }).key))
    ).toEqual([a.slice(0, -1).map(() => 'a'), b.slice(0, -1).map(() => 'b')]);
    expect(sessions.map(s => s.children?.filter(c => c.raw === undefined).map(c => [c.key, text(c).trim()]))).toEqual([
      [['output:a', 'command output']],
      [['output:b', 'command output']],
      [],
    ]);
    expect(text(sessions[1])).toMatch(/auditor .*judges scope .*on scope\.ts .*[\d.]+k? in, \d+ out .*ended stop/);
    expect(sessions[2]?.children).toEqual([]);
    expect(sessions[2]?.raw).toBe(ended);
    expect(text(sessions[2]).match(/ended/g)).toHaveLength(1);
    expect(text(sessions[2])).toContain('ended before it started: stop, exit 0');
  });
});

describe('a deep link into a run', () => {
  const pr = 'https://github.com/o/r/pull/8';
  const lines = [
    ...trace,
    { at: '2026-10-16T05:01:00.000Z', step: 'review', sessionEvent: { type: 'text', text: 'looking' } },
    {
      at: '2026-10-16T05:02:00.000Z',
      step: 'review',
      applied: { proposal: { kind: 'push', branch: 'b', message: 'm' }, ok: true, url: `${pr}/commits/1` },
    },
    {
      at: '2026-10-16T05:02:00.000Z',
      step: 'review',
      applied: {
        proposal: { kind: 'comment', body: 'Looks right.' },
        ok: true,
        url: `${pr}#issuecomment-5`,
        id: '5',
        at: '2026-10-16T05:01:59.000Z',
      },
    },
  ] as Trace[];
  const [, , push, comment] = lines.slice(-4);

  it('opens at the write stamped at that time, else the first write or line at or after it', () => {
    expect(findLineAt(lines, '2026-10-16T05:01:59.000Z')).toBe(comment);
    expect(findLineAt(lines, '2026-10-16T05:01:30.000Z')).toBe(push);
    expect(findLineAt(lines, '2026-10-16T05:00:30.000Z')).toBe(push);
    expect(findLineAt(lines, '2026-10-16T06:00:00.000Z')).toBeUndefined();
    expect(findLineAt(lines, null)).toBeUndefined();
  });

  it('highlights that line, links each write to GitHub and to itself, and points the graph at its step', () => {
    const row = runRow({ fixture: 'kit/issue', repo: 'o/r', labels: {}, run, trace: lines }, true, false, comment);
    const review = row.children!.at(-1)!;
    const shown = review.children!.find(c => c.raw === comment)!;
    expect(shown.target).toBe(true);
    expect(review.children!.filter(c => c.target)).toHaveLength(1);
    const html = renderToStaticMarkup(shown.summary);
    expect(html).toContain(`href="${pr}#issuecomment-5"`);
    expect(html).toContain('copy link');
    expect(renderToStaticMarkup(review.children!.find(c => c.raw === push)!.summary)).toContain('copy link');
    const head = renderToStaticMarkup(row.summary as never);
    expect(head).toContain(`href="/graph?run=${encodeURIComponent('kit/issue:issue-1')}&amp;step=issue%2Freview"`);
  });

  it('shows the run page without a graph, linking the graph at the deep-linked step instead', async () => {
    const { createElement } = await dependency<{ createElement: (...args: unknown[]) => unknown }>('react');
    const jotai = await dependency<{
      createStore: () => { set: (atom: object, value: unknown) => void };
      Provider: unknown;
    }>('jotai');
    const state = await studioModule<{ locationAtom: object; runAtom: (id: string) => object }>('state.ts');
    const { RunPage } = await studioModule<{ RunPage: unknown }>('runs/RunPage.tsx');
    const store = jotai.createStore();
    const query = new URLSearchParams({ at: '2026-10-16T05:01:59.000Z' });
    store.set(state.locationAtom, { path: '/runs/issue-1', query });
    store.set(state.runAtom('issue-1'), {
      value: {
        fixture: 'kit/issue',
        repo: 'o/r',
        labels: {},
        run: { ...run, step: 'merge', status: 'waiting' },
        trace: lines,
        ...makeRunSummary(run as never, lines),
      },
    });
    const html = renderToStaticMarkup(
      createElement(jotai.Provider, { store }, createElement(RunPage, { id: 'issue-1' }))
    );
    expect(html).not.toMatch(/react-flow/);
    expect(html.match(/href="\/graph\?[^"]*"/g)).toEqual([
      `href="/graph?run=${encodeURIComponent('kit/issue:issue-1')}&amp;step=issue%2Freview"`,
    ]);
    expect(html).toContain('data-target="true"');
  });

  it('opens the session that holds a targeted event', () => {
    const event = lines.find(l => 'sessionEvent' in l && l.sessionEvent.type === 'text' && l.step === 'review')!;
    const row = runRow({ fixture: 'kit/issue', repo: 'o/r', labels: {}, run, trace: lines }, true, false, event);
    const session = row.children!.at(-1)!.children!.find(c => c.children?.some(e => e.raw === event))!;
    expect(session.open).toBe(true);
    expect(session.children!.find(e => e.raw === event)?.target).toBe(true);
  });

  it('turns what locate finds into a studio link, and knows a pasted GitHub link or comment id', () => {
    expect(makeLocatedLink({ run: 'issue-2-1', step: 'review', at: '2026-10-19T15:43:05.403Z' })).toBe(
      '/runs/issue-2-1?at=2026-10-19T15:43:05.403Z'
    );
    expect(makeLocatedLink({ issue: '2' })).toBe('/runs?issue=2');
    for (const text of [`${pr}#discussion_r4315833405`, pr, 'https://github.com/o/r/issues/2', '4315833405'])
      expect(isGitHubRef(text)).toBe(true);
    for (const text of ['2', 'review', 'https://github.com/o/r', 'https://example.com/o/r/pull/8'])
      expect(isGitHubRef(text)).toBe(false);
  });

  it('shows an n/a check as n/a, not as a failed gate, and a run with no issue without a number', async () => {
    const { createElement } = await dependency<{ createElement: (...args: unknown[]) => unknown }>('react');
    const { RunResultLines, RunResultBadge } = await studioModule<{
      RunResultLines: (p: unknown) => unknown;
      RunResultBadge: (p: unknown) => unknown;
    }>('results/ResultTable.tsx');
    const props = {
      run: { key: 'import-1', at, axes: {}, results: { judge: { at, pass: false, empty: true, na: true } } },
      fields: [{ check: 'judge', field: 'pass', type: 'boolean', mode: 'warn' }],
    };
    const html = renderToStaticMarkup(createElement(RunResultLines, props));
    expect(renderToStaticMarkup(createElement(RunResultBadge, props))).toContain('>pass<');
    expect(html).toContain('all passed');
    expect(html).toContain('judge n/a');
    expect(html).not.toContain('warned');
    const { subject: _subject, ...detached } = run;
    expect(
      text(runRow({ fixture: 'kit/import', repo: 'o/r', labels: {}, run: detached as Run, trace: [] }))
    ).not.toContain('#');
  });
});

describe('a run fetched on demand', async () => {
  const { createElement } = await dependency<{ createElement: (...args: unknown[]) => unknown }>('react');
  const jotai = await dependency<{
    createStore: () => { set: (atom: object, value: unknown) => void };
    Provider: unknown;
  }>('jotai');
  const state = await studioModule<{
    runAtom: (id: string) => object;
    getRunsAtom: () => object;
    locationAtom: object;
  }>('state.ts');
  const { runAtom } = state;
  const { StepDetails } = await studioModule<{ StepDetails: unknown }>('graph/StepDetails.tsx');
  const { RunsPage } = await studioModule<{ RunsPage: unknown }>('runs/RunsPage.tsx');
  const { fixture } = await import('./fixtures.ts');
  const workflow = fixture('kit').workflows.issue!;
  const step = workflow.steps.find(s => s.name === 'implement')!;
  const checks = Object.fromEntries(step.checks.map(name => [name, { mode: 'block' }]));
  const served = { fixture: 'kit/issue', repo: 'o/r', labels: {}, run, trace, ...makeRunSummary(run as never, trace) };
  const { trace: _trace, ...listed } = served;
  const render = (state: object) => {
    const store = jotai.createStore();
    store.set(runAtom(run.id), state);
    const shown = (node: unknown) => renderToStaticMarkup(createElement(jotai.Provider, { store }, node));
    return {
      visits: shown(rows.runRow(listed as never, true).body),
      step: shown(
        createElement(StepDetails, {
          fixture: { id: 'kit/issue', workflow, checks, runs: [] },
          step,
          run: { fixture: { id: 'kit/issue', workflow, checks, runs: [] }, run, trail: [] },
        })
      ),
    };
  };

  const readAtoms = (node: unknown) => {
    const store = jotai.createStore() as ReturnType<typeof jotai.createStore> & { get: (atom: object) => unknown };
    const read = new Set<object>();
    const get = store.get.bind(store);
    store.get = atom => {
      read.add(atom);
      return get(atom);
    };
    renderToStaticMarkup(createElement(jotai.Provider, { store }, node));
    return read;
  };
  const triage = workflow.steps.find(s => s.name === 'triage')!;
  const live = { fixture: { id: 'kit/issue', workflow, checks, runs: [] }, run, trail: [] };

  it.each([
    ['implement', step, true],
    ['triage', triage, false],
  ] as const)('reads the run trace on the %s step only when it has checks', (_name, shown, reads) => {
    const read = readAtoms(createElement(StepDetails, { fixture: live.fixture, step: shown, run: live }));
    expect(read.has(runAtom(run.id))).toBe(reads);
  });

  it.each([
    ['/runs', true],
    ['/runs?gh=https://github.com/o/r/issues/1', false],
  ] as const)('shows the run list at %s only when it is asked for', (href, shows) => {
    const url = new URL(href, 'http://studio');
    const store = jotai.createStore();
    store.set(state.locationAtom, { path: url.pathname, query: url.searchParams });
    store.set(state.getRunsAtom(), { value: [] });
    const html = renderToStaticMarkup(createElement(jotai.Provider, { store }, createElement(RunsPage)));
    expect(html.includes('No runs in this data dir.')).toBe(shows);
  });

  it('shows loading while the run is fetched, with the step and its checks around it', () => {
    const { visits, step: details } = render({});
    expect(visits).toContain('aria-label="Loading"');
    expect(details).toContain('aria-label="Loading"');
    expect(details).toContain(step.checks[0]);
    expect(details).not.toContain('not run yet');
  });

  it('shows why the fetch failed with a retry, and keeps the step around it', () => {
    const { visits, step: details } = render({ failure: 'disk gone', retry: () => {} });
    expect([visits, details].map(html => /disk gone.*Retry/.test(html))).toEqual([true, true]);
    expect(details).toContain(step.checks[0]);
  });

  it('keeps the earlier run under a note when a refresh fails', () => {
    const { visits, step: details } = render({ value: served, failure: 'disk gone' });
    expect([visits, details].map(html => html.includes('Could not refresh, showing earlier data. disk gone'))).toEqual([
      true,
      true,
    ]);
    expect(visits).toContain('implement');
    expect(details).toContain('not run yet');
  });

  it('says when the run is gone', () => {
    const { visits, step: details } = render({ value: null });
    expect([visits, details].map(html => html.includes(`No run ${run.id}.`))).toEqual([true, true]);
  });

  it('keeps long proposal bodies and findings out of the list summary', () => {
    const long = 'x'.repeat(100_000);
    const failed = {
      at,
      step: 'implement',
      outcome: {
        kind: 'failed',
        checks: [{ check: 'tests', pass: false, findings: long, ms: 1 }],
        proposals: [{ ok: false, proposal: { kind: 'comment', body: long } }],
        problems: [long],
      },
      run: { step: 'implement', status: 'running', tries: 1, rounds: {} },
    };
    const found = { at, step: 'implement', check: { check: 'tests', pass: false, findings: long, ms: 1 } };
    const summary = makeRunSummary(run as never, [...trace, found, failed] as never);
    expect(JSON.stringify(summary).length).toBeLessThan(2_000);
    expect(summary.trail.map(t => t.outcome)).toEqual([{ kind: 'pass' }, { kind: 'failed', failed: 3 }]);
  });
});
