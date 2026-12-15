import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { ConfigProvider, Config, Effect } from 'effect';
import { expect, it, vi } from 'vitest';
import {
  ensureGraph,
  ensureInstanceGraph,
  ensureInstance,
  findInstances,
  readPickedInstance,
} from '../src/instance.ts';
import { readInstanceEnv } from '../src/main.ts';
import { hostSettings, makeTrackerSetup, readConfiguredPlugins } from '../src/services.ts';
import { commit } from './kit.ts';
import { seeded } from './fixtures.ts';

it('names two independent instances of one checkout within an explicit root', async () => {
  const { root, seed } = seeded('named-instance', { 'file.txt': 'content' });
  const data = join(root, 'instances');
  const live = await ensureInstance(data, 'live', seed);
  const bench = await ensureInstance(data, 'bench', seed);
  expect([live.dir, bench.dir]).toEqual([join(data, 'live'), join(data, 'bench')]);
  expect(statSync(live.data).mode & 0o777).toBe(0o700);
  expect(findInstances(data).map(i => i.checkout)).toEqual([live.checkout, live.checkout]);
  expect(findInstances(join(root, 'other'))).toEqual([]);
  expect((await ensureInstance(data, 'live', seed)).made).toBe(false);
  await expect(ensureInstance(data, '../escape', seed)).rejects.toThrow('one path component');
  const other = seeded('other-instance', { 'file.txt': 'content' });
  await expect(ensureInstance(data, 'live', other.seed)).rejects.toThrow('belongs to');
});

it('reads every instance field strictly and resolves paths against its folder', async () => {
  const { root, seed } = seeded('instance-fields', { 'file.txt': 'content' });
  const instance = await ensureInstance(join(root, 'instances'), 'live', seed);
  const file = join(instance.dir, 'instance.yaml');
  const record = {
    ...parse(readFileSync(file, 'utf8')),
    repo: 'owner/repository',
    graph: '../../seed',
    env: '../keys.env',
    loop: true,
    trust: [],
    image: 'sandbox:custom',
    limits: { parallel: 1 },
  };
  writeFileSync(file, stringify(record));
  const [read] = findInstances(join(root, 'instances'));
  expect(read).toMatchObject({
    repo: 'owner/repository',
    env: join(root, 'instances', 'keys.env'),
    graph: seed,
    loop: true,
    trust: [],
    image: 'sandbox:custom',
    limits: { parallel: 1 },
  });
  writeFileSync(file, stringify({ ...record, tracker: 'ready' }));
  const rejected = `instance live: ${file}: Expected no excess property at ["tracker"]`;
  const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(findInstances(join(root, 'instances'))).toEqual([]);
  expect(warn).toHaveBeenCalledWith(`skipping ${rejected}`);
  warn.mockRestore();
  await expect(readPickedInstance(join(root, 'instances'), 'live', false)).rejects.toThrow(rejected);
  writeFileSync(file, stringify(record));
  await expect(ensureGraph(read!)).resolves.toBe(seed);
});

it('selects the updated committed graph before callers discover plugins', async () => {
  const w = seeded('instance-snapshot', { '.agentgraph/settings.yaml': 'image: sandbox:old\n' });
  const i = await ensureInstance(join(w.root, 'instances'), 'live', w.seed);
  commit(w.seed, { '.agentgraph/settings.yaml': 'image: sandbox:reviewed\n' });
  writeFileSync(join(w.seed, '.agentgraph/settings.yaml'), 'image: sandbox:unreviewed\n');
  const graph = await ensureInstanceGraph(i);
  expect(readFileSync(join(graph, 'settings.yaml'), 'utf8')).toBe('image: sandbox:reviewed\n');
  expect(await ensureInstanceGraph(i)).toBe(graph);
});

