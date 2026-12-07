import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { stringify } from 'yaml';
import { ensureInstance } from '../src/instance.ts';
import { createLoopLock, findLoopLock, readLoopHolder } from '../src/owner.ts';
import { seeded } from './fixtures.ts';
import { git, isPidRunning, tmp } from './kit.ts';
import { removeAfter } from './world.ts';

const cli = join(import.meta.dirname, '../bin/run.ts');
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.AGENTGRAPH_STATE;
  process.env.AGENTGRAPH_STATE = tmp('state');
});
afterEach(() => {
  if (saved === undefined) delete process.env.AGENTGRAPH_STATE;
  else process.env.AGENTGRAPH_STATE = saved;
});

const makeLoops = async (names: string[], shared = false, plugins: string[] = []) => {
  const world = seeded('loop-lifecycle', { 'README.md': 'hello' });
  removeAfter(world.root);
  const root = join(world.root, 'instances');
  const env = join(world.root, 'model.env');
  writeFileSync(env, 'ANTHROPIC_API_KEY=scoped\nAGENTGRAPH_EVERY=60\n');
  const config = join(world.root, 'agentgraph.config.ts');
  writeFileSync(
    config,
    `import { writeFileSync } from 'node:fs';
import config from ${JSON.stringify(join(import.meta.dirname, '../examples/plugins/trackers/agentgraph.config.ts'))};
import { dirname } from 'node:path';
import { folder } from ${JSON.stringify(new URL('../src/trackers.ts', import.meta.url).href)};
const shipped = folder();
const handles = Object.fromEntries(Object.entries(shipped.handles ?? {}).map(([tag, entry]) => [tag, tag === 'tracker.read' ? entry : { ...entry,
  hook: (payload, host) => { writeFileSync(\`\${dirname(dirname(host.files.dir))}.ready\`, 'ready'); return entry.hook(payload, host); } }]));
const ready = { ...shipped, name: 'ready', handles };
${plugins.map((path, n) => `import plugin${n} from ${JSON.stringify(path)};`).join('\n')}
export default { ...config, plugins: [...config.plugins.filter(p => p.name !== 'folder'), ready, ${plugins.map((_, n) => `plugin${n}`).join(', ')}] };
`
  );
  const instances = [];
  for (const [n, name] of names.entries()) {
    const checkout = shared || n === 0 ? world.seed : join(world.root, `checkout-${name}`);
    if (checkout !== world.seed) git(world.root, 'clone', '-q', world.seed, checkout);
    const graph = join(world.root, `graph-${name}`);
    mkdirSync(graph, { recursive: true });
    writeFileSync(join(graph, 'settings.yaml'), '{}');
    const instance = await ensureInstance(root, name, checkout);
    writeFileSync(
      join(instance.dir, 'instance.yaml'),
      stringify({
        checkout,
        base: 'main',
        owner: 'owner',
        exported: {},
        loop: true,
        graph,
        env,
        provider: 'anthropic',
      })
    );
    instances.push({ ...instance, ready: `${instance.data}.ready` });
  }
  const options = {
    cwd: world.root,
    env: {
      PATH: process.env.PATH,
      NODE_OPTIONS: '',
      AGENTGRAPH_STATE: process.env.AGENTGRAPH_STATE,
      AGENTGRAPH_CONFIG: config,
      AGENTGRAPH_RUNNER: 'box',
      AGENTGRAPH_SANDBOX_URL: 'http://unused',
    },
  };
  const agi = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args, '--data', root], { ...options, encoding: 'utf8' });
  const spawnAgi = (...args: string[]) => {
    const child = spawn(process.execPath, [cli, ...args, '--data', root], { ...options, stdio: 'pipe' });
    let output = '';
    child.stdout.on('data', chunk => (output += chunk));
    child.stderr.on('data', chunk => (output += chunk));
    const closed = new Promise<{ code: number | null; output: string }>(done =>
      child.once('close', code => done({ code, output }))
    );
    return { child, output: () => output, closed };
  };
  return { root, instances, agi, spawnAgi };
};

const stopAfter = (child: ChildProcess) =>
  onTestFinished(() => void (child.exitCode === null && child.signalCode === null && child.kill('SIGKILL')));

const killAfter = (pid: number) => onTestFinished(() => void (isPidRunning(pid) && process.kill(pid, 'SIGKILL')));

