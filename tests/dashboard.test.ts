import { appendFileSync, cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Effect, Schema } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';
import { startStudioServer } from './studio.ts';
import { seeded } from './fixtures.ts';
import { removeAfter } from './world.ts';
import { ensureInstance } from '../src/instance.ts';
import { makeInstanceHost } from '../src/engine.ts';
import { PageData, ReadRunFacts, readPlugins } from '../src/plugin.ts';
import { findIssueDir, writeIssueFile, makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import { DashboardSettings } from '../examples/plugins/dashboard/data.ts';
import dashboard from '../examples/plugins/dashboard/dashboard.ts';
import { readDashboard } from '../examples/plugins/dashboard/read.ts';
import { makePageHost } from '../studio/plugins.ts';
import { makeRun, makeIssueSubject } from './kit.ts';
import type { RunRecord } from '../src/record.ts';

const folders: string[] = [];
const makeData = () => {
  const data = mkdtempSync(join(tmpdir(), 'dashboard-'));
  folders.push(data);
  return data;
};
afterEach(() => folders.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })));

const now = new Date('2026-11-09T12:00:00Z');
const examplesConfig = join(import.meta.dirname, '../examples/plugins/agentgraph.config.ts');

const readWidgets = (data: PageData) => data.views.flatMap(view => (view.view === 'days' ? [view] : []));
const readFirstWidgetRows = (data: PageData) =>
  readWidgets(data)[0]!
    .rows.filter(row => row.value)
    .map(row => row.series);
const read = (settings: typeof DashboardSettings.Type, host: Parameters<typeof makePageHost>[0] & { data: string }) =>
  readDashboard(settings, { ...makePageHost(host, 'dashboard'), files: { dir: host.data } }, now);
const makeSettings = () =>
  Schema.decodeUnknownSync(DashboardSettings)({
    widgets: [
      ...['runs', 'checks', 'tokens', 'cost'].map(source => ({
        title: source,
        type: 'table',
        source,
        days: 2,
        workflow: 'issue',
        step: 'build',
      })),
      { title: 'issues', type: 'line', source: 'issues', days: 2 },
    ],
  });

const makeTracker = async (events: { kind: string; at: string }[]) => {
  const tracker = makeData();
  const n = await writeIssueFile(tracker, { title: 'Trend', author: 'morgan', labels: [] }, '');
  writeFileSync(
    join(findIssueDir(tracker, n), 'events.jsonl'),
    events
      .map(
        (e, i) => `${JSON.stringify({ id: `${n}-${i}`, issue: n, actor: 'morgan', bot: false, trusted: true, ...e })}\n`
      )
      .join('')
  );
  return {
    layer: makeFolderLayer(tracker, 'morgan', ['morgan']),
    origin: { origin: join(tracker, 'origin.git'), local: true },
  };
};

it('keeps check and usage facts separate for matching run ids in different instances', async () => {
  const first = makeData();
  const second = makeData();
  const facts = [
    { data: first, pass: true, input: 12, usd: 0.5 },
    { data: second, pass: false, input: 30, usd: 2 },
  ];
  facts.forEach(({ data, pass, input, usd }) => {
    const dir = join(data, 'r1');
    mkdirSync(dir);
    writeFileSync(
      join(dir, 'run.json'),
      JSON.stringify(makeRun({ id: 'r1', workflow: 'issue', step: 'build', started: '2026-11-09T01:00:00Z' }))
    );
    writeFileSync(
      join(dir, 'checks.jsonl'),
      JSON.stringify({
        at: '2026-11-09T01:00:00Z',
        step: 'build',
        check: { check: 'tests', pass, ms: 0 },
        version: 'v1',
        usd: 0,
      }) + '\n'
    );
    writeFileSync(
      join(dir, 'trace.jsonl'),
      JSON.stringify({
        at: '2026-11-09T01:00:00Z',
        step: 'build',
        sessionEvent: { type: 'usage', input, output: 1, usd },
      }) + '\n'
    );
  });
  const snapshots = await Promise.all(facts.map(({ data }) => read(makeSettings(), makeInstanceHost({ data }))));
  expect(
    snapshots.map(snapshot =>
      readWidgets(snapshot)
        .slice(1, 4)
        .map(widget => widget.rows.filter(row => row.value).map(row => [row.series, row.value]))
    )
  ).toEqual([
    [
      [['pass', 1]],
      [
        ['input', 12],
        ['output', 1],
      ],
      [['USD', 0.5]],
    ],
    [
      [['fail', 1]],
      [
        ['input', 30],
        ['output', 1],
      ],
      [['USD', 2]],
    ],
  ]);
});

