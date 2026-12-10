import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { ConfigProvider, Effect, Exit, Layer, Redacted, Stream } from 'effect';
import { describe, expect, it } from 'vitest';
import { makeCodexHarness } from '../harnesses/codex.ts';

import { type Harness, type Provider, harnessSession, readHarnessSettings, parseModelUrls } from '../src/harnesses.ts';
import { getListPriceUsd, isModelPriced, readPrices } from '../src/prices.ts';
import { Sandbox } from '../src/sandbox.ts';
import { Session } from '../src/session.ts';
import { harnesses, loadShippedGraph } from './fixtures.ts';
import { type SandboxCommand, SandboxError } from '../src/exec.ts';
import { type SessionEvent, type SessionSpec } from '../src/schemas.ts';

const sample = (name: string) => readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8').split('\n');

const spec: SessionSpec = {
  harness: 'opencode',
  agent: 'implementor',
  model: 'smart',
  system: 'You are "the implementor".',
  prompt: 'fix the "bug" in 2 files',
  dir: '/repo/work',
  tools: ['read', 'bash(git diff*)', 'bash(git log*)'],
  minutes: 5,
};

const key = ['sk-bh', 'implementor', '0123456789abcdef'].join('-');

const data = mkdtempSync(join(tmpdir(), 'agentgraph-harness-'));

const makeHome = () => {
  const home = join(data, 'homes', randomUUID());
  mkdirSync(home, { recursive: true });
  return home;
};

const session = (
  s: SessionSpec,
  lines: string[],
  o: {
    exit?: number;
    fail?: SandboxError;
    prices?: string;
    harnesses?: Harness[];
    provider?: string;
    providers?: Provider[];
    proxy?: { url: string; keys: Redacted.Redacted; models?: string };
    passed?: Record<string, Redacted.Redacted>;
  } = {}
) => {
  const commands: SandboxCommand[] = [];
  const sandbox = Layer.succeed(Sandbox, {
    readSnapshot: () => Effect.die('unexpected snapshot'),
    restoreWorkspace: () => Effect.die('unexpected restore'),
    moveWorkspace: () => Effect.die('unexpected move'),
    readDiff: () => Effect.die('unexpected diff'),
    readLog: () => Effect.die('unexpected log'),
    readSavedWork: () => Effect.die('unexpected saved work'),
    readBranches: () => Effect.die('unexpected branch listing'),
    readHead: () => Effect.die('readHead'),
    removeBranch: () => Effect.die('cleanup'),
    removeIdleBranches: () => Effect.die('cleanup'),
    writeGraph: () => Effect.die('unexpected graph save'),
    saveWorkspace: () => Effect.die('unexpected workspace save'),
    open: () => Effect.die('plain workspace is unused'),
    checkout: () => Effect.die('checkout'),
    exec: () => Effect.die('exec'),
    lines: command => {
      commands.push(command);
      const out = Stream.fromIterable([...lines, { code: o.exit ?? 0 }]);
      return o.fail ? Stream.concat(out.pipe(Stream.take(1)), Stream.fail(o.fail)) : out;
    },
  });
  const layer = harnessSession({
    data,
    proxy: o.proxy ?? { url: 'http://litellm:4000/v1', keys: Redacted.make(`implementor=${key}, reviewer=sk-other`) },
    ...(o.passed && { passed: o.passed }),
    ...(o.prices && { prices: o.prices }),
    harnesses: o.harnesses ?? harnesses,
    provider: o.provider ?? 'litellm',
    ...(o.providers && { providers: o.providers }),
  }).pipe(Layer.provide(sandbox));
  const run = Session.pipe(
    Effect.flatMap(({ open }) => Stream.runCollect(open(s, { dir: s.dir, input: '' }))),
    Effect.scoped,
    Effect.provide(layer)
  );
  return Effect.runPromiseExit(run).then(exit => ({ exit, data, command: commands[0]! }));
};

const events = async (s: SessionSpec, lines: string[], exit = 0) => {
  const { exit: result, command, data } = await session(s, lines, { exit });
  if (!Exit.isSuccess(result)) throw new Error(String(result.cause));
  return { events: result.value, command, data };
};

const BAD_SETTINGS = [
  ["export default { plugins: [], harnesses: [], provider: 'missing', providers: [] };\n", 'has no provider missing'],
  ["export default { plugins: [], harnesses: [], harness: 'missing' };\n", 'has no harness missing'],
  ["export default { plugins: [], harnesses: [{ name: 'pi' }, { name: 'pi' }] };\n", 'lists the harness pi twice'],
  [
    "export default { plugins: [], harnesses: [], providers: [{ name: 'local' }, { name: 'local' }] };\n",
    'lists the provider local twice',
  ],
  ['export const harnesses = [];\n', 'has no default export with a harnesses list'],
];

const LEAKY_PATHS = ['../escape', '/escape', 'a/../../escape', 'a//b', './a'];

const READ_ONLY_SESSIONS = [
  ...['claude', 'opencode', 'pi', 'codex'].flatMap(harness => [
    [harness, ['read', 'grep', 'glob'], true] as const,
    [harness, ['read', 'edit', 'write', 'bash'], false] as const,
  ]),
  ['claude', ['read', 'bash(npm test*)'], false] as const,
  ['codex', ['read', 'bash(npm test*)'], true] as const,
  ['codex', ['read', 'edit'], true] as const,
];

const harnessArgs = (c: SandboxCommand) => c.args.slice(c.args.indexOf('sh', 1) + 2);
const input = (c: SandboxCommand) => readFileSync(join(c.home!, '.agentgraph', 'input'), 'utf8');

it.each(harnesses.map(h => [h.name, h.package]))('installs the %s package %s in the sandbox image', (_, name) => {
  const dockerfile = readFileSync(join(import.meta.dirname, '../infra/local/sandbox/Dockerfile'), 'utf8');
  expect(dockerfile).toContain(` ${name}@\${`);
});

describe('model URL pairs', () => {
  it.each(['sol=http://localhost bad', 'sol=http://localhost broken'])('rejects malformed input %s', text => {
    expect(() => parseModelUrls(text)).toThrow('invalid name=value pair');
  });
});

