import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigProvider, Effect, Layer, Result, Redacted } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';
import { makeEnvProvider, readConfigFile, readConfiguredGraph } from '../src/harnesses.ts';
import { loadGraph } from '../src/folder.ts';
import { Sandbox } from '../src/sandbox.ts';
import {
  makeProductionLayers,
  makeTrackerSetup,
  readConfiguredPlugins,
  readHostSettings,
  settings,
} from '../src/services.ts';
import {
  runSubjectEffect,
  findSubjects,
  ReadSubject,
  Subjects,
  makeSubjectsLayer,
  SettleSubject,
  SubjectClose,
  WriteSubject,
} from '../src/subjects.ts';
import { folder, makeFolderLayer, writeIssueFile } from '../examples/plugins/trackers/folder.ts';
import type { Subject } from '../src/event.ts';
import { fileStore, Store } from '../src/store.ts';
import { mergePull, PullMerge } from '../src/plugins/pulls.ts';
import { definePlugin, readPlugins } from '../src/plugin.ts';
import { writeProposals } from '../src/run/settle.ts';
import { readHooks, readIssueWithPull } from '../src/run/events.ts';
import { fresh, graph, w, world } from './world.ts';
import { git, makeIssueSubject, tmp } from './kit.ts';

const read = (name: string) =>
  Effect.runPromise(
    Effect.result(settings).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnv({
          env: Object.fromEntries([
            ['AGENTGRAPH_REPO', 'owner/repository'],
            ['AGENTGRAPH_SESSION_ENV', name],
            [name, 'private-value'],
          ]),
        })
      )
    )
  );

it.each(['AGENTGRAPH_TOOL_SECRET', 'AGENTGRAPH_APP_KEY', 'GH_TOKEN', 'PLUGIN_PASSWORD', 'UNREVIEWED_VALUE'])(
  'refuses forwarding %s to sessions',
  async name => {
    const result = await read(name);
    expect(Result.isFailure(result)).toBe(true);
    expect(String(Result.getFailure(result))).toContain('may list only model login variables');
  }
);

it.each(['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'AGENTGRAPH_CHATGPT_AUTH', 'OPENCODE_AUTH_CONTENT'])(
  'still forwards model authentication through %s',
  async name => {
    const result = await read(name);
    expect(Result.isSuccess(result)).toBe(true);
    expect(Redacted.value(Result.getOrThrow(result).passed[name]!)).toBe('private-value');
  }
);

const tracker = JSON.stringify(join(import.meta.dirname, '../examples/plugins/trackers/folder.ts'));
const writeConfig = (plugins: string, head = '') => {
  const file = join(tmp('config'), 'agentgraph.config.ts');
  writeFileSync(
    file,
    `import config from ${JSON.stringify(join(import.meta.dirname, '../agentgraph.config.ts'))};
import { github } from ${JSON.stringify(join(import.meta.dirname, '../src/plugins/github.ts'))};
import { folder } from ${tracker};
${head}
export default { ...config, plugins: [...config.plugins.filter(p => p.name !== 'github'), ${plugins}] };
`
  );
  return file;
};

it('reads issues through the one listed tracker, in the folder it is given', async () => {
  const mine = tmp('mine');
  await writeIssueFile(mine, { title: 'from mine', author: 'alice', labels: [] }, '');
  const s = await Effect.runPromise(
    settings.pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnv({
          env: {
            AGENTGRAPH_REPO: 'o/r',
            AGENTGRAPH_TRUST: 'alice',
            AGENTGRAPH_CONFIG: writeConfig("{ ...folder(), name: 'mine' }"),
            AGENTGRAPH_RUNNER: 'box',
            AGENTGRAPH_SANDBOX_URL: 'http://unused',
            AGENTGRAPH_TRACKER_DIR: mine,
          },
        })
      )
    )
  );
  const layers = makeProductionLayers()(s, await readConfiguredPlugins(s.config));
  const issues = await Effect.runPromise(Effect.provide(runSubjectEffect(findSubjects()), layers));
  expect([s.tracker, issues.map(i => i.title)]).toEqual(['mine', ['from mine']]);
});

it('picks the one listed tracker and says why it cannot pick', async () => {
  const registry = await readConfiguredPlugins(writeConfig('folder()'));
  expect(registry.handlers.get(ReadSubject._tag)?.plugin).toBe('folder');
  await expect(readConfiguredPlugins(writeConfig('folder(), github()'))).rejects.toThrow(
    /takes one handler, but plugin folder and plugin github both handle it/
  );
  await expect(
    makeTrackerSetup(
      { repo: 'o/r', studio: '', data: tmp('data'), pluginEnv: {}, trackerDir: '' },
      await readConfiguredPlugins(writeConfig(''))
    )
  ).rejects.toThrow('the plugin list has no tracker');
});