it('aggregates current run cohorts and dated events, with missing cost counted', async () => {
  const data = makeData();
  const run = join(data, 'r1');
  mkdirSync(run);
  writeFileSync(
    join(run, 'run.json'),
    JSON.stringify(
      makeRun({ id: 'r1', workflow: 'issue', step: 'build', status: 'done', started: '2026-10-01T00:00:00Z' })
    )
  );
  writeFileSync(
    join(run, 'checks.jsonl'),
    [
      {
        at: '2026-11-08T00:00:00Z',
        step: 'build',
        check: { check: 'tests', pass: false, ms: 0 },
        version: 'v1',
        usd: 0,
      },
      {
        at: '2026-11-09T12:00:00Z',
        step: 'build',
        check: { check: 'tests', pass: true, ms: 0 },
        version: 'v1',
        usd: 0,
      },
      {
        at: '2026-11-09T13:00:00Z',
        step: 'build',
        check: { check: 'tests', pass: true, ms: 0 },
        version: 'v1',
        usd: 0,
      },
      {
        at: '2026-11-07T23:59:59Z',
        step: 'build',
        check: { check: 'tests', pass: true, ms: 0 },
        version: 'v1',
        usd: 0,
      },
      {
        at: '2026-11-09T01:00:00Z',
        step: 'review',
        check: { check: 'tests', pass: true, ms: 0 },
        version: 'v1',
        usd: 0,
      },
    ]
      .map(row => JSON.stringify(row))
      .join('\n') + '\n'
  );
  writeFileSync(
    join(run, 'trace.jsonl'),
    [
      { at: '2026-11-08T00:00:00Z', step: 'build', sessionEvent: { type: 'usage', input: 10, output: 5, usd: 0.25 } },
      { at: '2026-11-09T01:00:00Z', step: 'build', sessionEvent: { type: 'usage', input: 20, output: 7 } },
      { at: '2026-11-09T01:00:00Z', step: 'review', sessionEvent: { type: 'usage', input: 999, output: 999, usd: 99 } },
    ]
      .map(row => JSON.stringify(row))
      .join('\n') + '\n'
  );
  const tracker = await makeTracker([
    { kind: 'comment', at: '2026-11-08T10:00:00Z' },
    { kind: 'closed', at: '2026-11-09T10:00:00Z' },
    { kind: 'label', at: '2026-11-09T10:00:00Z' },
    { kind: 'comment', at: '2026-11-01T10:00:00Z' },
  ]);
  const snapshot = await read(makeSettings(), makeInstanceHost({ data }, tracker));
  expect(Schema.is(PageData)(snapshot)).toBe(true);
  expect(
    readWidgets(snapshot).map(widget => ({
      total: widget.total,
      sum: widget.rows.reduce((sum, row) => sum + row.value, 0),
      skipped: widget.skipped,
    }))
  ).toEqual([
    { total: 'runs', sum: 0, skipped: undefined },
    { total: 'checks', sum: 2, skipped: undefined },
    { total: 'tokens', sum: 42, skipped: undefined },
    { total: 'cost', sum: 0.25, skipped: { count: 1, why: 'Usage events without a reported USD cost' } },
    { total: 'issues', sum: 2, skipped: undefined },
  ]);
  expect(readWidgets(snapshot)[1]!.rows.filter(row => row.value)).toEqual([
    { day: '2026-11-08', series: 'fail', value: 1 },
    { day: '2026-11-09', series: 'pass', value: 1 },
  ]);
  expect(JSON.stringify(snapshot)).not.toContain(data);
});

it('reads the tracker once per window while its last read is fresh', async () => {
  const host = makeInstanceHost({ data: makeData() });
  const cursors: string[] = [];
  const tracker = { readEvents: (cursor: string) => Effect.sync(() => (cursors.push(cursor), [])) };
  const readTwice = () =>
    readDashboard(
      makeSettings(),
      { ...makePageHost({ ...host, tracker }, 'dashboard'), files: { dir: host.data } },
      now
    );
  await readTwice();
  await readTwice();
  expect(cursors).toEqual(['2026-11-07T00:00:00.000Z']);
});

