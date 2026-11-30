import { describe, expect, expectTypeOf, it } from 'vitest';
import { Schema } from 'effect';
import board, { SetField } from '../src/plugins/board.ts';
import { board as servedBoard } from '../src/plugins/index.ts';
import { definePlugin, type HookContext, optional, readPlugins, Refused } from '../src/plugin.ts';
import { makeTestHookContext, tmp } from './kit.ts';

const settings = {
  project: 'acme/3',
  fields: { Status: { 'needs-review': 'In Review' }, Needs: { 'needs-answer': 'Stuck' } },
};

const fake = (ok = true, value: unknown = settings) => {
  const calls: unknown[][] = [];
  const context: HookContext<unknown> = makeTestHookContext(value, async (...args) => {
    calls.push(args);
    return { proposal: args[1], ok, ...(!ok && { reason: 'the folder tracker has no project boards' }) };
  });
  return { calls, context };
};

const change = (to: string, from?: string) => ({ run: 'run-7', issue: 7, repo: 'acme/app', to, ...(from && { from }) });

describe('the board plugin', () => {
  it('writes the mapped option of each field', async () => {
    const { calls, context } = fake();
    await board.on.status!(change('needs-answer', 'working'), context);
    expect(calls).toEqual([
      [7, { kind: 'field', project: 'acme/3', field: 'Status', value: null }],
      [7, { kind: 'field', project: 'acme/3', field: 'Needs', value: 'Stuck' }],
    ]);
  });

  it('clears a field that has no option for the status', async () => {
    const { calls, context } = fake();
    await board.on.status!(change('done', 'needs-answer'), context);
    expect(calls).toEqual([
      [7, { kind: 'field', project: 'acme/3', field: 'Status', value: null }],
      [7, { kind: 'field', project: 'acme/3', field: 'Needs', value: null }],
    ]);
  });

  it('fails on a tracker that refuses project fields, after the first write', async () => {
    const { calls, context } = fake(false);
    await expect(board.on.status!(change('needs-review'), context)).rejects.toThrow(
      new Refused({ reason: 'the folder tracker has no project boards' })
    );
    expect(calls).toHaveLength(1);
  });

  it('writes nothing without a project', async () => {
    const { calls, context } = fake(true, { fields: {} });
    await board.on.status!(change('done'), context);
    expect(calls).toEqual([]);
  });

  it.each([
    [{ project: 'acme/3' }, []],
    [
      { project: 'acme/3', fields: { Status: { done: 'Done' } } },
      [[7, { kind: 'field', project: 'acme/3', field: 'Status', value: 'Done' }]],
    ],
  ])('writes through the plugin service with settings %j', async (value, written) => {
    const [hook] = (await readPlugins([servedBoard()], { board: value })).hooks;
    const { calls, context } = fake();
    await hook!.status!(change('done'), { ...context, ...hook!.context({ data: tmp('board'), env: {} }) });
    expect([board.needs, calls]).toEqual([{ setField: { request: 'board.setField', optional: true } }, written]);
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
  }).on.status!(change('done'), fake().context);

describe('definePlugin', () => {
  it('types the payload and the context of a hook from the request, keys and needs', () => {
    definePlugin({
      name: 'typed',
      keys: { typed: Schema.Struct({ limit: Schema.Int }) },
      needs: { must: SetField, may: optional(SetField) },
      hooks: {
        'status.changed': async (payload, { keys, needs }) => {
          type Call = (payload: typeof SetField.payloadSchema.Type) => Promise<void>;
          expectTypeOf(payload.to).toEqualTypeOf<'working' | 'needs-review' | 'needs-answer' | 'done' | 'stopped'>();
          expectTypeOf(keys.typed.limit).toEqualTypeOf<number>();
          expectTypeOf(needs.must).toEqualTypeOf<Call>();
          expectTypeOf(needs.may).toEqualTypeOf<Call | undefined>();
        },
      },
    });
  });

  it('passes errors of the request error schema and names others', async () => {
    await expect(throwing(new Refused({ reason: 'no board' }))).rejects.toBeInstanceOf(Refused);
    await expect(throwing(new Error('boom'))).rejects.toThrow(
      'status.changed threw outside its error schema: Error: boom'
    );
  });

  it('refuses an invalid payload before the hook runs', async () => {
    let ran = false;
    const plugin = definePlugin({ name: 'strict', hooks: { 'status.changed': async () => void (ran = true) } });
    const failed = await plugin.on.status!(change('bogus'), fake().context).catch((e: Error) => e.message);
    expect([ran, failed]).toEqual([false, expect.stringMatching(/^Expected "working" \| /)]);
  });

  it('refuses a hook for a request the engine does not send', () => {
    expect(() => definePlugin({ name: 'mirror', hooks: { 'board.setField': async () => {} } })).toThrow(
      'plugin mirror hooks board.setField, which the engine does not send'
    );
  });
});
