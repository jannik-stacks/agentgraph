import { execFileSync } from 'node:child_process';
import { Record, Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { describe, expect, it, vi } from 'vitest';
import { makeDispatch } from '../src/dispatch.ts';
import { definePlugin, engine, readPlugins, Refused } from '../src/plugin.ts';
import { ReadSubject } from '../src/subjects.ts';
import { ReadEvents } from '../src/plugins/requests.ts';
import { Event } from '../src/plugins/events.ts';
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

const makeEvent = (source: string, issue: number) => ({
  source,
  id: `${source}-1`,
  issue,
  kind: 'comment' as const,
  actor: 'ana',
  bot: false,
  trusted: true,
  at: '2026-10-16T00:00:00.000Z',
});

describe('calls across plugins', () => {
  it('composes two source discoveries behind one events owner', async () => {
    const first = Rpc.make('example.firstEvents', { payload: { cursor: Schema.String }, success: Schema.Array(Event) });
    const second = Rpc.make('example.secondEvents', {
      payload: { cursor: Schema.String },
      success: Schema.Array(Event),
    });
    const seen: string[] = [];
    const left = definePlugin({
      name: 'left',
      handles: [first],
      hooks: {
        'example.firstEvents': async ({ cursor }) => (seen.push(`left:${cursor}`), [makeEvent('left', 7)]),
      },
    });
    const right = definePlugin({
      name: 'right',
      handles: [second],
      hooks: {
        'example.secondEvents': async ({ cursor }) => (seen.push(`right:${cursor}`), [makeEvent('right', 7)]),
      },
    });
    const owner = definePlugin({
      name: 'discovery',
      handles: [ReadEvents],
      hooks: {
        'subjects.events': async ({ cursor }, { call }) => {
          seen.push('owner');
          return [...(await call(first, { cursor })), ...(await call(second, { cursor }))];
        },
      },
    });
    const registry = await readPlugins([left, right, owner]);
    const answer = await registry.openRequests('engine', { data, env: {} }).call(ReadEvents, { cursor: 'c1' });
    expect(answer.map(event => [event.source, event.id])).toEqual([
      ['left', 'left-1'],
      ['right', 'right-1'],
    ]);
    expect(seen).toEqual(['owner', 'left:c1', 'right:c1']);
    await expect(
      readPlugins([
        left,
        right,
        owner,
        definePlugin({
          name: 'duplicate',
          handles: [ReadEvents],
          hooks: {
            'subjects.events': async () => [],
          },
        }),
      ])
    ).rejects.toThrow('subjects.events takes one handler, but plugin discovery and plugin duplicate both handle it');
  });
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

  it.each(
    [
      'subject.write',
      'subject.say',
      'subject.settle',
      'subject.setStatus',
      'subject.setHeader',
      'subject.close',
      'pull.review',
      'pull.merge',
      'pull.export',
    ].flatMap(tag =>
      [true, false].flatMap(tracker =>
        (tag === 'subject.settle' ? ['engine'] : ['engine', 'writer']).map(caller => ({ tag, tracker, caller }))
      )
    )
  )('refuses foreign $tag writes with tracker=$tracker and caller=$caller', async ({ tag, tracker, caller }) => {
    const request = Rpc.make(tag);
    const write = vi.fn(async () => undefined);
    const current = definePlugin({
      name: 'current',
      handles: [ReadSubject],
      hooks: {
        'subject.read': async () => {
          throw new Error('unused');
        },
      },
    });
    const registry = await readPlugins([
      ...(tracker ? [current] : []),
      definePlugin({ name: 'writer', handles: [request], hooks: { [tag]: write } }),
    ]);
    const owner = tracker ? 'current' : 'writer';
    const open = (plugin: string) => registry.openRequests(caller, { data, env: {} }, undefined, { plugin, id: '7' });
    await expect(open('previous').call(request, undefined)).rejects.toMatchObject({
      _tag: 'Refused',
      reason: `plugin ${caller} calls ${tag} for subject owned by plugin previous, which plugin ${owner} does not own`,
    });
    expect(write).not.toHaveBeenCalled();
    await open(owner).call(request, undefined);
    expect(write).toHaveBeenCalledOnce();
  });

  it.each([true, false])('allows another plugin to read subject status with tracker=%s', async tracker => {
    const request = Rpc.make('subject.status', { success: Schema.String });
    const current = definePlugin({
      name: 'current',
      handles: [ReadSubject],
      hooks: {
        'subject.read': async () => {
          throw new Error('unused');
        },
      },
    });
    const registry = await readPlugins([
      definePlugin({ name: 'observer' }),
      ...(tracker ? [current] : []),
      definePlugin({
        name: 'status',
        handles: [request],
        hooks: { 'subject.status': async (_, { subject }) => subject!.id },
      }),
    ]);
    const host = registry.openRequests('observer', { data, env: {} }, undefined, { plugin: 'previous', id: '7' });
    await expect(host.call(request, undefined)).resolves.toBe('7');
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
