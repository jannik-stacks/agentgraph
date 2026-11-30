import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterAll, describe, expect, it } from 'vitest';
import { readPlugins, type HookContext, type PluginHost } from '../src/plugin.ts';
import { limits } from '../src/plugins/index.ts';
import { makeSubjectHandlers } from '../src/plugins/subjects.ts';
import peek from './fixtures/remote/peek.ts';
import { makeTestHookContext, tmp } from './kit.ts';

const saved = { ...process.env };
const data = join(tmp('plugin-load'), 'engine-data');
Object.assign(process.env, { PEEK_KEY: 'granted', AGENTGRAPH_DATA: data });
const host: PluginHost = { data, env: process.env };
const tracker = {
  name: 'alpha',
  handles: makeSubjectHandlers({
    read: () => Effect.die('unused'),
    find: (_, { repo }) =>
      Effect.succeed([{ number: 4, title: '', body: '', state: 'open', labels: [], author: String(repo), url: '' }]),
    events: () => Effect.succeed([]),
    base: () => Effect.succeed('main'),
  }),
};
afterAll(() => {
  process.env = saved;
});

describe('a plugin listed in the process', () => {
  it('builds the registry from its definition', async () => {
    const registry = await readPlugins([peek]);
    expect(Object.keys(registry.tools)).toEqual(['peek']);
    expect(registry.hooks.map(h => [h.plugin, typeof h.status])).toEqual([['peek', 'function']]);
    expect(registry.env).toEqual({ peek: ['PEEK_KEY'] });
  });

  it('runs the tool with its declared env and its own folder', async () => {
    const registry = await readPlugins([peek, tracker]);
    const { tool, context } = registry.tools.peek!;
    const seen = (await tool.execute!(
      { query: 'bug' },
      {
        toolCallId: 't',
        messages: [],
        context: {
          ...context(host),
          repo: 'acme/app',
          need: registry.openRequests('peek', { ...host, repo: 'acme/app', tracker: { plugin: 'alpha' } }).need,
          readFile: async () => {
            throw new Error('no files');
          },
        },
      }
    )) as { files: string[]; found: { number: number }[] };
    expect(seen.found.map(found => found.number)).toEqual([4]);
    expect(Object.keys(context(host).env)).toEqual(['PEEK_KEY']);
    expect(readFileSync(join(data, 'plugins', 'peek', 'seen.txt'), 'utf8')).toBe('seen');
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
    const patch = await hook.status!({ run: 'run-7', issue: 7, repo: 'acme/app', to: 'done' }, context);
    expect((patch as { meta: object }).meta).toMatchObject({ own: true, other: { ok: true } });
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
    await expect(hook!.session!({ issue: 7, minutes: 30, spend: { usd: 0 } }, context)).resolves.toMatchObject({
      call: { verb: 'wait', input: { why: 'usd-per-run 20 is over limits-max 10.' } },
    });
  });
});