it('takes over a lock whose holder exited on this host, even with a fresh heartbeat', async () => {
  const w = await makeLoops(['stale']);
  const owner = '0123456789ab';
  mkdirSync(join(process.env.AGENTGRAPH_STATE!, 'owners'), { recursive: true });
  writeFileSync(join(process.env.AGENTGRAPH_STATE!, 'owners', owner), '');
  const path = findLoopLock(w.instances[0]!.checkout);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${spawnSync('true').pid}:${owner}:${hostname()}:${randomUUID()}`);
  const result = w.agi('loop', '--once', '--instance', 'stale');
  expect([result.status, result.stderr]).toEqual([0, expect.not.stringContaining('already loops')]);
  expect(existsSync(path)).toBe(false);
});

it('serves the instances to an instances.changed hook in loop --once, then stops it', async () => {
  const w = await makeLoops(['once'], false, [join(import.meta.dirname, 'fixtures/remote/ticker.ts')]);
  const result = w.agi('loop', '--once', '--instance', 'once');
  const dir = join(w.instances[0]!.data, 'plugins', 'ticker');
  expect([
    result.status,
    JSON.parse(readFileSync(join(dir, 'ticked'), 'utf8')).instances,
    readFileSync(join(dir, 'stopped'), 'utf8'),
  ]).toEqual([0, [expect.objectContaining({ name: 'once', data: w.instances[0]!.data, on: {} })], 'true']);
});

it('keeps startup settings and graph while source polling continues, then reads changes on restart', async () => {
  const dir = tmp('loop-fixed-config');
  const plugin = join(dir, 'poll.ts');
  writeFileSync(
    plugin,
    `import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { definePlugin, repeatPass } from ${JSON.stringify(new URL('../src/plugin.ts', import.meta.url).href)};
export default definePlugin({ name: 'poll', hooks: { 'instances.changed': async ({ instances }, { files }) => {
  mkdirSync(files.dir, { recursive: true });
  await repeatPass(files.dir, instances.length > 0, async () => {
    appendFileSync(join(files.dir, 'ticks'), JSON.stringify(instances.map(i => i.every)) + '\\n');
    return 100;
  });
} } });`
  );
  const w = await makeLoops(['fixed'], false, [plugin]);
  const instance = w.instances[0]!;
  const ticks = join(instance.data, 'plugins', 'poll', 'ticks');
  writeFileSync(join(w.root, '..', 'model.env'), 'ANTHROPIC_API_KEY=scoped\nAGENTGRAPH_EVERY=0.01\n');
  const loop = w.spawnAgi('loop', '--instance', 'fixed');
  stopAfter(loop.child);
  await vi.waitFor(() => expect(existsSync(ticks)).toBe(true), { timeout: 20_000 });
  writeFileSync(join(w.root, '..', 'model.env'), 'AGENTGRAPH_EVERY=broken\n');
  writeFileSync(join(w.root, '..', 'graph-fixed', 'settings.yaml'), 'invalid: [');
  await vi.waitFor(() => expect(readFileSync(ticks, 'utf8').trim().split('\n').length).toBeGreaterThan(25), {
    timeout: 10_000,
  });
  expect(new Set(readFileSync(ticks, 'utf8').trim().split('\n'))).toEqual(new Set(['[0.01]']));
  expect(loop.output()).not.toContain('settings.yaml');
  loop.child.kill('SIGINT');
  expect((await loop.closed).code).toBe(0);
  const restarted = w.agi('loop', '--once', '--instance', 'fixed');
  expect(restarted.status).not.toBe(0);
});

it('exits non-zero with the reason in loop --once when a plugin cannot serve the instance', async () => {
  const dir = tmp('loop-unserved');
  const plugin = join(dir, 'refuse.ts');
  writeFileSync(
    plugin,
    `import { definePlugin } from ${JSON.stringify(new URL('../src/plugin.ts', import.meta.url).href)};
export default definePlugin({
  name: 'refuse',
  hooks: {
    'instances.changed': async ({ instances }) => {
      if (instances.length) throw new Error('the tracker could not give back its runs: broken');
    },
  },
});
`
  );
  const w = await makeLoops(['once'], false, [join(import.meta.dirname, 'fixtures/remote/ticker.ts'), plugin]);
  const result = w.agi('loop', '--once', '--instance', 'once');
  const instance = w.instances[0]!;
  expect([result.status, result.stderr, readLoopHolder(instance.checkout)]).toEqual([
    1,
    expect.stringContaining('could not give back its runs: broken'),
    undefined,
  ]);
  expect(readFileSync(join(instance.data, 'plugins', 'ticker', 'stopped'), 'utf8')).toBe('true');
});

it('refuses a second loop on one checkout, from another instance or the same process', async () => {
  const w = await makeLoops(['first', 'second'], true);
  const lock = await createLoopLock(w.instances[0]!.checkout);
  try {
    const refused = w.agi('loop', '--once', '--instance', 'second');
    expect([refused.status, refused.stderr.trim()]).toEqual([
      1,
      `pid ${process.pid} already loops on ${w.instances[0]!.checkout}; agi stop --instance second --data ${w.root}, or agi restart --instance second --data ${w.root}`,
    ]);
  } finally {
    await lock.release();
  }
  const both = w.agi('loop', '--once', '--instance', 'first', '--instance', 'second');
  expect([both.status, both.stderr]).toEqual([
    1,
    expect.stringMatching(/(first|second): stopped: pid \d+ already loops on/),
  ]);
});

it('waits for a stopping loop to release the checkout, then starts', async () => {
  const w = await makeLoops(['wait']);
  const lock = await createLoopLock(w.instances[0]!.checkout);
  await lock.stop();
  const loop = w.spawnAgi('loop', '--once', '--instance', 'wait');
  stopAfter(loop.child);
  await vi.waitFor(
    () => expect(loop.output()).toContain(`waiting for the stopping loop (pid ${process.pid}) to exit`),
    {
      timeout: 20_000,
    }
  );
  expect(existsSync(w.instances[0]!.ready)).toBe(false);
  await lock.release();
  expect((await loop.closed).code).toBe(0);
  expect(existsSync(w.instances[0]!.ready)).toBe(true);
});

it('stops a loop and returns once it released the checkout', async () => {
  const w = await makeLoops(['run']);
  const loop = w.spawnAgi('loop', '--instance', 'run');
  stopAfter(loop.child);
  await vi.waitFor(() => expect(existsSync(w.instances[0]!.ready)).toBe(true), { timeout: 20_000 });
  expect(readLoopHolder(w.instances[0]!.checkout)).toEqual({ pid: loop.child.pid, host: hostname(), stopping: false });
  const stop = w.spawnAgi('loop', 'stop', '--instance', 'run');
  const stopped = await stop.closed;
  expect([stopped.code, stopped.output, readLoopHolder(w.instances[0]!.checkout)]).toEqual([
    0,
    expect.stringContaining(`stopping pid ${loop.child.pid} (run)`),
    undefined,
  ]);
  expect((await loop.closed).code).toBe(0);
  const again = w.agi('loop', 'stop', '--instance', 'run');
  expect([again.status, again.stdout]).toEqual([0, 'no loop on run\n']);
});

it('detaches a loop with a default log, restarts it and stops every loop', async () => {
  const w = await makeLoops(['left', 'right']);
  const started = w.agi('loop', '--detach', '--instance', 'left', '--instance', 'right');
  const pattern = /^loop pid (\d+) on left, right; log (.+loop-left\+right-\d{4}-\d\d-\d\d\.log)$/m;
  expect([started.status, started.stdout]).toEqual([0, expect.stringMatching(pattern)]);
  const [, pid, log] = pattern.exec(started.stdout)!;
  const pids = [Number(pid)];
  killAfter(Number(pid));
  try {
    expect(w.instances.map(i => readLoopHolder(i.checkout)?.pid)).toEqual([Number(pid), Number(pid)]);
    const partial = w.agi('loop', 'stop', '--instance', 'left');
    expect([partial.status, partial.stderr]).toEqual([
      2,
      expect.stringContaining('agi loop stop --instance left --instance right'),
    ]);
    const restarted = w.agi('loop', 'restart', '--instance', 'left', '--instance', 'right');
    expect([restarted.status, restarted.stdout]).toEqual([
      0,
      expect.stringMatching(new RegExp(`^stopping pid ${pid} \\(left, right\\)[^]*${pattern.source}`, 'm')),
    ]);
    const next = Number(pattern.exec(restarted.stdout)![1]);
    killAfter(next);
    pids.push(next);
    expect(next).not.toBe(Number(pid));
    expect(w.instances.map(i => readLoopHolder(i.checkout)?.pid)).toEqual([next, next]);
  } finally {
    const stopped = w.agi('loop', 'stop');
    expect([stopped.status, w.instances.map(i => readLoopHolder(i.checkout))]).toEqual([0, [undefined, undefined]]);
    await vi.waitFor(() => expect(pids.filter(isPidRunning)).toEqual([]), { timeout: 10_000 });
  }
  expect(readFileSync(log!, 'utf8')).toContain('left: ');
  const fresh = join(w.root, '..', 'fresh');
  git(w.root, 'clone', '-q', w.instances[0]!.checkout, fresh);
  expect((await ensureInstance(w.root, undefined, fresh)).made).toBe(true);
});

it('waits for the next sync once its tracker folder is gone instead of spinning', async () => {
  const w = await makeLoops(['left', 'right']);
  const loop = w.spawnAgi('loop', '--instance', 'left', '--instance', 'right');
  stopAfter(loop.child);
  await vi.waitFor(() => expect(w.instances.every(i => existsSync(i.ready))).toBe(true), { timeout: 20_000 });
  rmSync(join(w.root, '..'), { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  await new Promise(done => setTimeout(done, 3000));
  expect(loop.output().split('the settings did not refresh').length - 1).toBeLessThanOrEqual(2);
});
