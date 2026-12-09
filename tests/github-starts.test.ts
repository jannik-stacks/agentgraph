import type { Subject } from '../src/event.ts';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { type AddressInfo, createServer as createNetServer } from 'node:net';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readDataDir, readPlugins } from '../src/plugin.ts';
import { github } from '../src/plugins/github.ts';
import { ReadTracker } from '../src/subjects.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { makeProcessArgs } from '../src/serve.ts';
import { defineFakeEngine, makeRun, tmp } from './kit.ts';
import { makeSubject } from '../src/event.ts';

const makeIssueSubject = (n: number) => makeSubject({ plugin: 'github' }, n);

const fixtures = new URL('./fixtures/remote/', import.meta.url).pathname;
const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
});
const secret = 'starts-test-secret';
const names = [
  'AGENTGRAPH_APP_ID',
  'AGENTGRAPH_APP_KEY',
  'AGENTGRAPH_APP_WEBHOOK_SECRET',
  'AGENTGRAPH_PROJECT_TOKEN',
  'AGENTGRAPH_TEST_GITHUB',
  'AGENTGRAPH_TEST_LISTEN',
];

const findFreePort = () =>
  new Promise<number>(resolve => {
    const server = createNetServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

const startFakeGithub = async () => {
  const now = new Date().toISOString();
  const calls: string[] = [];
  const pull = {
    number: 10,
    user: { login: 'carol' },
    updated_at: now,
    labels: [],
    head: { ref: 'agentgraph/3', sha: 'h', repo: { full_name: 'o/r' } },
    base: { ref: 'main' },
  };
  const replies: Record<string, unknown> = {
    'GET /app': { slug: 'helper' },
    'GET /search/issues': { items: [] },
    'GET /repos/o/r': { node_id: 'R_test' },
    'GET /repos/o/r/installation': { id: 9 },
    'POST /app/installations/9/access_tokens': { token: 'tok', expires_at: '2999-01-01T00:00:00Z' },
    'GET /repos/o/r/collaborators/carol/permission': { permission: 'admin' },
    'GET /repos/o/r/pulls': [pull],
    'GET /repos/o/r/pulls/10': pull,
    'GET /repos/o/r/issues/10': { number: 10, state: 'open', pull_request: {}, user: { login: 'carol' }, labels: [] },
    'GET /repos/o/r/commits/h/check-runs': { check_runs: [] },
    'GET /repos/o/r/commits/h/status': { statuses: [] },
    'GET /repos/o/r/pulls/10/reviews': [
      { id: 1, state: 'APPROVED', submitted_at: now, user: { login: 'carol' }, body: '' },
    ],
    'GET /repos/o/r/issues/events': [
      { event: 'labeled', actor: { login: 'carol' }, created_at: now, issue: { number: 7 }, label: { name: 'go' } },
      { id: 1, event: 'closed', actor: { login: 'carol' }, created_at: now, issue: { number: 8 } },
      { id: 2, event: 'closed', actor: { login: 'carol' }, created_at: now, issue: { number: 3 } },
    ],
    'POST /graphql': {
      data: {
        repository: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                number: 9,
                projectItems: {
                  nodes: [
                    {
                      project: { number: 1, owner: { login: 'o' } },
                      fieldValueByName: { name: 'Ready', updatedAt: now },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  };
  const server = createServer((req, res) => {
    const path = new URL(req.url!, 'http://x').pathname;
    calls.push(`${req.method} ${path}`);
    req.resume().on('end', () => {
      const reply = replies[`${req.method} ${path}`] ?? (req.method === 'GET' ? [] : {});
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, calls, replies, stop: () => new Promise(resolve => server.close(resolve)) };
};

const sendWebhook = (port: number, repo: string, key = secret) => {
  const body = JSON.stringify({ repository: { full_name: repo }, sender: { login: 'carol' } });
  return fetch(`http://127.0.0.1:${port}/github`, {
    method: 'POST',
    body,
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': `sha256=${createHmac('sha256', key).update(body).digest('hex')}`,
    },
  }).then(r => r.status);
};

const stops: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  vi.unstubAllEnvs();
});

describe('github starts', () => {
  it.each([
    ['in the engine process', async () => readPlugins([(await import('./fixtures/remote/github.ts')).default])],
    [
      'served in its own process',
      () =>
        readPlugins(
          [],
          { './github.ts': { container: { environment: names } } },
          { dir: fixtures, launch: makeProcessArgs }
        ),
    ],
  ])(
    'starts on a label, a column and a close, stops a run on a close and passes one on an approval, writes eyes and the label to the trace, and listens for webhooks, %s',
    async (_, load) => {
      const github = await startFakeGithub();
      stops.push(github.stop);
      const port = await findFreePort();
      const env = {
        AGENTGRAPH_APP_ID: '42',
        AGENTGRAPH_APP_KEY: privateKey,
        AGENTGRAPH_APP_WEBHOOK_SECRET: secret,
        AGENTGRAPH_PROJECT_TOKEN: 'user-token',
        AGENTGRAPH_TEST_GITHUB: github.url,
        AGENTGRAPH_TEST_LISTEN: String(port),
      };
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
      const work = { ...makeRun({ id: 'work', subject: makeIssueSubject(8) }), started: '2026-10-16T00:00:00.000Z' };
      const build = { ...work, id: 'build', subject: makeIssueSubject(3), status: 'waiting', branch: 'agentgraph/3' };
      const started: string[][] = [];
      const moved: unknown[] = [];
      const traced: unknown[] = [];
      defineFakeEngine({
        listRuns: ({ subject }: { subject?: Subject }) =>
          subject === undefined ? [work, build] : subject.id === '8' ? [work] : subject.id === '3' ? [build] : [],
        stopRun: ({ at: _, key: __, ...input }: { at: string; key: string }) => (
          moved.push(['stopRun', input]),
          Object.assign(build, { status: 'stopped' })
        ),
        moveRun: ({ at: _, key: __, ...input }: { at: string; key: string }) => (moved.push(['moveRun', input]), build),
        startRun: ({ workflow, subject }: { workflow: string; subject: string }) => (
          started.push([workflow, subject]),
          { ...work, id: `run-${started.length}`, workflow, subject: makeIssueSubject(Number(subject)) }
        ),
        restoreRuns: ({ runs }: { runs?: unknown[] }) => (
          github.calls.push(runs ? 'ENGINE restore' : 'ENGINE ask'),
          { needed: !github.calls.includes('ENGINE restore') }
        ),
        writeTrace: ({ id, data }: { id: string; data: unknown }) => (traced.push([id, data]), { at: '' }),
      });
      rmSync(join(Effect.runSync(readDataDir), 'plugins', 'github'), { recursive: true, force: true });
      const registry = await load();
      const host = { data: tmp('github-starts-data'), env: {} };
      const on = {
        issue: { issues: { label: 'go' } },
        board: { issues: { column: 'Ready', label: 'board' } },
        retro: { closed: {} },
      };
      const instances = [{ name: 'a', tracker: { plugin: 'github' }, repo: 'o/r', every: 60, data: host.data, on }];
      stops.push(() => registry.instancesChanged.github!({ ...host, instances: [] }));
      await registry.instancesChanged.github!({ ...host, instances });
      await vi.waitFor(() => expect(started).toHaveLength(4), { timeout: 4000 });
      const firstRead = github.calls.indexOf('GET /repos/o/r/issues/events');
      const restored = github.calls.indexOf('ENGINE restore');
      const reads = () => github.calls.filter(c => c === 'GET /repos/o/r/issues/events').length;
      const before = reads();
      const accepted = [await sendWebhook(port, 'O/R'), await sendWebhook(port, 'o/r', 'wrong')];
      await vi.waitFor(() => expect(reads()).toBeGreaterThan(before), { timeout: 3000 });
      expect([
        restored >= 0 && restored < firstRead,
        github.calls.filter(c => c === 'ENGINE restore').length,
        github.calls.filter(c => c === 'GET /repos/o/r/issues').length,
        started.toSorted(),
        traced.toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
        github.calls.filter(c => /reactions|labels/.test(c)).toSorted(),
        accepted,
        moved.map(m => JSON.stringify(m)).toSorted(),
      ]).toEqual([
        true,
        1,
        1,
        [
          ['board', '9'],
          ['issue', '7'],
          ['retro', '3'],
          ['retro', '8'],
        ],
        expect.arrayContaining([
          [expect.any(String), { kind: 'react' }],
          [expect.any(String), { kind: 'label', add: ['board'] }],
        ]),
        ['POST /repos/o/r/issues/7/reactions', 'POST /repos/o/r/issues/9/labels', 'POST /repos/o/r/issues/9/reactions'],
        [202, 401],
        [
          ['moveRun', { id: 'build', instance: 'a', reply: 10, actor: 'carol', move: 'pass' }],
          ['stopRun', { id: 'build', instance: 'a', reply: 3, actor: 'carol', why: 'closed' }],
        ].map(m => JSON.stringify(m)),
      ]);
    }
  );

  it.each([false, true, 'stale'])('discovers old labels once per poll lifetime, cursor: %s', async saved => {
    const fake = await startFakeGithub();
    stops.push(fake.stop);
    const at = '2020-01-01T00:00:00.000Z';
    const label = (id: number, actor = 'carol') => ({
      id,
      event: 'labeled',
      actor: { login: actor },
      created_at: at,
      label: { name: 'go' },
    });
    fake.replies['GET /search/issues'] = {
      items: [7, 11, 12, 13, 14].map(number => ({ number, state: 'open', labels: ['go'] })),
    };
    fake.replies['GET /repos/o/r/issues/events'] = [];
    for (const number of [7, 11, 12, 13, 14])
      fake.replies[`GET /repos/o/r/issues/${number}`] = {
        number,
        title: 'Ready issue',
        state: 'open',
        labels: ['go'],
        user: { login: 'carol' },
        html_url: `https://github.com/o/r/issues/${number}`,
      };
    fake.replies['GET /repos/o/r/issues/7/events'] = [label(70)];
    fake.replies['GET /repos/o/r/issues/11/events'] = [label(110), label(111, 'outsider')];
    fake.replies['GET /repos/o/r/issues/12/events'] = [label(120)];
    fake.replies['GET /repos/o/r/issues/13/events'] = [label(130)];
    fake.replies['GET /repos/o/r/issues/14/events'] = [label(140)];
    fake.replies['GET /repos/o/r/collaborators/outsider/permission'] = { permission: 'read' };
    for (const [name, value] of Object.entries({
      AGENTGRAPH_APP_ID: '42',
      AGENTGRAPH_APP_KEY: privateKey,
    }))
      vi.stubEnv(name, value);
    const real = globalThis.fetch;
    const windows: string[] = [];
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      const since = new URL(url).searchParams.get('since');
      if (since) windows.push(since);
      return real(url.replace('https://api.github.com', fake.url), init);
    });
    const started: unknown[] = [];
    const old = makeRun({
      id: 'old',
      workflow: 'issue',
      subject: makeIssueSubject(12),
      started: '2021-01-01T00:00:00.000Z',
    });
    const live = {
      ...old,
      id: 'live',
      status: 'running',
      subject: makeIssueSubject(13),
      started: '2019-01-01T00:00:00.000Z',
    };
    defineFakeEngine({
      listRuns: ({ subject }: { subject?: Subject }) =>
        subject === undefined ? [old, live] : subject.id === '12' ? [old] : subject.id === '13' ? [live] : [],
      restoreRuns: () => ({ needed: false }),
      startRun: (input: unknown) => (started.push(input), { ...old, id: 'new' }),
      writeTrace: () => ({ at: '' }),
    });
    const registry = await readPlugins([github({ debounce: 0 })]);
    const host = { data: tmp('github-discovery'), env: {} };
    const dir = join(host.data, 'plugins', 'github', 'a');
    mkdirSync(join(dir, 'starts'), { recursive: true });
    const cursor = saved === 'stale' ? '2018-01-01T00:00:00.000Z' : new Date().toISOString();
    if (saved) writeFileSync(join(dir, 'cursor'), cursor);
    writeFileSync(
      join(dir, 'starts', 'taken.json'),
      JSON.stringify({
        taken: { '14:label:event-140': { item: { at }, run: 'taken' } },
        waiting: [],
      })
    );
    const instances = [
      {
        name: 'a',
        tracker: { plugin: 'github' },
        repo: 'o/r',
        every: 1 / 60_000,
        data: host.data,
        on: {
          issue: { issues: { label: 'go' } },
          other: { issues: { label: 'other' } },
        },
      },
    ];
    try {
      await registry.instancesChanged.github!({ ...host, instances });
      const since = new Date(Date.parse(saved ? cursor : live.started) - 301_000).toISOString();
      expect(windows).toHaveLength(2);
      expect(windows).toEqual([since, since]);
      await registry.instancesChanged.github!({ ...host, instances });
      expect(fake.calls.filter(c => c === 'GET /search/issues')).toHaveLength(1);
      await registry.instancesChanged.github!({ ...host, instances: [] });
      await registry.instancesChanged.github!({ ...host, instances });
      const reads = fake.calls.filter(c => c === 'GET /repos/o/r/issues/events').length;
      await vi.waitFor(
        () => expect(fake.calls.filter(c => c === 'GET /repos/o/r/issues/events').length).toBeGreaterThan(reads),
        { timeout: 3000 }
      );
      expect(started).toEqual([{ instance: 'a', workflow: 'issue', subject: '7', at, key: '7:label:event-70' }]);
      expect(fake.calls.filter(c => c === 'GET /search/issues')).toHaveLength(2);
    } finally {
      await registry.instancesChanged.github!({ ...host, instances: [] });
      vi.unstubAllGlobals();
    }
  });

  it.each([422, { incomplete_results: true }, { total_count: 1001 }])(
    'keeps polling and advances the cursor when discovery fails: %j',
    async failure => {
      vi.stubEnv('AGENTGRAPH_APP_ID', '42');
      vi.stubEnv('AGENTGRAPH_APP_KEY', privateKey);
      const clock = vi.spyOn(Date, 'now');
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      const now = Date.now();
      const at = new Date(now - 1000).toISOString();
      const calls: string[] = [];
      let recovered = false;
      vi.stubGlobal('fetch', async (url: string) => {
        const path = new URL(url).pathname;
        calls.push(path);
        if (path === '/search/issues')
          return new Response(
            JSON.stringify({ items: [], ...(typeof failure === 'object' && !recovered && failure) }),
            {
              status: typeof failure === 'number' && !recovered ? failure : 200,
            }
          );
        const replies: Record<string, unknown> = {
          '/repos/o/r/installation': { id: 9 },
          '/app/installations/9/access_tokens': { token: 'tok', expires_at: '2999-01-01T00:00:00Z' },
          '/app': { slug: 'helper' },
          '/repos/o/r/collaborators/carol/permission': { permission: 'admin' },
          '/repos/o/r/issues/events': [
            {
              id: 70,
              event: 'labeled',
              actor: { login: 'carol' },
              created_at: at,
              issue: { number: 7 },
              label: { name: 'go' },
            },
          ],
        };
        return new Response(JSON.stringify(replies[path] ?? []));
      });
      const started: unknown[] = [];
      defineFakeEngine({
        listRuns: () => [],
        restoreRuns: () => ({ needed: false }),
        startRun: (input: unknown) => (started.push(input), makeRun({ id: 'new', subject: makeIssueSubject(7) })),
        writeTrace: () => ({ at: '' }),
      });
      const registry = await readPlugins([github({ debounce: 0 })]);
      const host = { data: tmp('github-discovery-failure'), env: {} };
      const dir = join(host.data, 'plugins', 'github', 'a');
      const instances = [
        {
          name: 'a',
          tracker: { plugin: 'github' },
          repo: 'o/r',
          every: 1 / 60_000,
          data: host.data,
          on: { issue: { issues: { label: 'go' } } },
        },
      ];
      const searches = () => calls.filter(path => path === '/search/issues').length;
      const reads = () => calls.filter(path => path === '/repos/o/r/issues/events').length;
      try {
        await registry.instancesChanged.github!({ ...host, instances });
        expect(started).toEqual([{ instance: 'a', workflow: 'issue', subject: '7', at, key: '7:label:event-70' }]);
        expect(Date.parse(readFileSync(join(dir, 'cursor'), 'utf8'))).toBeGreaterThanOrEqual(now);
        expect(logged.mock.calls.flat().join('\n')).toContain('a startup label discovery:');
        const before = reads();
        clock.mockReturnValue(now + 10_000);
        await vi.waitFor(() => expect(reads()).toBeGreaterThan(before), { timeout: 3000 });
        expect(searches()).toBe(1);
        recovered = true;
        clock.mockReturnValue(now + 120_000);
        await vi.waitFor(() => expect(searches()).toBe(2), { timeout: 3000 });
        const after = reads();
        clock.mockReturnValue(now + 86_400_000);
        await vi.waitFor(() => expect(reads()).toBeGreaterThan(after), { timeout: 3000 });
        expect(searches()).toBe(2);
        expect(started).toHaveLength(1);
      } finally {
        await registry.instancesChanged.github!({ ...host, instances: [] });
        clock.mockRestore();
        logged.mockRestore();
        vi.unstubAllGlobals();
      }
    }
  );

  it('retries a network failure during restoration without losing the served instance', async () => {
    vi.stubEnv('AGENTGRAPH_APP_ID', '42');
    vi.stubEnv('AGENTGRAPH_APP_KEY', privateKey);
    vi.stubEnv('AGENTGRAPH_APP_WEBHOOK_SECRET', secret);
    const calls: string[] = [];
    let down = true;
    vi.stubGlobal('fetch', async (url: string) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (down) throw new TypeError('fetch failed');
      const reply = path.endsWith('/installation')
        ? { id: 9 }
        : path.endsWith('/access_tokens')
          ? { token: 'tok', expires_at: '2999-01-01T00:00:00Z' }
          : [];
      return new Response(JSON.stringify(reply), { headers: { 'content-type': 'application/json' } });
    });
    let restored = false;
    defineFakeEngine({
      listRuns: () => [],
      restoreRuns: ({ runs }: { runs?: unknown[] }) => {
        if (runs) restored = true;
        return { needed: !restored };
      },
    });
    const registry = await readPlugins([github()]);
    const host = { data: tmp('github-retry'), env: {} };
    const failures: unknown[] = [];
    const watching = makeWatchHost();
    vi.useFakeTimers();
    try {
      const served = watching.serve({
        name: 'retry',
        repo: 'o/retry',
        every: 60,
        data: tmp('github-retry-instance'),
        graph: { workflows: {}, agents: {} },
        tracker: 'github',
        drive: async () => [],
        instancesChanged: {
          github: async more => {
            try {
              return await registry.instancesChanged.github!({ ...host, ...more });
            } catch (e) {
              failures.push(e);
              down = false;
              throw e;
            }
          },
        },
      });
      const result = served.then(
        () => 'served',
        (e: Error) => e.message
      );
      await vi.advanceTimersByTimeAsync(17_000);
      expect(await result).toBe('served');
      expect(failures).toEqual([
        expect.objectContaining({
          failure: expect.objectContaining({
            _tag: 'Refused',
            busy: true,
            reason: expect.stringContaining('TypeError: fetch failed'),
          }),
        }),
      ]);
      expect(restored).toBe(true);
      expect(calls).toContain('/repos/o/retry/issues/events');
    } finally {
      await watching.stop();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('reads events before it retries the labels it still owes', async () => {
    const github = await startFakeGithub();
    stops.push(github.stop);
    const env = {
      AGENTGRAPH_TEST_GITHUB: github.url,
      AGENTGRAPH_TEST_LISTEN: String(await findFreePort()),
    };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    defineFakeEngine({ listRuns: () => [], restoreRuns: () => ({ needed: false }) });
    rmSync(join(Effect.runSync(readDataDir), 'plugins', 'github'), { recursive: true, force: true });
    vi.resetModules();
    const registry = await readPlugins([(await import('./fixtures/remote/github.ts')).default]);
    const host = { data: tmp('github-labels-data'), env: {} };
    const data = tmp('github-labels-instance');
    const file = join(data, 'app.env');
    const keyFile = join(data, 'app.pem');
    const secretFile = join(data, 'secret');
    writeFileSync(keyFile, privateKey);
    writeFileSync(secretFile, secret);
    vi.stubEnv('AGENTGRAPH_APP_ID', '41');
    vi.stubEnv('AGENTGRAPH_APP_KEY', 'shell-app-key');
    vi.stubEnv('AGENTGRAPH_APP_WEBHOOK_SECRET', 'shell-app-secret');
    writeFileSync(
      file,
      `AGENTGRAPH_APP_ID=42\nAGENTGRAPH_APP_KEY_FILE=${keyFile}\nAGENTGRAPH_APP_WEBHOOK_SECRET_FILE=${secretFile}\n`
    );
    await registry
      .openRequests('engine', { data, repo: 'o/r', env: { AGENTGRAPH_APP_ENV: file }, tracker: { plugin: 'github' } })
      .call(ReadTracker, undefined);
    const dir = join(host.data, 'plugins', 'github', 'a');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'labels.json'), JSON.stringify({ 5: { wanted: { to: 'working' } } }));
    const instances = [{ name: 'a', tracker: { plugin: 'github' }, repo: 'o/r', every: 60, data, on: {} }];
    stops.push(() => registry.instancesChanged.github!({ ...host, instances: [] }));
    await registry.instancesChanged.github!({ ...host, instances });
    const labeled = () => github.calls.findIndex(c => c.includes('/issues/5/labels'));
    await vi.waitFor(() => expect(labeled()).toBeGreaterThan(-1), { timeout: 4000 });
    expect(github.calls.indexOf('GET /repos/o/r/issues/events')).toBeLessThan(labeled());
    expect(await sendWebhook(Number(env.AGENTGRAPH_TEST_LISTEN), 'o/r')).toBe(202);
    expect(await sendWebhook(Number(env.AGENTGRAPH_TEST_LISTEN), 'o/r', 'shell-app-secret')).toBe(401);
  });

  it.each([
    ['without its secret, in the engine process', '', /AGENTGRAPH_APP_WEBHOOK_SECRET/, false],
    ['on a taken port, in the engine process', secret, /EADDRINUSE/, false],
    ['on a taken port, served in its own process', secret, /EADDRINUSE/, true],
  ])('refuses to serve when its webhook cannot start %s', async (_, key, why, own) => {
    const taken = createServer();
    await new Promise<void>(resolve => taken.listen(0, '127.0.0.1', resolve));
    stops.push(() => new Promise(resolve => taken.close(resolve)));
    const port = (taken.address() as AddressInfo).port;
    for (const [name, value] of Object.entries({
      AGENTGRAPH_APP_ID: '42',
      AGENTGRAPH_APP_KEY: privateKey,
      AGENTGRAPH_APP_WEBHOOK_SECRET: key,
      AGENTGRAPH_TEST_GITHUB: 'http://127.0.0.1:1',
      AGENTGRAPH_TEST_LISTEN: String(port),
    }))
      vi.stubEnv(name, value);
    rmSync(join(Effect.runSync(readDataDir), 'plugins', 'github'), { recursive: true, force: true });
    const registry = await (own
      ? readPlugins(
          [],
          { './github.ts': { container: { environment: names.filter(n => n !== 'AGENTGRAPH_PROJECT_TOKEN') } } },
          { dir: fixtures, launch: makeProcessArgs }
        )
      : readPlugins([github({ listen: { port } })]));
    const host = { data: tmp('github-loud-data'), env: {} };
    stops.push(() => registry.instancesChanged.github!({ ...host, instances: [] }));
    const watching = makeWatchHost();
    const served = watching.serve({
      name: 'loud',
      repo: 'o/r',
      every: 60,
      data: tmp('github-loud-instance'),
      graph: { workflows: {}, commands: {} } as never,
      tracker: 'github',
      instancesChanged: { github: more => registry.instancesChanged.github!({ ...host, ...more }) },
      drive: async () => [],
    });
    await expect(served).rejects.toThrow(/^github: instances.changed failed: /);
    await expect(served).rejects.toThrow(why);
    await watching.stop();
  });
});
