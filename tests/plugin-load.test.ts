import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { readPlugins, type HookContext, type PluginHost } from '../src/plugin.ts';
import { limits } from '../src/plugins/index.ts';
import type { Issue } from '../src/event.ts';
import peek from './fixtures/remote/peek.ts';
import { makeTestHookContext, tmp } from './kit.ts';

const saved = { ...process.env };
const data = join(tmp('plugin-load'), 'engine-data');
Object.assign(process.env, { PEEK_KEY: 'granted', AGENTGRAPH_DATA: data });
const host: PluginHost = { data, env: process.env };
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
    const { tool, context } = (await readPlugins([peek])).tools.peek!;
    const issue = { number: 4 } as Issue;
    const seen = (await tool.execute!(
      { query: 'bug' },
      {
        toolCallId: 't',
        messages: [],
        context: {
          ...context(host),
          repo: 'acme/app',
          tracker: { searchIssues: async () => [issue] },
          readFile: async () => {
            throw new Error('no files');
          },
        },
      }
    )) as { files: string[]; found: number[] };
    expect(seen.found).toEqual([4]);
    expect(Object.keys(context(host).env)).toEqual(['PEEK_KEY']);
    expect(readFileSync(join(data, 'plugins', 'peek', 'seen.txt'), 'utf8')).toBe('seen');
  });

  it('runs a hook and leaves the issue check to the engine', async () => {
    const hook = (await readPlugins([peek])).hooks[0]!;
    const writes: number[] = [];
    const context: HookContext<unknown> = {
      ...makeTestHookContext(),
      ...hook.context(host),
      write: async (issue, proposal) => (writes.push(issue), { proposal, ok: true }),
    };
    const patch = await hook.status!({ run: 'run-7', issue: 7, repo: 'acme/app', to: 'done' }, context);
    expect((patch as { meta: object }).meta).toMatchObject({ own: true, other: { ok: true } });
    expect(writes).toEqual([7, 8]);
  });

  it('reads its own key and limits-max in the hook', async () => {
    const [hook] = (await readPlugins([limits()])).hooks;
    const context = {
      ...makeTestHookContext(),
      ...hook!.context(host),
      key: { 'usd-per-run': 20 },
      claim: async () => ({ 'usd-per-run': 10 }),
    };
    await expect(hook!.session!({ issue: 7, minutes: 30, spend: { usd: 0 } }, context)).resolves.toMatchObject({
      call: { verb: 'wait', input: { why: 'usd-per-run 20 is over limits-max 10.' } },
    });
  });
});
