import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Effect, Exit, Fiber, type Layer, Redacted, type Scope, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { makeBoxRunner, makeRemoteRunner } from '../src/plugins/runners/remote.ts';
import { makeBlockReplay } from '../src/plugins/runners/replay.ts';
import { Sandbox } from '../src/sandbox.ts';
import { makeTestGraph } from './fixtures.ts';
import type { Graph } from '../src/folder.ts';
import { startBoxServer } from './doubles/box.ts';
import { git, serveSandbox, tmp } from './kit.ts';
import { makeInfraError, type SandboxCommand } from '../src/exec.ts';

const origin = () => {
  const dir = tmp('origin');
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'old.txt'), 'old\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'old');
  rmSync(join(dir, 'old.txt'));
  writeFileSync(join(dir, 'a.txt'), 'main\n');
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'main');
  return dir;
};

const remote = (url: string) => {
  const data = tmp('data');
  return serveSandbox({ data, origin: origin() }, makeRemoteRunner({ url, data }));
};

const use = <A, E>(layer: Layer.Layer<Sandbox>, f: (s: Sandbox['Service']) => Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromiseExit(Sandbox.pipe(Effect.flatMap(f), Effect.scoped, Effect.provide(layer)));

const sh = (dir: string, script: string, more: Partial<SandboxCommand> = {}): SandboxCommand => ({
  cmd: 'sh',
  args: ['-c', script],
  dir,
  env: {},
  network: 'none',
  minutes: 1,
  ...more,
});

describe('remote sandbox', () => {
  const boxes = tmp('boxes');
  let server: Awaited<ReturnType<typeof startBoxServer>>;
  beforeAll(async () => {
    server = await startBoxServer(boxes);
  });
  afterAll(() => server.close());
  const layer = () => remote(server.url);

  it('keeps a written file for the next command and on the host, and deletes travel both ways', async () => {
    const exit = await use(layer(), s =>
      Effect.gen(function* () {
        const work = yield* s.checkout({ from: 'main' });
        const first = yield* s.exec(
          sh(work.dir, 'echo box > b.txt; rm a.txt; mkdir -p node_modules; echo x > node_modules/m')
        );
        const seen = [existsSync(join(work.dir, 'b.txt')), existsSync(join(work.dir, 'a.txt'))];
        writeFileSync(join(work.dir, 'c.txt'), 'host\n');
        rmSync(join(work.dir, 'b.txt'));
        const second = yield* s.exec(sh(work.dir, 'ls; cat node_modules/m; git status --short'));
        return { first, seen, second, ignored: existsSync(join(work.dir, 'node_modules')) };
      })
    );
    expect(exit).toEqual(
      Exit.succeed({
        first: { code: 0, output: '' },
        seen: [true, false],
        second: { code: 0, output: 'c.txt\nnode_modules\nx\n D a.txt\n?? c.txt\n' },
        ignored: false,
      })
    );
  });

  it('keeps the work tree read-only for a read-only command, or refuses it in a box that cannot drop to another user', async () => {
    const exit = await use(layer(), s =>
      Effect.gen(function* () {
        const work = yield* s.checkout({ from: 'main' });
        const out = yield* s.exec({ ...sh(work.dir, 'echo x > a.txt'), readonly: true });
        return { out, file: readFileSync(join(work.dir, 'a.txt'), 'utf8') };
      })
    );
    const root = process.getuid?.() === 0;
    expect(exit).toEqual(
      Exit.succeed({
        out: expect.objectContaining({ code: root ? 2 : 126 }),
        file: 'main\n',
      })
    );
  });

  const graph = makeTestGraph('graph');
  const agent = Object.values(graph.agents)[0]!;
  const flow = Object.values(graph.workflows)[0]!;
  it.each(['custom:1', ''])('refuses image %j at workspace open before calling the provider', async image => {
    const open = vi.fn(() => Effect.die('the provider must not open'));
    const work = { dir: '/work', input: '/input', base: 'base', git: { GIT_DIR: '/git', GIT_WORK_TREE: '/work' } };
    const exit = await Effect.runPromiseExit(
      Effect.scoped(Effect.flatMap(makeBoxRunner(tmp('data'), open), runner => runner.open(work, { image })))
    );
    expect(exit).toEqual(Exit.fail(makeInfraError(`a box runs one image; the graph names ${image}`)));
    expect(open).not.toHaveBeenCalled();
  });

  it.each([
    [{}, undefined],
    [{ image: 'custom:1' }, 'a box runs one image; the graph names custom:1'],
    [{ image: '' }, 'a box runs one image; the graph names '],
    [{ limits: { ...graph.limits, memory: '8g' } }, 'a box cannot enforce memory or cpus limits'],
    [{ limits: { ...graph.limits, cpus: 4 } }, 'a box cannot enforce memory or cpus limits'],
    [
      {
        registry: { ...graph.registry, tools: { search: {} as Graph['registry']['tools'][string] } },
        agents: { [agent.name]: { ...agent, tools: ['search'] } },
      },
      undefined,
    ],
    [
      {
        workflows: {
          [flow.name]: {
            ...flow,
            steps: [{ name: 'gate', does: { run: 'true', tools: ['search'] }, checks: [], tries: 1 }],
          },
        },
      },
      undefined,
    ],
  ] satisfies [Partial<Graph>, string | undefined][])(
    'refuses what a box cannot run at check time: %j',
    async (patch, refused) => {
      const runner = await Effect.runPromise(Effect.scoped(makeRemoteRunner({ url: server.url, data: tmp('data') })));
      expect(runner.whyRefused?.({ ...graph, ...patch })).toBe(refused);
    }
  );

  it('seeds a box again after it restarted, from the files the host has', async () => {
    const exit = await use(layer(), s =>
      Effect.gen(function* () {
        const work = yield* s.checkout({ from: 'main' });
        yield* s.exec(sh(work.dir, 'echo kept > b.txt'));
        rmSync(join(boxes, basename(work.dir)), { recursive: true });
        return yield* s.exec(sh(work.dir, 'cat b.txt; git log --format=%s'));
      })
    );
    expect(exit).toEqual(Exit.succeed({ code: 0, output: 'kept\nmain\n' }));
  });

  it('streams lines with the exit code last', async () => {
    const exit = await use(layer(), s =>
      Effect.flatMap(s.checkout({ from: 'main' }), work =>
        Stream.runCollect(s.lines(sh(work.dir, 'echo one; echo two; printf three; exit 3')))
      )
    );
    expect(exit).toEqual(Exit.succeed(['one', 'two', 'three', { code: 3 }]));
  });

  it.each([{ memory: '8g' }, { cpus: 4 }])('refuses command limits the box cannot enforce: %j', async limits => {
    const before = server.runs.length;
    const exit = await use(layer(), s =>
      Effect.flatMap(s.checkout({ from: 'main' }), work => s.exec(sh(work.dir, 'true', { limits })))
    );
    expect(JSON.stringify(exit)).toContain('a box cannot enforce memory or cpus limits');
    expect(server.runs.slice(before)).toEqual([]);
  });

  it('brings the session home, the graph and the input to the box, on the network of its graph', async () => {
    const graph = tmp('graph');
    writeFileSync(join(graph, 'rules.md'), 'rules\n');
    writeFileSync(join(graph, '..odd'), 'odd\n');
    const home = join(tmp('homes'), 'session-1');
    mkdirSync(join(home, '.cache'), { recursive: true });
    writeFileSync(join(home, 'state'), 'one\n');
    writeFileSync(join(home, '.cache', 'big'), 'stays\n');
    const exit = await use(layer(), s =>
      Effect.gen(function* () {
        const work = yield* s.checkout({ from: 'main' }, { network: 'models' });
        writeFileSync(join(work.input, 'news.md'), 'news\n');
        return yield* s.exec(
          sh(
            work.dir,
            'cat "$HOME/state" "$AGENTGRAPH_DIR/rules.md" "$AGENTGRAPH_DIR/..odd" "$NEWS"; ls -A "$HOME"; echo two > "$HOME/state"',
            {
              home,
              graph,
              env: { NEWS: '/input/news.md' },
              network: 'proxy',
            }
          )
        );
      })
    );
    expect(exit).toEqual(Exit.succeed({ code: 0, output: 'one\nrules\nodd\nnews\nstate\n' }));
    expect(readFileSync(join(home, 'state'), 'utf8')).toBe('two\n');
    expect(server.runs.at(-1)?.network).toBe('models');
  });

  it('runs the toolchain step in the box with network open, once per checkout', async () => {
    const before = server.runs.length;
    const exit = await use(layer(), s =>
      Effect.flatMap(s.checkout({ from: 'main' }, { toolchain: 'echo tool > /dev/null' }), work =>
        s.exec(sh(work.dir, 'true'))
      )
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(server.runs.slice(before).map(run => run.network)).toEqual(['open', 'none']);
  });

  it('runs the toolchain once for parallel commands after a restart', async () => {
    let before = 0;
    const exit = await use(layer(), s =>
      Effect.gen(function* () {
        const work = yield* s.checkout({ from: 'main' }, { toolchain: 'sleep 0.2' });
        rmSync(join(boxes, basename(work.dir)), { recursive: true });
        before = server.runs.length;
        return yield* Effect.all([s.exec(sh(work.dir, 'true')), s.exec(sh(work.dir, 'true'))], {
          concurrency: 2,
        });
      })
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(server.runs.slice(before).filter(run => run.network === 'open')).toHaveLength(1);
  });

  it('gives the toolchain its own time, not the command minutes', async () => {
    const exit = await use(layer(), s =>
      Effect.gen(function* () {
        const work = yield* s.checkout({ from: 'main' }, { toolchain: 'sleep 5' });
        rmSync(join(boxes, basename(work.dir)), { recursive: true });
        return yield* s.exec(sh(work.dir, 'echo quick', { minutes: 0.075 }));
      })
    );
    expect(exit).toEqual(Exit.succeed({ code: 0, output: 'quick\n' }));
  });

  it('fails rather than send a graph that tar could not read whole', async () => {
    const graph = tmp('graph');
    writeFileSync(join(graph, 'secret.md'), 'x\n');
    chmodSync(join(graph, 'secret.md'), 0);
    const exit = await use(layer(), s =>
      Effect.flatMap(s.checkout({ from: 'main' }), work => s.exec(sh(work.dir, 'true', { graph })))
    );
    chmodSync(join(graph, 'secret.md'), 0o600);
    expect(JSON.stringify(exit)).toContain('tar');
  });

  it('refuses a dir it did not check out', async () => {
    const stray = await use(layer(), s => s.exec(sh(tmp('stray'), 'true')));
    expect(JSON.stringify(stray)).toContain('is not a checkout');
  });

  it('destroys the box when the checkout closes', async () => {
    let id = '';
    await use(layer(), s =>
      Effect.flatMap(s.checkout({ from: 'main' }), work => {
        id = basename(work.dir);
        return s.exec(sh(work.dir, 'true'));
      })
    );
    expect(existsSync(join(boxes, id))).toBe(false);
  });

  it('ends a command at its minutes, stops it and brings back what it wrote', async () => {
    const exit = await use(layer(), s =>
      Effect.gen(function* () {
        const work = yield* s.checkout({ from: 'main' });
        const ran = yield* Effect.result(
          s.exec(sh(work.dir, 'echo early > e.txt; sleep 4; echo late > l.txt', { minutes: 0.05 }))
        );
        yield* Effect.sleep('1800 millis');
        const after = yield* s.exec(sh(work.dir, 'ls'));
        return [JSON.stringify(ran).includes('timeout'), existsSync(join(work.dir, 'e.txt')), after.output];
      })
    );
    expect(exit).toEqual(Exit.succeed([true, true, 'a.txt\ne.txt\n']));
  });

  it('passes secrets by environment, never in arguments', async () => {
    const exit = await use(layer(), s =>
      Effect.flatMap(s.checkout({ from: 'main' }), work =>
        s.exec(sh(work.dir, 'echo "$TOKEN"', { secrets: { TOKEN: Redacted.make('s3cret') } }))
      )
    );
    expect(exit).toEqual(Exit.succeed({ code: 0, output: 's3cret\n' }));
    expect(JSON.stringify(server.runs.at(-1)?.argv)).not.toContain('s3cret');
  });

  it('brings an ignored file that the host added by force', async () => {
    const exit = await use(layer(), s =>
      Effect.gen(function* () {
        const work = yield* s.checkout({ from: 'main' });
        yield* s.exec(sh(work.dir, 'true'));
        mkdirSync(join(work.dir, 'node_modules'));
        writeFileSync(join(work.dir, 'node_modules', 'forced'), 'forced\n');
        execFileSync('git', ['add', '-f', 'node_modules/forced'], { env: { ...process.env, ...work.git } });
        return yield* s.exec(sh(work.dir, 'cat node_modules/forced'));
      })
    );
    expect(exit).toEqual(Exit.succeed({ code: 0, output: 'forced\n' }));
  });

  it('brings back an ignored file that a command added by force', async () => {
    const exit = await use(layer(), s =>
      Effect.gen(function* () {
        const work = yield* s.checkout({ from: 'main' });
        yield* s.exec(sh(work.dir, 'mkdir node_modules; echo y > node_modules/y; git add -f node_modules/y'));
        const tracked = execFileSync('git', ['ls-files'], { env: { ...process.env, ...work.git } }).toString();
        return [readFileSync(join(work.dir, 'node_modules', 'y'), 'utf8'), tracked];
      })
    );
    expect(exit).toEqual(Exit.succeed(['y\n', '.gitignore\na.txt\nnode_modules/y\n']));
  });

  it('pulls work that did not come back before the next command', async () => {
    const exit = await use(layer(), s =>
      Effect.gen(function* () {
        const work = yield* s.checkout({ from: 'main' });
        server.faults.pulls = 4;
        const failed = yield* Effect.result(s.exec(sh(work.dir, 'echo box > b.txt')));
        const missing = !existsSync(join(work.dir, 'b.txt'));
        const next = yield* s.exec(sh(work.dir, 'cat b.txt'));
        return [failed._tag, missing, next.output, readFileSync(join(work.dir, 'b.txt'), 'utf8')];
      })
    );
    expect(exit).toEqual(Exit.succeed(['Failure', true, 'box\n', 'box\n']));
  });

  it('stops a command whose stop failed before pulling its work', async () => {
    const waiting = 'touch started; exec sleep 60';
    const exit = await use(layer(), s =>
      Effect.gen(function* () {
        const work = yield* s.checkout({ from: 'main' });
        const started = join(boxes, basename(work.dir), 'work', 'started');
        const writer = yield* Effect.forkChild(s.exec(sh(work.dir, waiting)));
        yield* Effect.promise(() =>
          vi.waitFor(() => existsSync(started) || Promise.reject(new Error('the writer has not started')), {
            timeout: 60_000,
            interval: 20,
          })
        );
        server.faults.stops = 3;
        yield* Fiber.interrupt(writer);
        const mark = server.events.length;
        yield* s.exec(sh(work.dir, 'true'));
        return server.events.slice(mark, mark + 2);
      })
    );
    const writer = server.runs.find(run => run.argv.includes(waiting));
    expect(exit).toEqual(Exit.succeed([`stopped ${writer?.run}`, 'pull']));
  });

  it('leaves a running command alone while another one starts', async () => {
    const exit = await use(layer(), s =>
      Effect.gen(function* () {
        const work = yield* s.checkout({ from: 'main' });
        const slow = yield* Effect.forkChild(s.exec(sh(work.dir, 'sleep 0.5; echo slow')));
        yield* Effect.sleep('100 millis');
        yield* s.exec(sh(work.dir, 'true'));
        return yield* Fiber.await(slow);
      })
    );
    expect(exit).toEqual(Exit.succeed(Exit.succeed({ code: 0, output: 'slow\n' })));
  });

  it('seeds the box again after it restarted during a command', async () => {
    const exit = await use(layer(), s =>
      Effect.gen(function* () {
        const work = yield* s.checkout({ from: 'main' });
        const gone = yield* Effect.result(s.exec(sh(work.dir, 'rm -rf "$AGENTGRAPH_BOX_ROOT"')));
        const told = yield* Effect.result(s.exec(sh(work.dir, 'true')));
        const next = yield* s.exec(sh(work.dir, 'cat a.txt'));
        return [gone._tag, JSON.stringify(told).includes('kept/'), next.output];
      })
    );
    expect(exit).toEqual(Exit.succeed(['Failure', true, 'main\n']));
  });

  it('keeps the box when its work never came back', async () => {
    let id = '';
    await use(layer(), s =>
      Effect.flatMap(s.checkout({ from: 'main' }), work => {
        id = basename(work.dir);
        server.faults.pulls = 100;
        return Effect.result(s.exec(sh(work.dir, 'echo box > b.txt')));
      })
    );
    server.faults.pulls = 0;
    expect(readFileSync(join(boxes, id, 'work', 'b.txt'), 'utf8')).toBe('box\n');
  });

  it('fails when the stream ends without an exit code', async () => {
    const mute = await startBoxServer(tmp('boxes'), { frame: false });
    const exit = await use(remote(mute.url), s =>
      Effect.flatMap(s.checkout({ from: 'main' }), work => s.exec(sh(work.dir, 'true')))
    );
    await mute.close();
    expect(JSON.stringify(exit)).toContain('without an exit code');
  });

  it('gives up on a box that never answers, also when it closes', async () => {
    const dead = createServer(() => undefined).listen(0);
    await once(dead, 'listening');
    const url = `http://127.0.0.1:${(dead.address() as AddressInfo).port}`;
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          Effect.exit(
            Effect.scoped(
              Effect.flatMap(Sandbox, s =>
                Effect.flatMap(s.checkout({ from: 'main' }), work => s.exec(sh(work.dir, 'true', { minutes: 30 })))
              )
            )
          ).pipe(Effect.provide(remote(url)))
        );
        while (!fiber.pollUnsafe()) {
          yield* Effect.promise(() => new Promise(resolve => setTimeout(resolve, 20)));
          yield* TestClock.adjust('1 minute');
        }
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer()))
    );
    dead.closeAllConnections();
    dead.close();
    expect(JSON.stringify(exit)).toContain('timed out');
  });
});

