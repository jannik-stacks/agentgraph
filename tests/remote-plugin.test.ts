import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { readPlugins, makeRemotePlugin, type HookContext, type PluginHost } from '../src/plugin.ts';
import type { Issue } from '../src/event.ts';
import { makeTestHookContext, readManifest, tmp } from './kit.ts';

const peek = new URL('./fixtures/remote/peek.ts', import.meta.url);
const manifest = readManifest(peek);
const saved = { ...process.env };
const data = join(tmp('remote'), 'engine-data-canary');
Object.assign(process.env, { ENGINE_CANARY: 'engine-only', PEEK_KEY: 'granted', AGENTGRAPH_DATA: data });
const host: PluginHost = { data, env: process.env };
afterAll(() => {
  process.env = saved;
});

const added = new Set(['AGENTGRAPH_TEST_PROCESSES', '__CF_USER_TEXT_ENCODING']);
const dropAdded = (env: Record<string, string>) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !added.has(name)));

const readRegistry = (entry = makeRemotePlugin({ manifest, spawn: peek }), settings = {}) =>
  readPlugins([entry], settings);

describe('a plugin behind a plugin service', () => {
  it('builds the registry from the manifest without importing the plugin', async () => {
    const registry = await readRegistry();
    expect(Object.keys(registry.tools)).toEqual(['peek']);
    expect(registry.hooks.map(h => [h.plugin, typeof h.status])).toEqual([['peek', 'function']]);
    expect(registry.env).toEqual({ peek: ['PEEK_KEY'] });
    expect((globalThis as { peekImported?: true }).peekImported).toBeUndefined();
  });

  it('runs the tool in a child that sees only its declared env and its own folder', async () => {
    const { tool, context } = (await readRegistry()).tools.peek!;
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
    )) as { env: Record<string, string>; cwd: string; files: string[]; found: number[] };
    const own = join(data, 'plugins', 'peek');
    expect({ ...seen, env: dropAdded(seen.env) }).toEqual({
      env: { PEEK_KEY: 'granted' },
      cwd: realpathSync(own),
      files: ['seen.txt'],
      found: [4],
    });
    expect(JSON.stringify(seen.env)).not.toContain('engine-data-canary');
    expect(readFileSync(join(own, 'seen.txt'), 'utf8')).toBe('seen');
  });

  it('runs a hook in the child and writes only to the issue of the call', async () => {
    const hook = (await readRegistry()).hooks[0]!;
    const writes: number[] = [];
    const context: HookContext<unknown> = {
      ...makeTestHookContext(),
      ...hook.context(host),
      write: async (issue, proposal) => (writes.push(issue), { proposal, ok: true }),
    };
    const patch = await hook.status!({ run: 'run-7', issue: 7, repo: 'acme/app', to: 'done' }, context);
    const { env, ...meta } = (patch as { meta: { env: Record<string, string> } }).meta;
    expect(dropAdded(env)).toEqual({ PEEK_KEY: 'granted' });
    expect(meta).toMatchObject({
      own: true,
      other: { ok: false, reason: 'issue 8 is outside this call' },
    });
    expect(writes).toEqual([7]);
  });

  it('refuses a service whose manifest differs from its entry', async () => {
    const changed = { ...(manifest as object), env: [] };
    const { tool, context } = (await readRegistry(makeRemotePlugin({ manifest: changed, spawn: peek }))).tools.peek!;
    mkdirSync(join(data, 'plugins'), { recursive: true });
    await expect(
      tool.execute!(
        { query: 'x' },
        {
          toolCallId: 't',
          messages: [],
          context: { ...context(host), repo: 'r', tracker: { searchIssues: async () => [] } },
        }
      )
    ).rejects.toThrow('differs from its entry');
  });

  it('checks settings against the manifest schema, and the host max in the service', async () => {
    const limits = new URL('../src/plugins/limits.ts', import.meta.url);
    const entry = makeRemotePlugin({ manifest: readManifest(limits), spawn: limits });
    await expect(readRegistry(entry, { limits: { 'usd-per-run': -1 } })).rejects.toThrow('plugins.limits.usd-per-run');
    await expect(readRegistry(entry, { limits: { max: { minutes: 3 } } })).rejects.toThrow('plugins.limits.max');
    const capped = makeRemotePlugin({
      manifest: readManifest(limits),
      spawn: limits,
      args: { max: { usdPerRun: 10 } },
    });
    const [hook] = (await readRegistry(capped, {})).hooks;
    const context = { ...makeTestHookContext(), ...hook!.context(host), key: { 'usd-per-run': 20 } };
    await expect(hook!.session!({ minutes: 30, spend: { usd: 0 } } as never, context)).resolves.toMatchObject({
      call: { verb: 'wait', input: { why: 'usd-per-run 20 is over the limits max of 10.' } },
    });
  });

  it('refuses tools and hooks listed in the engine process', async () => {
    const { default: plugin } = await import('./fixtures/remote/peek.ts');
    await expect(readPlugins([plugin])).rejects.toThrow('plugin peek: tools and hooks run in a plugin service');
  });

  it.each(['limits', 'eyes', 'board'])('ships the manifest the %s module describes', name => {
    const path = new URL(`../src/plugins/${name}`, import.meta.url).pathname;
    expect(JSON.parse(readFileSync(`${path}.json`, 'utf8'))).toEqual(readManifest(new URL(`file://${path}.ts`)));
  });
});
