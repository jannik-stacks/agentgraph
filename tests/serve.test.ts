import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Effect, Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { afterAll, describe, expect, it, onTestFinished } from 'vitest';
import { type GraphKeys, readKey, splitKeys } from '../src/keys.ts';
import { definePlugin, readPlugins, Refused } from '../src/plugin.ts';
import { loadGraph } from '../src/folder.ts';
import { makeServedGraphs } from '../studio/served.ts';
import { schedule } from '../src/plugins/index.ts';
import { readTrackerKey } from '../src/plugins/outcomes.ts';
import { Cwd, Exit, Pid } from './fixtures/remote/crash.ts';
import { Look } from './fixtures/remote/finder.ts';
import { First } from './fixtures/remote/relay.ts';
import { Fail, PairPid } from './fixtures/remote/pair.ts';
import { makeDockerArgs, makeProcessArgs } from '../src/serve.ts';
import echo, { Echo } from './fixtures/remote/echo.ts';
import { Go } from './fixtures/remote/runs.ts';
import { Later } from './fixtures/remote/sneak.ts';
import { Bind, Count, Wait } from './fixtures/remote/wire.ts';
import '../src/run/watch.ts';
import { makeTestTracker, tmp, write } from './kit.ts';

const dir = new URL('./fixtures/remote/', import.meta.url).pathname;
const saved = process.env.AGENTGRAPH_DATA;
const data = tmp('serve');
process.env.AGENTGRAPH_DATA = data;
afterAll(() => {
  process.env.AGENTGRAPH_DATA = saved;
});

const connect = (list: unknown[] = [echo], settings: Record<string, unknown> = { echo: { key: 'k' } }) =>
  readPlugins(
    list,
    { ...settings, './wire.ts': { greeting: 'hi', container: true } },
    { dir, launch: makeProcessArgs }
  );

const readMarker = async (path: string, text = 'true') => {
  for (let i = 0; i < 100 && !(existsSync(path) && readFileSync(path, 'utf8') === text); i++) await sleep(50);
  return readFileSync(path, 'utf8');
};

const openTooled = async (run: object, container: object | true = true) => {
  const registry = await readPlugins([], { './tooled.ts': { container } }, { dir, launch: makeProcessArgs });
  const host = registry.openRequests('tooled', { data, env: {} });
  const asked: unknown[] = [];
  const send: typeof host.send = async (tag, digest, input, signal) => {
    if (tag !== 'run.read') return host.send!(tag, digest, input, signal);
    asked.push(input);
    return { run };
  };
  return { registry, asked, host: { ...host, send } };
};

