import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { readInstanceEnv } from '../src/main.ts';
import { ensureInstance } from '../src/instance.ts';
import { seeded } from './fixtures.ts';
import { makeRun, makeIssueSubject } from './kit.ts';
import { removeAfter } from './world.ts';
import { runStudioAction, startStudioServer, studioDir } from './studio.ts';
import { makeServedGraphs } from '../studio/served.ts';

const starter = join(import.meta.dirname, '..', 'examples', 'starter');

const writeRun = (data: string, id: string) => {
  mkdirSync(join(data, id), { recursive: true });
  writeFileSync(
    join(data, id, 'run.json'),
    JSON.stringify(
      makeRun({ id, subject: makeIssueSubject(1), workflow: 'issue', status: 'done', step: 'done', started: 'now' })
    )
  );
};

it('keeps subject bodies separate for owners with the same item id', async () => {
  const { root: dir, seed } = seeded('studio-owner-bodies', { 'README.md': 'hello' });
  removeAfter(dir);
  const root = join(dir, 'instances');
  const instance = await ensureInstance(root, 'live', seed);
  writeFileSync(
    join(instance.dir, 'instance.yaml'),
    `checkout: ${seed}\nbase: main\nowner: o\nexported: {}\ngraph: ${starter}\n`
  );
  for (const [id, plugin, body] of [
    ['one', 'folder', 'folder body'],
    ['two', 'github', 'github body'],
  ] as const) {
    mkdirSync(join(instance.data, id), { recursive: true });
    writeFileSync(
      join(instance.data, id, 'run.json'),
      JSON.stringify(
        makeRun({ id, subject: { plugin, id: '1' }, body, started: id, workflow: 'issue', status: 'done' })
      )
    );
  }
  vi.stubEnv('AGI_STUDIO_INSTANCES', JSON.stringify({ root, names: ['live'] }));
  vi.stubEnv('AGI_STUDIO_DIR', undefined);
  vi.stubEnv('AGI_STUDIO_DATA', undefined);
  vi.stubEnv('AGENTGRAPH_CONFIG', join(import.meta.dirname, '../examples/plugins/agentgraph.config.ts'));
  const { server, base } = await startStudioServer();
  try {
    const listed = await runStudioAction(`${base}/api/actions?instance=live`, actions => actions.runs());
    expect(listed.map(({ run }) => [run.id, run.body]).toSorted()).toEqual([
      ['one', 'folder body'],
      ['two', 'github body'],
    ]);
  } finally {
    await server.close();
    vi.unstubAllEnvs();
  }
});

