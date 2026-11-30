import { Record, Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { describe, expect, it } from 'vitest';
import { makeDispatch } from '../src/dispatch.ts';
import { definePlugin, optional, readPlugins, Refused } from '../src/plugin.ts';
import { Echo } from './fixtures/remote/echo.ts';
import { makeTestHookContext, serveManifest, serveModule, tmp } from './kit.ts';

const Ask = Rpc.make('test.ask', {
  payload: { text: Schema.String, subject: Schema.optionalKey(Schema.String) },
  success: Schema.Unknown,
  error: Refused,
});
const Look = Rpc.make('test.look', {
  payload: { text: Schema.String },
  success: Schema.Struct({ text: Schema.String }),
  error: Refused,
});

const asker = definePlugin({
  name: 'asker',
  needs: { look: optional(Look), echo: optional(Echo) },
  handles: [Ask],
  hooks: { 'test.ask': async ({ text }, { needs }) => (text === 'hi' ? needs.look!({ text }) : needs.echo!({ text })) },
});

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

const ask = async (text: string, plugins: unknown[], payload: object = {}) => {
  const names = new Set(plugins.map(plugin => (plugin as { name: string }).name));
  const settings = { looker: { mark: 'own' }, echo: { key: 'echo-own' } };
  const registry = await readPlugins(
    plugins,
    Record.filter(settings, (_, name) => names.has(name))
  );
  const host = makeDispatch(registry.handlers, plugin => ({
    ...makeTestHookContext(),
    ...registry.contexts[plugin]?.({ data, env: {} }),
  }));
  return host('engine', binding).need('test.ask', { text, ...payload }, Ask);
};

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

  it('runs a served handler in its own process with its own keys and folder, and keeps its refusal', async () => {
    const echo = serveModule(new URL('./fixtures/remote/echo.ts', import.meta.url));
    await expect(ask('echo', [asker, echo])).resolves.toEqual({
      text: 'echo',
      caller: 'asker',
      dir: expect.stringContaining('plugins/echo'),
      key: 'echo-own',
    });
    const refused = await ask('refuse', [asker, echo]).catch((e: unknown) => e);
    expect([refused instanceof Refused, String(refused)]).toEqual([true, 'Refused: echo refuses asker']);
  });

  it('names the request and both plugins when the payload or the result is outside the request', async () => {
    await expect(ask('hi', [asker, looker('looker', true)])).rejects.toThrow(
      /test\.look from plugin asker to plugin looker .*test\.look: the result does not match the request/
    );
    await expect(ask('hi', [asker, looker()], { text: 4 })).rejects.toThrow(
      'test.ask from plugin engine to plugin asker: the payload does not match the request'
    );
  });

  it('fails the load on a missing handler, a second handler and a manifest under another name', async () => {
    const lonely = definePlugin({ name: 'lonely', needs: { look: Look } });
    await expect(readPlugins([lonely])).rejects.toThrow(
      'plugin lonely needs test.look, which no listed plugin handles'
    );
    await expect(readPlugins([looker(), looker('other')])).rejects.toThrow(
      'test.look takes one handler, but plugin looker and plugin other both handle it'
    );
    await expect(readPlugins([{ ...serveManifest('pins'), name: 'board' }])).rejects.toThrow(
      'plugin board serves a manifest named pins'
    );
  });
});