describe('the session loop', () => {
  it.each(['pi', 'codex', 'opencode'])('keeps %s native and proxy routes free of ChatGPT setup', async name => {
    const direct = { url: '*=', keys: Redacted.make('') };
    const native = await session({ ...spec, harness: name }, [], { proxy: direct });
    expect(Exit.isSuccess(native.exit)).toBe(true);
    expect(JSON.stringify(native.command)).not.toContain('AGENTGRAPH_CHATGPT_AUTH');
    expect(harnessArgs(native.command)).not.toContain('openai/smart');
    expect(() => lstatSync(join(native.command.home!, '.codex/auth.json'))).toThrow();
    expect(() => lstatSync(join(native.command.home!, '.pi/agent/models.json'))).toThrow();
    const providers = [{ name: 'litellm', harnesses: [name], ready: () => true, auth: 'chatgpt' }];
    const proxied = await session({ ...spec, harness: name }, [], { providers });
    expect(Exit.isSuccess(proxied.exit)).toBe(true);
    expect(JSON.stringify(proxied.command)).not.toContain('AGENTGRAPH_CHATGPT_AUTH');
  });

  it.each(['pi', 'codex'])('refuses unsupported %s direct auth as a session stop', async name => {
    const proxy = { url: '*=', keys: Redacted.make('') };
    const providers = [{ name: 'litellm', harnesses: [name], ready: () => true, auth: 'custom-native' }];
    const rejected = await session({ ...spec, harness: name }, [], { proxy, providers });
    expect(Exit.isFailure(rejected.exit) && JSON.stringify(rejected.exit.cause)).toContain('SessionStop');
    expect(rejected.command).toBeUndefined();
  });

  it('uses the configured native provider in opencode without changing qualified models', async () => {
    const direct = { url: '*=', keys: Redacted.make('') };
    const providers = [{ name: 'litellm', harnesses: ['opencode'], ready: () => true, auth: 'custom-native' }];
    const open = await session(spec, [], { proxy: direct, providers });
    expect(harnessArgs(open.command)).toContain('custom-native/smart');
    const qualified = await session({ ...spec, model: 'other/model' }, [], { proxy: direct, providers });
    expect(harnessArgs(qualified.command)).toContain('other/model');
  });

  it.each(['pi', 'opencode'])('leaves %s native default model to its own configuration', async name => {
    const { model: _, ...bare } = spec;
    const result = await session({ ...bare, harness: name }, [], { proxy: { url: '*=', keys: Redacted.make('') } });
    expect(harnessArgs(result.command)).not.toContain('--model');
  });

  it.each([
    ['pi', '.pi/agent/models.json'],
    ['codex', '.codex/auth.json'],
  ])('removes stale %s auth files on resume without following links outside the home', async (name, path) => {
    const proxy = { url: '*=', keys: Redacted.make('') };
    const victim = join(data, 'victim');
    writeFileSync(victim, 'keep');
    const home = makeHome();
    mkdirSync(dirname(join(home, path)), { recursive: true });
    symlinkSync(victim, join(home, path));
    const result = await session({ ...spec, harness: name, resume: { id: 's', home } }, [], { proxy });
    expect(Exit.isSuccess(result.exit)).toBe(true);
    expect(() => lstatSync(join(home, path))).toThrow();
    expect(readFileSync(victim, 'utf8')).toBe('keep');
    const unsafe = makeHome();
    symlinkSync(dirname(victim), join(unsafe, path.split('/')[0]!));
    const rejected = await session({ ...spec, harness: name, resume: { id: 's', home: unsafe } }, [], { proxy });
    expect(Exit.isFailure(rejected.exit)).toBe(true);
    expect(rejected.command).toBeUndefined();
    expect(readFileSync(victim, 'utf8')).toBe('keep');
  });

  it('loads a custom harness and provider from a config module and uses their tool classifications', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentgraph-adapter-'));
    const file = join(dir, 'config.mjs');
    writeFileSync(
      file,
      `
      const harness = {
        name: 'custom', key: 'CUSTOM_KEY',
        classify: tool => ({ inspect: 'read', apply_patch: 'write' })[tool],
        command: (_spec, route) => ({ cmd: 'custom', args: [], input: '', readonly: false, env: { CUSTOM_AUTH: route.auth ?? '' } }),
        parse: () => () => []
      };
      export default { plugins: [], harnesses: [{ ...harness, name: 'other' }, harness], harness: 'custom', provider: 'custom-provider', providers: [{ name: 'custom-provider', harnesses: ['custom'], ready: () => true, auth: 'custom-native' }, { name: 'other-provider', harnesses: ['other'], ready: () => true }] };
    `
    );
    const provider = ConfigProvider.fromEnv({
      env: Object.fromEntries([
        ['AGENTGRAPH_CONFIG', file],
        ['AGENTGRAPH_PROVIDER', 'custom-provider'],
      ]),
    });
    const settings = await Effect.runPromise(
      readHarnessSettings.pipe(Effect.provideService(ConfigProvider.ConfigProvider, provider))
    );
    expect(settings.provider).toBe('custom-provider');
    const defaults = await Effect.runPromise(
      readHarnessSettings.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: Object.fromEntries([['AGENTGRAPH_CONFIG', file]]) })
        )
      )
    );
    expect(defaults.harness).toBe('custom');
    expect(defaults.provider).toBe('custom-provider');
    expect(defaults.harnesses[0]!.name).toBe('custom');
    const override = await Effect.runPromise(
      readHarnessSettings.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({
            env: Object.fromEntries([
              ['AGENTGRAPH_CONFIG', file],
              ['AGENTGRAPH_PROVIDER', 'other-provider'],
              ['AGENTGRAPH_HARNESS', 'other'],
            ]),
          })
        )
      )
    );
    expect(override).toMatchObject({
      provider: 'other-provider',
      harness: 'other',
      harnesses: [{ name: 'other' }, { name: 'custom' }],
    });
    expect(
      (await session({ ...spec, harness: 'custom', tools: ['inspect'] }, [], settings)).command.env.CUSTOM_AUTH
    ).toBe('custom-native');
    expect(await settings.providers![0]!.ready({ image: 'image', env: {} })).toBe(true);
    mkdirSync(join(dir, 'agents'));
    mkdirSync(join(dir, 'workflows'));
    writeFileSync(join(dir, 'workflows', 'issue.md'), '---\non: issues\nsteps:\n  work: { agent: a }\n---\n');
    writeFileSync(
      join(dir, 'agents', 'a.md'),
      '---\nharness: custom\nreads: traces\ntools: [inspect, apply_patch]\n---\n'
    );
    await expect(Effect.runPromise(loadShippedGraph(dir, settings.harnesses))).resolves.toMatchObject({
      agents: { a: { harness: 'custom', reads: 'traces' } },
    });
    expect((await session({ ...spec, harness: 'custom', tools: ['inspect'] }, [], settings)).command.readonly).toBe(
      true
    );
    expect((await session({ ...spec, harness: 'custom', tools: ['apply_patch'] }, [], settings)).command.readonly).toBe(
      false
    );
    writeFileSync(join(dir, 'agents', 'a.md'), '---\nharness: custom\ntools: [unknown]\n---\n');
    const error = await Effect.runPromise(Effect.flip(loadShippedGraph(dir, settings.harnesses)));
    expect(error.message).toContain('tools: unknown tool unknown');
    const rejected = await session({ ...spec, harness: 'custom', tools: ['unknown'] }, [], settings);
    expect(Exit.isFailure(rejected.exit)).toBe(true);
    expect(rejected.command).toBeUndefined();
  });

  it.each(harnesses)('$name classifies its declared tools and refuses unknown tools', async harness => {
    expect(harness.classify('read')).toBe('read');
    expect(harness.classify('edit')).toBe('write');
    expect(harness.classify('unknown-tool')).toBeUndefined();
    const result = await session({ ...spec, harness: harness.name, tools: ['unknown-tool'] }, []);
    expect(Exit.isFailure(result.exit)).toBe(true);
    expect(result.command).toBeUndefined();
  });

  it.each(['claude', 'opencode', 'pi', 'codex'])(
    'keeps an explicitly read-only %s judge read-only even with writer tools',
    async harness => {
      expect(
        (await session({ ...spec, harness, tools: ['edit', 'write', 'bash'], readonly: true }, [])).command.readonly
      ).toBe(true);
    }
  );

  it.each(READ_ONLY_SESSIONS)('runs %s with %j read-only: %s', async (harness, tools, readonly) => {
    expect((await session({ ...spec, harness, tools: [...tools] }, [])).command.readonly).toBe(readonly);
  });

  it.each(['claude', 'opencode', 'pi', 'codex'])(
    'hands %s a prompt over 256 KiB on its stdin, not its argv',
    async harness => {
      const prompt = `${'fix the bug in 2 files '.repeat(16_000)}end`;
      const { command } = await session({ ...spec, harness, prompt }, []);
      const sizes = [...command.args, ...Object.entries(command.env).flat()].map(arg => Buffer.byteLength(arg));
      expect(Math.max(...sizes)).toBeLessThan(16_384);
      const [flag, script] = command.args;
      const piped = spawnSync('sh', [flag!, script!, 'sh', 'cat'], { env: { HOME: command.home! }, encoding: 'utf8' });
      expect(piped.stdout.endsWith(prompt)).toBe(true);
    }
  );

  it('prices usage at list price from the price table, cached input at its own rate', async () => {
    const prices = join(mkdtempSync(join(tmpdir(), 'agentgraph-prices-')), 'prices.json');
    writeFileSync(
      prices,
      JSON.stringify({
        'chatgpt/gpt-6.1-sol': {
          input_cost_per_token: 1.25e-6,
          cache_read_input_token_cost: 0.125e-6,
          output_cost_per_token: 10e-6,
        },
      })
    );
    const { exit } = await session(spec, sample('opencode-denied.jsonl'), { prices });
    const usage = Exit.isSuccess(exit) ? exit.value.filter(e => e.type === 'usage') : [];
    expect(usage[0]).toMatchObject({ type: 'usage', input: 3201, output: 19 });
    expect(usage[0]?.type === 'usage' && usage[0].usd).toBeCloseTo((3201 * 1.25 + 19 * 10) / 1e6);
    expect(usage[1]?.type === 'usage' && usage[1].usd).toBeCloseTo((191 * 1.25 + 3072 * 0.125 + 19 * 10) / 1e6);
    const { events: unpriced } = await events(spec, sample('opencode-denied.jsonl'));
    expect(unpriced.filter(e => e.type === 'usage').every(e => e.type === 'usage' && e.usd === undefined)).toBe(true);
    expect(unpriced.filter(e => e.type === 'usage').every(e => e.type === 'usage' && e.unpriced === 'smart')).toBe(
      true
    );
  });

  it('finds a list price by alias, upstream or bare name, and none for an unknown model', () => {
    const prices = {
      aliases: { luna: 'chatgpt/gpt-6-luna' },
      table: { 'gpt-6-luna': { input_cost_per_token: 1e-7, output_cost_per_token: 5e-7 } },
    };
    const tokens = { input: 1e6, cacheRead: 0, cacheWrite: 0, output: 1e6 };
    for (const model of ['luna', 'litellm/luna', 'chatgpt/gpt-6-luna', 'gpt-6-luna'])
      expect(getListPriceUsd(prices, [model], tokens), model).toBeCloseTo(0.6);
    expect(isModelPriced(prices, 'mystery')).toBe(false);
    expect(getListPriceUsd(prices, ['mystery', 'luna'], tokens)).toBeCloseTo(0.6);
  });

  it('prices a model the table lists only under other providers at the price most of them list', () => {
    const prices = {
      aliases: { flash: 'openrouter/acme/flash-1' },
      table: {
        'a/flash-1': { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 },
        'b/flash-1': { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 },
        'c.flash-1': { input_cost_per_token: 9e-6, output_cost_per_token: 9e-6 },
      },
    };
    expect(getListPriceUsd(prices, ['flash'], { input: 1e6, cacheRead: 0, cacheWrite: 0, output: 1e6 })).toBeCloseTo(3);
  });

  it('prices every model alias from the pinned LiteLLM table except the ones it names', () => {
    const prices = readPrices();
    expect(Object.keys(prices.aliases).filter(model => !isModelPriced(prices, model))).toEqual([
      'fast',
      'local',
      'qwen',
    ]);
  });

  it('runs the harness with its errors in its output, its limits, and only the agent key, by name', async () => {
    const limits = { memory: '8g', cpus: 4 };
    const { command, data } = await events({ ...spec, limits }, sample('opencode-run.jsonl'));
    expect(command.limits).toEqual(limits);
    expect(command.cmd).toBe('sh');
    expect(command.args[1]).toBe('exec "$@" < "$HOME/.agentgraph/input" 2>&1');
    expect(command.args[3]).toBe('opencode');
    expect(command.network).toBe('proxy');
    expect(command.minutes).toBe(5);
    expect(command.dir).toBe('/repo/work');
    expect(command.home?.startsWith(join(data, 'homes'))).toBe(true);
    expect(Object.keys(command.secrets ?? {})).toEqual(['AGENTGRAPH_LLM_API_KEY']);
    expect(Redacted.value(command.secrets!.AGENTGRAPH_LLM_API_KEY!)).toBe(key);
    expect(JSON.stringify([command.args, command.env])).not.toContain(key);
  });

  it('runs an agent without a key on its harness login, with the passed variables and its harness URL', async () => {
    const token = 'oauth-token-123456';
    const { command } = await session({ ...spec, agent: 'gardener', harness: 'claude' }, [], {
      proxy: { url: 'opencode=http://gateway/v1 claude=', keys: Redacted.make('') },
      passed: { CLAUDE_CODE_OAUTH_TOKEN: Redacted.make(token) },
    });
    expect(Object.keys(command.secrets ?? {})).toEqual(['CLAUDE_CODE_OAUTH_TOKEN']);
    expect(command.env).not.toHaveProperty('ANTHROPIC_BASE_URL');
    const keyless = await session({ ...spec, agent: 'gardener' }, [], {
      proxy: { url: 'http://gateway:4000/v1', keys: Redacted.make('') },
    });
    expect(Redacted.value(keyless.command.secrets!.AGENTGRAPH_LLM_API_KEY!)).toBe('none');
    const fallback = await session({ ...spec, agent: 'gardener' }, [`leaked ${token}`], {
      proxy: { url: 'http://gateway:4000/v1', keys: Redacted.make(`*=${key}`) },
      passed: { CLAUDE_CODE_OAUTH_TOKEN: Redacted.make(token) },
    });
    expect(Redacted.value(fallback.command.secrets!.AGENTGRAPH_LLM_API_KEY!)).toBe(key);
    expect(fallback.command.env.AGENTGRAPH_LLM_BASE_URL).toBe('http://gateway:4000/v1');
    expect(JSON.stringify(fallback.exit)).toContain('leaked [redacted]');
    const quoted = 'quoted"token\\123';
    const escaped = await session({ ...spec, agent: 'gardener' }, [`leaked ${JSON.stringify(quoted)}`], {
      passed: { CLAUDE_CODE_OAUTH_TOKEN: Redacted.make(quoted) },
    });
    expect(JSON.stringify(escaped.exit)).not.toContain('token');
    expect(JSON.stringify(escaped.exit)).toContain('leaked \\"[redacted]\\"');
    const pem = 'BEGIN KEY BLOCK\nsecret-line-material\nEND KEY BLOCK';
    const lines = await session({ ...spec, agent: 'gardener' }, ['oops secret-line-material'], {
      passed: { APP_PEM: Redacted.make(pem) },
    });
    expect(JSON.stringify(lines.exit)).not.toContain('secret-line');
    expect(JSON.stringify(lines.exit)).toContain('oops [redacted]');
  });

  it('stops before the harness starts when the config has no harness by that name', async () => {
    const { exit, command } = await session({ ...spec, harness: 'goose' }, []);
    expect(command).toBeUndefined();
    expect(JSON.stringify(exit)).toContain('no harness goose in the config');
  });

  it.each(BAD_SETTINGS)('refuses harness settings %s as a graph problem', async (text, message) => {
    const file = join(mkdtempSync(join(tmpdir(), 'agentgraph-config-')), 'config.mjs');
    writeFileSync(file, text);
    const provider = ConfigProvider.fromEnv({ env: Object.fromEntries([['AGENTGRAPH_CONFIG', file]]) });
    const error = await Effect.runPromise(
      Effect.flip(readHarnessSettings.pipe(Effect.provideService(ConfigProvider.ConfigProvider, provider)))
    );
    expect(error.problems).toEqual([{ path: file, message }]);
  });

  it('redacts credential patterns before session output reaches the trace', async () => {
    const credential = `ghp_${'q'.repeat(24)}`;
    const { events: got } = await events(spec, [
      JSON.stringify({ type: 'text', sessionID: 's', part: { type: 'text', text: `outside ${credential}` } }),
    ]);
    expect(got).toContainEqual({ type: 'text', text: 'outside [redacted]' });
    expect(JSON.stringify(got)).not.toContain(credential);
  });

  it('hands the generated bearer to the sandbox and leaves successful host calls to the engine trace', async () => {
    const endpoint = {
      url: 'http://tools-session.internal:4321/session',
      host: '127.0.0.1',
      secret: 'engine-session-bearer',
      tools: ['issues'],
    };
    const { exit, command } = await session(
      { ...spec, mcp: endpoint },
      [
        JSON.stringify({ type: 'text', sessionID: 's', part: { type: 'text', text: endpoint.secret } }),
        JSON.stringify({
          type: 'tool_use',
          sessionID: 's',
          part: {
            type: 'tool',
            tool: 'tools_issues',
            callID: 'c',
            state: { status: 'completed', input: { query: 'cache' }, output: 'found' },
          },
        }),
      ],
      { passed: { AGENTGRAPH_TOOL_SECRET: Redacted.make('should-not-win') } }
    );
    expect(Redacted.value(command.secrets!.AGENTGRAPH_TOOL_SECRET!)).toBe(endpoint.secret);
    expect(command.tools).toEqual({ url: endpoint.url, host: endpoint.host });
    expect(command.env.AGENTGRAPH_TOOL_URL).toBe(endpoint.url);
    expect(JSON.stringify([command.args, command.env, exit])).not.toContain(endpoint.secret);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(
      Exit.match(exit, { onFailure: () => [], onSuccess: events => events.filter(event => event.type === 'tool') })
    ).toEqual([]);
  });

  it('masks the key wherever the harness prints it', async () => {
    const line = JSON.stringify({ type: 'text', sessionID: 's1', part: { type: 'text', text: `env has ${key}` } });
    const { events: got } = await events(spec, [line]);
    expect(got).toContainEqual({ type: 'text', text: 'env has [redacted]' });
  });

  it('ends with the harness error and exit code when the harness dies without a result', async () => {
    const { exit } = await session(spec, ['Error: cannot find module', 'at x.js:1'], {
      exit: 1,
      provider: 'custom-provider',
    });
    expect(Exit.isSuccess(exit) && exit.value).toEqual([
      {
        type: 'end',
        final: 'Error: cannot find module\nat x.js:1',
        ended: 'error',
        exit: 1,
        provider: 'custom-provider',
      },
    ]);
  });

  it('turns a sandbox timeout into a session stop', async () => {
    const fail = new SandboxError({ reason: 'timeout', detail: 'no exit after 5 minutes' });
    const { exit } = await session(spec, sample('opencode-run.jsonl'), { fail });
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain('"reason":"timeout"');
  });

  it.each(LEAKY_PATHS)('refuses the home path %s, which leaves the run home', async path => {
    const leaky = { ...harnesses[0]!, name: 'leaky', home: () => ({ files: { [path]: 'x' } }) };
    const { exit, command } = await session({ ...spec, harness: 'leaky' }, [], { harnesses: [leaky] });
    expect(command).toBeUndefined();
    expect(JSON.stringify(exit)).toContain('is not a path inside the home');
  });

  it('resumes or forks only a session home of its own', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'agentgraph-outside-'));
    const linked = join(dirname(makeHome()), 'linked');
    symlinkSync(outside, linked);
    const runs = await Promise.all([
      session({ ...spec, resume: { id: 's', home: outside } }, []),
      session({ ...spec, resume: { id: 's', home: linked } }, []),
      session({ ...spec, resume: { id: 's', home: outside }, fork: true }, []),
    ]);
    expect(runs.every(r => !r.command && JSON.stringify(r.exit).includes('is not a session home'))).toBe(true);
    expect(readdirSync(outside)).toEqual([]);
  });

  it('resumes in the session home it was given', async () => {
    const home = makeHome();
    const { command, events: got } = await events(
      { ...spec, resume: { id: 'ses_1', home } },
      sample('opencode-run.jsonl')
    );
    expect(command.home).toBe(home);
    expect(harnessArgs(command)).toContain('--session');
    expect(got[0]).toMatchObject({ type: 'start', home });
  });

  it('resumes a session home recorded under a data dir that has since moved', async () => {
    const home = makeHome();
    const moved = { id: 'ses_1', home: join('/old/data/homes', basename(home)) };
    const { command } = await events({ ...spec, resume: moved }, sample('opencode-run.jsonl'));
    expect(command.home).toBe(home);
  });

  it.each([
    ['opencode', ['--session', 'ses_1', '--fork']],
    ['claude', ['--resume', 'ses_1', '--fork-session']],
    ['codex', ['resume', 'ses_1']],
    ['pi', ['--fork', 'ses_1']],
  ] as const)('forks a %s session in a copy of its home', async (harness, flags) => {
    const home = makeHome();
    writeFileSync(join(home, 'history'), 'kept');
    const { command } = await events({ ...spec, harness, resume: { id: 'ses_1', home }, fork: true }, []);
    const args = harnessArgs(command);
    expect(args.slice(args.indexOf(flags[0]), args.indexOf(flags[0]) + flags.length)).toEqual(flags);
    if (harness === 'pi') expect(args).not.toContain('--session');
    expect(command.home).not.toBe(home);
    expect(readFileSync(join(command.home!, 'history'), 'utf8')).toBe('kept');
  });
});

