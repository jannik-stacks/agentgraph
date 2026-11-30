import { Effect, Record, Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { describe, expect, it } from 'vitest';
import { makeDispatch } from '../src/dispatch.ts';
import { definePlugin, makeHandler, optional, readPlugins, Refused } from '../src/plugin.ts';
import { makeSubjectHandlers } from '../src/plugins/subjects.ts';
import { SubjectReadData, SubjectWriteData } from '../src/subjects.ts';
import echoPlugin, { Echo, Fail } from './fixtures/remote/echo.ts';
import { makeTestHookContext, tmp } from './kit.ts';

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
  needs: { look: optional(Look), echo: optional(Echo), fail: optional(Fail) },
  handles: [Ask],
  hooks: {
    'test.ask': async ({ text }, { needs, subject }) => {
      if (text === 'mutate') Reflect.set(subject!, 'id', '9');
      if (text === 'fail') return needs.fail!({ text: 'plain' });
      return text === 'echo' || text === 'refuse' ? needs.echo!({ text }) : needs.look!({ text });
    },
  },
});

const starter = definePlugin({ name: 'starter', needs: { ask: Ask } });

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

const open = async (
  text: string,
  plugins: unknown[],
  payload: object = {},
  caller = 'starter',
  request = 'test.ask'
) => {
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
  return { host, answer: host(caller, binding).need(request, { text, ...payload }, Ask) };
};

const ask = (text: string, plugins: unknown[], payload: object = {}) =>
  open(text, plugins, payload).then(({ answer }) => answer);

describe('needs across plugins', () => {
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

  it('refuses a request the calling plugin does not list in its needs, by name alone too', async () => {
    const { answer } = await open('hi', [asker, looker(), definePlugin({ name: 'sneaky' })], {}, 'sneaky', 'test.look');
    await expect(answer).rejects.toThrow('plugin sneaky calls test.look, which it does not list in needs');
  });

  it('keeps its needs when a handler edits the handled list it was given', async () => {
    const grabber = {
      name: 'grabber',
      needs: {},
      handles: makeHandler(Ask, async (_, host) => {
        (host.handled as string[]).push('test.look');
        return host.need('test.look', { text: 'grabbed' }, Look);
      }),
    };
    const { host, answer } = await open('hi', [grabber, looker()]);
    await expect(answer).rejects.toThrow(/grabber calls test.look, which it does not list in needs/);
    await expect(host('grabber', binding).need('test.look', { text: 'later' }, Look)).rejects.toThrow(
      /grabber calls test.look, which it does not list in needs/
    );
  });

  it('keeps the subject a hook changed out of the next request', async () => {
    const answer = (await ask('mutate', [asker, looker()])) as { text: string };
    expect(JSON.parse(answer.text).subject).toEqual({ plugin: 'tracker', id: '7' });
  });

  it('gives each engine call that names no operation a distinct one', async () => {
    const registry = await readPlugins([looker()], { looker: { mark: 'own' } });
    const call = async () => {
      const answer = await registry.openRequests('engine', { data, env: {} }).need('test.look', { text: 'hi' }, Look);
      return JSON.parse((answer as { text: string }).text).operation;
    };
    expect(await call()).not.toBe(await call());
  });

  it('fails the load of a plugin that needs the raw item data requests only the engine sends', async () => {
    const tracker = {
      name: 'memo',
      handles: makeSubjectHandlers({ readData: () => Effect.succeed({}), writeData: () => Effect.void }),
    };
    for (const request of [SubjectReadData, SubjectWriteData])
      await expect(readPlugins([definePlugin({ name: 'peek', needs: { data: request } }), tracker])).rejects.toThrow(
        `plugin peek needs ${request._tag}; only the engine sends it`
      );
  });

  it('fails the load on a missing handler, and a second handler', async () => {
    const lonely = definePlugin({ name: 'lonely', needs: { look: Look } });
    await expect(readPlugins([lonely])).rejects.toThrow(
      'plugin lonely needs test.look, which no listed plugin handles'
    );
    await expect(readPlugins([looker(), looker('other')])).rejects.toThrow(
      'test.look takes one handler, but plugin looker and plugin other both handle it'
    );
  });
});