it('builds the tracker setup from the registry it is given, without reading a config', async () => {
  const folderDir = tmp('instance');
  const config = join(tmp('none'), 'agentgraph.config.ts');
  const s = { repo: 'o/r', studio: '', data: tmp('data'), pluginEnv: {}, config, trackerDir: folderDir };
  const setup = await makeTrackerSetup(s, await readPlugins([{ ...folder(), name: 'mine' }]));
  expect([setup.tracker, setup.origin]).toEqual(['mine', join(folderDir, 'origin.git')]);
});

it('confines tracker plugins to their folder', async () => {
  const folderDir = tmp('instance');
  const before = writeConfig("{ ...folder(), name: 'mine' }");
  const after = writeConfig(
    `{ name: 'mine', handles: Object.fromEntries(Object.entries(folder().handles).map(([request, h]) => [request, { ...h,
      hook: (payload, host) => h.hook(payload, { ...host, tracker: { ...host.tracker, dir: host.tracker.dir + '/issues' } }) }])) }`
  );
  const setup = (config: string) =>
    readConfiguredPlugins(config)
      .then(registry =>
        makeTrackerSetup({ repo: 'o/r', studio: '', data: tmp('data'), pluginEnv: {}, trackerDir: folderDir }, registry)
      )
      .then(
        s => s.origin,
        (e: Error) => e.message
      );
  expect(await Promise.all([setup(before), setup(after)])).toEqual([
    join(folderDir, 'origin.git'),
    `tracker mine keeps its issues outside ${folderDir}; it wraps the folder it is given`,
  ]);
});

const readWith = (env: Record<string, string>) =>
  Effect.runPromise(
    Effect.result(settings).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        makeEnvProvider({ AGENTGRAPH_REPO: 'owner/repository', ...env })
      )
    )
  );

it.each([
  ['an empty trust override trusts no one', { AGENTGRAPH_TRUST: '' }, { trust: [] }],
  ['trusted logins are trimmed', { AGENTGRAPH_TRUST: 'alice, bob ,carol' }, { trust: ['alice', 'bob', 'carol'] }],
  ['an empty cache volume disables the cache', { AGENTGRAPH_CACHE_VOLUME: '' }, { cache: '' }],
  ['unset settings take their defaults', {}, { trust: undefined, cache: 'agentgraph-cache', checkLogs: 'all' }],
  ['numbers are trimmed', { AGENTGRAPH_EVERY: ' 3 ', AGENTGRAPH_COMPRESS_DAYS: ' 7' }, { every: 3, compress: 7 }],
  ['an empty compress setting is 0, never', { AGENTGRAPH_COMPRESS_DAYS: '' }, { compress: 0 }],
  ['the default plugin list picks github', {}, { tracker: 'github' }],
])('%s', async (_name, env, expected) => {
  expect(Result.getOrThrow(await readWith(env))).toMatchObject(expected);
});

it.each([
  ['AGENTGRAPH_CHECK_LOGS', ''],
  ['AGENTGRAPH_COMPRESS_DAYS', 'NaN'],
  ['AGENTGRAPH_EVERY', ''],
])('refuses %s=%j and names it', async (name, value) => {
  const result = await readWith({ [name]: value });
  expect(Result.isFailure(result)).toBe(true);
  expect(JSON.stringify(Result.getFailure(result))).toContain(name);
});

afterEach(() => vi.unstubAllEnvs());

it('reads host settings from the environment, keeping empty values and naming a bad number', async () => {
  vi.stubEnv('AGENTGRAPH_COMPRESS_DAYS', 'NaN');
  await expect(readHostSettings({ data: '/data' })).rejects.toThrow('AGENTGRAPH_COMPRESS_DAYS');
  vi.stubEnv('AGENTGRAPH_COMPRESS_DAYS', '');
  expect(await readHostSettings({ data: '/data' })).toMatchObject({ compress: 0 });
});