it('serves the example page, reuses settings and reads a changed run', async () => {
  const data = makeData();
  const host = { ...makePageHost(makeInstanceHost({ data }), 'dashboard'), data, env: {} };
  const { pages } = await readPlugins([dashboard], {
    dashboard: { widgets: [{ title: 'runs', type: 'table', source: 'runs', days: 2 }] },
  });
  expect(Object.keys(pages)).toEqual(['dashboard']);
  const run = join(data, 'r1');
  mkdirSync(run);
  const writeRun = (status: RunRecord['status']) =>
    writeFileSync(
      join(run, 'run.json'),
      JSON.stringify(makeRun({ id: 'r1', workflow: 'issue', step: 'build', status, started: new Date().toISOString() }))
    );
  writeRun('waiting');
  const before = (await pages.dashboard!.read(host)) as PageData;
  writeRun('done');
  const after = (await pages.dashboard!.read(host)) as PageData;
  expect([before, after].map(readFirstWidgetRows)).toEqual([['waiting'], ['done']]);
});

const atHour = (hour: number) => `2026-11-09T${String(hour).padStart(2, '0')}:00:00.000Z`;

it('keeps waiting transitions and clears in projected trace facts', async () => {
  const data = makeData();
  mkdirSync(join(data, 'r1'));
  writeFileSync(
    join(data, 'r1', 'run.json'),
    JSON.stringify(makeRun({ id: 'r1', started: atHour(1), ended: atHour(6), status: 'done' }))
  );
  writeFileSync(
    join(data, 'r1', 'trace.jsonl'),
    [
      { at: atHour(1), step: 'build', inputs: { since: atHour(1) } },
      { at: atHour(2), step: 'build', saved: { status: 'waiting' } },
      { at: atHour(3), step: 'build', saved: { waiting: { why: 'policy' } } },
      { at: atHour(4), step: 'build', saved: {}, cleared: ['waiting'] },
      { at: atHour(5), step: 'build', saved: { status: 'running' } },
    ]
      .map(row => `${JSON.stringify(row)}\n`)
      .join('')
  );
  const settings = Schema.decodeUnknownSync(DashboardSettings)({
    widgets: [{ title: 'waits', type: 'table', source: 'waiting', days: 1 }],
  });
  const facts = await makePageHost(makeInstanceHost({ data }), 'dashboard').call(ReadRunFacts, { id: 'r1' });
  expect(facts.trace[2]).toEqual({ at: atHour(3), step: 'build', saved: { waiting: true } });
  expect(facts.trace[3]).toEqual({ at: atHour(4), step: 'build', saved: {}, cleared: ['waiting'] });
  const snapshot = await read(settings, makeInstanceHost({ data }));
  expect(readWidgets(snapshot)[0]!.rows.filter(row => row.value)).toEqual([
    { day: '2026-11-09', series: 'minutes', value: 120 },
  ]);
});

it('counts what people did during fully recorded runs and how long runs waited for them', async () => {
  const data = makeData();
  const comment = (id: string, hour: number) => ({
    at: atHour(hour),
    step: 'build',
    event: { id, issue: 7, kind: 'comment', actor: 'morgan', bot: false, trusted: true, at: atHour(hour) },
  });
  const write = (id: string, trace: object[]) => {
    mkdirSync(join(data, id));
    writeFileSync(
      join(data, id, 'run.json'),
      JSON.stringify(
        makeRun({
          id,
          subject: makeIssueSubject(7),
          workflow: 'issue',
          step: 'build',
          status: 'waiting',
          started: atHour(1),
        })
      )
    );
    writeFileSync(join(data, id, 'trace.jsonl'), trace.map(row => `${JSON.stringify(row)}\n`).join(''));
  };
  write('r1', [
    { at: atHour(1), step: 'build', inputs: { since: atHour(1) } },
    comment('c1', 1),
    { at: atHour(2), step: 'build', saved: { status: 'waiting', reason: 'Ship?' } },
  ]);
  write('r2', [{ at: atHour(1), step: 'build', inputs: { since: atHour(1) } }, comment('c1', 1), comment('c2', 3)]);
  write('r3', [comment('c3', 3)]);
  const settings = Schema.decodeUnknownSync(DashboardSettings)({
    widgets: [
      { title: 'people', type: 'table', source: 'humans', days: 1 },
      { title: 'waits', type: 'table', source: 'waiting', days: 1 },
    ],
  });
  const snapshot = await read(settings, makeInstanceHost({ data }, await makeTracker([])));
  expect(
    readWidgets(snapshot).map(w => [
      w.rows.filter(row => row.value).map(row => [row.series, row.value]),
      w.skipped?.count,
    ])
  ).toEqual([
    [[['comments', 2]], 1],
    [[['minutes', 600]], 1],
  ]);
});