describe('a plugin listed with container', () => {
  it('streams items while the served handler runs and stops it on abort', async () => {
    const registry = await connect();
    const controller = new AbortController();
    const host = registry.openRequests('engine', { data, env: {} }, controller.signal);
    const items = (await host.call(Count, { from: 3 })) as AsyncIterable<number>;
    const iterator = items[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({ done: false, value: 3 });
    controller.abort();
    await iterator.return?.();
    expect(await readMarker(join(data, 'plugins', 'wire', 'stopped'))).toBe('true');
  });

  it('interrupts a served handler that answers once when the call aborts', async () => {
    const registry = await connect();
    const controller = new AbortController();
    const host = registry.openRequests('engine', { data, env: {} }, controller.signal);
    const waited = host.call(Wait, { marker: 'waited' }).catch((e: unknown) => e);
    await readMarker(join(data, 'plugins', 'wire', 'waited'), 'started');
    controller.abort();
    await waited;
    expect(await readMarker(join(data, 'plugins', 'wire', 'waited'))).toBe('true');
  });

  it('carries a declared error back as its class', async () => {
    const registry = await connect();
    const host = registry.openRequests('engine', { data, env: {} });
    const failed = await host.call(Bind, { caller: 'engine', refuse: true }).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(Refused);
    expect((failed as Refused).reason).toBe('wire refuses engine');
  });

  it('binds caller and operation on the engine side, also for the needs it calls back', async () => {
    const registry = await connect();
    const host = registry.openRequests('engine', { data, env: {} });
    expect(await host.call(Bind, { caller: 'forged' })).toEqual({
      caller: 'engine',
      operation: host.operation,
      said: 'wire',
    });
  });

  it('refuses a served call that no plugin handles', async () => {
    const registry = await connect([], {});
    const host = registry.openRequests('engine', { data, env: {} });
    expect(await host.call(Bind, { caller: 'engine' })).toMatchObject({
      said: 'plugin wire calls echo.say, which no plugin handles',
    });
  });

  it('serves reads through the sole tracker with any bound subject', async () => {
    const registry = await readPlugins(
      [makeTestTracker('alpha', 1)],
      { './finder.ts': { container: true } },
      { dir, launch: makeProcessArgs }
    );
    const look = (subject?: { plugin: string; id: string }) =>
      registry
        .openRequests(
          'engine',
          { data, env: {}, repo: 'o/r', tracker: { plugin: 'alpha', as: 'bot' } },
          undefined,
          subject
        )
        .call(Look, { query: 'q' });
    expect(await look()).toEqual(['1 by alpha']);
    expect(await look({ plugin: 'alpha', id: '1' })).toEqual(['1 by alpha']);
    expect(await look({ plugin: 'beta', id: '1' })).toEqual(['1 by alpha']);
    const boxed = await readPlugins(
      [],
      { './finder.ts': { container: true }, './boxed.ts': { container: true } },
      { dir, launch: makeProcessArgs }
    );
    expect(
      await boxed
        .openRequests('engine', { data, env: {}, repo: 'o/r', tracker: { plugin: 'boxed', as: 'bot' } })
        .call(Look, { query: 'q' })
    ).toEqual(['3 by boxed as bot for o/r']);
  });

  it('refuses a served call whose schema differs from the handler', async () => {
    const other = definePlugin({
      name: 'echo',
      handles: [Rpc.make('echo.say', { payload: { text: Schema.Number } })],
      hooks: { 'echo.say': async () => undefined },
    });
    const host = (await connect([other], {})).openRequests('engine', { data, env: {} });
    expect(await host.call(Bind, { caller: 'engine' })).toMatchObject({
      said: 'plugin wire calls echo.say with another schema than plugin echo handles',
    });
  });

  it('runs a served loop from instances.changed, reopens it with the last list after a crash and stops it', async () => {
    const registry = await readPlugins([], { './ticker.ts': { container: true } }, { dir, launch: makeProcessArgs });
    const ticked = join(data, 'plugins', 'ticker', 'ticked');
    const readTicked = () => JSON.parse(readFileSync(ticked, 'utf8'));
    const instances = [{ name: 'a', repo: 'o/r', every: 5, data: 'data', on: { issue: { issues: {} } } }];
    rmSync(join(data, 'plugins', 'ticker'), { recursive: true, force: true });
    await registry.instancesChanged.ticker!({ data, env: {}, instances });
    const { pid } = readTicked();
    process.kill(pid, 'SIGKILL');
    for (let i = 0; i < 100 && readTicked().pid === pid; i++) await sleep(50);
    expect([readTicked().pid === pid, readTicked().instances]).toEqual([false, instances]);
    await registry.instancesChanged.ticker!({ data, env: {}, instances: [] });
    expect(await readMarker(join(data, 'plugins', 'ticker', 'stopped'))).toBe('true');
  });

  it('lets a served plugin call the engine after its hook returned', async () => {
    const registry = await readPlugins([], { './sneak.ts': { container: true } }, { dir, launch: makeProcessArgs });
    const later = join(data, 'plugins', 'sneak', 'later.json');
    rmSync(later, { force: true });
    await registry.openRequests('engine', { data, env: {} }).call(Later, undefined);
    for (let i = 0; i < 100 && !existsSync(later); i++) await sleep(50);
    expect(JSON.parse(readFileSync(later, 'utf8'))).toEqual([
      '[]',
      'refused: plugin sneak calls sneak.nobody, which no plugin handles',
    ]);
  });

  it('gives a served plugin a streaming need it can read and cancel across the wire', async () => {
    rmSync(join(data, 'plugins', 'wire', 'stopped'), { force: true });
    const registry = await readPlugins(
      [],
      { './wire.ts': { greeting: 'hi', container: true }, './relay.ts': { container: true } },
      { dir, launch: makeProcessArgs }
    );
    const host = registry.openRequests('engine', { data, env: {} });
    expect(await host.call(First, { from: 5 })).toEqual([5]);
    expect(await readMarker(join(data, 'plugins', 'wire', 'stopped'))).toBe('true');
  });

  it('aborts an in-process need when a served plugin ends its stream', async () => {
    mkdirSync(join(data, 'plugins', 'wire'), { recursive: true });
    rmSync(join(data, 'plugins', 'wire', 'stopped'), { force: true });
    const registry = await readPlugins(
      [],
      { './wire.ts': { greeting: 'hi' }, './relay.ts': { container: true } },
      { dir, launch: makeProcessArgs }
    );
    const host = registry.openRequests('engine', { data, env: {} });
    expect(await host.call(First, { from: 5 })).toEqual([5]);
    expect(await readMarker(join(data, 'plugins', 'wire', 'stopped'))).toBe('true');
  });

  it('runs a shipped plugin by its bare name', async () => {
    const registry = await readPlugins([schedule()], { schedule: { container: true } }, { launch: makeProcessArgs });
    expect(Object.keys(registry.instancesChanged)).toEqual(['schedule', 'git']);
  });

  it('refuses a key that is no listed name, ./path or npm: package', async () => {
    await expect(readPlugins([], { '../wire.ts': {} })).rejects.toThrow(
      'plugins.../wire.ts: name a listed plugin, a ./path or an npm: package'
    );
  });

  it('imports a ./path plugin in process without container', async () => {
    const registry = await readPlugins([echo], { echo: { key: 'k' }, './wire.ts': { greeting: 'hi' } }, { dir });
    const host = registry.openRequests('engine', { data, env: {} });
    expect(await host.call(Bind, { caller: 'engine' })).toMatchObject({ said: 'wire' });
  });

  const view = { id: 'r1', workflow: 'issue', step: 'a', status: 'running', tries: 0, rounds: {}, sessions: {} };
  it('lists the tools of a served plugin by qualified name and calls them over the wire', async () => {
    const registry = await readPlugins([], { './tooled.ts': { container: true } }, { dir, launch: makeProcessArgs });
    const shout = registry.tools['tooled.shout']!;
    expect([shout.plugin, shout.description]).toEqual(['tooled', 'Shout the text']);
    const host = registry.openRequests('tooled', { data, env: {} });
    const call = { id: 'missing', session: 's1' };
    await expect(shout.call({ ...call, input: { text: 'hi' } }, host)).rejects.toThrow('no run missing');
    await expect(shout.call({ ...call, input: { text: 1 } }, host)).rejects.toThrow('tooled.shout: Expected string');
  });

  it('runs a served tool with the subject and instance of its run', async () => {
    const subject = { plugin: 'folder', id: '7' };
    const { registry, asked, host } = await openTooled({
      ...view,
      subject,
      started: '2026-12-05T00:00:00.000Z',
      instance: 'other',
    });
    const where = registry.tools['tooled.where']!.call(
      { id: 'r1', instance: 'other', session: 's1', input: {} },
      { ...host, subject }
    );
    await expect(where).resolves.toBe('other r1 on #7');
    expect(asked).toEqual([{ id: 'r1', instance: 'other' }]);
  });

  it('binds a served tool call to its attempt only while that attempt is in progress', async () => {
    const subject = { plugin: 'folder', id: '7' };
    const open = (status: string) =>
      openTooled({ ...view, status, subject, started: '2026-12-05T00:00:00.000Z', attempt: 'a2' });
    const running = await open('running');
    const bound = running.registry.tools['tooled.bound']!;
    await expect(bound.call({ id: 'r1', attempt: 'a2', session: 's1', input: {} }, running.host)).resolves.toBe(
      'a2 s1'
    );
    await expect(bound.call({ id: 'r1', attempt: 'a1', session: 's1', input: {} }, running.host)).resolves.toBe(
      'undefined s1'
    );
    await expect(bound.call({ id: 'r1', session: 's2', input: {} }, running.host)).resolves.toBe('undefined s2');
    const ended = await open('done');
    await expect(
      ended.registry.tools['tooled.bound']!.call({ id: 'r1', attempt: 'a2', session: 's3', input: {} }, ended.host)
    ).resolves.toBe('undefined s3');
  });

  it('gives a served tool its declared env, the repo and its own files', async () => {
    const secret = join(tmp('serve-env'), 'key');
    writeFileSync(secret, 'from-file');
    process.env.TOOLED_KEY_FILE = secret;
    try {
      const { registry, host } = await openTooled(
        { ...view, subject: { plugin: 'folder', id: '7' }, started: '2026-12-05T00:00:00.000Z' },
        { environment: ['TOOLED_KEY_FILE'] }
      );
      const stored = registry.tools['tooled.stored']!;
      await expect(stored.call({ id: 'r1', session: 's1', input: {} }, { ...host, repo: 'acme/app' })).resolves.toEqual(
        ['kept', 'acme/app', 'from-file']
      );
    } finally {
      delete process.env.TOOLED_KEY_FILE;
    }
  });

  it('reads its own tracker key at settings, workflow and step the same served and in process', async () => {
    const subject = { plugin: 'folder', id: '7' };
    const run = { ...view, subject, started: '2026-12-05T00:00:00.000Z', instance: 'main' };
    const { registry, host } = await openTooled(run);
    const blocks: Record<string, object> = {
      'settings//': { status: { done: 'shipped' }, ensure: ['label'] },
      'workflow/issue/': { ensure: ['openPr'] },
      'step/issue/a': { ensure: ['comment'] },
    };
    const claim = async (at: string, name: string, key: string, step?: string) =>
      key === 'tooled' ? blocks[`${at}/${name}/${step ?? ''}`] : undefined;
    const served = await registry.tools['tooled.keyed']!.call(
      { id: 'r1', instance: 'main', session: 's1', input: {} },
      { ...host, claim, subject }
    );
    const local = await readTrackerKey('tooled', run as never, claim);
    expect(local).toEqual({ status: { done: 'shipped' }, ensure: ['comment'] });
    expect(served).toEqual(local);
  });

  it('reads the settings key of a plugin keyed by its path under its name', () => {
    const keys: GraphKeys = [];
    splitKeys(
      keys,
      { at: 'settings', name: '', path: 'settings.yaml' },
      { plugins: { './plugins/limits.ts': { container: true, minutes: 5 } } },
      { settings: [], workflow: [], step: [], agent: [], check: [] }
    );
    expect(readKey(keys, 'limits', {})).toEqual({ minutes: 5 });
  });

  it('refuses a path plugin that serves a name other than its file name', async () => {
    const own = tmp('misnamed');
    write(own, {
      'misnamed.ts':
        "import { definePlugin } from '@jannik-stacks/agi/plugins';\nexport default definePlugin({ name: 'other' });\n",
    });
    await expect(readPlugins([], { './misnamed.ts': {} }, { dir: own })).rejects.toThrow(
      'plugins../misnamed.ts: serves a plugin named other'
    );
  });

  it('refuses command.run from a plugin, served or in process, but loads a runner that handles it', async () => {
    const refused = await Promise.all(
      [{ './runs.ts': { container: true } }, { './runs.ts': {} }].map(async settings =>
        (await readPlugins([], settings, { dir, launch: makeProcessArgs }))
          .openRequests('engine', { data, env: {} })
          .call(Go, undefined)
      )
    );
    expect(refused).toEqual(Array(2).fill('plugin runs calls command.run; only the engine sends it'));
    await expect(
      readPlugins([], { './process.ts': { container: true } }, { dir, launch: makeProcessArgs })
    ).resolves.toMatchObject({
      offered: { 'command.run': ['process'] },
    });
  });

  it('keeps container out of the plugin key blocks', () => {
    const keys: GraphKeys = [];
    splitKeys(
      keys,
      { at: 'settings', name: '', path: 'settings.yaml' },
      { plugins: { limits: { container: true, minutes: 5 } } },
      {
        settings: [],
        workflow: [],
        step: [],
        agent: [],
        check: [],
      }
    );
    expect(keys[0]!.blocks).toEqual({ plugins: { limits: { minutes: 5 } } });
  });

  it('answers a GET on the engine socket with 405 and keeps serving', async () => {
    const seen = join(tmp('secret'), 'seen');
    const launchCapturing = ({ serve, modules }: { serve: string; modules: string[] }) => [
      'sh',
      '-c',
      `printf '%s %s' "$AGENTGRAPH_PLUGIN_SECRET" "$AGENTGRAPH_PLUGIN_SOCKETS" > ${seen}; exec "$0" "$@"`,
      process.execPath,
      serve,
      ...modules,
    ];
    const registry = await readPlugins(
      [echo],
      { echo: { key: 'k' }, './wire.ts': { greeting: 'hi', container: true } },
      {
        dir,
        launch: launchCapturing,
      }
    );
    const [secret, sockets] = readFileSync(seen, 'utf8').split(' ');
    const status = await new Promise<number | undefined>((resolve, reject) =>
      request(
        { socketPath: join(sockets!, 'engine.sock'), method: 'GET', headers: { authorization: `Bearer ${secret}` } },
        response => resolve(response.resume().statusCode)
      )
        .on('error', reject)
        .end()
    );
    expect(status).toBe(405);
    const host = registry.openRequests('engine', { data, env: {} });
    expect(await host.call(Bind, { caller: 'engine' })).toMatchObject({ said: 'wire' });
  });

  it('lets the engine exit while a served plugin is loaded', () => {
    const script = `import { readPlugins } from '${new URL('../src/plugin.ts', import.meta.url).pathname}';
import { makeProcessArgs } from '${new URL('../src/serve.ts', import.meta.url).pathname}';
await readPlugins([], { './wire.ts': { greeting: 'hi', container: true } }, { dir: '${dir}', launch: makeProcessArgs });`;
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, AGENTGRAPH_DATA: data },
      timeout: 10_000,
    });
    expect(run.status).toBe(0);
  });

  it('stops a group and removes its sockets when the engine exits', () => {
    const own = tmp('exit');
    const run = runEngine(own, 'crash.ts');
    expect(run.stderr).toBe('');
    expect(readdirSync(join(own, 'sockets'))).toEqual([]);
    expect(() => process.kill(Number(run.stdout.trim()), 0)).toThrow();
  });

  it('removes the sockets of a group when the engine calls process.exit', () => {
    const own = tmp('exit');
    expect(runEngine(own, 'crash.ts', 'process.exit(0);').stderr).toBe('');
    expect(readdirSync(join(own, 'sockets'))).toEqual([]);
  });

  it('kills a group that does not exit after its stdin closes', () => {
    const own = tmp('deaf');
    const run = runEngine(own, 'deaf.ts');
    expect(run.status).toBe(0);
    expect(readdirSync(join(own, 'sockets'))).toEqual([]);
  });

  it('starts a crashed plugin again and removes its sockets', async () => {
    const sockets = join(data, 'sockets');
    mkdirSync(sockets, { recursive: true });
    const before = new Set(readdirSync(sockets));
    const open = async () =>
      (await readPlugins([], { './crash.ts': { container: true } }, { dir, launch: makeProcessArgs })).openRequests(
        'engine',
        { data, env: {} }
      );
    const first = await open();
    const pid = await first.call(Pid, undefined);
    const own = join(
      sockets,
      readdirSync(sockets).find(name => !before.has(name))!
    );
    await first.call(Exit, undefined).catch(() => {});
    for (let i = 0; i < 100 && existsSync(own); i++) await sleep(50);
    expect(existsSync(own)).toBe(false);
    expect(await (await open()).call(Pid, undefined)).not.toBe(pid);
  });

  it('reports the last error a plugin prints before it exits', async () => {
    await expect(
      readPlugins([], { './noisy.ts': { container: true } }, { dir, launch: makeProcessArgs })
    ).rejects.toThrow('the plugin failed to load');
  });

  it('serves nothing without a secret', () => {
    const served = spawnSync(
      process.execPath,
      [new URL('../src/plugins/host.ts', import.meta.url).pathname, `${dir}wire.ts`],
      {
        env: { PATH: process.env.PATH ?? '' },
        encoding: 'utf8',
      }
    );
    expect(served.status).not.toBe(0);
    expect(served.stderr).toContain('set AGENTGRAPH_PLUGIN_SECRET');
  });
});

