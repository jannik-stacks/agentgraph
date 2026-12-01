import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { afterAll, describe, expect, it } from 'vitest';
import { type GraphKeys, readKey, splitKeys } from '../src/keys.ts';
import { definePlugin, type HookContext, type PluginHost, readPlugins, Refused } from '../src/plugin.ts';
import { defaults, eyes, limits, schedule } from '../src/plugins/index.ts';
import { findTriggerCalls } from '../src/verbs.ts';
import { findTriggerColumns } from '../src/run/events.ts';
import type { Event } from '../src/event.ts';
import config from '../agentgraph.config.ts';
import { Cwd, Exit, Pid } from './fixtures/remote/crash.ts';
import { Look } from './fixtures/remote/finder.ts';
import { Say } from './fixtures/remote/greet.ts';
import { First } from './fixtures/remote/relay.ts';
import { Fail, PairPid } from './fixtures/remote/pair.ts';
import { makeDockerArgs, makeProcessArgs, startGroup } from '../src/serve.ts';
import echo, { Echo } from './fixtures/remote/echo.ts';
import { Bind, Count, Wait } from './fixtures/remote/wire.ts';
import { makeRun, makeTestHookContext, makeTestTracker, tmp, write } from './kit.ts';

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

describe('a plugin listed with container', () => {
  it('streams items while the served handler runs and stops it on abort', async () => {
    const registry = await connect();
    const controller = new AbortController();
    const host = registry.openRequests('engine', { data, env: {} }, controller.signal);
    const items = (await host.need('wire.count', { from: 3 }, Count)) as AsyncIterable<number>;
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
    const waited = host.need('wire.wait', { marker: 'waited' }, Wait).catch((e: unknown) => e);
    await readMarker(join(data, 'plugins', 'wire', 'waited'), 'started');
    controller.abort();
    await waited;
    expect(await readMarker(join(data, 'plugins', 'wire', 'waited'))).toBe('true');
  });

  it('carries a declared error back as its class', async () => {
    const registry = await connect();
    const host = registry.openRequests('engine', { data, env: {} });
    const failed = await host.need('wire.bind', { caller: 'engine', refuse: true }, Bind).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(Refused);
    expect((failed as Refused).reason).toBe('wire refuses engine');
  });

  it('binds caller and operation on the engine side, also for the needs it calls back', async () => {
    const registry = await connect();
    const host = registry.openRequests('engine', { data, env: {} });
    expect(await host.need('wire.bind', { caller: 'forged' }, Bind)).toEqual({
      caller: 'engine',
      operation: host.operation,
      said: 'wire',
    });
  });

  it('answers needs only through the engine, which checks them again', async () => {
    const registry = await connect([], {});
    const host = registry.openRequests('engine', { data, env: {} });
    expect(await host.need('wire.bind', { caller: 'engine' }, Bind)).toMatchObject({ said: 'nobody' });
    const forged = { ...registry.openRequests('wire', { data, env: {} }), handled: ['echo.say'] };
    await expect(registry.handlers.get('wire.bind')!.handle({ caller: 'engine' }, forged)).rejects.toThrow(
      /echo.say, which no listed plugin handles/
    );
  });

  it('routes the reads a served plugin needs to the subject plugin, else to the tracker plugin', async () => {
    const registry = await readPlugins(
      [makeTestTracker('alpha', 1), makeTestTracker('beta', 2)],
      { './finder.ts': { container: true }, './boxed.ts': { container: true } },
      { dir, launch: makeProcessArgs }
    );
    const look = (plugin: string, subject?: { plugin: string; id: string }) =>
      registry
        .openRequests('engine', { data, env: {}, repo: 'o/r', tracker: { plugin, as: 'bot' } }, undefined, subject)
        .need('finder.look', { query: 'q' }, Look);
    expect(await look('beta')).toEqual(['2 by beta']);
    expect(await look('beta', { plugin: 'alpha', id: '1' })).toEqual(['1 by alpha']);
    expect(await look('boxed')).toEqual(['3 by boxed as bot for o/r']);
  });

  it('compares the digests it reads at connect with the listed handlers', async () => {
    const other = definePlugin({
      name: 'echo',
      handles: [Rpc.make('echo.say', { payload: { text: Schema.Number } })],
      hooks: { 'echo.say': async () => undefined },
    });
    await expect(connect([other], {})).rejects.toThrow(/wire needs echo.say with another schema/);
  });

  it('pumps a served events stream into deliveries and stops it', async () => {
    const registry = await readPlugins([], { './ticker.ts': { container: true } }, { dir, launch: makeProcessArgs });
    const delivered = Promise.withResolvers<unknown>();
    const stop = await registry.watches.ticker!({
      data,
      env: {},
      readInstances: async () => [],
      deliver: async delivery => (delivered.resolve(delivery), { added: 1, dropped: 0 }),
    });
    expect(await delivered.promise).toMatchObject({ instance: 'a', events: [{ id: 'tick', issue: 7 }] });
    await stop();
    expect(await readMarker(join(data, 'plugins', 'ticker', 'stopped'))).toBe('true');
  });

  it('lets a served watch read instances only when it lists instances.read, through the engine', async () => {
    const registry = await readPlugins(
      [],
      { './lister.ts': { container: true }, './sneak.ts': { container: true } },
      { dir, launch: makeProcessArgs }
    );
    const watchOnce = async (name: string) => {
      const delivered = Promise.withResolvers<{ instance: string }>();
      const stop = await registry.watches[name]!({
        data,
        env: {},
        readInstances: async () => [{ name: 'main', repo: 'acme/app', every: 5, on: {} }] as never,
        deliver: async delivery => (delivered.resolve(delivery), { added: 1, dropped: 0 }),
      });
      const { instance } = await delivered.promise;
      await stop();
      return instance;
    };
    expect(await watchOnce('lister')).toBe('main');
    expect(await watchOnce('sneak')).toMatch(/^refused: .*instances\.read/);
  });

  it('runs a custom watch in the plugin process and returns each delivery result to it', async () => {
    rmSync(join(data, 'plugins', 'looper'), { recursive: true, force: true });
    const registry = await readPlugins([], { './looper.ts': {} }, { dir });
    const delivered = Promise.withResolvers<unknown>();
    const stop = await registry.watches.looper!({
      data,
      env: {},
      readInstances: async () => [{ name: 'main', repo: 'acme/app', every: 5, on: {} }] as never,
      deliver: async delivery => (delivered.resolve(delivery), { why: 'placeholder' }),
    });
    expect(await delivered.promise).toMatchObject({ instance: 'main', sweep: true, events: [{ actor: 'acme/app' }] });
    expect(await readMarker(join(data, 'plugins', 'looper', 'delivered'), '{"why":"placeholder"}')).toBe(
      '{"why":"placeholder"}'
    );
    await stop();
    expect(await readMarker(join(data, 'plugins', 'looper', 'stopped'))).toBe('true');
  });

  it('gives a served plugin a streaming need it can read and cancel across the wire', async () => {
    rmSync(join(data, 'plugins', 'wire', 'stopped'), { force: true });
    const registry = await readPlugins(
      [],
      { './wire.ts': { greeting: 'hi', container: true }, './relay.ts': { container: true } },
      { dir, launch: makeProcessArgs }
    );
    const host = registry.openRequests('engine', { data, env: {} });
    expect(await host.need('relay.first', { from: 5 }, First)).toEqual([5]);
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
    expect(await host.need('relay.first', { from: 5 }, First)).toEqual([5]);
    expect(await readMarker(join(data, 'plugins', 'wire', 'stopped'))).toBe('true');
  });

  it('runs a shipped plugin by its bare name', async () => {
    const registry = await readPlugins([schedule()], { schedule: { container: true } }, { launch: makeProcessArgs });
    expect(Object.keys(registry.watches)).toEqual(['schedule']);
  });

  it('refuses a key that is no listed name, ./path or npm: package', async () => {
    await expect(readPlugins([], { '../wire.ts': {} })).rejects.toThrow(
      'plugins.../wire.ts: name a listed plugin, a ./path or an npm: package'
    );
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
      /misnamed.ts serves no plugin named misnamed$/
    );
  });

  it('refuses a plugin that needs command.run, in a container or the shared process, but not a runner that handles it', async () => {
    const refused = await Promise.all(
      [{ './runs.ts': { container: true } }, { './runs.ts': {} }].map(settings =>
        readPlugins([], settings, { dir, launch: makeProcessArgs }).catch((e: Error) => e.message)
      )
    );
    expect(refused).toEqual(Array(2).fill('plugin runs needs command.run; only the engine sends it'));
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
    expect(await host.need('wire.bind', { caller: 'engine' }, Bind)).toMatchObject({ said: 'wire' });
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
    const pid = await first.need('crash.pid', undefined, Pid);
    const own = join(
      sockets,
      readdirSync(sockets).find(name => !before.has(name))!
    );
    await first.need('crash.exit', undefined, Exit).catch(() => {});
    for (let i = 0; i < 100 && existsSync(own); i++) await sleep(50);
    expect(existsSync(own)).toBe(false);
    expect(await (await open()).need('crash.pid', undefined, Pid)).not.toBe(pid);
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
if (registry.handlers.has('crash.pid')) console.log(await host.need('crash.pid', undefined));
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

const cwd = async (settings: Record<string, unknown>) => (await load(settings)).need('crash.cwd', undefined, Cwd);
const source = (extra: string) =>
  `import { Schema } from 'effect';\nimport { Rpc } from 'effect/rpc';\nimport { definePlugin } from '@jannik-stacks/agi/plugins';\nconst Pid = Rpc.make('shift.pid', { success: Schema.Int });\nconst Exit = Rpc.make('shift.exit');\n${extra}\nexport default definePlugin({ name: 'shift', handles: [Pid, Exit${extra ? ', More' : ''}], hooks: { 'shift.pid': async () => process.pid, 'shift.exit': async () => process.exit(1)${extra ? ", 'shift.more': async () => undefined" : ''} } });\n`;

describe('a plugin group', () => {
  it('serves the plugins of one group from one process, each with its own files and settings', async () => {
    const host = await load({
      './crash.ts': { group: 'one' },
      './pair.ts': { group: 'one' },
      './echo.ts': { group: 'one', key: 'k' },
    });
    const pid = await host.need('crash.pid', undefined, Pid);
    expect(await host.need('pair.pid', undefined, PairPid)).toBe(pid);
    expect(await host.need('echo.say', { text: 'hi' }, Echo)).toMatchObject({
      dir: join(data, 'plugins', 'echo'),
      key: 'k',
    });
    expect(await (await load({ './crash.ts': { group: 'two' } })).need('crash.pid', undefined, Pid)).not.toBe(pid);
  });

  it('never puts a plugin with container and no group into an explicit group of the same name', async () => {
    const host = await load({ './crash.ts': { container: true }, './pair.ts': { group: 'crash', container: true } });
    expect(await host.need('crash.pid', undefined, Pid)).not.toBe(await host.need('pair.pid', undefined, PairPid));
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
    const pid = (await host.need('shift.pid', undefined)) as number;
    write(own, { 'shift.ts': source("const More = Rpc.make('shift.more');") });
    await host.need('shift.exit', undefined).catch(() => {});
    expect(await waitGone(pid)).toBe(true);
    await sleep(100);
    await expect(host.need('shift.pid', undefined)).rejects.toThrow('describes other plugins');
    expect(await (await open()).need('shift.more', undefined)).toBeUndefined();
  });

  it('keeps answering one plugin after a handler of another fails', async () => {
    const host = await load({ './crash.ts': { group: 'fails' }, './pair.ts': { group: 'fails' } });
    const pid = await host.need('crash.pid', undefined, Pid);
    await expect(host.need('pair.fail', undefined, Fail)).rejects.toThrow();
    expect(await host.need('crash.pid', undefined, Pid)).toBe(pid);
  });

  it('starts a group that exited again on the next call', async () => {
    const host = await load({ './crash.ts': { group: 'restarts' }, './pair.ts': { group: 'restarts' } });
    const pid = (await host.need('pair.pid', undefined, PairPid)) as number;
    await host.need('crash.exit', undefined, Exit).catch(() => {});
    expect(await waitGone(pid)).toBe(true);
    await sleep(100);
    const next = await host.need('pair.pid', undefined, PairPid);
    expect(next).not.toBe(pid);
    expect(await host.need('crash.pid', undefined, Pid)).toBe(next);
  });

  it('stops a process group whose module ignores SIGTERM and hangs while importing, and leaves no sockets', async () => {
    const sockets = join(data, 'sockets');
    mkdirSync(sockets, { recursive: true });
    const before = readdirSync(sockets).length;
    const plugins = [{ name: 'hang', module: `${dir}hang.ts`, settings: {} }];
    const started = Date.now();
    await expect(
      startGroup({ name: 'hang', plugins, container: undefined, data, startMs: 1000, stopMs: 60_000 }, makeProcessArgs)
    ).rejects.toThrow('plugin group hang did not start within 1 s');
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(readdirSync(sockets).length).toBe(before);
  });

  it('fails the start at the bound while a grandchild holds the pipes, and leaves no sockets', async () => {
    const sockets = join(data, 'sockets');
    mkdirSync(sockets, { recursive: true });
    const before = readdirSync(sockets).length;
    const plugins = [{ name: 'holder', module: `${dir}holder.ts`, settings: {} }];
    const started = Date.now();
    await expect(
      startGroup(
        { name: 'holder', plugins, container: undefined, data, startMs: 1000, stopMs: 60_000 },
        makeProcessArgs
      )
    ).rejects.toThrow('plugin group holder did not start within 1 s');
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(readdirSync(sockets).length).toBe(before);
  });

  it('compares the plugins the engine described on the first start, also beside a ./path plugin', async () => {
    const described = { name: 'pair', needs: {}, handles: {}, claims: [] };
    const plugins = [
      { name: 'crash', module: `${dir}crash.ts`, settings: {} },
      { name: 'pair', module: `${dir}pair.ts`, settings: {}, described },
    ];
    await expect(
      startGroup({ name: 'known', plugins, container: undefined, data, stopMs: 3000 }, makeProcessArgs)
    ).rejects.toThrow('plugin group known describes other plugins than the engine loaded');
  });

  it('refuses plugins of one group with different container settings', async () => {
    await expect(
      readPlugins([], { './crash.ts': { group: 'mixed', container: true }, './pair.ts': { group: 'mixed' } }, { dir })
    ).rejects.toThrow('plugins../pair.ts.container: differs in group mixed; set the same on every plugin in it');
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

const makeEvent = (more: Partial<Event>): Event => ({
  id: '1',
  issue: 7,
  kind: 'label',
  actor: 'me',
  bot: false,
  trusted: true,
  at: '',
  ...more,
});

describe('the shared plugin process', () => {
  const sockets = join(data, 'sockets');
  const count = () => (mkdirSync(sockets, { recursive: true }), readdirSync(sockets).length);
  const host: PluginHost = { data, env: {} };

  it('sends settings with each call, so registries with other settings share one process', async () => {
    const before = count();
    const [hi, ho] = await Promise.all(
      ['hi', 'ho'].map(greeting => readPlugins([], { './greet.ts': { greeting } }, { dir }))
    );
    const say = async (registry: Awaited<ReturnType<typeof readPlugins>> | undefined) =>
      (await registry!.openRequests('engine', host).need('greet.say', undefined, Say)) as {
        greeting: string;
        pid: number;
      };
    const [first, second] = [await say(hi), await say(ho)];
    expect([first.greeting, second.greeting]).toEqual(['hi', 'ho']);
    expect(first.pid).toBe(second.pid);
    expect(count()).toBe(before + 1);
  });

  it('serves a ./path plugin that reads its declared env with each call', async () => {
    const registry = await readPlugins([], { './token.ts': {} }, { dir });
    expect(registry.env.token).toEqual(['AGENTGRAPH_STUDIO_TOKEN']);
    const check = (env: PluginHost['env']) =>
      registry.openRequests('engine', { data, env }).need('login.check', {
        url: 'http://studio/auth/login?token=placeholder',
        headers: {},
      });
    await expect(check({ AGENTGRAPH_STUDIO_TOKEN: 'placeholder' })).resolves.toEqual({ kind: 'user', user: 'token' });
    await expect(check({ AGENTGRAPH_STUDIO_TOKEN: 'other' })).resolves.toEqual({ kind: 'refuse', why: 'wrong token' });
  });

  it('serves a ./path page and answers its reads of runs, a run and events through the engine', async () => {
    const registry = await readPlugins([], { './pager.ts': {} }, { dir });
    const page = registry.pages.pager!;
    expect([page.title, page.watch]).toEqual(['Pager', ['notes']]);
    const event = {
      id: '1',
      issue: 7,
      kind: 'label' as const,
      label: 'go',
      actor: 'me',
      bot: false,
      trusted: true,
      at: '',
    };
    const read = await page.read({
      data,
      env: {},
      readRuns: async () => [makeRun({ id: 'run-7' })],
      readRun: async run => ({ checks: [], trace: run === 'run-7' ? [] : ([{ at: '' }] as never) }),
      readEvents: async () => [event],
    });
    expect(read).toEqual({ views: [{ view: 'text', text: `run-7 0 1 ${join(data, 'plugins', 'pager')}` }] });
  });

  it('serves defaults from data, so the engine matches its issues key and reads its columns itself', async () => {
    const registry = await readPlugins([], { './defaults.ts': {} }, { dir });
    const issues = { label: 'go', column: 'Ready', project: 'acme/1' };
    const w = { name: 'w', on: { issues } };
    const graph = { workflows: { w }, registry } as never;
    const calls = (more: Partial<Event>) => findTriggerCalls(graph, w, makeEvent(more)).map(c => [c.verb, c.input]);
    expect([
      calls({ kind: 'label', label: 'go' }),
      calls({ kind: 'reopened', label: 'go' }),
      calls({ kind: 'label', label: 'other' }),
      calls({ kind: 'unlabel', label: 'go' }),
      calls({ kind: 'column', column: { name: 'Ready', project: 'acme/1' } }),
      calls({ kind: 'column', column: { name: 'Ready', project: 'acme/2' } }),
    ]).toEqual([
      [['start', {}]],
      [['start', {}]],
      [],
      [['stop', { why: 'the go label was removed' }]],
      [['start', {}]],
      [],
    ]);
    expect(findTriggerColumns(graph)).toEqual(['acme/1']);
    expect(
      findTriggerColumns({ workflows: { w: { ...w, on: { issues: { column: 'Ready' } } } }, registry } as never)
    ).toEqual([]);
    expect(
      findTriggerColumns({ workflows: { w: { ...w, on: { issues: { label: 'go' } } } }, registry } as never)
    ).toBeUndefined();
    expect(() =>
      Schema.decodeUnknownSync(registry.triggers.issues!.settingsSchema)(
        { project: 'acme/1' },
        { onExcessProperty: 'error' }
      )
    ).toThrow();
    await expect(readPlugins([defaults()], { defaults: { group: 'x' } })).resolves.toBeDefined();
  });

  it('serves a ./path plugin without group or container', async () => {
    const registry = await readPlugins([], { './crash.ts': {}, './pair.ts': {} }, { dir });
    const served = registry.openRequests('engine', host);
    const pid = await served.need('crash.pid', undefined, Pid);
    expect(pid).not.toBe(process.pid);
    expect(await served.need('pair.pid', undefined, PairPid)).toBe(pid);
  });

  it('serves the shipped definePlugin plugins and starts on the first call, not at load', async () => {
    const before = count();
    const registry = await readPlugins([...config.plugins], { limits: { 'usd-per-run': 20 } });
    expect(count()).toBe(before);
    const hook = registry.hooks.find(h => h.plugin === 'limits')!;
    const context = { ...makeTestHookContext(), ...registry.contexts.limits!(host), key: { 'usd-per-run': 20 } };
    await expect(hook.session!({ issue: 7, minutes: 30, spend: { usd: 30 } }, context)).resolves.toMatchObject({
      call: { verb: 'wait' },
    });
    expect(count()).toBe(before + 1);
  });

  it('keeps a plugin with parts a process cannot serve in the engine and refuses it keyed by path', async () => {
    const registry = await readPlugins([eyes()], {});
    const writes: number[] = [];
    const context = {
      ...makeTestHookContext(),
      ...registry.contexts.eyes!(host),
      write: (async (issue, proposal) => (
        writes.push(issue),
        { proposal, ok: true }
      )) satisfies HookContext<unknown>['write'],
    };
    const event = { id: '1', issue: 7, kind: 'label', label: 'go', actor: 'me', at: '' };
    await registry.hooks[0]!.delivery!({ run: 'run-7', events: [event] }, context);
    expect(writes).toEqual([7]);
    await expect(readPlugins([], { './worded.ts': {} }, { dir })).rejects.toThrow(
      'plugin worded defines syntax, which a plugin process does not serve'
    );
  });

  it('checks the settings of a listed plugin with its own schema at load', async () => {
    await expect(readPlugins([...config.plugins], { board: { project: 'invalid' } })).rejects.toThrow(
      'plugins.board.project: Expected a string matching'
    );
  });

  it('runs a changed shipped plugin in the engine and refuses to place it in a group', async () => {
    const wait = { call: { verb: 'wait', input: { why: 'mine' } } };
    const changed = { ...limits(), on: { session: async () => wait } };
    const before = count();
    const registry = await readPlugins([changed], { limits: {} });
    const context = { ...makeTestHookContext(), ...registry.contexts.limits!(host) };
    await expect(registry.hooks[0]!.session!({ issue: 7, minutes: 30, spend: { usd: 30 } }, context)).resolves.toEqual(
      wait
    );
    expect(count()).toBe(before);
    expect(() => Object.assign(limits().on!, { session: async () => wait })).toThrow(TypeError);
    await expect(readPlugins([changed], { limits: { group: 'mine' } })).rejects.toThrow(
      'plugins.limits: limits is not listed as it ships; key it by its ./path or npm: package'
    );
  });

  it('runs a group named shared in a container and keeps the settings order of plugins', async () => {
    const boxed = { group: 'shared', container: true };
    await expect(
      readPlugins([], { './crash.ts': boxed, './pair.ts': boxed }, { dir, launch: makeProcessArgs })
    ).resolves.toBeDefined();
    const registry = await readPlugins(
      [],
      { './crash.ts': { group: 'x' }, './pair.ts': {}, './ticker.ts': { group: 'x' } },
      { dir }
    );
    expect(Object.keys(registry.env)).toEqual(['crash', 'pair', 'ticker']);
  });

  it('serves a ./path hook without needs and refuses a custom watch beside events', async () => {
    const registry = await readPlugins([], { './needless.ts': {} }, { dir });
    const context = { ...makeTestHookContext(), ...registry.contexts.needless!(host) };
    await expect(
      registry.hooks[0]!.status!({ run: 'run-7', issue: 7, repo: 'acme/app', to: 'working' }, context)
    ).resolves.toBeUndefined();
    await expect(readPlugins([], { './watcher.ts': {} }, { dir })).rejects.toThrow(
      'plugin watcher defines watch, which a plugin process does not serve'
    );
    expect(Object.keys((await readPlugins([], { './hidden.ts': {} }, { dir })).watches)).toEqual(['hidden']);
  });

  it('serves a ./path trigger that is only a settings schema and refuses one with functions', async () => {
    const registry = await readPlugins([], { './keyed.ts': {} }, { dir });
    const ready = registry.triggers.ready!;
    expect(ready.plugin).toBe('keyed');
    expect(Schema.decodeUnknownSync(ready.settingsSchema)({ label: 'go' })).toEqual({ label: 'go' });
    expect(() => Schema.decodeUnknownSync(ready.settingsSchema)({ label: 7 })).toThrow();
    await expect(readPlugins([], { './matcher.ts': {} }, { dir })).rejects.toThrow(
      'plugin matcher defines triggers.ready.move, which a plugin process does not serve'
    );
  });

  it('refuses two module keys of one plugin name and a grouped plugin that is not listed, before starting any', async () => {
    const before = count();
    await expect(readPlugins([], { './crash.ts': {}, './twin/crash.ts': {} }, { dir })).rejects.toThrow(
      'plugins../twin/crash.ts: crash is also keyed by ./crash.ts'
    );
    await expect(readPlugins([], { board: { group: 'x' } }, { dir })).rejects.toThrow(
      'plugins.board: board is not listed as it ships; key it by its ./path or npm: package'
    );
    expect(count()).toBe(before);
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