it.each([
  [{ source: 'unknown' }, '"waiting"\n  at ["widgets"][0]["source"]'],
  [{ type: 'pie' }, '"table"\n  at ["widgets"][0]["type"]'],
  [{ days: 0 }, 'between 1 and 90\n  at ["widgets"][0]["days"]'],
  [{ days: 91 }, 'between 1 and 90\n  at ["widgets"][0]["days"]'],
  [{ days: 1.5 }, 'an integer\n  at ["widgets"][0]["days"]'],
  [{ extra: true }, 'no excess property\n  at ["widgets"][0]["extra"]'],
  [
    { source: 'issues', workflow: 'issue' },
    'widget "Runs" sets workflow, but issues widgets take no workflow or step\n  at ["widgets"][0]',
  ],
])('rejects unknown or unbounded widget input: %j', (invalid, why) => {
  expect(() =>
    Schema.decodeUnknownSync(DashboardSettings, { onExcessProperty: 'error' })({
      widgets: [{ title: 'Runs', type: 'line', source: 'runs', days: 7, ...invalid }],
    })
  ).toThrow(why);
});

it('shows a wrong widget field as a warning and no widgets without settings on the page', async () => {
  const host = makeInstanceHost({ data: makeData() });
  const views = await Promise.all(
    [{ widgets: [{ title: 'Issues', type: 'line', source: 'issues', days: 2, step: 'build' }] }, undefined].map(
      async settings => (await read(settings as typeof DashboardSettings.Type, host)).views
    )
  );
  expect(views).toEqual([
    [
      {
        view: 'text',
        tone: 'warn',
        text: 'plugins.dashboard: widget "Issues" sets step, but issues widgets take no workflow or step\n  at ["widgets"][0]',
      },
    ],
    [{ view: 'text', text: 'No widgets configured in plugins.dashboard.widgets.', tone: 'muted' }],
  ]);
});

it('skips a malformed run and issues without a tracker', async () => {
  const data = makeData();
  mkdirSync(join(data, 'r1'));
  const readNow = () => read(makeSettings(), makeInstanceHost({ data }));
  writeFileSync(join(data, 'r1/run.json'), JSON.stringify(makeRun({ id: 'r1', workflow: 'issue', started: 'x' })));
  const before = await readNow();
  writeFileSync(join(data, 'r1/run.json'), '{');
  expect(await readNow()).toEqual(before);
  expect(readWidgets(before).at(-1)!.skipped).toEqual({
    count: 1,
    why: 'Tracker unread: this studio serves no tracker',
  });
});

it('serves the example page and refreshes it through the existing change path', async () => {
  const graph = makeData();
  const data = makeData();
  const tracker = await makeTracker([{ kind: 'comment', at: new Date().toISOString() }]);
  mkdirSync(join(data, 'r1'), { recursive: true });
  writeFileSync(
    join(graph, 'settings.yaml'),
    JSON.stringify({
      plugins: {
        dashboard: {
          widgets: [
            { title: 'runs', type: 'table', source: 'runs', days: 2 },
            { title: 'issues', type: 'table', source: 'issues', days: 2 },
          ],
        },
      },
    })
  );
  const writeRun = (status: RunRecord['status']) =>
    writeFileSync(
      join(data, 'r1/run.json'),
      JSON.stringify(makeRun({ id: 'r1', workflow: 'issue', step: 'build', status, started: new Date().toISOString() }))
    );
  writeRun('waiting');
  vi.stubEnv('AGI_STUDIO_DIR', graph);
  vi.stubEnv('AGI_STUDIO_DATA', data);
  vi.stubEnv('AGI_STUDIO_TRACKER', dirname(tracker.origin.origin));
  vi.stubEnv('AGENTGRAPH_CONFIG', examplesConfig);
  const { server, base } = await startStudioServer();
  try {
    expect(await (await fetch(`${base}/@id/__x00__virtual:served`)).text()).not.toContain('"message"');
    const manifest = await (await fetch(`${base}/@id/__x00__virtual:agentgraph-pages`)).text();
    expect(manifest).toContain('"title":"Dashboard","view":"data","href":"/plugins/dashboard"');
    expect(await (await fetch(`${base}/src/DataPage.tsx`)).text()).toContain('Days use UTC');
    const readPage = async () =>
      Schema.decodeUnknownSync(PageData)(await (await fetch(`${base}/api/plugins/dashboard/data`)).json());
    const before = await readPage();
    expect(
      readWidgets(before)[1]!
        .rows.filter(row => row.value)
        .map(row => [row.series, row.value])
    ).toEqual([['comment', 1]]);
    expect(readWidgets(before)[1]!.skipped).toBeUndefined();
    const sent = vi.spyOn(server.ws, 'send');
    writeRun('done');
    await vi.waitFor(() =>
      expect(sent).toHaveBeenCalledWith('agi:changed', { topics: expect.arrayContaining(['dashboard']) })
    );
    const after = await readPage();
    expect([before, after].map(readFirstWidgetRows)).toEqual([['waiting'], ['done']]);
  } finally {
    await server.close();
    vi.unstubAllEnvs();
  }
});

