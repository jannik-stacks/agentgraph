import { describe, expect, expectTypeOf, it } from 'vitest';
import { Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import board from '../src/plugins/board.ts';
import { setField as SetField } from '../src/plugins/github/requests.ts';
import { board as servedBoard, github } from '../src/plugins/index.ts';
import { folder } from '../examples/plugins/trackers/folder.ts';
import { definePlugin, makeHandler, type RequestHost, readPlugins, Refused } from '../src/plugin.ts';
import { makeDispatch } from '../src/dispatch.ts';
import { ReadStatus } from '../src/plugins/status.ts';
import { sent } from '../src/requests.ts';
import { makeIssueSubject, makeRun, makeTestHookContext, tmp } from './kit.ts';

const settings = {
  project: 'acme/3',
  fields: { Status: { 'needs-review': 'In Review' }, Needs: { 'needs-answer': 'Stuck' } },
};

const binding = { caller: 'engine', operation: 'status' };

let shown: string | undefined;
const tracker = definePlugin({
  name: 'tracker',
  handles: [ReadStatus],
  hooks: { 'subject.status': async () => shown as never },
});

const fake = async (given = true, value: unknown = settings, plugins: unknown[] = [servedBoard(), github()]) => {
  const calls: unknown[][] = [];
  const state = { ok: given };
  const write: NonNullable<RequestHost['write']> = async (...args) => {
    calls.push(args);
    const { ok } = state;
    return { proposal: args[1], ok, ...(!ok && { reason: 'the folder tracker has no project boards' }) };
  };
  const registry = await readPlugins(
    [
      ...plugins.map(plugin => {
        const p = plugin as ReturnType<typeof github>;
        return {
          ...p,
          handles: Object.fromEntries(Object.entries(p.handles ?? {}).filter(([tag]) => tag !== ReadStatus._tag)),
        };
      }),
      tracker,
    ],
    { board: value }
  );
  const host = makeDispatch(registry, plugin => ({
    ...makeTestHookContext(value, write),
    ...registry.contexts[plugin]?.({ data: tmp('board'), env: {} }),
  }));
  return {
    calls,
    registry,
    state,
    context: host('board', { ...binding, subject: { plugin: registry.handlers.get('subject.read')!.plugin, id: '7' } }),
  };
};

const change = (to: string, status = 'waiting') => {
  shown = to;
  return {
    run: { ...makeRun({ id: 'run-7', status: status as 'waiting' }), subject: makeIssueSubject(7), instance: 'app' },
  };
};

describe('the board plugin', () => {
  it('writes the mapped option of each field', async () => {
    const { calls, context } = await fake();
    await board.on!.status!(change('needs-answer'), context);
    expect(calls).toEqual([
      [7, { kind: 'field', project: 'acme/3', field: 'Status', value: null }],
      [7, { kind: 'field', project: 'acme/3', field: 'Needs', value: 'Stuck' }],
    ]);
  });

  it('clears a field that has no option for the status', async () => {
    const { calls, context } = await fake();
    await board.on!.status!(change('done'), context);
    expect(calls).toEqual([
      [7, { kind: 'field', project: 'acme/3', field: 'Status', value: null }],
      [7, { kind: 'field', project: 'acme/3', field: 'Needs', value: null }],
    ]);
  });

  it('fails on a tracker that refuses project fields, after the first write', async () => {
    const { calls, context } = await fake(false);
    await expect(board.on!.status!(change('needs-review'), context)).rejects.toMatchObject({
      failure: { _tag: 'Refused', reason: 'field Status: the folder tracker has no project boards' },
    });
    expect(calls).toHaveLength(1);
  });

  it('writes a status again after a failed write of it', async () => {
    const { calls, context, state } = await fake(false);
    await expect(board.on!.status!(change('needs-answer'), context)).rejects.toBeDefined();
    state.ok = true;
    await board.on!.status!(change('needs-answer'), context);
    expect(calls).toHaveLength(3);
  });

  it('writes nothing without a project', async () => {
    const { calls, context } = await fake(true, { fields: {} });
    await board.on!.status!(change('done'), context);
    expect(calls).toEqual([]);
  });

  it.each([
    [{ project: 'acme/3' }, []],
    [
      { project: 'acme/3', fields: { Status: { done: 'Done' } } },
      [[7, { kind: 'field', project: 'acme/3', field: 'Status', value: 'Done' }]],
    ],
  ])('writes through the plugin service and the github plugin with settings %j', async (value, written) => {
    const { calls, registry, context } = await fake(true, value, [servedBoard(), github()]);
    await registry.hooks[0]!.status!(change('done'), context);
    expect(calls).toEqual(written);
  });

  it('keeps a refusal of the github plugin a Refused through the served board', async () => {
    const { registry, context } = await fake(false, settings, [servedBoard(), github()]);
    await expect(registry.hooks[0]!.status!(change('needs-answer'), context)).rejects.toMatchObject({
      failure: { _tag: 'Refused', reason: 'field Status: the folder tracker has no project boards' },
    });
  });

  it('finds no handler for github.setField next to the folder tracker', async () => {
    const { calls, registry, context } = await fake(true, settings, [servedBoard(), folder()]);
    expect(registry.handlers.has('github.setField')).toBe(false);
    await expect(registry.hooks[0]!.status!(change('done'), context)).rejects.toMatchObject({
      failure: { _tag: 'Refused', reason: 'plugin board calls github.setField, which no plugin handles' },
    });
    expect(calls).toEqual([]);
  });
});

const throwing = (error: unknown) =>
  definePlugin({
    name: 'thrower',
    hooks: {
      'status.changed': async () => {
        throw error;
      },
    },
  }).on!.status!(change('done'), makeTestHookContext());

describe('definePlugin', () => {
  it('types the payload and the context of a hook from the request and keys, and a call from its request', () => {
    definePlugin({
      name: 'typed',
      keys: { typed: Schema.Struct({ limit: Schema.Int }) },
      hooks: {
        'status.changed': async (payload, { keys, call }) => {
          expectTypeOf(payload.run.status).toEqualTypeOf<'running' | 'waiting' | 'done' | 'stopped'>();
          expectTypeOf(keys.typed.limit).toEqualTypeOf<number>();
          expectTypeOf(call<typeof SetField>)
            .parameter(1)
            .toEqualTypeOf<typeof SetField.payloadSchema.Type>();
          expectTypeOf(call<typeof SetField>).returns.toEqualTypeOf<Promise<void>>();
        },
      },
    });
  });

  it('encodes errors of the request error schema for the caller and names others', async () => {
    await expect(throwing(new Refused({ reason: 'no board' }))).rejects.toMatchObject({
      failure: { _tag: 'Refused', reason: 'no board' },
    });
    await expect(throwing(new Error('boom'))).rejects.toThrow(
      'status.changed threw outside its error schema: Error: boom'
    );
  });

  it('refuses an invalid payload before the hook runs', async () => {
    let ran = false;
    const plugin = definePlugin({ name: 'strict', hooks: { 'status.changed': async () => void (ran = true) } });
    const failed = await plugin.on!.status!(change('done', 'bogus'), makeTestHookContext()).catch(
      (e: Error) => e.message
    );
    expect([ran, failed]).toEqual([
      false,
      expect.stringMatching(/the payload does not match the request: Expected "running" \| /),
    ]);
  });

  it('makes a hook on a request the engine does not send a handler', () => {
    const mirror = definePlugin({ name: 'mirror', handles: [SetField], hooks: { 'github.setField': async () => {} } });
    expect(mirror.handles).toEqual({
      'github.setField': { digest: expect.stringMatching(/^[0-9a-f]{16}$/), hook: expect.any(Function) },
    });
    expect(() => definePlugin({ name: 'loose', hooks: { 'github.setField': async () => {} } as never })).toThrow(
      'plugin loose hooks github.setField; list its request in handles'
    );
  });

  const Odd = Rpc.make('test.odd', { payload: { n: Schema.Int.check(Schema.makeFilter(n => n > 3)) } });
  const Ticks = Rpc.make('test.ticks', { success: Schema.String, stream: true });
  it.each([
    [
      { name: 'twice', handles: [SetField, SetField], hooks: { 'github.setField': async () => {} } },
      'plugin twice lists a request twice in handles',
    ],
    [{ name: 'idle', handles: [SetField] }, 'plugin idle lists github.setField in handles without a hook'],
    [
      {
        name: 'shared',
        handlers: makeHandler(SetField, async () => {}),
        handles: [SetField],
        hooks: { 'github.setField': async () => {} },
      },
      'plugin shared handles github.setField twice',
    ],
    [
      {
        name: 'lifecycle',
        handlers: makeHandler(sent['instances.changed'].request, async () => undefined),
        hooks: { 'instances.changed': async () => undefined },
      },
      'plugin lifecycle handles instances.changed twice',
    ],
    [
      { name: 'odd', handles: [Odd], hooks: { 'test.odd': async () => {} } },
      'request test.odd has a check its digest cannot represent',
    ],
    [
      { name: 'ticks', handles: [Ticks], hooks: { 'test.ticks': async () => [] } },
      'test.ticks streams; hook it with an async function*',
    ],
    [
      { name: 'once', handles: [SetField], hooks: { async *'github.setField'() {} } },
      'github.setField answers once; hook it without a generator',
    ],
  ])('rejects the declaration %#', (plugin, why) => {
    expect(() => definePlugin(plugin as never)).toThrow(why);
  });

  it('streams a request hooked with an async function*', async () => {
    const ticks = definePlugin({
      name: 'ticks',
      handles: [Ticks],
      hooks: {
        async *'test.ticks'() {
          yield* ['a', 'b'];
        },
      },
    });
    const items = (await ticks.handles!['test.ticks']!.hook(undefined, {} as never)) as AsyncIterable<unknown>;
    const got: unknown[] = [];
    for await (const item of items) got.push(item);
    expect(got).toEqual(['a', 'b']);
  });
});