it('serves each named instance under its own name, with no run crossing over', async () => {
  const { root: dir, seed } = seeded('studio-instances', { 'README.md': 'hello' });
  removeAfter(dir);
  const root = join(dir, 'instances');
  const [live, bench] = await Promise.all(['live', 'bench'].map(name => ensureInstance(root, name, seed)));
  for (const i of [live!, bench!]) {
    writeFileSync(
      join(i.dir, 'instance.yaml'),
      `checkout: ${seed}\nbase: main\nowner: o\nexported: {}\ngraph: ${starter}\n`
    );
    writeRun(i.data, `run-${i.dir.split('/').at(-1)}`);
  }
  const at = new Date().toISOString();
  writeFileSync(
    join(live!.data, 'run-live', 'labels.jsonl'),
    `${JSON.stringify({ at, key: 'variant', value: 'a' })}\n`
  );
  writeFileSync(
    join(live!.data, 'run-live', 'checks.jsonl'),
    `${JSON.stringify({ at, step: 'review', check: { check: 'quality', pass: true, ms: 0, value: { score: 3 } }, version: 'v', usd: 0 })}\n`
  );
  writeFileSync(
    join(live!.data, 'run-live', 'trace.jsonl'),
    `${JSON.stringify({ at, step: 'implement', event: { id: 'go', issue: 1, kind: 'comment', actor: 'me', bot: false, trusted: true, at, source: 'run' } })}\n`
  );
  vi.stubEnv('AGI_STUDIO_INSTANCES', JSON.stringify({ root, names: ['live', 'bench'] }));
  vi.stubEnv('AGI_STUDIO_DIR', undefined);
  vi.stubEnv('AGI_STUDIO_DATA', undefined);
  vi.stubEnv('AGENTGRAPH_CONFIG', join(import.meta.dirname, '../examples/plugins/agentgraph.config.ts'));
  const { server, base } = await startStudioServer();
  const get = async (path: string) => {
    const response = await fetch(`${base}${path}`);
    return [response.status, await response.json()];
  };
  try {
    const runs = (query: string) => runStudioAction(`${base}/api/actions${query}`, actions => actions.runs());
    const opened = (query: string, id: string) =>
      runStudioAction(`${base}/api/actions${query}`, actions => actions.run({ id }));
    const listed = async (name: string) => (await runs(`?instance=${name}`)).map(r => `${r.fixture} ${r.run.id}`);
    expect(await listed('live')).toEqual(['live/issue run-live']);
    expect(await listed('bench')).toEqual(['bench/issue run-bench']);
    expect(await opened('?instance=bench', 'run-bench')).toMatchObject({ instance: 'bench' });
    expect(await opened('?instance=live', 'run-bench')).toBeNull();
    const tail = (after: { trace: number; checks: number }) =>
      runStudioAction(`${base}/api/actions?instance=live`, actions => actions.run({ id: 'run-live', after }));
    expect((await opened('?instance=live', 'run-live'))?.trace.map(line => 'check' in line)).toEqual([false, true]);
    expect((await tail({ trace: 1, checks: 0 }))?.trace.map(line => 'check' in line)).toEqual([true]);
    expect(await tail({ trace: 1, checks: 1 })).toMatchObject({ trace: [], usd: 0 });
    for (const query of ['', '?instance=other']) await expect(runs(query)).rejects.toThrow();
    expect((await fetch(`${base}/api/plugins/results/data`)).status).toBe(404);
    const [, results] = await get('/api/plugins/results/data?instance=bench');
    expect(results.sheet.runs.map((r: { key: string }) => r.key)).toEqual(['run-bench']);
    expect((await fetch(`${base}/api/plugins/bench/data`)).status).toBe(404);
    const benched = async (instance: string) => {
      const [, data] = await get(`/api/plugins/bench/data?instance=${instance}`);
      return {
        rows: data.rows.map((r: { instance: string; run: string; labels: Record<string, string> }) => [
          r.instance,
          r.run,
          r.labels.instance,
          r.labels.variant,
        ]),
        fields: data.fields,
      };
    };
    expect(await benched('live')).toEqual({
      rows: [['live', 'run-live', 'live', 'a']],
      fields: [{ check: 'quality', field: 'score', type: 'number' }],
    });
    expect((await benched('bench')).rows).toEqual([['bench', 'run-bench', 'bench', undefined]]);
    const served = await (await fetch(`${base}/@id/__x00__virtual:served`)).text();
    expect(served).toContain('"name":"live","title":"live","problems":[],"local":true');
    expect(served).toContain('"name":"bench"');
    const manifest = await (await fetch(`${base}/@id/__x00__virtual:agentgraph-pages`)).text();
    expect(manifest).toContain('"view":"results","href":"/results","instance":"live"');
    expect(manifest).toContain('"instance":"bench"');
    const fixtures = await (await fetch(`${base}/@id/__x00__virtual:fixtures`)).text();
    expect(fixtures).toContain('"id":"live/issue"');
    expect(fixtures).toContain('"id":"bench/issue"');
    await vi.waitFor(() => expect(server.watcher.getWatched()).toHaveProperty(realpathSync(bench!.data)));
    const sent = vi.spyOn(server.ws, 'send');
    writeRun(bench!.data, 'run-later');
    await vi.waitFor(() =>
      expect(sent).toHaveBeenCalledWith('agi:changed', {
        topics: expect.arrayContaining(['bench:data', 'bench:data:run-later', 'bench:results', 'bench:bench']),
      })
    );
  } finally {
    await server.close();
    vi.unstubAllEnvs();
  }
});

const readStudioUrl = async (url: string) =>
  (await readInstanceEnv({ dir: '/data/stacks-kit', owner: 'o', base: 'main' }, {}, { AGENTGRAPH_STUDIO_URL: url })).env
    .AGENTGRAPH_STUDIO_URL;

it('links an instance run under the studio address plus the instance name', async () => {
  expect(await readStudioUrl('http://127.0.0.1:5600/')).toBe('http://127.0.0.1:5600/stacks-kit');
  expect(await readStudioUrl('')).toBe('');
});

