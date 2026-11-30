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
import { makeRun, readManifest, makeIssueSubject } from './kit.ts';

const sdk = pathToFileURL(join(studioDir, '../src/plugin.ts')).href;

const writeConfig = (dir: string, plugins: Record<string, string>) => {
  mkdirSync(dir, { recursive: true });
  const names = Object.keys(plugins);
  const manifests = names.map((name, i) => {
    const module = join(dir, `p${i}.ts`);
    writeFileSync(
      module,
      `import { makePlugin, PageData } from ${JSON.stringify(sdk)};
import { Schema } from ${JSON.stringify(import.meta.resolve('effect'))};
export default makePlugin({ name: '${name}', ${plugins[name]} });
`
    );
    return readManifest(pathToFileURL(module));
  });
  writeFileSync(
    join(dir, 'agentgraph.config.ts'),
    `import config from ${JSON.stringify(join(studioDir, '../agentgraph.config.ts'))};
import { makeRemotePlugin } from ${JSON.stringify(sdk)};
const served = ${JSON.stringify(manifests)}.map((manifest, i) =>
  makeRemotePlugin({ manifest, spawn: new URL(\`./p\${i}.ts\`, import.meta.url) })
);
export default { ...config, plugins: [...config.plugins, ...served] };
`
  );
  vi.stubEnv('AGENTGRAPH_CONFIG', join(dir, 'agentgraph.config.ts'));
};

const page = (read: string, watch = '') => `page: { title: 'Page', schema: PageData, ${watch}read: ${read} }`;

