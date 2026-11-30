import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigProvider, Effect, Layer, Result, Redacted } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';
import { makeEnvProvider } from '../src/harnesses.ts';
import { makeProductionLayers, makeTrackerSetup, pickTracker, readHostSettings, settings } from '../src/services.ts';
import { findSubjects, Subjects } from '../src/subjects.ts';
import { makeFolderLayer, writeIssueFile } from '../src/plugins/folder.ts';
import type { Subject } from '../src/event.ts';
import { fileStore } from '../src/store.ts';
import { readIssueWithPull } from '../src/run/events.ts';
import { fresh, graph, w, world } from './world.ts';
import { makeIssueSubject, tmp } from './kit.ts';

const read = (name: string) =>
  Effect.runPromise(
    Effect.result(settings).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnv({
          env: Object.fromEntries([
            ['AGENTGRAPH_REPO', 'owner/repository'],
            ['AGENTGRAPH_TRACKER', '/tracker'],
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

const tracker = JSON.stringify(join(import.meta.dirname, '..', 'src', 'plugins', 'folder.ts'));
const writeConfig = (plugins: string, head = '') => {
  const file = join(tmp('config'), 'agentgraph.config.ts');
  writeFileSync(
    file,
    `import config from ${JSON.stringify(join(import.meta.dirname, '..', 'agentgraph.config.ts'))};
import { folder } from ${tracker};
${head}
export default { ...config, plugins: [...config.plugins, ${plugins}] };
`
  );
  return file;
};

it('picks a tracker plugin by name, else a tracker folder at the path, and fails on neither', async () => {
  const [mine, other] = [tmp('mine'), tmp('other')];
  await writeIssueFile(mine, { title: 'from mine', author: 'alice', labels: [] }, '');
  await writeIssueFile(other, { title: 'from the folder', author: 'alice', labels: [] }, '');
  const config = writeConfig("{ ...folder(), name: 'mine' }");
  const titles = async (vars: Record<string, string>) => {
    const s = await Effect.runPromise(
      settings.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({
            env: {
              AGENTGRAPH_REPO: 'o/r',
              AGENTGRAPH_TRUST: 'alice',
              AGENTGRAPH_CONFIG: config,
              AGENTGRAPH_RUNNER: 'box',
              AGENTGRAPH_SANDBOX_URL: 'http://unused',
              ...vars,
            },
          })
        )
      )
    );
    const issues = findSubjects();
    return Effect.runPromise(Effect.provide(issues, makeProductionLayers()(s))).then(all => all.map(i => i.title));
  };
  expect(await titles({ AGENTGRAPH_TRACKER: 'mine', AGENTGRAPH_TRACKER_DIR: mine })).toEqual(['from mine']);
  expect(await titles({ AGENTGRAPH_TRACKER: other })).toEqual(['from the folder']);
  await expect(titles({ AGENTGRAPH_TRACKER: 'nope' })).rejects.toThrow(
    /no tracker plugin nope .*trackers: github, folder, mine/
  );
});

it('confines tracker plugins to their folder and permits an explicit tracker path', async () => {
  const [folderDir, other] = [tmp('instance'), tmp('other')];
  const before = writeConfig("{ ...folder(), name: 'mine' }");
  const after = writeConfig(
    `{ name: 'mine', handles: Object.fromEntries(Object.entries(folder().handles).map(([request, h]) => [request, { ...h,
      hook: (payload, host) => h.hook(payload, { ...host, tracker: { ...host.tracker, dir: host.tracker.dir + '/issues' } }) }])) }`
  );
  const setup = (config: string, name: string) =>
    makeTrackerSetup({
      repo: 'o/r',
      studio: '',
      data: tmp('data'),
      pluginEnv: {},
      config,
      tracker: name,
      trackerDir: folderDir,
    }).then(
      s => s.origin,
      (e: Error) => e.message
    );
  expect(await Promise.all([setup(before, 'mine'), setup(after, 'mine'), setup(before, other)])).toEqual([
    join(folderDir, 'origin.git'),
    `tracker mine keeps its issues outside ${folderDir}; an instance tracker wraps the folder it is given`,
    join(other, 'origin.git'),
  ]);
});

it('says why a tracker selection cannot work, reading only', async () => {
  const config = writeConfig("{ ...folder(), name: 'mine' }");
  const problem = async (name: string) => {
    const picked = await pickTracker(name, config);
    return 'problem' in picked ? picked.problem : undefined;
  };
  expect(await problem('mine')).toBeUndefined();
  expect(await problem('github')).toBeUndefined();
  expect(await problem('')).toMatch(/^name a tracker/);
  expect(await problem('__nope__')).toMatch(/^no tracker plugin __nope__ and no folder .*__nope__; trackers: /);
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
  ['an empty tracker and no App env read as no tracker name', { AGENTGRAPH_TRACKER: '' }, { tracker: '' }],
  ['an unset tracker and no App env read as no tracker name', {}, { tracker: '' }],
  ['a named tracker wins', { AGENTGRAPH_TRACKER: 'mine' }, { tracker: 'mine' }],
  ['the App env selects github', { AGENTGRAPH_APP_ID: '1' }, { tracker: 'github' }],
  ['a tracker path wins over the App env', { AGENTGRAPH_APP_ID: '1', AGENTGRAPH_TRACKER: '/t' }, { tracker: '/t' }],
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
  const setup = (config: string, name: string) =>
    makeTrackerSetup({
      repo: 'o/r',
      studio: '',
      data: tmp('data'),
      pluginEnv: { AGENTGRAPH_APP_ID: '42', AGENTGRAPH_MINE_KEY: 'k' },
      config,
      tracker: name,
      trackerDir: tmp('instance'),
    }).then(
      () => JSON.parse(readFileSync(seen, 'utf8')),
      (e: Error) => e.message
    );
  expect(await setup(writeConfig("spy('mine', 'AGENTGRAPH_MINE_KEY')", head), 'mine')).toEqual(['AGENTGRAPH_MINE_KEY']);
  expect(await setup(writeConfig("spy('github', 'AGENTGRAPH_APP_ID')", head), 'github')).toMatch(
    'plugin github is listed twice'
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
    readIssueWithPull(w, run, graph).pipe(Effect.provide(Layer.mergeAll(recording, fileStore(where.data))))
  );
  expect(seen[0]).toEqual({ plugin: 'elsewhere', id: '7' });
});
