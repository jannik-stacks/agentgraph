import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Effect, Redacted, Schema } from 'effect';
import {
  definePlugin,
  FindSubjects,
  readPluginHost,
  readPlugins,
  type HookContext,
  type PluginHost,
} from '../src/plugin.ts';
import { engine, type PluginRequest } from '../src/requests.ts';
import { limits } from '../src/plugins/index.ts';
import peek from './fixtures/remote/peek.ts';
import { makeIssueSubject, makeRun, makeTestHookContext, makeTestTracker, tmp } from './kit.ts';

const saved = { ...process.env };
const data = join(tmp('plugin-load'), 'engine-data');
const secret = join(tmp('plugin-load-env'), 'key');
writeFileSync(secret, 'from-file');
Object.assign(process.env, { PEEK_KEY: 'granted', LOOK_KEY_FILE: secret, AGENTGRAPH_DATA: data });
const host: PluginHost = { data, env: process.env };
afterAll(() => {
  process.env = saved;
});

describe('a plugin listed in the process', () => {
  it('builds the registry from its definition', async () => {
    const registry = await readPlugins([peek]);
    expect(registry.hooks.map(h => [h.plugin, typeof h.session])).toEqual([
      ['peek', 'function'],
      ['git', 'undefined'],
      ['workflow', 'undefined'],
    ]);
    expect(registry.env).toEqual({ peek: ['PEEK_KEY'], git: [], workflow: [] });
    expect(Object.keys(registry.contexts.peek!(host).env)).toEqual(['PEEK_KEY']);
  });

  it('runs a tool with its declared env, the repo, its own files and the requests of the engine', async () => {
    const look = definePlugin({
      name: 'look',
      env: ['LOOK_KEY'],
      tools: {
        look: {
          description: 'Look',
          input: Schema.Struct({ query: Schema.String }),
          run: async ({ query }, { files, call, env, repo }) => {
            await files.write('seen.txt', 'seen');
            return {
              found: (await call(FindSubjects, { query })).map(found => found.number),
              read: await files.read('seen.txt'),
              repo,
              key: env.LOOK_KEY && Redacted.value(env.LOOK_KEY),
            };
          },
        },
      },
    });
    const registry = await readPlugins([look, makeTestTracker('alpha', 4)]);
    const loaded = Effect.runSync(Effect.orDie(readPluginHost(registry.env)));
    const opened = registry.openRequests('look', { ...loaded, repo: 'acme/app', tracker: { plugin: 'alpha' } });
    const run = makeRun({ id: 'r1', subject: makeIssueSubject(4), started: '2026-12-05T00:00:00.000Z' });
    const call = (async (request: PluginRequest, input: never) =>
      request === engine.readRun ? { run } : opened.call(request, input)) as typeof opened.call;
    const found = await registry.tools['look.look']!.call(
      { id: 'r1', session: 's1', input: { query: 'bug' } },
      {
        ...opened,
        call,
      }
    );
    expect(found).toEqual({ found: [4], read: 'seen', repo: 'acme/app', key: 'from-file' });
    expect(readFileSync(join(data, 'plugins', 'look', 'seen.txt'), 'utf8')).toBe('seen');
  });

  it('runs a hook and leaves the issue check to the engine', async () => {
    const registry = await readPlugins([peek]);
    const hook = registry.hooks[0]!;
    const writes: number[] = [];
    const context: HookContext<unknown> = {
      ...makeTestHookContext(),
      ...registry.contexts[hook.plugin]!(host),
      write: async (issue, proposal) => (writes.push(issue), { proposal, ok: true }),
    };
    await hook.session!({ run: { id: 'r1' }, minutes: 30, spend: { usd: 0, input: 0, output: 0 } }, context);
    expect(JSON.parse(readFileSync(join(data, 'plugins', 'peek', 'hook.json'), 'utf8'))).toMatchObject({
      own: true,
      other: { ok: true },
    });
    expect(writes).toEqual([7, 8]);
  });

  it('reads its own key and limits-max in the hook', async () => {
    const registry = await readPlugins([limits()]);
    const [hook] = registry.hooks;
    const context = {
      ...makeTestHookContext(),
      ...registry.contexts[hook!.plugin]!(host),
      key: { 'usd-per-run': 20 },
      claim: async () => ({ 'usd-per-run': 10 }),
    };
    await expect(
      hook!.session!({ run: { id: 'run-1' }, minutes: 30, spend: { usd: 0, input: 0, output: 0 } }, context)
    ).resolves.toMatchObject({
      call: { verb: 'wait', input: { why: 'usd-per-run 20 is over limits-max 10.' } },
    });
  });

  it('writes where the usd-per-run limit came from to the run trace once', async () => {
    const registry = await readPlugins([limits()]);
    const [hook] = registry.hooks;
    const sent: unknown[] = [];
    const context = {
      ...makeTestHookContext(),
      ...registry.contexts[hook!.plugin]!(host),
      key: { 'usd-per-run': 20 },
      claim: async () => undefined,
      call: async (_: unknown, input: unknown) => (sent.push(input), { at: 'now' }),
    } as unknown as HookContext<unknown>;
    const input = { run: { id: 'run-2' }, minutes: 30, spend: { usd: 0, input: 0, output: 0 } };
    await hook!.session!(input, context);
    await hook!.session!(input, context);
    expect(sent).toEqual([{ id: 'run-2', data: { usdPerRun: { value: 20 } } }]);
  });

  it('names the instance in the limit trace and writes it again after a failed write', async () => {
    const registry = await readPlugins([limits()]);
    const [hook] = registry.hooks;
    const sent: unknown[] = [];
    const context = {
      ...makeTestHookContext(),
      ...registry.contexts[hook!.plugin]!(host),
      key: { 'usd-per-run': 20 },
      claim: async () => undefined,
      call: async (_: unknown, input: unknown) => {
        sent.push(input);
        if (sent.length === 1) throw new Error('two runs named run-3');
        return { at: 'now' };
      },
    } as unknown as HookContext<unknown>;
    const input = { run: { id: 'run-3', instance: 'a' }, minutes: 30, spend: { usd: 0, input: 0, output: 0 } };
    for (let i = 0; i < 3; i++) await hook!.session!(input, context);
    const line = { id: 'run-3', instance: 'a', data: { usdPerRun: { value: 20 } } };
    expect(sent).toEqual([line, line]);
  });
});