it('gives a tracker plugin only the env it declares and refuses a name listed twice', async () => {
  const seen = join(tmp('seen'), 'env');
  const head = `import { writeFileSync } from 'node:fs';
const read = folder().handles['tracker.read'];
const spy = (name, variable) => ({ name, env: [variable], handles: { ...folder().handles, 'tracker.read': { ...read,
  hook: (payload, host) => (writeFileSync(${JSON.stringify(seen)}, JSON.stringify(Object.keys(host.env))), read.hook(payload, host)) } } });`;
  const setup = (config: string) =>
    readConfiguredPlugins(config)
      .then(registry =>
        makeTrackerSetup(
          {
            repo: 'o/r',
            studio: '',
            data: tmp('data'),
            pluginEnv: { AGENTGRAPH_APP_ID: '42', AGENTGRAPH_MINE_KEY: 'k' },
            trackerDir: tmp('instance'),
          },
          registry
        )
      )
      .then(
        () => JSON.parse(readFileSync(seen, 'utf8')),
        (e: Error) => e.message
      );
  expect(await setup(writeConfig("spy('mine', 'AGENTGRAPH_MINE_KEY')", head))).toEqual(['AGENTGRAPH_MINE_KEY']);
  expect(await setup(writeConfig("spy('folder', 'AGENTGRAPH_MINE_KEY'), folder()", head))).toMatch(
    'plugin folder is listed twice'
  );
});

it('finds only the subjects that match the labels, and no more than the limit', async () => {
  const dir = tmp('find');
  await writeIssueFile(dir, { title: 'plain greeting', author: 'alice', labels: [] }, 'hello');
  await writeIssueFile(dir, { title: 'tagged greeting', author: 'alice', labels: ['bug'] }, 'hello');
  await writeIssueFile(dir, { title: 'another greeting', author: 'alice', labels: ['bug'] }, 'hello');
  const titles = (filter: Parameters<typeof findSubjects>[0]) =>
    Effect.runPromise(findSubjects(filter).pipe(Effect.provide(makeFolderLayer(dir)))).then(all =>
      all.map(i => i.title)
    );
  expect(await titles({ labels: ['bug'] })).toEqual(['tagged greeting', 'another greeting']);
  expect(await titles({ labels: ['bug'], query: 'greeting' })).toEqual(['tagged greeting', 'another greeting']);
  expect(await titles({ limit: 1 })).toHaveLength(1);
  expect(await titles({ limit: 1, query: 'greeting' })).toHaveLength(1);
});

it('reads a run subject through its own plugin, not the active tracker', async () => {
  const where = world();
  const seen: Subject[] = [];
  const recording = Layer.effect(
    Subjects,
    Effect.map(Subjects, s => ({
      ...s,
      read: (subject: Subject) => (seen.push(subject), s.read(makeIssueSubject(7))),
    }))
  ).pipe(Layer.provide(makeFolderLayer(where.tracker)));
  const run = { ...fresh(), subject: { plugin: 'elsewhere', id: '7' } };
  await Effect.runPromise(
    readIssueWithPull({ workflows: { [run.workflow]: w } }, run).pipe(
      Effect.provide(Layer.mergeAll(recording, fileStore(where.data)))
    )
  );
  expect(seen[0]).toEqual({ plugin: 'elsewhere', id: '7' });
});

it('opens workspaces in the git group settings.yaml names', async () => {
  const trackerDir = tmp('instance');
  const seed = tmp('seed');
  git(seed, 'init', '-q', '-b', 'main');
  git(seed, 'commit', '-q', '--allow-empty', '-m', 'a');
  git(trackerDir, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(seed, 'push', '-q', join(trackerDir, 'origin.git'), 'main');
  const engine = tmp('engine-data');
  const runner = JSON.stringify(join(import.meta.dirname, '../src/plugin.ts'));
  const config = writeConfig(
    "folder(), definePlugin({ name: 'host', runner: () => Effect.succeed({ open: () => Effect.succeed({ lines: () => Stream.empty }) }) })",
    `import { Effect, Stream } from 'effect';
import { definePlugin } from ${runner};`
  );
  const s = await Effect.runPromise(
    settings.pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        makeEnvProvider({
          AGENTGRAPH_REPO: 'o/r',
          AGENTGRAPH_CONFIG: config,
          AGENTGRAPH_TRACKER_DIR: trackerDir,
          AGENTGRAPH_DATA: engine,
          AGENTGRAPH_RUNNER: 'host',
        })
      )
    )
  );
  const dir = tmp('graph');
  writeFileSync(join(dir, 'settings.yaml'), 'plugins: { git: { group: gitbox } }\n');
  const { plugins } = await Effect.runPromise(readConfigFile(config));
  const graph = await Effect.runPromise(loadGraph(dir, [], undefined, plugins));
  const work = await Effect.runPromise(
    Effect.scoped(Effect.flatMap(Sandbox, box => box.checkout({ from: 'main' }))).pipe(
      Effect.provide(makeProductionLayers()(s, graph.registry))
    )
  );
  expect([work.dir.startsWith(engine), work.dir.includes('/cache/work/')]).toEqual([false, true]);
});