it('skips an old record in the listing with a warning', async () => {
  const { root, seed } = seeded('old-record', { 'file.txt': 'content' });
  const data = join(root, 'instances');
  const live = await ensureInstance(data, 'live', seed);
  mkdirSync(join(data, 'old-6ff957-local'));
  writeFileSync(
    join(data, 'old-6ff957-local', 'instance.yaml'),
    stringify({ repo: seed, base: 'main', owner: 'o', exported: {} })
  );
  const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(findInstances(data).map(i => i.dir)).toEqual([live.dir]);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining(join(data, 'old-6ff957-local', 'instance.yaml')));
  warn.mockRestore();
});

it('makes an unnamed instance only beside instances of other checkouts', async () => {
  const { root, seed } = seeded('implicit-instance', { 'file.txt': 'content' });
  const other = seeded('implicit-other', { 'file.txt': 'content' });
  const data = join(root, 'instances');
  const first = await ensureInstance(data, undefined, seed);
  expect([first.made, first.dir]).toEqual([true, join(data, 'seed')]);
  expect((await ensureInstance(data, undefined, seed)).made).toBe(false);
  const next = join(root, 'next');
  await ensureInstance(next, 'mine', other.seed);
  expect((await ensureInstance(next, undefined, seed)).made).toBe(true);
  const flat = join(root, 'flat');
  mkdirSync(join(flat, 'runs'), { recursive: true });
  await expect(ensureInstance(flat, undefined, seed)).rejects.toThrow(`${flat} has no instance seed but holds runs`);
  const old = join(root, 'old');
  mkdirSync(join(old, 'seed-6ff957-local'), { recursive: true });
  writeFileSync(join(old, 'seed-6ff957-local', 'instance.yaml'), stringify({ repo: seed }));
  await expect(ensureInstance(old, undefined, seed)).rejects.toThrow('holds seed-6ff957-local; pass --instance');
  const renamed = join(root, 'renamed');
  await ensureInstance(renamed, 'live', seed);
  await expect(ensureInstance(renamed, undefined, seed)).rejects.toThrow('holds live');
  expect((await ensureInstance(flat, 'seed', seed)).made).toBe(true);
});

it('treats an empty AGENTGRAPH_PROVIDER as unset so the record provider wins', async () => {
  vi.stubEnv('AGENTGRAPH_PROVIDER', '');
  try {
    const scope = await readInstanceEnv({ provider: 'saved', data: '/unused' });
    const named = await Effect.runPromise(
      Config.String('AGENTGRAPH_PROVIDER').pipe(Effect.provideService(ConfigProvider.ConfigProvider, scope.config))
    );
    expect(named).toBe('saved');
  } finally {
    vi.unstubAllEnvs();
  }
});

const readTracker = async (instance: object) =>
  (await readInstanceEnv({ data: '/unused', ...instance })).settings.tracker;

it('picks the tracker from the plugin list in the instance env, over the shell', async () => {
  const { root } = seeded('instance-tracker', { 'file.txt': 'content' });
  const env = join(root, 'github.env');
  writeFileSync(env, `AGENTGRAPH_CONFIG=${join(import.meta.dirname, '..', 'agentgraph.config.ts')}\n`);
  expect([await readTracker({}), await readTracker({ env })]).toEqual(['folder', 'github']);
});

it('picks the runner from --runner, then the instance env file, then instance.yaml, then the shell, then local', async () => {
  const { root } = seeded('instance-runner', { 'file.txt': 'content' });
  const env = join(root, 'runner.env');
  writeFileSync(env, 'AGENTGRAPH_RUNNER=file\n');
  const read = async (instance: object, flags = {}) =>
    Effect.runPromise(
      Config.all(hostSettings).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          (await readInstanceEnv({ data: '/unused', ...instance }, {}, {}, flags)).config
        ),
        Effect.map(s => s.runner)
      )
    );
  vi.stubEnv('AGENTGRAPH_RUNNER', undefined);
  try {
    expect(await read({})).toBe('local');
    vi.stubEnv('AGENTGRAPH_RUNNER', 'shell');
    expect(await read({})).toBe('shell');
    expect(await read({ runner: 'yaml' })).toBe('yaml');
    expect(await read({ runner: 'yaml', env })).toBe('file');
    expect(await read({ runner: 'yaml', env }, { AGENTGRAPH_RUNNER: 'flag' })).toBe('flag');
  } finally {
    vi.unstubAllEnvs();
  }
});