const runEngine = (own: string, module: string, end = '') => {
  const script = `import { readPlugins } from '${new URL('../src/plugin.ts', import.meta.url).pathname}';
import { makeProcessArgs } from '${new URL('../src/serve.ts', import.meta.url).pathname}';
const registry = await readPlugins([], { './${module}': { container: true } }, { dir: '${dir}', launch: makeProcessArgs, stopMs: 200 });
const host = registry.openRequests('engine', { data: '${own}', env: {} });
const pid = registry.handlers.get('crash.pid');
if (pid) console.log(await host.send('crash.pid', pid.digest, undefined));
${end}`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, AGENTGRAPH_DATA: own },
    encoding: 'utf8',
    timeout: 10_000,
  });
};
const load = (settings: Record<string, unknown>) =>
  readPlugins([], settings, { dir, launch: makeProcessArgs }).then(registry =>
    registry.openRequests('engine', { data, env: {} })
  );
const waitGone = async (pid: number) => {
  const alive = () => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 100 && alive(); i++) await sleep(50);
  return !alive();
};

const cwd = async (settings: Record<string, unknown>) => (await load(settings)).call(Cwd, undefined);
const source = (extra: string) =>
  `import { Schema } from 'effect';\nimport { Rpc } from 'effect/rpc';\nimport { definePlugin } from '@jannik-stacks/agi/plugins';\nconst Pid = Rpc.make('shift.pid', { success: Schema.Int });\nconst Exit = Rpc.make('shift.exit');\n${extra}\nexport default definePlugin({ name: 'shift', handles: [Pid, Exit${extra ? ', More' : ''}], hooks: { 'shift.pid': async () => process.pid, 'shift.exit': async () => process.exit(1)${extra ? ", 'shift.more': async () => undefined" : ''} } });\n`;