describe('thinking', () => {
  it('records what each harness reports as thinking apart from the reply', async () => {
    const lines = {
      opencode: { type: 'text', part: { type: 'reasoning', text: 'the test names add' } },
      claude: { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'the test names add' }] } },
      pi: {
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'the test names add' }] },
      },
    };
    for (const [harness, line] of Object.entries(lines)) {
      const { events: got } = await events({ ...spec, harness: harness as SessionSpec['harness'] }, [
        JSON.stringify(line),
      ]);
      expect(got).toEqual([
        { type: 'thinking', text: 'the test names add' },
        expect.objectContaining({ type: 'end', final: '' }),
      ]);
    }
  });
});

describe('opencode', () => {
  it('takes the prompt on its stdin and denies every tool outside the allowlist', async () => {
    const { command } = await events(spec, []);
    expect(harnessArgs(command)).toEqual([
      'run',
      '--format',
      'json',
      '--title',
      'agentgraph',
      '--agent',
      'agentgraph',
      '--model',
      'agentgraph/smart',
    ]);
    expect(input(command)).toBe(spec.prompt);
    expect(JSON.parse(command.env.OPENCODE_PERMISSION!)).toEqual({
      '*': 'deny',
      read: 'allow',
      bash: {
        '*': 'deny',
        'git diff*': 'allow',
        'NODE_OPTIONS= command git diff*': 'allow',
        'git log*': 'allow',
        'NODE_OPTIONS= command git log*': 'allow',
      },
    });
    const config = JSON.parse(command.env.OPENCODE_CONFIG_CONTENT!);
    expect(config.agent.agentgraph.prompt).toBe(spec.system);
    expect(config.provider.agentgraph.options.apiKey).toBe('{env:AGENTGRAPH_LLM_API_KEY}');
    expect(command.env.AGENTGRAPH_LLM_BASE_URL).toBe('http://litellm:4000/v1');
    expect(command.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1');
  });

  it('lets every harness read the directories the spec names outside the checkout', async () => {
    const read = ['/data/news/ab'];
    const { command: open } = await events({ ...spec, read }, []);
    expect(JSON.parse(open.env.OPENCODE_PERMISSION!).external_directory).toEqual({
      '*': 'deny',
      '/data/news/ab/*': 'allow',
    });
    const { command: claude } = await events({ ...spec, harness: 'claude', read }, []);
    expect(harnessArgs(claude).join(' ')).toContain('--add-dir /data/news/ab --model');
  });

  it('allows reading the news file the prompt names', async () => {
    const prompt = 'People may comment while you work: /data/news/ab/news.md holds what is new.';
    const file = /(\S+) holds what is new/.exec(prompt)![1]!;
    const { command } = await events({ ...spec, prompt, read: ['/data/news/ab'] }, []);
    const rules = JSON.parse(command.env.OPENCODE_PERMISSION!);
    const allowed = Object.entries(rules.external_directory as Record<string, string>).filter(
      ([glob, action]) => action === 'allow' && file.startsWith(glob.slice(0, -1))
    );
    expect(allowed).toHaveLength(1);
    expect(rules.read).toBe('allow');
  });

  it('reads a recorded run', async () => {
    const { events: got, command } = await events(spec, sample('opencode-run.jsonl'));
    expect(got).toEqual<SessionEvent[]>([
      {
        type: 'start',
        session: 'ses_ecfe5c55cffe3r1vZYoqdYrwvF',
        harness: 'opencode',
        provider: 'litellm',
        model: 'smart',
        home: command.home!,
      },
      { type: 'text', text: 'Listing files.' },
      expect.objectContaining({
        type: 'tool',
        id: 'call_mock1',
        name: 'read',
        ok: true,
        input: { path: 'a.txt', filePath: 'a.txt' },
        ms: 61,
      }),
      { type: 'usage', input: 1200, output: 20, unpriced: 'smart' },
      { type: 'text', text: 'done' },
      { type: 'usage', input: 1300, output: 5, unpriced: 'smart' },
      { type: 'end', final: 'done', ended: 'stop', exit: 0 },
    ]);
  });

  it('records denied calls and bash exit codes from the tool state of a recorded run', async () => {
    const { events: got } = await events(
      { ...spec, tools: ['read', 'bash(git status*)'] },
      sample('opencode-denied.jsonl')
    );
    const tools = got.filter(e => e.type === 'tool');
    expect(tools.map(t => [t.name, t.ok, t.exit, t.denied])).toEqual([
      ['bash', true, 128, undefined],
      ['bash', false, undefined, true],
      ['read', false, undefined, true],
    ]);
    expect(got.at(-1)).toMatchObject({ type: 'end', ended: 'stop', exit: 0 });
  });

  it('reads a step that ran out of output tokens as the cap', async () => {
    const line = JSON.stringify({
      type: 'step_finish',
      sessionID: 's1',
      part: { type: 'step-finish', reason: 'length' },
    });
    const { events: got } = await events(spec, [line]);
    expect(got.at(-1)).toEqual({ type: 'end', final: '', ended: 'cap', exit: 0 });
  });

  it('reads a provider error as an ended error with its message', async () => {
    const { events: got } = await events(spec, sample('opencode-error.jsonl'), 1);
    expect(got).toEqual([
      expect.objectContaining({ type: 'start', session: 'ses_ecfe7136cffeEuaHWIMDVZSpLB' }),
      {
        type: 'end',
        final: 'Cannot connect to API: Unable to connect. Is the computer able to access the url?',
        ended: 'error',
        exit: 1,
        provider: 'litellm',
      },
    ]);
  });
});

describe('claude', () => {
  const claude = { ...spec, harness: 'claude' as const };

  it('talks to the proxy with the agent key and keeps its config in the run home', async () => {
    const { command } = await events({ ...claude, resume: { id: 'e477', home: makeHome() } }, []);
    const args = harnessArgs(command);
    expect(args).toEqual(
      expect.arrayContaining(['--permission-mode', 'dontAsk', '--resume', 'e477', '--model', 'smart'])
    );
    expect(args[args.indexOf('--tools') + 1]).toBe('Read,Bash');
    expect(JSON.parse(args[args.indexOf('--settings') + 1]!)).toEqual({ attribution: { commit: '', pr: '' } });
    expect(args[args.indexOf('--allowedTools') + 1]).toBe(
      'Read,Bash(git diff*),Bash(NODE_OPTIONS= command git diff*),Bash(git log*),Bash(NODE_OPTIONS= command git log*)'
    );
    expect(args).not.toContain('--no-session-persistence');
    expect(command.env.ANTHROPIC_BASE_URL).toBe('http://litellm:4000');
    expect(command.env).not.toHaveProperty('HOME');
    expect(command.env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
    expect(Object.keys(command.secrets ?? {})).toEqual(['ANTHROPIC_AUTH_TOKEN']);
  });

  it('reads a recorded run, starting with the model its alias names', async () => {
    const proxy = { url: 'claude=', keys: Redacted.make(''), models: 'smart=haiku' };
    const { exit } = await session(claude, sample('claude-run.jsonl'), { proxy });
    const got = Exit.isSuccess(exit) ? exit.value : [];
    const final = '`add.js` is buggy: `add` returns `a - b` instead of `a + b`.';
    const usage = { type: 'usage', model: 'claude-haiku-5-5', unpriced: 'claude-haiku-5-5' };
    expect(got).toEqual([
      expect.objectContaining({
        type: 'start',
        session: 'e47727a3-ac6e-4f15-8327-b47a312c26d1',
        harness: 'claude',
        provider: 'litellm',
        model: 'haiku',
      }),
      { ...usage, input: 2 + 3118 + 2165, output: 16, cacheRead: 3118, cacheWrite: 2165 },
      expect.objectContaining({
        type: 'tool',
        id: 'toolu_01',
        name: 'Read',
        ok: true,
        input: { file_path: '/tmp/x/add.js' },
      }),
      { type: 'text', text: final },
      { ...usage, input: 2 + 5283 + 175, output: 7, cacheRead: 5283, cacheWrite: 175 },
      { ...usage, input: 0, output: 177 - 16 - 7 },
      { type: 'end', final, ended: 'stop', exit: 0 },
    ]);
    const spent = got.flatMap(e => (e.type === 'usage' ? [e] : []));
    expect(
      (['input', 'output', 'cacheRead', 'cacheWrite'] as const).map(k => spent.reduce((n, e) => n + (e[k] ?? 0), 0))
    ).toEqual([4 + 8401 + 2340, 177, 8401, 2340]);
  });

  it('counts a message split over several lines once and skips an empty remainder', async () => {
    const lines = [
      ['msg_1', 'claude-haiku-5-5', 4],
      ['msg_1', 'claude-haiku-5-5', 4],
      ['msg_2', 'claude-opus-5-5', 5],
    ].map(([id, model, output]) =>
      JSON.stringify({
        type: 'assistant',
        message: {
          id,
          model,
          content: [{ type: 'text', text: 'a' }],
          usage: { input_tokens: 2, output_tokens: output, cache_read_input_tokens: 30 },
        },
      })
    );
    const result = JSON.stringify({
      type: 'result',
      subtype: 'success',
      modelUsage: {
        'claude-haiku-5-5': { inputTokens: 2, outputTokens: 9, cacheReadInputTokens: 30 },
        'claude-opus-5-5': { inputTokens: 2, outputTokens: 5, cacheReadInputTokens: 30 },
      },
    });
    const { events: got } = await events(claude, [...lines, result]);
    expect(got.filter(e => e.type === 'usage')).toEqual([
      expect.objectContaining({ input: 32, output: 4, cacheRead: 30, model: 'claude-haiku-5-5' }),
      expect.objectContaining({ input: 32, output: 5, cacheRead: 30, model: 'claude-opus-5-5' }),
      expect.objectContaining({ input: 0, output: 5, model: 'claude-haiku-5-5' }),
    ]);
  });

  it('adds only the rest of the total when the result names other models than the messages', async () => {
    const line = JSON.stringify({
      type: 'assistant',
      message: {
        id: 'msg_1',
        model: 'claude-haiku-5-5-20990101',
        content: [{ type: 'text', text: 'a' }],
        usage: { input_tokens: 2, output_tokens: 4, cache_read_input_tokens: 30 },
      },
    });
    const result = JSON.stringify({
      type: 'result',
      subtype: 'success',
      modelUsage: { 'claude-haiku-5-5': { inputTokens: 2, outputTokens: 9, cacheReadInputTokens: 30 } },
    });
    const { events: got } = await events(claude, [line, result]);
    expect(got.filter(e => e.type === 'usage')).toEqual([
      expect.objectContaining({ input: 32, output: 4, cacheRead: 30, model: 'claude-haiku-5-5-20990101' }),
      expect.objectContaining({ input: 0, output: 5, model: 'claude-haiku-5-5' }),
    ]);
  });

  it('reports permission denials and the turn cap from the result line', async () => {
    const result = JSON.stringify({
      type: 'result',
      subtype: 'error_max_turns',
      is_error: true,
      permission_denials: [{ tool_name: 'Bash', tool_use_id: 'toolu_02', tool_input: { command: 'rm -rf /' } }],
      modelUsage: {},
    });
    const { events: got } = await events(claude, [result], 1);
    expect(got).toEqual([
      { type: 'tool', id: 'toolu_02', name: 'Bash', input: { command: 'rm -rf /' }, ok: false, denied: true },
      { type: 'end', final: '', ended: 'cap', exit: 1 },
    ]);
  });
});

describe('pi', () => {
  const pi = { ...spec, harness: 'pi' as const };

  it('sets up the proxy in the run home and grants the plain tools', async () => {
    const { command } = await events({ ...pi, tools: ['read'] }, []);
    const args = harnessArgs(command);
    expect(args).toEqual(
      expect.arrayContaining(['--tools', 'read', '--model', 'agentgraph/smart', '--no-context-files'])
    );
    expect(args).not.toContain('--no-session');
    const models = JSON.parse(readFileSync(join(command.home!, '.pi/agent/models.json'), 'utf8'));
    expect(models.providers.agentgraph).toMatchObject({
      baseUrl: 'http://litellm:4000/v1',
      apiKey: '$AGENTGRAPH_LLM_API_KEY',
    });
    expect(readFileSync(join(command.home!, '.pi/agent/models.json'), 'utf8')).not.toContain(key);
    expect(existsSync(join(command.home!, '.pi/agent/settings.json'))).toBe(true);
  });

  it('links the opencode plugin install into the home, replacing a copy a resumed home holds', async () => {
    const { command } = await events(spec, []);
    const config = join(command.home!, '.config/opencode');
    expect(readlinkSync(join(config, 'node_modules'))).toBe('/opt/opencode/node_modules');
    expect(readlinkSync(join(config, 'package-lock.json'))).toBe('/opt/opencode/package-lock.json');
    rmSync(join(config, 'node_modules'));
    mkdirSync(join(config, 'node_modules'));
    writeFileSync(join(config, 'node_modules', 'copy'), 'x');
    await session({ ...spec, resume: { id: 's', home: command.home! } }, []);
    expect(readlinkSync(join(config, 'node_modules'))).toBe('/opt/opencode/node_modules');
  });

  it('never writes through a link the agent left in a resumed home', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'agentgraph-outside-'));
    writeFileSync(join(outside, 'victim'), 'keep');
    const linked = makeHome();
    mkdirSync(join(linked, '.pi', 'agent'), { recursive: true });
    symlinkSync(join(outside, 'victim'), join(linked, '.pi', 'agent', 'models.json'));
    const dir = makeHome();
    symlinkSync(outside, join(dir, '.pi'));
    for (const home of [linked, dir]) {
      const { exit } = await session({ ...pi, resume: { id: 's', home } }, []);
      expect(JSON.stringify(exit)).toContain('run home');
    }
    expect(readFileSync(join(outside, 'victim'), 'utf8')).toBe('keep');
    expect(existsSync(join(outside, 'agent'))).toBe(false);
  });

  it('prices usage under the model it reports before the alias', async () => {
    const prices = join(mkdtempSync(join(tmpdir(), 'agentgraph-prices-')), 'prices.json');
    writeFileSync(prices, JSON.stringify({ coder: { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 } }));
    const { exit } = await session(pi, sample('pi-run.jsonl'), { prices });
    const usage = Exit.isSuccess(exit) ? exit.value.filter(e => e.type === 'usage') : [];
    expect(usage.map(u => u.type === 'usage' && [u.model, u.usd])).toEqual([
      ['coder', expect.closeTo((1200 + 20 * 2) / 1e6)],
      ['coder', expect.closeTo((1300 + 5 * 2) / 1e6)],
    ]);
  });

  it('reads a recorded run', async () => {
    const { events: got } = await events(pi, sample('pi-run.jsonl'));
    expect(got).toEqual([
      expect.objectContaining({ type: 'start', session: '01a1301a-3f7c-754a-a9a2-2b8e888e778a', model: 'smart' }),
      { type: 'text', text: 'Listing files.' },
      { type: 'usage', input: 1200, output: 20, model: 'coder', unpriced: 'coder' },
      {
        type: 'tool',
        id: 'call_mock1',
        name: 'read',
        input: { path: 'a.txt', filePath: 'a.txt' },
        ok: true,
        output: 'hi\n',
      },
      { type: 'text', text: 'done' },
      { type: 'usage', input: 1300, output: 5, model: 'coder', unpriced: 'coder' },
      { type: 'end', final: 'done', ended: 'stop', exit: 0 },
    ]);
  });

  it('records cache reads and writes', async () => {
    const usage = { input: 10, output: 2, cacheRead: 300, cacheWrite: 40 };
    const line = JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [], usage } });
    const { events: got } = await events(pi, [line]);
    expect(got[0]).toEqual({ type: 'usage', input: 350, output: 2, cacheRead: 300, cacheWrite: 40, unpriced: 'smart' });
  });
});