describe('block replay', () => {
  const take = (reply: string) => makeBlockReplay().take(reply, { url: 'http://127.0.0.1:1/x', secret: 's' });
  it.each([
    ['```tools\n{"tool":"x"}\n```', 'tools block: a JSON array of tool calls'],
    ['```tools\n[{"tool":"x"}]\n```', 'tools block: each call is { "tool": name, "input": { ... } }'],
    ['```tools\n[oops\n```', 'tools block: '],
  ])('refuses a malformed block %j without calling the endpoint', async (reply, refusal) => {
    const { refused } = await Effect.runPromise(take(reply));
    expect(refused).toHaveLength(1);
    expect(refused[0]).toContain(refusal);
  });

  it.each([
    ['quoted inside a longer fence', 'An example:\n````md\n```tools\n[{"tool":"x","input":{}}]\n```\n````\nDone.'],
    ['followed by more text', '```tools\n[{"tool":"x","input":{}}]\n```\nDo not call this.'],
  ])('calls nothing from a tools block %s', async (_, reply) => {
    expect(await Effect.runPromise(take(reply))).toEqual({ refused: [], reply });
  });

  it('takes only the final top-level tools block and leaves it out of the reply', async () => {
    expect(await Effect.runPromise(take('Done.\n\n~~~ tools\n[]\n~~~\n  \n'))).toEqual({ refused: [], reply: 'Done.' });
  });

  it('takes a final tools block with CRLF line ends', async () => {
    expect(await Effect.runPromise(take('Done.\r\n\r\n```tools\r\n[]\r\n```\r\n'))).toEqual({
      refused: [],
      reply: 'Done.',
    });
  });
});