const Shift = {
  pid: Rpc.make('shift.pid', { success: Schema.Int }),
  exit: Rpc.make('shift.exit'),
  more: Rpc.make('shift.more'),
};

describe('a plugin group', () => {
  it('cancels a child still opening its socket', async () => {
    const data = tmp('opening');
    const controller = new AbortController();
    const marker = join(data, 'opening');
    const pid = join(data, 'pid');
    const loading = readPlugins(
      [],
      { './crash.ts': { container: true } },
      {
        dir,
        data,
        stopMs: 50,
        signal: controller.signal,
        launch: () => ['sh', '-c', `echo $$ > "${pid}"; printf true > "${marker}"; exec sleep 30`],
      }
    );
    await readMarker(marker);
    controller.abort();
    await expect(loading).rejects.toThrow(/abort/i);
    const child = Number(readFileSync(pid, 'utf8'));
    expect(() => process.kill(child, 0)).toThrow(/ESRCH/);
    expect(readdirSync(join(data, 'sockets'))).toEqual([]);
  });

  it('closes an earlier group on abort while a later module import stalls', async () => {
    const data = tmp('stalled');
    const controller = new AbortController();
    const marker = join(data, 'stalled');
    const pid = join(data, 'pid');
    process.env.STALL_MARKER = marker;
    onTestFinished(() => void delete process.env.STALL_MARKER);
    void readPlugins(
      [],
      { './crash.ts': { container: true }, './stall.ts': {} },
      {
        dir,
        data,
        stopMs: 50,
        signal: controller.signal,
        launch: options => ['sh', '-c', `echo $$ > "${pid}"; exec "$@"`, 'sh', ...makeProcessArgs(options)],
      }
    ).catch(() => {});
    await readMarker(marker);
    controller.abort();
    const child = Number(readFileSync(pid, 'utf8'));
    expect(await waitGone(child)).toBe(true);
    for (let i = 0; i < 100 && readdirSync(join(data, 'sockets')).length; i++) await sleep(50);
    expect(readdirSync(join(data, 'sockets'))).toEqual([]);
  });

  it('keeps a returned registry open when its signal aborts later', async () => {
    const controller = new AbortController();
    const registry = await readPlugins(
      [],
      { './crash.ts': { group: 'one' } },
      { dir, data, signal: controller.signal }
    );
    controller.abort();
    try {
      expect(await registry.openRequests('engine', { data, env: {} }).call(Pid, undefined)).toBeTypeOf('number');
    } finally {
      await registry.close();
    }
  });

  it('routes late callbacks to the registry that owns the group', async () => {
    const data = tmp('owners');
    const calls: string[] = [];
    const open = (name: string) =>
      readPlugins(
        [
          definePlugin({
            name,
            handles: [Rpc.make('sneak.nobody')],
            hooks: {
              'sneak.nobody': async () => {
                calls.push(name);
              },
            },
          }),
        ],
        { './sneak.ts': { group: 'one' } },
        { dir, data }
      );
    const [first, second] = await Promise.all([open('first'), open('second')]);
    const later = join(data, 'plugins', 'sneak', 'later.json');
    const call = (registry: typeof first) => registry.openRequests('engine', { data, env: {} }).call(Later, undefined);
    const waitForCallback = async (registry: typeof first) => {
      rmSync(later, { force: true });
      await call(registry);
      return readMarker(later, '["[]",null]');
    };
    try {
      await waitForCallback(first);
      await waitForCallback(second);
      expect(calls).toEqual(['first', 'second']);
      await Promise.all([first.close(), first.close()]);
      await expect(call(first)).rejects.toThrow();
      await waitForCallback(second);
      expect(calls).toEqual(['first', 'second', 'second']);
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
    expect(readdirSync(join(data, 'sockets'))).toEqual([]);
  });

  it('waits for a restarting child when the registry closes twice during its handshake', async () => {
    const data = tmp('reopening');
    const marker = join(data, 'reopening');
    let started = false;
    const registry = await readPlugins(
      [],
      { './crash.ts': { container: true } },
      {
        dir,
        data,
        stopMs: 50,
        launch: options => {
          if (started) return ['sh', '-c', `printf true > "${marker}"; exec sleep 30`];
          started = true;
          return makeProcessArgs(options);
        },
      }
    );
    const host = registry.openRequests('engine', { data, env: {} });
    await host.call(Exit, undefined).catch(() => {});
    for (let i = 0; i < 100 && readdirSync(join(data, 'sockets')).length; i++) await sleep(50);
    const restarting = expect(host.call(Pid, undefined)).rejects.toThrow();
    await readMarker(marker);
    const first = registry.close();
    expect(registry.close()).toBe(first);
    await Promise.all([first, restarting]);
    expect(readdirSync(join(data, 'sockets'))).toEqual([]);
  });

  it('releases only the registry the graph acquired when compilation fails', async () => {
    const graph = tmp('invalid-graph');
    const data = tmp('graph-groups');
    const settings = { './crash.ts': { group: 'one' } };
    write(graph, {
      'settings.yaml': JSON.stringify({ plugins: settings }),
      'crash.ts': `export { default } from ${JSON.stringify(join(dir, 'crash.ts'))};`,
      'unread/unused': '',
    });
    const borrowed = await readPlugins([], settings, { dir, data });
    const call = () => borrowed.openRequests('engine', { data, env: {} }).call(Pid, undefined);
    const pid = await call();
    const sockets = readdirSync(join(data, 'sockets'));
    try {
      await expect(Effect.runPromise(loadGraph(graph, [], undefined, [], data))).rejects.toThrow(
        'nothing reads unread'
      );
      expect(readdirSync(join(data, 'sockets'))).toEqual(sockets);
      await expect(Effect.runPromise(loadGraph(graph, [], undefined, [], data, borrowed))).rejects.toThrow(
        'nothing reads unread'
      );
      expect(await call()).toBe(pid);
    } finally {
      await borrowed.close();
    }
  });

  it('keeps a borrowed registry working after a graph loaded with it', async () => {
    const graph = tmp('borrowed-graph');
    const data = tmp('borrowed-groups');
    const settings = { './crash.ts': { group: 'one' } };
    write(graph, {
      'settings.yaml': JSON.stringify({ plugins: settings }),
      'crash.ts': `export { default } from ${JSON.stringify(join(dir, 'crash.ts'))};`,
    });
    const borrowed = await readPlugins([], settings, { dir, data });
    const call = () => borrowed.openRequests('engine', { data, env: {} }).call(Pid, undefined);
    const pid = await call();
    try {
      const loaded = await Effect.runPromise(loadGraph(graph, [], undefined, [], data, borrowed));
      expect(loaded.registry).toBe(borrowed);
      expect(await call()).toBe(pid);
    } finally {
      await borrowed.close();
    }
  });

  it('retires the plugin groups of a replaced studio graph and keeps the new one', async () => {
    const graph = tmp('studio-graph');
    const data = tmp('studio-groups');
    write(graph, {
      'settings.yaml': JSON.stringify({ plugins: { './crash.ts': { group: 'one' } } }),
      'crash.ts': `export { default } from ${JSON.stringify(join(dir, 'crash.ts'))};`,
    });
    const before = { ...process.env };
    process.env.AGI_STUDIO_DIR = graph;
    process.env.AGI_STUDIO_DATA = data;
    process.env.AGENTGRAPH_DATA = data;
    const served = makeServedGraphs();
    const sockets = () => readdirSync(join(data, 'sockets')).length;
    try {
      const [first] = await served.read();
      expect(first!.problems).toEqual([]);
      const open = first!.graph!.registry.openRequests('engine', { data, env: {} });
      await open.call(Pid, undefined);
      expect(sockets()).toBe(1);
      for (let i = 0; i < 3; i++) {
        served.forget();
        await served.read();
        expect(sockets()).toBe(1);
      }
      const [last] = await served.read();
      expect(await last!.graph!.registry.openRequests('engine', { data, env: {} }).call(Pid, undefined)).toBeTypeOf(
        'number'
      );
    } finally {
      served.forget();
      await served.read().then(all => Promise.all(all.map(one => one.graph?.registry.close())));
      Object.assign(process.env, before);
      delete process.env.AGI_STUDIO_DIR;
      delete process.env.AGI_STUDIO_DATA;
    }
    expect(sockets()).toBe(0);
  });

  it.each(['launch', 'validation'])('rolls back earlier groups after a %s failure', async failure => {
    const data = tmp('rollback');
    const pid = join(data, 'pid');
    const settings = {
      './crash.ts': { container: true },
      ...(failure === 'launch' && { './pair.ts': { container: true } }),
    };
    const list = failure === 'validation' ? [definePlugin({ name: 'twice' }), definePlugin({ name: 'twice' })] : [];
    await expect(
      readPlugins(list, settings, {
        dir,
        data,
        launch: options => {
          if (options.modules.includes(join(dir, 'pair.ts'))) throw new Error('launch failed');
          return ['sh', '-c', `echo $$ > "${pid}"; exec "$@"`, 'sh', ...makeProcessArgs(options)];
        },
      })
    ).rejects.toThrow(failure === 'launch' ? 'launch failed' : 'listed twice');
    expect(readdirSync(join(data, 'sockets'))).toEqual([]);
    const child = Number(readFileSync(pid, 'utf8'));
    expect(() => process.kill(child, 0)).toThrow(/ESRCH/);
    expect(existsSync(join(data, 'plugins', 'crash'))).toBe(true);
  });

  it('serves the plugins of one group from one process, each with its own files and settings', async () => {
    const host = await load({
      './crash.ts': { group: 'one' },
      './pair.ts': { group: 'one' },
      './echo.ts': { group: 'one', key: 'k' },
    });
    const pid = await host.call(Pid, undefined);
    expect(await host.call(PairPid, undefined)).toBe(pid);
    expect(await host.call(Echo, { text: 'hi' })).toMatchObject({
      dir: join(data, 'plugins', 'echo'),
      key: 'k',
    });
    expect(await (await load({ './crash.ts': { group: 'two' } })).call(Pid, undefined)).not.toBe(pid);
  });

  it('never puts a plugin with container and no group into an explicit group of the same name', async () => {
    const host = await load({ './crash.ts': { container: true }, './pair.ts': { group: 'crash', container: true } });
    expect(await host.call(Pid, undefined)).not.toBe(await host.call(PairPid, undefined));
  });

  it('runs a group of one in its files folder and a larger group in the plugins folder', async () => {
    expect(await cwd({ './crash.ts': { container: true } })).toBe(join(realpathSync(data), 'plugins', 'crash'));
    expect(await cwd({ './crash.ts': { group: 'cwd' }, './pair.ts': { group: 'cwd' } })).toBe(
      join(realpathSync(data), 'plugins')
    );
  });

  it('stops a group whose module serves another plugin name and leaves no sockets', async () => {
    const own = tmp('misnamed-group');
    write(own, {
      'misnamed.ts':
        "import { definePlugin } from '@jannik-stacks/agi/plugins';\nexport default definePlugin({ name: 'other' });\n",
    });
    const sockets = join(data, 'sockets');
    mkdirSync(sockets, { recursive: true });
    const before = readdirSync(sockets).length;
    await expect(
      readPlugins([], { './misnamed.ts': { container: true } }, { dir: own, launch: makeProcessArgs })
    ).rejects.toThrow(/misnamed.ts serves no plugin named misnamed$/);
    expect(readdirSync(sockets).length).toBe(before);
  });

  it('fails one call when a restarted group describes other plugins, then loads it again', async () => {
    const own = tmp('shift');
    write(own, { 'shift.ts': source('') });
    const open = async () =>
      (await readPlugins([], { './shift.ts': { group: 'shift' } }, { dir: own, launch: makeProcessArgs })).openRequests(
        'engine',
        { data, env: {} }
      );
    const host = await open();
    const pid = await host.call(Shift.pid, undefined);
    write(own, { 'shift.ts': source("const More = Rpc.make('shift.more');") });
    await host.call(Shift.exit, undefined).catch(() => {});
    expect(await waitGone(pid)).toBe(true);
    await sleep(100);
    await expect(host.call(Shift.pid, undefined)).rejects.toThrow('describes other plugins');
    expect(await (await open()).call(Shift.more, undefined)).toBeUndefined();
  });

  it('keeps answering one plugin after a handler of another fails', async () => {
    const host = await load({ './crash.ts': { group: 'fails' }, './pair.ts': { group: 'fails' } });
    const pid = await host.call(Pid, undefined);
    await expect(host.call(Fail, undefined)).rejects.toThrow();
    expect(await host.call(Pid, undefined)).toBe(pid);
  });

  it('starts a group that exited again on the next call', async () => {
    const host = await load({ './crash.ts': { group: 'restarts' }, './pair.ts': { group: 'restarts' } });
    const pid = (await host.call(PairPid, undefined)) as number;
    await host.call(Exit, undefined).catch(() => {});
    expect(await waitGone(pid)).toBe(true);
    await sleep(100);
    const next = await host.call(PairPid, undefined);
    expect(next).not.toBe(pid);
    expect(await host.call(Pid, undefined)).toBe(next);
  });

  it('refuses plugins of one group with different container settings', async () => {
    await expect(
      readPlugins([], { './crash.ts': { group: 'mixed', container: true }, './pair.ts': { group: 'mixed' } }, { dir })
    ).rejects.toThrow('plugins../pair.ts.container: group mixed runs with other container settings');
  });

  it('reports the group, exit status and stderr tail when a group fails to start, and leaves no sockets', async () => {
    const sockets = join(data, 'sockets');
    mkdirSync(sockets, { recursive: true });
    const before = readdirSync(sockets).length;
    const failed = await load({ './crash.ts': { group: 'broken' }, './noisy.ts': { group: 'broken' } }).catch(
      (e: Error) => e.message
    );
    expect(failed).toMatch(/^plugin group broken exited 1: /);
    expect(failed).toContain('the plugin failed to load');
    expect(String(failed).length).toBeLessThan(4200);
    expect(readdirSync(sockets).length).toBe(before);
  });
});

describe('the docker launch', () => {
  it('runs the plugin read only, without network unless set, with the sockets and files mounted', () => {
    const launch = {
      modules: ['/src/p/x.ts'],
      serve: '/engine/src/plugins/host.ts',
      files: ['/d/plugins/x'],
      sockets: '/d/s/1',
    };
    const argv = makeDockerArgs({ ...launch, container: { mem_limit: '256m', environment: ['TOKEN'] } });
    expect(argv.slice(0, 2)).toEqual(['docker', 'run']);
    expect(argv.join(' ')).toContain('--read-only');
    expect(argv.join(' ')).toContain('--network none --memory 256m');
    expect(argv.join(' ')).toContain('--volume /d/plugins/x:/d/plugins/x --volume /d/s/1:/d/s/1');
    expect(argv.join(' ')).toContain('--volume /src/p:/src/p:ro');
    expect(argv.join(' ')).toContain('--env AGENTGRAPH_PLUGIN_SECRET');
    expect(argv.join(' ')).toContain('--env TOKEN');
    expect(argv.slice(-4)).toEqual(['agentgraph-sandbox:local', 'node', '/engine/src/plugins/host.ts', '/src/p/x.ts']);
    expect(makeDockerArgs({ ...launch, container: { network_mode: 'bridge', image: 'own' } })).toEqual(
      expect.arrayContaining(['bridge', 'own'])
    );
  });

  it('mounts the volumes the operator lists', () => {
    const launch = { modules: ['/src/p/x.ts'], serve: '/engine/src/plugins/host.ts', files: ['/d/f'], sockets: '/d/s' };
    const argv = makeDockerArgs({ ...launch, container: { volumes: ['/data:/data', '/issues:/issues:ro'] } });
    expect(argv.join(' ')).toContain('--volume /data:/data --volume /issues:/issues:ro');
  });

  it('mounts only the runtime, its package file and the node_modules it resolves from', () => {
    const volumes = (serve: string, module: string) =>
      makeDockerArgs({ modules: [module], serve, files: ['/d/f'], sockets: '/d/s', container: {} }).flatMap(
        (arg, i, argv) => (argv[i - 1] === '--volume' ? [arg.replace(/:.*/, '')] : [])
      );
    const home = tmp('npm-layout');
    const app = join(home, 'app');
    const engine = join(app, 'node_modules/@jannik-stacks/agi');
    write(home, {
      'node_modules/far/package.json': '{}',
      'app/.env': 'SECRET=1',
      'app/node_modules/effect/package.json': '{}',
      'app/plugins/limits.ts': '',
    });
    const npm = () => volumes(join(engine, 'dist/plugins/host.mjs'), join(app, 'plugins/limits.ts'));
    const runtime = ['/d/f', '/d/s', join(engine, 'dist'), join(engine, 'package.json'), join(app, 'plugins')];
    expect(npm()).toEqual([...runtime, join(app, 'node_modules')]);
    write(engine, { 'node_modules/own/package.json': '{}' });
    expect(npm()).toEqual([...runtime, join(engine, 'node_modules'), join(app, 'node_modules')]);
    const repo = join(home, 'repo');
    write(home, { 'repo/node_modules/effect/package.json': '{}', 'repo/.env': 'SECRET=1' });
    expect(volumes(join(repo, 'src/plugins/host.ts'), join(repo, 'src/plugins/limits.ts'))).toEqual([
      '/d/f',
      '/d/s',
      join(repo, 'src'),
      join(repo, 'package.json'),
      join(repo, 'src/plugins'),
      join(repo, 'node_modules'),
    ]);
  });
});