it('ignores instance settings from the shell when it serves several instances, as the loop does', async () => {
  const { root: dir, seed } = seeded('studio-shell', { 'README.md': 'hello' });
  removeAfter(dir);
  const root = join(dir, 'instances');
  for (const name of ['left', 'right']) {
    const i = await ensureInstance(root, name, seed);
    writeFileSync(
      join(i.dir, 'instance.yaml'),
      `checkout: ${seed}\nbase: main\nowner: o\nexported: {}\ngraph: ${starter}\n`
    );
  }
  vi.stubEnv('AGI_STUDIO_INSTANCES', JSON.stringify({ root, names: ['left', 'right'] }));
  vi.stubEnv('AGENTGRAPH_TRACKER_DIR', join(dir, 'elsewhere'));
  const warned = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const served = await makeServedGraphs().read();
    expect(served.map(({ name, local, problems }) => ({ name, local, problems }))).toEqual([
      { name: 'left', local: true, problems: [] },
      { name: 'right', local: true, problems: [] },
    ]);
    expect(warned).toHaveBeenCalledWith(expect.stringContaining('ignoring AGENTGRAPH_TRACKER_DIR from the shell'));
  } finally {
    warned.mockRestore();
    vi.unstubAllEnvs();
  }
});

it.each(['plugins', 'runs'])('refuses to serve an instance named %s, which would hide a studio page', async name => {
  const { root: dir, seed } = seeded(`studio-reserved-${name}`, { 'README.md': 'hello' });
  removeAfter(dir);
  const root = join(dir, 'instances');
  await ensureInstance(root, name, seed);
  const ran = spawnSync(process.execPath, [join(studioDir, 'dev.ts'), '--instance', name, '--data', root], {
    encoding: 'utf8',
    env: { ...process.env, NODE_OPTIONS: '' },
    timeout: 20_000,
    killSignal: 'SIGKILL',
  });
  expect([ran.status, ran.stderr.trim()]).toEqual([
    2,
    `an instance named ${name} would hide the studio pages at /${name}; rename ${join(root, name)}`,
  ]);
});

it('serves an instance whose tracker folder is set apart from its own, and names its verbs', async () => {
  const { root: dir, seed } = seeded('studio-tracker-dir', { 'README.md': 'hello' });
  removeAfter(dir);
  const root = join(dir, 'instances');
  const i = await ensureInstance(root, 'moved', seed);
  writeFileSync(
    join(i.dir, 'instance.yaml'),
    `checkout: ${seed}\nbase: main\nowner: o\nexported: {}\ngraph: ${starter}\n`
  );
  const tracker = join(dir, 'elsewhere');
  mkdirSync(tracker);
  renameSync(join(i.tracker, 'origin.git'), join(tracker, 'origin.git'));
  vi.stubEnv('AGI_STUDIO_INSTANCES', JSON.stringify({ root, names: ['moved'] }));
  vi.stubEnv('AGENTGRAPH_TRACKER_DIR', tracker);
  onTestFinished(() => void vi.unstubAllEnvs());
  const [served] = await makeServedGraphs().read();
  expect([served?.problems, served?.local, served?.verbs]).toEqual([
    [],
    true,
    expect.arrayContaining(['say', 'merge', 'review']),
  ]);
});

it('closes the tracker setup groups of a replaced instance that names a graph', async () => {
  const { root: dir, seed } = seeded('studio-setup-groups', { 'README.md': 'hello' });
  removeAfter(dir);
  const graph = join(dir, 'graph');
  cpSync(starter, graph, { recursive: true });
  writeFileSync(
    join(graph, 'crash.ts'),
    `export { default } from ${JSON.stringify(join(import.meta.dirname, 'fixtures/remote/crash.ts'))};\n`
  );
  writeFileSync(
    join(graph, 'settings.yaml'),
    `${readFileSync(join(starter, 'settings.yaml'), 'utf8')}  ./crash.ts:\n    group: one\n`
  );
  const root = join(dir, 'instances');
  const i = await ensureInstance(root, 'live', seed);
  writeFileSync(
    join(i.dir, 'instance.yaml'),
    `checkout: ${seed}\nbase: main\nowner: o\nexported: {}\ngraph: ${graph}\n`
  );
  vi.stubEnv('AGI_STUDIO_INSTANCES', JSON.stringify({ root, names: ['live'] }));
  vi.stubEnv('AGENTGRAPH_CONFIG', join(import.meta.dirname, '../examples/plugins/agentgraph.config.ts'));
  onTestFinished(() => void vi.unstubAllEnvs());
  const sockets = () => readdirSync(join(i.data, 'sockets')).length;
  const served = makeServedGraphs();
  expect((await served.read())[0]?.problems).toEqual([]);
  const settled = sockets();
  for (let n = 0; n < 2; n++) {
    served.forget();
    await served.read();
  }
  expect(sockets()).toBe(settled);
  await Promise.all((await served.read()).flatMap(one => [one.graph?.registry.close(), one.close?.()]));
});
