import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { readPlugins, makeRemotePlugin, type HookContext, type PluginHost } from '../src/plugin.ts';
import type { Issue } from '../src/event.ts';
import { makeTestHookContext, readManifest, tmp } from './kit.ts';

const peek = new URL('./fixtures/remote/peek.ts', import.meta.url);
const manifest = readManifest(peek);
const service = new URL('../src/plugin-service.ts', import.meta.url).pathname;
const echo = new URL('./fixtures/remote/echo.ts', import.meta.url).pathname;
const echoSettings = { AGENTGRAPH_PLUGIN_SETTINGS: JSON.stringify({ key: 'k' }) };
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
          need: async () => [issue],
          readFile: async () => {
            throw new Error('no files');
          },
        },
      }
    )) as { env: Record<string, string>; cwd: string; files: string[]; found: unknown };
    const own = join(data, 'plugins', 'peek');
    expect({ ...seen, env: dropAdded(seen.env) }).toEqual({
      env: { PEEK_KEY: 'granted' },
      cwd: realpathSync(own),
      files: ['seen.txt'],
      found: [issue],
    });
    expect(JSON.stringify(seen.env)).not.toContain('engine-data-canary');
    expect(readFileSync(join(own, 'seen.txt'), 'utf8')).toBe('seen');
  });

  it('runs a hook in the child and leaves the issue check to the engine', async () => {
    const registry = await readRegistry();
    const hook = registry.hooks[0]!;
    const writes: number[] = [];
    const context: HookContext<unknown> = {
      ...makeTestHookContext(),
      ...registry.contexts[hook.plugin]!(host),
      write: async (issue, proposal) => (writes.push(issue), { proposal, ok: true }),
    };
    const patch = await hook.status!({ run: 'run-7', issue: 7, repo: 'acme/app', to: 'done' }, context);
    const { env, ...meta } = (patch as { meta: { env: Record<string, string> } }).meta;
    expect(dropAdded(env)).toEqual({ PEEK_KEY: 'granted' });
    expect(meta).toMatchObject({
      own: true,
      other: { ok: true },
    });
    expect(writes).toEqual([7, 8]);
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
          context: { ...context(host), repo: 'r', need: async () => [] },
        }
      )
    ).rejects.toThrow('differs from its entry');
  });

  it('reads its own key and limits-max in the service', async () => {
    const limits = new URL('../src/plugins/limits.ts', import.meta.url);
    const registry = await readRegistry(makeRemotePlugin({ manifest: readManifest(limits), spawn: limits }));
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

  it('refuses tools and hooks listed in the engine process', async () => {
    const { default: plugin } = await import('./fixtures/remote/peek.ts');
    await expect(readPlugins([plugin])).rejects.toThrow(
      'plugin peek: tools, hooks and pages run in a plugin service; list it with makeRemotePlugin'
    );
  });

  it('fails the load on a manifest with a field this engine does not know', () => {
    expect(() => makeRemotePlugin({ manifest: { ...(manifest as object), triggers: {} }, spawn: peek })).toThrow(
      'triggers'
    );
  });

  it('refuses to listen on a network address without a secret', () => {
    const served = spawnSync(process.execPath, [service, echo], {
      encoding: 'utf8',
      env: { ...echoSettings, AGENTGRAPH_PLUGIN_PORT: '0' },
      timeout: 10_000,
    });
    expect([served.status, served.stderr]).toEqual([1, expect.stringContaining('set AGENTGRAPH_PLUGIN_SECRET')]);
  });

  it('refuses a request or hook call without its caller, subject and operation', async () => {
    const child = spawn(process.execPath, [service, echo], { env: echoSettings, stdio: ['pipe', 'pipe', 'inherit'] });
    const [line] = (await once(createInterface({ input: child.stdout }), 'line')) as [string];
    const post = (body: object) =>
      fetch(`http://127.0.0.1:${JSON.parse(line).port}/requests/echo.say`, {
        method: 'POST',
        body: JSON.stringify({ call: 'c', input: { text: 'hi' }, ...body }),
      }).then(response => response.status);
    const statuses = [await post({}), await post({ caller: 'asker', subject: null, operation: 'o', handled: [] })];
    child.kill();
    expect(statuses).toEqual([400, 200]);
  });

  it.each(['limits', 'eyes', 'board', 'schedule'])('ships the manifest the %s module describes', name => {
    const path = new URL(`../src/plugins/${name}`, import.meta.url).pathname;
    expect(JSON.parse(readFileSync(`${path}.json`, 'utf8'))).toEqual(readManifest(new URL(`file://${path}.ts`)));
  });
});