it('keeps the example page without a data folder and says no run data is served', async () => {
  const graph = makeData();
  writeFileSync(join(graph, 'settings.yaml'), 'plugins: {}\n');
  vi.stubEnv('AGI_STUDIO_DIR', graph);
  vi.stubEnv('AGI_STUDIO_DATA', undefined);
  vi.stubEnv('AGENTGRAPH_CONFIG', examplesConfig);
  const { server, base } = await startStudioServer();
  try {
    const manifest = await (await fetch(`${base}/@id/__x00__virtual:agentgraph-pages`)).text();
    expect(manifest).toContain('"href":"/plugins/dashboard"');
    expect(await (await fetch(`${base}/api/plugins/dashboard/data`)).json()).toEqual({
      views: [{ view: 'text', text: 'No instance with run data is served.', tone: 'muted' }],
    });
  } finally {
    await server.close();
    vi.unstubAllEnvs();
  }
});

const writeStatusRun = (data: string, id: string, status: RunRecord['status']) => {
  mkdirSync(join(data, id), { recursive: true });
  writeFileSync(
    join(data, id, 'run.json'),
    JSON.stringify(makeRun({ id, workflow: 'issue', step: 'build', status, started: new Date().toISOString() }))
  );
};

it('serves the example page for each served instance on its own runs', async () => {
  const { root: dir, seed } = seeded('studio-dashboard', { 'README.md': 'hello' });
  removeAfter(dir);
  const root = join(dir, 'instances');
  const graph = join(dir, 'graph');
  cpSync(join(import.meta.dirname, '../examples/starter'), graph, { recursive: true });
  appendFileSync(
    join(graph, 'settings.yaml'),
    '  dashboard:\n    widgets: [{ title: runs, type: table, source: runs, days: 2 }]\n'
  );
  const served = await Promise.all(['live', 'bench'].map(name => ensureInstance(root, name, seed)));
  for (const i of served) {
    writeFileSync(
      join(i.dir, 'instance.yaml'),
      `checkout: ${seed}\nbase: main\nowner: o\nexported: {}\ngraph: ${graph}\n`
    );
    writeStatusRun(i.data, 'r1', 'waiting');
  }
  vi.stubEnv('AGI_STUDIO_INSTANCES', JSON.stringify({ root, names: ['live', 'bench'] }));
  vi.stubEnv('AGENTGRAPH_CONFIG', examplesConfig);
  const { server, base } = await startStudioServer();
  const readPage = async (query = '') => {
    const response = await fetch(`${base}/api/plugins/dashboard/data${query}`);
    return response.ok
      ? readFirstWidgetRows(Schema.decodeUnknownSync(PageData)(await response.json()))
      : response.status;
  };
  try {
    const manifest = await (await fetch(`${base}/@id/__x00__virtual:agentgraph-pages`)).text();
    const before = [await readPage('?instance=live'), await readPage('?instance=bench')];
    const sent = vi.spyOn(server.ws, 'send');
    writeStatusRun(served[1]!.data, 'r1', 'done');
    await vi.waitFor(() =>
      expect(sent).toHaveBeenCalledWith('agi:changed', { topics: expect.arrayContaining(['bench:dashboard']) })
    );
    expect({
      pages: ['live', 'bench'].map(name => manifest.includes(`"href":"/plugins/dashboard","instance":"${name}"`)),
      before,
      after: [await readPage('?instance=live'), await readPage('?instance=bench')],
      unscoped: await readPage(),
    }).toEqual({
      pages: [true, true],
      before: [['waiting'], ['waiting']],
      after: [['waiting'], ['done']],
      unscoped: 404,
    });
  } finally {
    await server.close();
    vi.unstubAllEnvs();
  }
});