it('serves page data, hides reader failures and sends change topics per watch root', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentgraph-pages-'));
  const graph = join(dir, 'graph');
  const notes = join(dir, 'data', 'plugins', 'count', 'notes');
  mkdirSync(notes, { recursive: true });
  mkdirSync(graph);
  writeFileSync(join(graph, 'settings.yaml'), 'plugins: { count: { label: runs } }\n');
  writeConfig(join(dir, 'plugins'), {
    count: `settingsSchema: Schema.Struct({ label: Schema.String }),
${page("async ({ settings, readRuns }) => ({ views: [{ view: 'text', text: `${settings.label} ${(await readRuns()).length}` }] })", "watch: ['notes'], ")}`,
    bad: page('async () => { throw new Error("private-token-and-host-path"); }'),
    invalid: page('async () => ({ private: "private-token-and-host-path" })'),
    big: page('async () => ({ views: [{ view: "text", text: "x".repeat(16_777_217) }] })'),
  });
  vi.stubEnv('VITE_PRIVATE_CANARY', 'FAKE-private-plugin-value');
  vi.stubEnv('AGI_STUDIO_DIR', graph);
  vi.stubEnv('AGI_STUDIO_DATA', join(dir, 'data'));
  const { server, base } = await startStudioServer();
  try {
    expect(await (await fetch(`${base}/api/plugins/count/data`)).json()).toEqual({
      views: [{ view: 'text', text: 'runs 0' }],
    });
    expect(await (await fetch(`${base}/src/runs/RunsPage.tsx`)).text()).not.toContain('FAKE-private-plugin-value');
    const snapshot = await (await fetch(`${base}/api/plugins/results/data`)).json();
    expect(snapshot.kind).toBe('ready');
    const manifest = await (await fetch(`${base}/@id/__x00__virtual:agentgraph-pages`)).text();
    expect(manifest).toContain('{"name":"count","title":"Page","view":"data","href":"/plugins/count","instance":""}');
    expect(manifest).toContain('"href":"/results"');
    expect(manifest).not.toContain(dir);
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
    await vi.waitFor(() => expect(server.watcher.getWatched()).toHaveProperty(realpathSync(join(dir, 'data'))), {
      timeout: 2000,
    });
    const listeners = server.watcher.listenerCount('all');
    const sent = vi.spyOn(server.ws, 'send');
    mkdirSync(join(dir, 'data', 'r1'));
    writeFileSync(join(dir, 'data', 'r1', 'run.json'), JSON.stringify(makeRun({ id: 'r1', started: 'now' })));
    await vi.waitFor(() => expect(sent).toHaveBeenCalled());
    expect(sent.mock.calls[0]![0]).toBe('agi:changed');
    expect((sent.mock.calls[0]![1] as { topics: string[] }).topics).toEqual(
      expect.arrayContaining(['count', 'data', 'results'])
    );
    await vi.waitFor(() => expect(server.watcher.getWatched()).toHaveProperty(realpathSync(notes)));
    writeFileSync(join(notes, 'value'), '8');
    await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(2));
    expect((sent.mock.calls[1]![1] as { topics: string[] }).topics).toEqual(['count']);
    expect(server.watcher.listenerCount('all')).toBe(listeners);
    expect(await (await fetch(`${base}/api/plugins/count/data`)).json()).toEqual({
      views: [{ view: 'text', text: 'runs 1' }],
    });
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
        subject: makeIssueSubject(1),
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
    expect(manifest).toContain('"href":"/results"');
    expect(manifest).not.toContain(dir);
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
      makeRun({ id: 'r1', subject: makeIssueSubject(1), workflow: 'w', status: 'done', started: 'now' })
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
  writeFileSync(join(dir, 'settings.yaml'), 'plugins: {}\n');
  writeConfig(join(dir, '..', `${dir.split('/').at(-1)}-config`), { [name]: page('async () => ({ views: [] })') });
  vi.stubEnv('AGI_STUDIO_DIR', dir);
  vi.stubEnv('AGI_STUDIO_DATA', join(dir, 'data'));
  try {
    await expect(createStudioServer()).rejects.toThrow(`studio page ${name} is defined twice`);
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('refuses a page watch folder outside the plugin files folder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentgraph-page-watch-'));
  writeFileSync(join(dir, 'settings.yaml'), 'plugins: {}\n');
  writeConfig(join(dir, '..', `${dir.split('/').at(-1)}-config`), {
    peek: page('async () => ({ views: [] })', "watch: ['../other'], "),
  });
  vi.stubEnv('AGI_STUDIO_DIR', dir);
  vi.stubEnv('AGI_STUDIO_DATA', join(dir, 'data'));
  try {
    await expect(createStudioServer()).rejects.toThrow('plugin peek: page watch ../other: not a plain relative path');
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(['team-dashboard', 'snake_case', 'a1-b_2'])('serves the data route of plugin %s', async name => {
  const root = mkdtempSync(join(tmpdir(), 'agentgraph-plugin-name-'));
  const dir = join(root, 'graph');
  mkdirSync(dir);
  writeFileSync(join(dir, 'settings.yaml'), 'plugins: {}\n');
  writeConfig(join(root, 'plugins'), {
    [name]: page(`async () => ({ views: [{ view: 'text', text: '${name}' }] })`),
  });
  vi.stubEnv('AGI_STUDIO_DIR', dir);
  vi.stubEnv('AGI_STUDIO_DATA', join(root, 'data'));
  const { server, base } = await startStudioServer();
  try {
    expect(await (await fetch(`${base}/api/plugins/${name}/data`)).json()).toEqual({
      views: [{ view: 'text', text: name }],
    });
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

it('reads ?data= only inside the stores a studio page watches', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agentgraph-studio-folder-'));
  const [graph, own, shared] = ['graph', 'own', 'shared'].map(name => join(root, name));
  for (const store of [own!, shared!]) {
    mkdirSync(join(store, 'data', 'r1'), { recursive: true });
    writeFileSync(
      join(store, 'data', 'r1/run.json'),
      JSON.stringify(makeRun({ id: 'r1', workflow: 'w', status: 'done', started: 'now' }))
    );
  }
  mkdirSync(graph!);
  writeFileSync(join(graph!, 'settings.yaml'), 'plugins: {}\n');
  writeFileSync(
    join(root, 'agentgraph.config.ts'),
    `import config from ${JSON.stringify(join(studioDir, '../agentgraph.config.ts'))};
export default { ...config, bench: { sets: [${JSON.stringify(shared!)}] } };
`
  );
  vi.stubEnv('AGENTGRAPH_CONFIG', join(root, 'agentgraph.config.ts'));
  vi.stubEnv('AGI_STUDIO_DIR', graph);
  vi.stubEnv('AGI_STUDIO_DATA', join(root, 'data'));
  const { server, base } = await startStudioServer();
  const listed = (store: string) =>
    runStudioAction(`${base}/api/actions?data=${encodeURIComponent(store)}`, actions => actions.runs()).then(
      runs => [200, runs],
      () => [400]
    );
  try {
    expect([await listed(join(shared!, 'data')), await listed(join(own!, 'data'))]).toEqual([
      [200, [expect.objectContaining({ data: join(shared!, 'data') })]],
      [400],
    ]);
  } finally {
    await server.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