const countServedGit = () =>
  execFileSync('ps', ['-ww', '-o', 'ppid=,command=', '-A'], { encoding: 'utf8' })
    .split('\n')
    .map(line => line.trim().split(/\s+/))
    .filter(([ppid, ...command]) => ppid === String(process.pid) && command.join(' ').includes('src/plugins/git.ts'))
    .length;

it('sends tracker writes and instances.changed to the git group settings.yaml names', async () => {
  const trackerDir = tmp('instance');
  const seed = tmp('seed');
  git(seed, 'init', '-q', '-b', 'main');
  git(seed, 'commit', '-q', '--allow-empty', '-m', 'a');
  git(trackerDir, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(seed, 'push', '-q', join(trackerDir, 'origin.git'), 'main');
  const dir = tmp('graph');
  writeFileSync(join(dir, 'settings.yaml'), 'plugins: { git: { group: trackerbox } }\n');
  const s = await Effect.runPromise(
    settings.pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        makeEnvProvider({
          AGENTGRAPH_REPO: 'o/r',
          AGENTGRAPH_CONFIG: writeConfig('folder()'),
          AGENTGRAPH_TRACKER_DIR: trackerDir,
          AGENTGRAPH_DATA: tmp('engine-data'),
          AGENTGRAPH_DIR: dir,
        })
      )
    )
  );
  const before = countServedGit();
  const { registry } = await Effect.runPromise(readConfiguredGraph(dir, s));
  const setup = await makeTrackerSetup(s, registry);
  expect(countServedGit()).toBe(before + 1);
  await setup.instancesChanged.git!({ instances: [] });
});

it.each(['hook', 'push', 'settle'])('refuses a %s write after switching trackers', async mode => {
  const where = world();
  const write = vi.fn(async () => {
    throw new Error('reached the new tracker');
  });
  const registry = await readPlugins([
    definePlugin({ name: 'observer', hooks: { 'status.changed': async () => undefined } }),
    definePlugin({
      name: 'current',
      handles: [ReadSubject, WriteSubject, SettleSubject],
      hooks: { 'subject.read': write, 'subject.write': write, 'subject.settle': write },
    }),
  ]);
  const run = { ...fresh(), subject: { plugin: 'previous', id: '7' } };
  const proposal = { kind: 'comment', body: 'hello' } as const;
  const layer = Layer.merge(
    fileStore(where.data),
    makeSubjectsLayer(
      { plugin: 'current' },
      (subject, operation) =>
        registry.openRequests('engine', { data: where.data, env: {} }, undefined, subject, operation),
      request => registry.handlers.has(request._tag)
    )
  );
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      if (mode === 'hook') {
        const [hook] = yield* readHooks({ ...graph, registry });
        return yield* Effect.promise(() =>
          hook!.context(run, new AbortController().signal, [8], {}).write(8, proposal)
        );
      }
      return yield* Effect.flip(
        writeProposals(
          run,
          mode === 'push' ? [{ kind: 'push', branch: 'topic', message: 'hello' }] : [],
          mode === 'settle' ? [{ proposal }] : []
        )
      );
    }).pipe(Effect.provide(layer))
  );
  expect(JSON.stringify(result)).toContain('subject owned by plugin previous, which plugin current does not own');
  expect(write).not.toHaveBeenCalled();
});

it('refuses a merge-driven close after switching trackers', async () => {
  const data = tmp('branch-close');
  const branch = 'agentgraph/7';
  const write = vi.fn(async () => {
    throw new Error('reached the new tracker');
  });
  const merge = vi.fn(async () => ({ base: 'main', head: 'abc', branch }));
  const registry = await readPlugins([
    definePlugin({
      name: 'current',
      handles: [ReadSubject, SubjectClose],
      hooks: { 'subject.read': write, 'subject.close': write },
    }),
    definePlugin({ name: 'pulls', handles: [PullMerge], hooks: { 'pull.merge': merge } }),
  ]);
  const layer = makeSubjectsLayer(
    { plugin: 'current' },
    (subject, operation) => registry.openRequests('engine', { data, env: {} }, undefined, subject, operation),
    request => registry.handlers.has(request._tag)
  );
  await Effect.runPromise(
    Effect.flatMap(Store, store =>
      store.put({ ...fresh(), subject: { plugin: 'previous', id: '7' }, checkout: { branch, base: 'main' } })
    ).pipe(Effect.provide(fileStore(data)))
  );
  const result = await Effect.runPromise(Effect.flip(mergePull(data, 8)).pipe(Effect.provide(layer)));
  expect(result.message).toContain('subject owned by plugin previous, which plugin current does not own');
  expect(merge).toHaveBeenCalledOnce();
  expect(write).not.toHaveBeenCalled();
});
