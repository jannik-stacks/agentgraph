import { createHmac, generateKeyPairSync } from 'node:crypto';
import { rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { type AddressInfo, createServer as createNetServer } from 'node:net';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readDataDir, readPlugins } from '../src/plugin.ts';
import { github } from '../src/plugins/github.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { makeProcessArgs } from '../src/serve.ts';
import { defineFakeEngine, makeIssueSubject, makeRun, tmp } from './kit.ts';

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
  const replies: Record<string, unknown> = {
    'GET /app': { slug: 'helper' },
    'GET /repos/o/r': { node_id: 'R_test' },
    'GET /repos/o/r/installation': { id: 9 },
    'POST /app/installations/9/access_tokens': { token: 'tok', expires_at: '2999-01-01T00:00:00Z' },
    'GET /repos/o/r/collaborators/carol/permission': { permission: 'admin' },
    'GET /repos/o/r/issues/events': [
      { event: 'labeled', actor: { login: 'carol' }, created_at: now, issue: { number: 7 }, label: { name: 'go' } },
      { event: 'closed', actor: { login: 'carol' }, created_at: now, issue: { number: 8 } },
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
  return { url, calls, stop: () => new Promise(resolve => server.close(resolve)) };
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
    'starts on a label, a column and a close, writes eyes and the label to the trace, and listens for webhooks, %s',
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
      const started: string[][] = [];
      const traced: unknown[] = [];
      const delivered: number[] = [];
      defineFakeEngine({
        listRuns: ({ subject }: { subject?: string }) => (subject === '8' ? [work] : []),
        startRun: ({ workflow, subject }: { workflow: string; subject: string }) => (
          started.push([workflow, subject]),
          { ...work, id: `run-${started.length}`, workflow, subject: makeIssueSubject(Number(subject)) }
        ),
        writeTrace: ({ id, data }: { id: string; data: unknown }) => (traced.push([id, data]), { at: '' }),
        deliverEvents: ({ events }: { events: unknown[] }) => (
          delivered.push(events.length),
          { added: events.length, dropped: 0 }
        ),
      });
      rmSync(join(Effect.runSync(readDataDir), 'plugins', 'github'), { recursive: true, force: true });
      const registry = await load();
      const host = { data: tmp('github-starts-data'), env: {} };
      const on = {
        issue: { issues: { label: 'go' } },
        board: { issues: { column: 'Ready', label: 'board' } },
        retro: { closed: {} },
      };
      const instances = [{ name: 'a', repo: 'o/r', every: 60, on }];
      stops.push(() => registry.instancesChanged.github!({ ...host, instances: [] }));
      await registry.instancesChanged.github!({ ...host, instances });
      await vi.waitFor(() => expect(started).toHaveLength(3), { timeout: 4000 });
      const reads = () => github.calls.filter(c => c === 'GET /repos/o/r/issues/events').length;
      const before = reads();
      const accepted = [await sendWebhook(port, 'O/R'), await sendWebhook(port, 'o/r', 'wrong')];
      await vi.waitFor(() => expect(reads()).toBeGreaterThan(before), { timeout: 3000 });
      expect([
        started.toSorted(),
        traced.toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
        github.calls.filter(c => /reactions|labels/.test(c)).toSorted(),
        delivered.length > 0,
        accepted,
      ]).toEqual([
        [
          ['board', '9'],
          ['issue', '7'],
          ['retro', '8'],
        ],
        expect.arrayContaining([
          [expect.any(String), { kind: 'react' }],
          [expect.any(String), { kind: 'label', add: ['board'] }],
        ]),
        ['POST /repos/o/r/issues/7/reactions', 'POST /repos/o/r/issues/9/labels', 'POST /repos/o/r/issues/9/reactions'],
        true,
        [202, 401],
      ]);
    }
  );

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
      readEvents: async () => [],
      drive: async () => [],
      lap: () => {},
      sweep: () => {},
    });
    await expect(served).rejects.toThrow(/^github: instances.changed failed: /);
    await expect(served).rejects.toThrow(why);
    await watching.stop();
  });
});