const codexArgs = harnessArgs;
const resumable = () => ({ id: 't1', home: makeHome() });
const codexTurn = (input: number, cached: number, output: number) => [
  JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
  JSON.stringify({
    type: 'turn.completed',
    usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output },
  }),
];
const findUsage = (got: SessionEvent[]) => got.find(e => e.type === 'usage');

describe('codex', () => {
  const codex = { ...spec, harness: 'codex' as const };
  const proxy = { url: 'http://gateway:4000/v1', keys: Redacted.make(''), models: '*=gpt-x,smart=gpt-y' };

  it('runs with the model the alias names', async () => {
    const { exit, command } = await session(codex, [], { proxy });
    expect(Exit.isSuccess(exit)).toBe(true);
    const args = codexArgs(command);
    expect(args.slice(0, 3)).toEqual(['exec', '--dangerously-bypass-approvals-and-sandbox', '--json']);
    expect(args[args.indexOf('--model') + 1]).toBe('gpt-y');
    expect(args.at(-1)).toBe('-');
    expect(input(command)).toBe(`${spec.system}\n\n${spec.prompt}`);
    const { model: _, ...bare } = codex;
    const { command: unnamed } = await session({ ...bare, resume: resumable() }, [], { proxy });
    expect(codexArgs(unnamed).slice(0, 4)).toEqual([
      'exec',
      '--dangerously-bypass-approvals-and-sandbox',
      'resume',
      't1',
    ]);
    expect(codexArgs(unnamed)[codexArgs(unnamed).indexOf('--model') + 1]).toBe('gpt-x');
  });

  it('leaves a read-only agent to a read-only sandbox mount, not its own sandbox, and resumes a fork without the system prompt', async () => {
    const { command: reader } = await session(codex, [], { proxy });
    expect(codexArgs(reader)).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(codexArgs(reader)).not.toContain('--sandbox');
    expect(reader.readonly).toBe(true);
    const { command: writer } = await session({ ...codex, tools: ['read', 'edit', 'write', 'bash'] }, [], { proxy });
    expect(codexArgs(writer)).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(writer.readonly).toBe(false);
    const { command: forked } = await session({ ...codex, resume: resumable(), fork: true }, [], { proxy });
    expect(codexArgs(forked)).toContain('resume');
    expect(input(forked)).toBe(spec.prompt);
  });

  it('rejects tool limits it cannot enforce', () => {
    const check = (tools: string[]) => makeCodexHarness().check?.({ ...codex, tools } as never);
    expect(check(['read', 'bash(git diff*)'])).toEqual([]);
    expect(check(['read', 'edit', 'write', 'bash'])).toEqual([]);
    expect(check(['edit'])).toEqual(['can only grant edit, write and bash together']);
    expect(check(['edit(src/*)'])).toEqual(['cannot limit a tool to a pattern such as edit(src/*)']);
  });

  it('talks to the gateway through its own model provider with the agent key and no login of its own', async () => {
    const { command } = await events(codex, []);
    const args = codexArgs(command);
    expect(args).toContain('model_providers.agentgraph.base_url="http://litellm:4000/v1"');
    expect(args).toContain('model_providers.agentgraph.wire_api="responses"');
    expect(command.env.CODEX_HOME).toBeUndefined();
    expect(Object.keys(command.secrets ?? {})).toEqual(['AGENTGRAPH_LLM_API_KEY']);
  });

  it('logs in from the passed ChatGPT login in /tmp without a gateway, and hides its token in output', async () => {
    const token = 'fake-access-token-123';
    const auth = JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: token, refresh_token: '' } });
    const { exit, command } = await session(codex, [`leaked ${token}`], {
      proxy: { url: 'codex=', keys: Redacted.make('') },
      providers: [{ name: 'litellm', harnesses: ['codex'], ready: () => true, auth: 'chatgpt' }],
      passed: { AGENTGRAPH_CHATGPT_AUTH: Redacted.make(auth) },
    });
    const [flag, script, ...args] = codexArgs(command);
    expect([flag, ...args.slice(0, 3)]).toEqual(['-c', 'sh', 'codex', 'exec']);
    expect(script).toContain('"$AGENTGRAPH_CHATGPT_AUTH" > /tmp/codex-auth.json');
    expect(args.join(' ')).not.toContain('model_provider');
    expect(Object.keys(command.secrets ?? {})).toEqual(['AGENTGRAPH_CHATGPT_AUTH']);
    expect(readlinkSync(join(command.home!, '.codex', 'auth.json'))).toBe('/tmp/codex-auth.json');
    expect(JSON.stringify(exit)).toContain('leaked [redacted]');
    expect(JSON.stringify(exit)).not.toContain(token);
  });

  it('lets opencode and pi use the passed ChatGPT login without a gateway', async () => {
    const proxy = { url: '*=', keys: Redacted.make(''), models: 'smart=gpt-6.1-sol' };
    const providers = [{ name: 'litellm', harnesses: ['opencode', 'pi'], ready: () => true, auth: 'chatgpt' }];
    const { command: open } = await session(spec, [], { proxy, providers });
    expect(harnessArgs(open)).toContain('openai/gpt-6.1-sol');
    const config = JSON.parse(open.env.OPENCODE_CONFIG_CONTENT!);
    expect(config.enabled_providers).toEqual(['openai']);
    expect(Object.keys(config.provider)).toEqual(['openai']);
    expect(open.secrets ?? {}).toEqual({});
    const { command: pi } = await session({ ...spec, harness: 'pi' }, [], { proxy, providers });
    const models = JSON.parse(readFileSync(join(pi.home!, '.pi/agent/models.json'), 'utf8'));
    expect(models.providers.agentgraph).toMatchObject({
      baseUrl: 'https://chatgpt.com/backend-api',
      api: 'openai-codex-responses',
      apiKey: expect.stringContaining('AGENTGRAPH_CHATGPT_AUTH'),
    });
  });

  it('reads a run', async () => {
    const lines = [
      { type: 'thread.started', thread_id: 't1' },
      { type: 'item.completed', item: { id: 'r', type: 'reasoning', text: 'look first' } },
      {
        type: 'item.completed',
        item: {
          id: 'c',
          type: 'command_execution',
          command: 'ls',
          aggregated_output: 'a.ts',
          exit_code: 0,
          status: 'completed',
        },
      },
      { type: 'item.completed', item: { id: 'f', type: 'file_change', changes: [{ path: 'a.ts' }], status: 'failed' } },
      { type: 'item.completed', item: { id: 'm', type: 'agent_message', text: 'done' } },
      { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 5 } },
    ].map(line => JSON.stringify(line));
    const { events: got } = await events(codex, lines);
    expect(got.map(e => e.type)).toEqual(['start', 'thinking', 'tool', 'tool', 'text', 'usage', 'end']);
    expect(got[2]).toMatchObject({ name: 'bash', input: { command: 'ls' }, ok: true, output: 'a.ts' });
    expect(got[3]).toMatchObject({ name: 'edit', ok: false });
    expect(got[5]).toMatchObject({ input: 100, output: 5, cacheRead: 60 });
    expect(got.at(-1)).toEqual({ type: 'end', final: 'done', ended: 'stop', exit: 0 });
  });

  it('counts only what each resume adds to the session total it reports', async () => {
    const first = await events(codex, codexTurn(1000, 600, 50));
    const home = first.command.home!;
    expect(findUsage(first.events)).toMatchObject({ input: 1000, cacheRead: 600, output: 50 });
    const resumed = await events({ ...codex, resume: { id: 't1', home } }, codexTurn(3000, 2400, 80));
    expect(findUsage(resumed.events)).toMatchObject({ input: 2000, cacheRead: 1800, output: 30 });
    const forked = await events({ ...codex, resume: { id: 't1', home }, fork: true }, codexTurn(3500, 2400, 90));
    expect(findUsage(forked.events)).toMatchObject({ input: 500, cacheRead: 0, output: 10 });
    const again = await events({ ...codex, resume: { id: 't1', home } }, codexTurn(3100, 2400, 85));
    expect(findUsage(again.events)).toMatchObject({ input: 100, cacheRead: 0, output: 5 });
  });

  it("ends with the failed turn's error", async () => {
    const lines = [
      JSON.stringify({ type: 'error', message: 'stream lost' }),
      JSON.stringify({ type: 'turn.failed', error: { message: 'usage limit reached' } }),
    ];
    const { events: got } = await events(codex, lines, 1);
    expect(got.at(-1)).toEqual({
      type: 'end',
      final: 'usage limit reached',
      ended: 'error',
      exit: 1,
      provider: 'litellm',
    });
  });
});
