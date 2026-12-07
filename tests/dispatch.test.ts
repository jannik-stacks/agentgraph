import { execFileSync } from 'node:child_process';
import { Record, Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { describe, expect, it, vi } from 'vitest';
import { makeDispatch } from '../src/dispatch.ts';
import { definePlugin, engine, readPlugins, Refused } from '../src/plugin.ts';
import { ReadSubject, SaySubject, WriteSubject } from '../src/subjects.ts';
import echoPlugin, { Echo, Fail } from './fixtures/remote/echo.ts';
import overrun from './fixtures/remote/overrun.ts';
import { fakeCall, makeTestHookContext, tmp } from './kit.ts';

const Ask = Rpc.make('test.ask', {
  payload: { text: Schema.String, subject: Schema.optionalKey(Schema.String) },
  success: Schema.Unknown,
  error: Schema.Union([Refused, Schema.String]),
});
const Look = Rpc.make('test.look', {
  payload: { text: Schema.String },
  success: Schema.Struct({ text: Schema.String }),
  error: Refused,
});

const asker = definePlugin({
  name: 'asker',
  handles: [Ask],
  hooks: {
    'test.ask': async ({ text }, { call, subject }) => {
      if (text === 'mutate') Reflect.set(subject!, 'id', '9');
      if (text === 'fail') return call(Fail, { text: 'plain' });
      return text === 'echo' || text === 'refuse' ? call(Echo, { text }) : call(Look, { text });
    },
  },
});

const starter = definePlugin({ name: 'starter' });

const looker = (name = 'looker', broken = false) =>
  definePlugin({
    name,
    keys: { [name]: Schema.Struct({ mark: Schema.String }) },
    handles: [Look],
    hooks: {
      'test.look': async ({ text }, { caller, subject, operation, files, keys }) =>
        ({
          text: broken ? 3 : JSON.stringify({ text, caller, subject, operation, dir: files.dir, keys }),
        }) as { text: string },
    },
  });

const binding = { caller: 'engine', subject: { plugin: 'tracker', id: '7' }, operation: 'op-1' };
const data = tmp('dispatch');

const open = async (text: string, plugins: unknown[], payload: object = {}, caller = 'starter') => {
  const names = new Set(plugins.map(plugin => (plugin as { name: string }).name));
  const settings = { looker: { mark: 'own' }, echo: { key: 'echo-own' } };
  const registry = await readPlugins(
    [starter, ...plugins],
    Record.filter(settings, (_, name) => names.has(name))
  );
  const host = makeDispatch(registry, plugin => ({
    ...makeTestHookContext(),
    ...registry.contexts[plugin]?.({ data, env: {} }),
  }));
  return { host, answer: host(caller, binding).call(Ask, { text, ...payload } as never) };
};

const ask = (text: string, plugins: unknown[], payload: object = {}) =>
  open(text, plugins, payload).then(({ answer }) => answer);

describe('calls across plugins', () => {
  it('runs the handler of another plugin in the engine with its own keys, files and the bound subject', async () => {
    const answer = (await ask('hi', [asker, looker()], { subject: '9' })) as { text: string };
    const first = JSON.parse(answer.text);
    expect(first).toEqual({
      text: 'hi',
      caller: 'asker',
      subject: { plugin: 'tracker', id: '7' },
      operation: expect.stringMatching(/^[0-9a-f]{64}$/),
      dir: `${data}/plugins/looker`,
      keys: { looker: { mark: 'own' } },
    });
    const again = JSON.parse(((await ask('hi', [asker, looker()], { subject: '9' })) as { text: string }).text);
    expect(again.operation).toBe(first.operation);
  });

  it('runs a handler with its own keys and folder, and keeps its refusal', async () => {
    await expect(ask('echo', [asker, echoPlugin])).resolves.toEqual({
      text: 'echo',
      caller: 'asker',
      dir: expect.stringContaining('plugins/echo'),
      key: 'echo-own',
    });
    const refused = await ask('refuse', [asker, echoPlugin]).catch((e: unknown) => e);
    const failed = await ask('fail', [asker, echoPlugin]).catch((e: unknown) => e);
    expect([refused instanceof Refused, String(refused), failed]).toEqual([
      true,
      'Refused: echo refuses asker',
      'plain',
    ]);
  });

  it('names the request and both plugins when the payload or the result is outside the request', async () => {
    await expect(ask('hi', [asker, looker('looker', true)])).rejects.toThrow(
      /test\.look from plugin asker to plugin looker .*test\.look: the result does not match the request/
    );
    await expect(ask('hi', [asker, looker()], { text: 4 })).rejects.toThrow(
      'test.ask from plugin starter to plugin asker: the payload does not match the request'
    );
  });

  it('refuses a call no plugin handles, naming the caller and the request', async () => {
    await expect(ask('hi', [asker])).rejects.toThrow('plugin asker calls test.look, which no plugin handles');
  });

  it('keeps the subject a hook changed out of the next request', async () => {
    const answer = (await ask('mutate', [asker, looker()])) as { text: string };
    expect(JSON.parse(answer.text).subject).toEqual({ plugin: 'tracker', id: '7' });
  });

  it('answers an engine command from any host, also outside a watch', async () => {
    const registry = await readPlugins([looker()], { looker: { mark: 'own' } });
    expect(await registry.openRequests('looker', { data, env: {} }).call(engine.readInstances, undefined)).toEqual([]);
  });

  it('gives each engine call that names no operation a distinct one', async () => {
    const registry = await readPlugins([looker()], { looker: { mark: 'own' } });
    const call = async () => {
      const answer = await registry.openRequests('engine', { data, env: {} }).call(Look, { text: 'hi' });
      return JSON.parse((answer as { text: string }).text).operation;
    };
    expect(await call()).not.toBe(await call());
  });

  it.each([ReadSubject, engine.listRuns, engine.listCalls, engine.restoreRuns])(
    'rejects duplicate $_tag handlers, including engine requests',
    async request => {
      const plugin = (name: string) =>
        definePlugin({ name, handles: [request], hooks: { [request._tag]: async () => undefined } });
      const plugins = request === ReadSubject ? [plugin('first'), plugin('second')] : [plugin('second')];
      await expect(readPlugins(plugins)).rejects.toThrow(
        `${request._tag} takes one handler, but plugin ${request === ReadSubject ? 'first' : 'engine'} and plugin second both handle it`
      );
    }
  );

  it('rejects engine collisions before watch is imported', () => {
    const output = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      const { definePlugin, engine, readPlugins } = await import('./src/plugin.ts');
      const plugin = definePlugin({ name: 'rival', handles: [engine.listRuns], hooks: { 'run.list': async () => [] } });
      try { await readPlugins([plugin]); console.log('accepted'); }
      catch (error) { console.log(error.message); }
    `,
      ],
      { encoding: 'utf8' }
    );
    expect(output.trim()).toBe('run.list takes one handler, but plugin engine and plugin rival both handle it');
  });

  it('still refuses a missing subject handler at call time', async () => {
    const registry = await readPlugins([]);
    await expect(registry.openRequests('engine', { data, env: {} }).call(ReadSubject, undefined)).rejects.toMatchObject(
      {
        _tag: 'Refused',
        reason: 'plugin engine calls subject.read, which no plugin handles',
      }
    );
  });

  it.each([WriteSubject, SaySubject])('refuses foreign-subject writes before invoking $_tag', async request => {
    const write = vi.fn(async (payload: Rpc.Payload<typeof WriteSubject> | Rpc.Payload<typeof SaySubject>) =>
      'proposal' in payload ? { ok: true, proposal: payload.proposal } : undefined
    );
    const registry = await readPlugins([
      definePlugin({
        name: 'current',
        handles: [ReadSubject],
        hooks: {
          'subject.read': async () => {
            throw new Error('unused');
          },
        },
      }),
      definePlugin({ name: 'writer', handles: [request], hooks: { [request._tag]: write } }),
    ]);
    const open = (plugin: string) =>
      registry.openRequests('engine', { data, env: {}, tracker: { plugin: 'current' } }, undefined, {
        plugin,
        id: '7',
      });
    const payload = request === WriteSubject ? { proposal: { kind: 'comment', text: 'hello' } } : { text: 'hello' };
    await expect(open('previous').call(request, payload as never)).rejects.toMatchObject({
      _tag: 'Refused',
      reason: `plugin engine calls ${request._tag} for subject owned by plugin previous, which plugin current does not own`,
    });
    expect(write).not.toHaveBeenCalled();
    await open('current').call(request, payload as never);
    expect(write).toHaveBeenCalledOnce();
  });

  it('fails the load on a second handler', async () => {
    await expect(readPlugins([looker(), looker('other')])).rejects.toThrow(
      'test.look takes one handler, but plugin looker and plugin other both handle it'
    );
  });
});

describe('instances.changed', () => {
  it('still starts workflows across instances of the same repo using the session instance', async () => {
    const started: unknown[] = [];
    const host = { ...makeTestHookContext(), call: fakeCall({ startRun: async input => void started.push(input) }) };
    const instances = [
      { name: 'a', repo: 'acme/app' },
      { name: 'b', repo: 'acme/app' },
      { name: 'c', repo: 'acme/other' },
    ].map(i => ({ ...i, every: 5, data: '', on: { followup: { overrun: { issue: 8 } } } }));
    await overrun.on!.instances!({ instances }, host);
    await overrun.on!.session!(
      { run: { id: 'r1', instance: 'a' }, minutes: 30, spend: { usd: 1, input: 0, output: 0 } },
      { ...host, repo: 'acme/other' }
    );
    expect(started).toEqual([
      { instance: 'a', workflow: 'followup', subject: '8' },
      { instance: 'b', workflow: 'followup', subject: '8' },
    ]);
  });

  it('hands back the due time a plugin returns', async () => {
    const plugin = definePlugin({ name: 'timer', hooks: { 'instances.changed': async () => ({ due: 5 }) } });
    const registry = await readPlugins([plugin]);
    expect(await registry.instancesChanged.timer!({ data: tmp('due'), env: {}, instances: [] })).toEqual({ due: 5 });
  });
});