it('reads the flags, then the instance env file, then instance.yaml, then the shell', async () => {
  const { root } = seeded('instance-layers', { 'file.txt': 'content' });
  const env = join(root, 'one.env');
  writeFileSync(
    env,
    'AGENTGRAPH_PROVIDER=file\nAGENTGRAPH_REPO=file/repo\nAGENTGRAPH_STUDIO_URL=http://file.example/\n'
  );
  const shell = {
    AGENTGRAPH_PROVIDER: 'shell',
    AGENTGRAPH_REPO: 'shell/repo',
    AGENTGRAPH_IMAGE: 'shell:image',
    AGENTGRAPH_TRUST: 'shell-login',
    AGENTGRAPH_STUDIO_URL: 'http://shell.example',
  };
  for (const [name, value] of Object.entries(shell)) vi.stubEnv(name, value);
  const instance = {
    data: '/unused',
    dir: '/x/one',
    owner: 'o',
    provider: 'yaml',
    repo: 'yaml/repo',
    image: 'yaml:image',
  };
  const read = async (more: object, flags = {}) => {
    const scope = await readInstanceEnv({ ...instance, ...more }, {}, {}, flags);
    const provider = await Effect.runPromise(
      Config.String('AGENTGRAPH_PROVIDER').pipe(Effect.provideService(ConfigProvider.ConfigProvider, scope.config))
    );
    const { AGENTGRAPH_REPO, AGENTGRAPH_IMAGE, AGENTGRAPH_TRUST, AGENTGRAPH_STUDIO_URL } = scope.env;
    return { provider, AGENTGRAPH_REPO, AGENTGRAPH_IMAGE, AGENTGRAPH_TRUST, AGENTGRAPH_STUDIO_URL };
  };
  try {
    expect(await read({ env })).toEqual({
      provider: 'file',
      AGENTGRAPH_REPO: 'file/repo',
      AGENTGRAPH_IMAGE: 'yaml:image',
      AGENTGRAPH_TRUST: 'shell-login',
      AGENTGRAPH_STUDIO_URL: 'http://file.example/one',
    });
    expect(await read({ env, trust: [] }, { AGENTGRAPH_REPO: 'flag/repo' })).toMatchObject({
      AGENTGRAPH_REPO: 'flag/repo',
      AGENTGRAPH_TRUST: '',
    });
    expect(await read({})).toEqual({
      provider: 'yaml',
      AGENTGRAPH_REPO: 'yaml/repo',
      AGENTGRAPH_IMAGE: 'yaml:image',
      AGENTGRAPH_TRUST: 'shell-login',
      AGENTGRAPH_STUDIO_URL: 'http://shell.example/one',
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

it('opens each tracker with the App env file named by its instance', async () => {
  const { root } = seeded('instance-app', { 'file.txt': 'content' });
  vi.stubEnv('AGENTGRAPH_APP_ENV', join(root, 'missing.env'));
  try {
    const open = async (name: string) => {
      const file = join(root, name + '.env');
      const env = join(root, name + '-instance.env');
      writeFileSync(file, `AGENTGRAPH_APP_ID=42\nAGENTGRAPH_APP_KEY=offline-key\nAGENTGRAPH_FORK=acme/${name}\n`);
      writeFileSync(env, `AGENTGRAPH_APP_ENV=${file}\n`);
      const scope = await readInstanceEnv(
        { data: join(root, name), repo: 'acme/mono', env },
        {
          config: join(import.meta.dirname, '../agentgraph.config.ts'),
        }
      );
      return (await makeTrackerSetup(scope.settings, await readConfiguredPlugins(scope.settings.config))).push;
    };
    expect(await Promise.all(['one', 'two'].map(open))).toEqual([
      'https://github.com/acme/one.git',
      'https://github.com/acme/two.git',
    ]);
  } finally {
    vi.unstubAllEnvs();
  }
});
