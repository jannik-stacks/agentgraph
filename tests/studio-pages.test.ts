import { makeCliCall } from './fixtures.ts';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';
import { runActions } from '../src/actions.ts';
import { createStudioServer, runStudioAction, startStudioServer, studioDir } from './studio.ts';
import { writeIssueFile } from '../src/plugins/folder.ts';
import { makeRun } from './kit.ts';

it('encodes page data, hides reader failures and sends change topics per watch root', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentgraph-pages-'));
  const external = join(dir, 'external');
  const graph = join(dir, 'graph');
  mkdirSync(external);
  mkdirSync(join(dir, 'data'));
  mkdirSync(join(graph, 'plugins', 'pages'), { recursive: true });
  writeFileSync(join(external, 'value'), '7');
  writeFileSync(join(graph, 'settings.yaml'), `plugins: { count: { root: ${JSON.stringify(external)} } }\n`);
  const sdk = pathToFileURL(join(studioDir, '../src/plugin.ts')).href;
  for (const [name, dataSchema, read] of [
    [
      'count',
      'Schema.NumberFromString',
      'settings => Effect.sync(() => Number(readFileSync(join(settings.root, "value"), "utf8")))',
    ],
    ['bad', 'Schema.String', '() => Effect.fail(new Error("private-token-and-host-path"))'],
    ['invalid', 'Schema.String', '() => Effect.succeed({ private: "private-token-and-host-path" })'],
    ['big', 'Schema.String', '() => Effect.succeed("x".repeat(16_777_217))'],
  ]) {
    writeFileSync(
      join(graph, 'plugins', `${name}.ts`),
      `
import { makePlugin } from ${JSON.stringify(sdk)};
import { Effect, Schema } from ${JSON.stringify(import.meta.resolve('effect'))};
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
export default makePlugin({ name: '${name}',
${name === 'count' ? 'settingsSchema: Schema.Struct({ root: Schema.String }),' : ''}
studio: { title: '${name}', page: new URL('./pages/Page.tsx', import.meta.url),
dataSchema: ${dataSchema}, read: ${read}, ${name === 'count' ? 'watch: settings => [settings.root],' : ''} } });
`
    );
  }
  writeFileSync(
    join(graph, 'plugins/pages/Page.tsx'),
    `import { usePluginData } from '@jannik-stacks/agi/studio';
import { Schema } from 'effect';
export default function Page() { const { value } = usePluginData('count', Schema.NumberFromString); return <p className="text-[27px]">{value}</p>; }`
  );
  vi.stubEnv('VITE_PRIVATE_CANARY', 'FAKE-private-plugin-value');
  vi.stubEnv('AGI_STUDIO_DIR', graph);
  vi.stubEnv('AGI_STUDIO_DATA', join(dir, 'data'));
  const { server, base } = await startStudioServer();
  try {
    expect(await (await fetch(`${base}/api/plugins/count/data`)).json()).toBe('7');
    expect(await (await fetch(`${base}/src/runs/RunsPage.tsx`)).text()).not.toContain('FAKE-private-plugin-value');
    const snapshot = await (await fetch(`${base}/api/plugins/results/data`)).json();
    expect(snapshot.kind).toBe('ready');
    expect(JSON.stringify(snapshot)).not.toContain(external);
    const manifest = await (await fetch(`${base}/@id/__x00__virtual:agentgraph-pages`)).text();
    expect(manifest).toContain('/@id/__x00__virtual:agentgraph-page/count');
    expect(manifest).toContain('href:"/results"');
    expect(manifest).not.toContain(external);
    expect(manifest).not.toContain(graph);
    expect((await fetch(`${base}/@fs${realpathSync(join(graph, 'plugins/pages/Page.tsx'))}`)).status).toBe(200);
    expect(await (await fetch(`${base}/src/styles.css`)).text()).toMatch(/font-size:\s*27px/);
    const errors = await Promise.all(
      ['bad', 'invalid', 'big'].map(async name => {
        const response = await fetch(`${base}/api/plugins/${name}/data`);
        return { status: response.status, body: await response.text() };
      })
    );
    expect(errors).toEqual(
      Array.from({ length: 3 }, () => ({ status: 500, body: '{"error":"Could not read plugin data"}' }))
    );
    expect((await fetch(`${base}/api/plugins/missing/data`)).status).toBe(404);
    expect((await fetch(`${base}/api/plugins/count/data`, { method: 'POST' })).status).toBe(405);
    await vi.waitFor(() => expect(server.watcher.getWatched()).toHaveProperty(realpathSync(external)), {
      timeout: 2000,
    });
    const listeners = server.watcher.listenerCount('all');
    const sent = vi.spyOn(server.ws, 'send');
    writeFileSync(join(external, 'value'), '8');
    await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce());
    expect(sent.mock.calls[0]![0]).toBe('agi:changed');
    expect((sent.mock.calls[0]![1] as { topics: string[] }).topics.toSorted()).toEqual(['count']);
    writeFileSync(join(dir, 'data', 'new'), '');
    await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(2));
    expect((sent.mock.calls[1]![1] as { topics: string[] }).topics.toSorted()).toEqual(['data', 'results']);
    expect(server.watcher.listenerCount('all')).toBe(listeners);
    expect(await (await fetch(`${base}/api/plugins/count/data`)).json()).toBe('8');
  } finally {
    await server.close();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([undefined, 'invalid'])('keeps Results available without a valid graph: %s', async mode => {
  const dir = mkdtempSync(join(tmpdir(), 'agentgraph-results-page-'));
  const data = join(dir, 'data');
  mkdirSync(join(data, 'r1'), { recursive: true });
  writeFileSync(join(dir, 'settings.yaml'), 'unknown: true\n');
  writeFileSync(
    join(data, 'r1/run.json'),
    JSON.stringify({
      ...makeRun({
        id: 'r1',
        issue: 1,
        workflow: 'issue',
        status: 'done',
        started: 'now',
        meta: { engine: { origin: { plugin: 'bench', version: 'v1', job: 'smoke', input: { arm: 'candidate' } } } },
      }),
      config: { token: 'FAKE-private-results-value' },
    })
  );
  vi.stubEnv('AGI_STUDIO_DIR', mode ? dir : undefined);
  vi.stubEnv('AGI_STUDIO_DATA', data);
  const { server, base } = await startStudioServer();
  try {
    const response = await fetch(`${base}/api/plugins/results/data`);
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(JSON.parse(text).sheet.runs[0]).toMatchObject({
      key: 'r1',
      axes: { plugin: 'bench', job: 'smoke' },
      meta: { engine: { origin: { input: { arm: 'candidate' } } } },
    });
    expect(text).not.toContain(dir);
    expect(text).not.toContain('FAKE-private-results-value');
    const manifest = await (await fetch(`${base}/@id/__x00__virtual:agentgraph-pages`)).text();
    expect(manifest).toContain('href:"/results"');
    expect(manifest).not.toContain(dir);
    expect((await fetch(`${base}/@id/__x00__virtual:agentgraph-page/results`)).status).toBe(200);
  } finally {
    await server.close();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('reloads the served graph and its problems when a graph file changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentgraph-served-'));
  writeFileSync(join(dir, 'settings.yaml'), 'unknown: true\n');
  vi.stubEnv('AGI_STUDIO_DIR', dir);
  vi.stubEnv('AGI_STUDIO_DATA', join(dir, 'data'));
  const { server, base } = await startStudioServer();
  try {
    const served = async () => (await fetch(`${base}/@id/__x00__virtual:served`)).text();
    expect(await served()).toContain('unknown');
    const sent = vi.spyOn(server.ws, 'send');
    await vi.waitFor(() => expect(server.watcher.getWatched()).toHaveProperty(realpathSync(dir)), { timeout: 2000 });
    writeFileSync(join(dir, 'settings.yaml'), 'other: true\n');
    await vi.waitFor(() => expect(sent).toHaveBeenCalledWith({ type: 'full-reload' }));
    expect(await served()).toContain('other');
  } finally {
    await server.close();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

const check = (description: string) =>
  `---\nmode: info\nreturns: { type: object, required: [n], properties: { n: { type: number, description: ${description} } } }\nrun: "true"\n---\n`;

it('serves a check edit to both result endpoints once the graph reloads', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agentgraph-served-results-'));
  const dir = join(root, 'graph');
  const files = {
    'agents/a.md': '---\nharness: opencode\n---\n',
    'checks/lines.md': check('before'),
    'workflows/w.md': '---\non: issues\nsteps:\n  x: { agent: a }\nchecks: [lines]\n---\n',
    '../data/r1/run.json': JSON.stringify(
      makeRun({ id: 'r1', issue: 1, workflow: 'w', status: 'done', started: 'now' })
    ),
    '../data/r1/checks.jsonl': JSON.stringify({
      at: '1',
      step: 'x',
      version: 'v1',
      usd: 0,
      check: { check: 'lines', pass: true, value: { n: 3 }, ms: 1 },
    }),
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  vi.stubEnv('AGI_STUDIO_DIR', dir);
  vi.stubEnv('AGI_STUDIO_DATA', join(root, 'data'));
  const { server, base } = await startStudioServer();
  try {
    const described = async () => {
      const page = await (await fetch(`${base}/api/plugins/results/data`)).json();
      const runs = await runStudioAction(`${base}/api/actions`, actions => actions.results());
      return [page.sheet.fields, runs.fields].map(
        (fields: { check?: string; description?: string }[]) => fields.find(f => f.check === 'lines')?.description
      );
    };
    expect(await described()).toEqual(['before', 'before']);
    const sent = vi.spyOn(server.ws, 'send');
    await vi.waitFor(() => expect(server.watcher.getWatched()).toHaveProperty(realpathSync(dir)), { timeout: 2000 });
    writeFileSync(join(dir, 'checks/lines.md'), check('after'));
    await vi.waitFor(() => expect(sent).toHaveBeenCalledWith({ type: 'full-reload' }));
    expect(await described()).toEqual(['after', 'after']);
  } finally {
    await server.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

it('refuses a graph plugin named after the built-in results page', async () => {
  const name = 'results';
  const dir = mkdtempSync(join(tmpdir(), 'agentgraph-builtin-name-'));
  mkdirSync(join(dir, 'plugins', 'pages'), { recursive: true });
  writeFileSync(join(dir, 'settings.yaml'), 'plugins: {}\n');
  writeFileSync(join(dir, 'plugins/pages/Page.tsx'), 'export default () => null;');
  writeFileSync(
    join(dir, 'plugins', `${name}.ts`),
    `import { makePlugin } from ${JSON.stringify(pathToFileURL(join(studioDir, '../src/plugin.ts')).href)};
import { Effect, Schema } from ${JSON.stringify(import.meta.resolve('effect'))};
export default makePlugin({ name: '${name}', studio: { title: 'Mine', page: new URL('./pages/Page.tsx', import.meta.url),
dataSchema: Schema.String, read: () => Effect.succeed('') } });
`
  );
  vi.stubEnv('AGI_STUDIO_DIR', dir);
  vi.stubEnv('AGI_STUDIO_DATA', join(dir, 'data'));
  try {
    await expect(createStudioServer()).rejects.toThrow(`studio page ${name} is defined twice`);
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(['team-dashboard', 'snake_case', 'A1-b_2'])('serves the data route of plugin %s', async name => {
  const root = mkdtempSync(join(tmpdir(), 'agentgraph-plugin-name-'));
  const dir = join(root, 'graph');
  mkdirSync(join(dir, 'plugins', 'pages'), { recursive: true });
  writeFileSync(join(dir, 'settings.yaml'), 'plugins: {}\n');
  writeFileSync(join(dir, 'plugins/pages/Page.tsx'), 'export default function Page() { return null; }');
  writeFileSync(
    join(dir, 'plugins', `${name}.ts`),
    `import { makePlugin } from ${JSON.stringify(pathToFileURL(join(studioDir, '../src/plugin.ts')).href)};
import { Effect, Schema } from ${JSON.stringify(import.meta.resolve('effect'))};
export default makePlugin({ name: '${name}', studio: { title: 'Mine', page: new URL('./pages/Page.tsx', import.meta.url),
dataSchema: Schema.String, read: () => Effect.succeed('${name}') } });
`
  );
  vi.stubEnv('AGI_STUDIO_DIR', dir);
  vi.stubEnv('AGI_STUDIO_DATA', join(root, 'data'));
  const { server, base } = await startStudioServer();
  try {
    expect(await (await fetch(`${base}/api/plugins/${name}/data`)).json()).toBe(name);
  } finally {
    await server.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

it('runs instance actions through the RPC client and refuses foreign requests', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agentgraph-actions-'));
  const dir = join(root, 'graph');
  mkdirSync(dir);
  mkdirSync(join(root, 'data', 'r1'), { recursive: true });
  mkdirSync(join(root, 'tracker'));
  const issue = await writeIssueFile(join(root, 'tracker'), { title: 'Ask', author: 'morgan', labels: [] }, '');
  writeFileSync(join(dir, 'settings.yaml'), 'plugins: {}\n');
  writeFileSync(
    join(root, 'data', 'r1', 'run.json'),
    JSON.stringify(makeRun({ id: 'r1', workflow: 'w', status: 'done', started: 'now' }))
  );
  mkdirSync(join(root, 'data', 'r3'));
  writeFileSync(join(root, 'data', 'r3', 'run.json'), '{"id":"r3"}');
  mkdirSync(join(root, 'data', 'r4'));
  writeFileSync(join(root, 'data', 'r4', 'run.json'), JSON.stringify(makeRun({ id: 'r4', started: 'now' })));
  writeFileSync(join(root, 'data', 'r4', 'trace.jsonl'), '{"at":"now","step":"s","verdict":{}}\n{}\n');
  vi.stubEnv('AGI_STUDIO_DIR', dir);
  vi.stubEnv('AGI_STUDIO_DATA', join(root, 'data'));
  vi.stubEnv('AGI_STUDIO_TRACKER', join(root, 'tracker'));
  const { server, base } = await startStudioServer();
  const act = <A, E>(use: Parameters<typeof runActions<A, E>>[2]) =>
    Effect.runPromise(
      runActions(`${base}/api/actions`, fetch, use).pipe(
        Effect.catch(e => Effect.succeed({ error: (e as Error).message }))
      )
    );
  const post = async (headers: Record<string, string>) => {
    const response = await fetch(`${base}/api/actions`, { method: 'POST', headers, body: '' });
    return [response.status, await response.json()];
  };
  try {
    expect([
      await act(actions => Effect.map(actions.runs(), runs => runs.map(listed => listed.run.id))),
      await act(actions => actions.label({ id: 'r1', patch: { arm: 'base' } })),
      await act(actions => actions.label({ id: 'r2', patch: { arm: 'x' } })),
      await act(actions => actions.say({ issue, text: 'hi' })),
      await act(actions => actions.instruct(makeCliCall('resume', { run: 'r1' }))),
      await post({ 'content-type': 'application/ndjson', 'sec-fetch-site': 'cross-site' }),
      await post({ 'content-type': 'text/plain' }),
      [(await fetch(`${base}/api/actions`)).status, null],
    ]).toEqual([
      ['r1'],
      { arm: 'base' },
      { error: expect.stringContaining('r2') },
      undefined,
      { error: 'instruct runs only from the agi CLI' },
      [403, { error: 'cross-origin request' }],
      [415, { error: 'actions take NDJSON' }],
      [405, null],
    ]);
  } finally {
    await server.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

const studio = (name: string) => `studio: { title: '${name}', page: new URL('./Page.tsx', import.meta.url),
dataSchema: Schema.String, read: settings => Effect.succeed(settings.root.split('/').at(-1)),
watch: settings => [settings.root] }`;

const writePagePlugin = (dir: string, name: string, root: string, member = studio(name)) => {
  mkdirSync(join(dir, 'plugins'), { recursive: true });
  writeFileSync(join(dir, 'plugins/Page.tsx'), 'export default () => null;');
  writeFileSync(join(dir, 'settings.yaml'), `plugins: { ${name}: { root: ${JSON.stringify(root)} } }\n`);
  writeFileSync(
    join(dir, 'plugins', `${name}.ts`),
    `import { makePlugin } from ${JSON.stringify(pathToFileURL(join(studioDir, '../src/plugin.ts')).href)};
import { Effect, Schema } from ${JSON.stringify(import.meta.resolve('effect'))};
export default makePlugin({ name: '${name}', settingsSchema: Schema.Struct({ root: Schema.String }), ${member} });
`
  );
};

it('reads ?data= only inside the stores a studio page watches, and reloads with the plugins folder', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agentgraph-studio-folder-'));
  const [graph, folder, own, shared, moved] = ['graph', 'pages', 'own', 'shared', 'moved'].map(name =>
    join(root, name)
  );
  for (const store of [own!, shared!, moved!]) {
    mkdirSync(join(store, 'r1'), { recursive: true });
    writeFileSync(
      join(store, 'r1/run.json'),
      JSON.stringify(makeRun({ id: 'r1', workflow: 'w', status: 'done', started: 'now' }))
    );
  }
  writePagePlugin(graph!, 'count', own!);
  writePagePlugin(folder!, 'shared', shared!);
  vi.stubEnv('AGI_STUDIO_DIR', graph);
  vi.stubEnv('AGI_STUDIO_DATA', join(root, 'data'));
  vi.stubEnv('AGI_STUDIO_PLUGINS', folder);
  const { server, base } = await startStudioServer();
  const read = async (path: string) => {
    const response = await fetch(`${base}${path}`);
    return [response.status, await response.json()];
  };
  const listed = (store: string) =>
    runStudioAction(`${base}/api/actions?data=${encodeURIComponent(store)}`, actions => actions.runs()).then(
      runs => [200, runs],
      () => [400]
    );
  try {
    const before = [await read('/api/plugins/shared/data'), await listed(shared!), await listed(own!)];
    const sent = vi.spyOn(server.ws, 'send');
    writePagePlugin(folder!, 'shared', moved!);
    await vi.waitFor(() => expect(sent).toHaveBeenCalledWith({ type: 'full-reload' }));
    const after = [await read('/api/plugins/shared/data'), (await listed(moved!))[0], (await listed(shared!))[0]];
    expect({ before, after }).toEqual({
      before: [[200, 'shared'], [200, [expect.objectContaining({ data: shared })]], [400]],
      after: [[200, 'moved'], 200, 400],
    });
  } finally {
    await server.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  ['count', studio('count'), 'studio page count is defined twice'],
  ['lonely', 'tracker: () => ({})', 'lonely serve no studio page, the only member read here'],
])('refuses a plugins folder with %s', async (name, member, error) => {
  const root = mkdtempSync(join(tmpdir(), 'agentgraph-studio-refused-'));
  writePagePlugin(join(root, 'graph'), 'count', root);
  writePagePlugin(join(root, 'pages'), name, root, member);
  vi.stubEnv('AGI_STUDIO_DIR', join(root, 'graph'));
  vi.stubEnv('AGI_STUDIO_DATA', join(root, 'data'));
  vi.stubEnv('AGI_STUDIO_PLUGINS', join(root, 'pages'));
  try {
    await expect(createStudioServer()).rejects.toThrow(error);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
