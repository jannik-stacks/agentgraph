import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Deferred, Effect, Exit, Fiber, type Layer, Redacted, Schema, type Scope, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { makeBoxRunner, makeRemoteRunner } from '../src/plugins/runners/remote.ts';
import { makeBlockReplay } from '../src/plugins/runners/replay.ts';
import { Sandbox } from '../src/sandbox.ts';
import { makeTestGraph } from './fixtures.ts';
import type { Graph } from '../src/folder.ts';
import { startBoxServer } from './doubles/box.ts';
import { git, serveSandbox, serveTestTool, tmp } from './kit.ts';
import { startTools } from '../src/tools.ts';
import { getHostReach } from '../examples/deploy/cloudflare/gateway.ts';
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

  it('replays a disconnected reader after 300 lines from one remote command', async () => {
    const before = server.runs.length;
    const text = Array.from({ length: 500 }, (_, i) => `${i + 1}:${'x'.repeat(160)}`);
    const exit = await use(layer(), s =>
      Effect.gen(function* () {
        const work = yield* s.checkout({ from: 'main' });
        const at20 = yield* Deferred.make<void>();
        const at300 = yield* Deferred.make<void>();
        const resume20 = yield* Deferred.make<void>();
        const resume300 = yield* Deferred.make<void>();
        let seen = 0;
        const primary = yield* Effect.forkChild(
          Stream.runCollect(
            s
              .lines(
                sh(
                  work.dir,
                  'echo once > executed.txt; i=1; while [ "$i" -le 500 ]; do printf "%s:%s\\n" "$i" "$TEXT"; i=$((i + 1)); done; exit 3',
                  {
                    env: { TEXT: 'x'.repeat(160) },
                  }
                ),
                work,
                'remote-output'
              )
              .pipe(
                Stream.tap(piece =>
                  Effect.gen(function* () {
                    if (typeof piece !== 'string') return;
                    seen++;
                    if (seen === 20) {
                      yield* Deferred.succeed(at20, undefined);
                      yield* Deferred.await(resume20);
                    }
                    if (seen === 300) {
                      yield* Deferred.succeed(at300, undefined);
                      yield* Deferred.await(resume300);
                    }
                  })
                )
              )
          )
        );
        yield* Deferred.await(at20);
        const initial = yield* Effect.scoped(
          Stream.runCollect(s.readOutput!(work, 'remote-output', 0).pipe(Stream.take(20)))
        );
        yield* Deferred.succeed(resume20, undefined);
        yield* Deferred.await(at300);
        const reconnect = yield* Effect.forkChild(
          Effect.scoped(Stream.runCollect(s.readOutput!(work, 'remote-output', 20)))
        );
        yield* Deferred.succeed(resume300, undefined);
        const output = yield* Fiber.join(primary);
        const replay = yield* Fiber.join(reconnect);
        return { initial, output, replay, file: readFileSync(join(work.dir, 'executed.txt'), 'utf8') };
      })
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isFailure(exit)) throw new Error(String(exit.cause));
    const result = exit.value;
    expect(result.initial.map(frame => frame.offset)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(result.output).toEqual([...text, { code: 3 }]);
    expect(result.replay).toEqual([
      ...text.slice(20).map((line, i) => ({ type: 'line', offset: i + 21, text: line })),
      { type: 'exit', offset: 501, code: 3 },
    ]);
    expect(result.file).toBe('once\n');
    expect(server.runs.length - before).toBe(1);
    expect(Buffer.byteLength(text.join('\n'))).toBeGreaterThan(65_536);
  });

  it('keeps a written file for the next command and on the host, and deletes travel both ways', async () => {
    const exit = await use(layer(), s =>
      Effect.gen(function* () {
        const work = yield* s.checkout({ from: 'main' });
        const first = yield* s.exec(
          sh(work.dir, 'echo box > b.txt; rm a.txt; mkdir -p node_modules; echo x > node_modules/m'),
          work
        );
        const seen = [existsSync(join(work.dir, 'b.txt')), existsSync(join(work.dir, 'a.txt'))];
        writeFileSync(join(work.dir, 'c.txt'), 'host\n');
        rmSync(join(work.dir, 'b.txt'));
        const second = yield* s.exec(sh(work.dir, 'ls; cat node_modules/m; git status --short'), work);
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
        const out = yield* s.exec({ ...sh(work.dir, 'echo x > a.txt'), readonly: true }, work);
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
        yield* s.exec(sh(work.dir, 'echo kept > b.txt'), work);
        rmSync(join(boxes, basename(work.dir)), { recursive: true });
        return yield* s.exec(sh(work.dir, 'cat b.txt; git log --format=%s'), work);
      })
    );
    expect(exit).toEqual(Exit.succeed({ code: 0, output: 'kept\nmain\n' }));
  });

  it('streams lines with the exit code last', async () => {
    const exit = await use(layer(), s =>
      Effect.flatMap(s.checkout({ from: 'main' }), work =>
        Stream.runCollect(s.lines(sh(work.dir, 'echo one; echo two; printf three; exit 3'), work))
      )
    );
    expect(exit).toEqual(Exit.succeed(['one', 'two', 'three', { code: 3 }]));
  });

  it.each([{ memory: '8g' }, { cpus: 4 }])('refuses command limits the box cannot enforce: %j', async limits => {
    const before = server.runs.length;
    const exit = await use(layer(), s =>
      Effect.flatMap(s.checkout({ from: 'main' }), work => s.exec(sh(work.dir, 'true', { limits }), work))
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
          ),
          work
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
        s.exec(sh(work.dir, 'true'), work)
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
        return yield* Effect.all([s.exec(sh(work.dir, 'true'), work), s.exec(sh(work.dir, 'true'), work)], {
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
        return yield* s.exec(sh(work.dir, 'echo quick', { minutes: 0.075 }), work);
      })
    );
    expect(exit).toEqual(Exit.succeed({ code: 0, output: 'quick\n' }));
  });

  it('fails rather than send a graph that tar could not read whole', async () => {
    const graph = tmp('graph');
    writeFileSync(join(graph, 'secret.md'), 'x\n');
    chmodSync(join(graph, 'secret.md'), 0);
    const exit = await use(layer(), s =>
      Effect.flatMap(s.checkout({ from: 'main' }), work => s.exec(sh(work.dir, 'true', { graph }), work))
    );
    chmodSync(join(graph, 'secret.md'), 0o600);
    expect(JSON.stringify(exit)).toContain('tar');
  });

  it('refuses a dir it did not check out', async () => {
    const stray = await use(layer(), s =>
      Effect.flatMap(s.checkout({ from: 'main' }), work => s.exec(sh(tmp('stray'), 'true'), work))
    );
    expect(JSON.stringify(stray)).toContain('no live workspace receipt');
  });

  it('destroys the box when the checkout closes', async () => {
    let id = '';
    await use(layer(), s =>
      Effect.flatMap(s.checkout({ from: 'main' }), work => {
        id = basename(work.dir);
        return s.exec(sh(work.dir, 'true'), work);
      })
    );
    expect(existsSync(join(boxes, id))).toBe(false);
  });

  it('ends a command at its minutes, stops it and brings back what it wrote', async () => {
    const exit = await use(layer(), s =>
      Effect.gen(function* () {
        const work = yield* s.checkout({ from: 'main' });
        const ran = yield* Effect.result(
          s.exec(sh(work.dir, 'echo early > e.txt; sleep 4; echo late > l.txt', { minutes: 0.05 }), work)
        );
        yield* Effect.sleep('1800 millis');
        const after = yield* s.exec(sh(work.dir, 'ls'), work);
        return [JSON.stringify(ran).includes('timeout'), existsSync(join(work.dir, 'e.txt')), after.output];
      })
    );
    expect(exit).toEqual(Exit.succeed([true, true, 'a.txt\ne.txt\n']));
  });

  it('passes secrets by environment, never in arguments', async () => {
    const exit = await use(layer(), s =>
      Effect.flatMap(s.checkout({ from: 'main' }), work =>
        s.exec(sh(work.dir, 'echo "$TOKEN"', { secrets: { TOKEN: Redacted.make('s3cret') } }), work)
      )
    );
    expect(exit).toEqual(Exit.succeed({ code: 0, output: 's3cret\n' }));
    expect(JSON.stringify(server.runs.at(-1)?.argv)).not.toContain('s3cret');
  });

  it('brings an ignored file that the host added by force', async () => {
    const exit = await use(layer(), s =>
      Effect.gen(function* () {
        const work = yield* s.checkout({ from: 'main' });
        yield* s.exec(sh(work.dir, 'true'), work);
        mkdirSync(join(work.dir, 'node_modules'));
        writeFileSync(join(work.dir, 'node_modules', 'forced'), 'forced\n');
        execFileSync('git', ['add', '-f', 'node_modules/forced'], { env: { ...process.env, ...work.git } });
        return yield* s.exec(sh(work.dir, 'cat node_modules/forced'), work);
      })
    );
    expect(exit).toEqual(Exit.succeed({ code: 0, output: 'forced\n' }));
  });

  it('brings back an ignored file that a command added by force', async () => {
    const exit = await use(layer(), s =>
      Effect.gen(function* () {
        const work = yield* s.checkout({ from: 'main' });
        yield* s.exec(sh(work.dir, 'mkdir node_modules; echo y > node_modules/y; git add -f node_modules/y'), work);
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
        const failed = yield* Effect.result(s.exec(sh(work.dir, 'echo box > b.txt'), work));
        const missing = !existsSync(join(work.dir, 'b.txt'));
        const next = yield* s.exec(sh(work.dir, 'cat b.txt'), work);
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
        const writer = yield* Effect.forkChild(s.exec(sh(work.dir, waiting), work));
        yield* Effect.promise(() =>
          vi.waitFor(() => existsSync(started) || Promise.reject(new Error('the writer has not started')), {
            timeout: 60_000,
            interval: 20,
          })
        );
        server.faults.stops = 3;
        yield* Fiber.interrupt(writer);
        const mark = server.events.length;
        yield* s.exec(sh(work.dir, 'true'), work);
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
        const slow = yield* Effect.forkChild(s.exec(sh(work.dir, 'sleep 0.5; echo slow'), work));
        yield* Effect.sleep('100 millis');
        yield* s.exec(sh(work.dir, 'true'), work);
        return yield* Fiber.await(slow);
      })
    );
    expect(exit).toEqual(Exit.succeed(Exit.succeed({ code: 0, output: 'slow\n' })));
  });

  it('seeds the box again after it restarted during a command', async () => {
    const exit = await use(layer(), s =>
      Effect.gen(function* () {
        const work = yield* s.checkout({ from: 'main' });
        const gone = yield* Effect.result(s.exec(sh(work.dir, 'rm -rf "$AGENTGRAPH_BOX_ROOT"'), work));
        const told = yield* Effect.result(s.exec(sh(work.dir, 'true'), work));
        const next = yield* s.exec(sh(work.dir, 'cat a.txt'), work);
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
        return Effect.result(s.exec(sh(work.dir, 'echo box > b.txt'), work));
      })
    );
    server.faults.pulls = 0;
    expect(readFileSync(join(boxes, id, 'work', 'b.txt'), 'utf8')).toBe('box\n');
  });

  it('fails when the stream ends without an exit code', async () => {
    const mute = await startBoxServer(tmp('boxes'), { frame: false });
    const exit = await use(remote(mute.url), s =>
      Effect.flatMap(s.checkout({ from: 'main' }), work => s.exec(sh(work.dir, 'true'), work))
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
                Effect.flatMap(s.checkout({ from: 'main' }), work =>
                  s.exec(sh(work.dir, 'true', { minutes: 30 }), work)
                )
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

describe('live remote tools', () => {
  const client = `
    const http = require('node:http');
    const outgoing = http.request(process.env.AGENTGRAPH_TOOL_PROXY, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + process.env.AGENTGRAPH_TOOL_SECRET,
        'x-agentgraph-tool-url': process.env.AGENTGRAPH_TOOL_URL,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
    }, response => {
      let body = '';
      response.on('data', chunk => body += chunk);
      response.on('end', () => {
        if (response.statusCode !== 200) {
          console.log('HTTP ' + response.statusCode);
          process.exitCode = 8;
          return;
        }
        const result = JSON.parse(body).result;
        console.log(result.content[0].text);
        console.log('received before exit');
        process.exitCode = result.isError ? 7 : 0;
      });
    });
    outgoing.on('error', () => { process.exitCode = 9; });
    outgoing.end(JSON.stringify({jsonrpc:'2.0', id:1, method:'tools/call', params:{name:'tool', arguments:JSON.parse(process.env.TOOL_INPUT || '{}')}}));
  `;

  it.each([false, true])(
    'delivers live response/refusal before process exit (refused=%s), without replay',
    async refused => {
      const server = await startBoxServer(tmp('boxes'), { live: true });
      const calls: string[] = [];
      const served = await serveTestTool(Schema.Struct({}), async () => {
        calls.push('called');
        if (refused) throw new Error('write refused');
        return 'live response';
      });
      const endpoint = await startTools({ tool: served.entry }, served.context, () => {}, { session: 'live' });
      try {
        const exit = await use(remote(server.url), s =>
          Effect.gen(function* () {
            const work = yield* s.checkout({ from: 'main' });
            const replay = yield* s.replay!(work.dir);
            const route = yield* s.tools!(work.dir);
            const out = yield* s.exec(
              {
                ...sh(work.dir, ''),
                cmd: process.execPath,
                args: ['-e', client],
                tools: { url: endpoint.url, host: endpoint.host },
                env: { AGENTGRAPH_TOOL_URL: endpoint.url },
                secrets: { AGENTGRAPH_TOOL_SECRET: Redacted.make(endpoint.secret) },
              },
              work
            );
            return { out, replay: !!replay, route };
          })
        );
        expect(exit).toEqual(
          Exit.succeed({
            out: {
              code: refused ? 7 : 0,
              output: expect.stringContaining(`${refused ? 'write refused' : 'live response'}\nreceived before exit\n`),
            },
            replay: false,
            route: { host: '127.0.0.1', subnet: '127.0.0.0/8' },
          })
        );
        expect(calls).toEqual(['called']);
        expect(server.runs.map(run => run.network)).toEqual(['none']);
        expect(getHostReach(new Map([['none', 1]]), [], 'example.com')).toBe('none');
        expect(JSON.stringify(server.runs)).not.toContain(endpoint.secret);
      } finally {
        await endpoint.close();
        await server.close();
      }
    }
  );

  it('keeps concurrent commands on the same tool session isolated', async () => {
    const server = await startBoxServer(tmp('boxes'), { live: true });
    const called: string[] = [];
    const served = await serveTestTool(Schema.Struct({ query: Schema.String }), async ({ query }) => {
      called.push(query);
      return query;
    });
    const endpoint = await startTools({ tool: served.entry }, served.context, () => {}, { session: 'parallel' });
    try {
      const exit = await use(remote(server.url), s =>
        Effect.gen(function* () {
          const work = yield* s.checkout({ from: 'main' });
          return yield* Effect.all(
            ['first', 'second'].map(query =>
              s.exec(
                {
                  ...sh(work.dir, ''),
                  cmd: process.execPath,
                  args: ['-e', client],
                  tools: { url: endpoint.url, host: endpoint.host },
                  env: { AGENTGRAPH_TOOL_URL: endpoint.url, TOOL_INPUT: JSON.stringify({ query }) },
                  secrets: { AGENTGRAPH_TOOL_SECRET: Redacted.make(endpoint.secret) },
                },
                work
              )
            ),
            { concurrency: 2 }
          );
        })
      );
      expect(exit).toEqual(
        Exit.succeed([
          { code: 0, output: 'first\nreceived before exit\n' },
          { code: 0, output: 'second\nreceived before exit\n' },
        ])
      );
      expect(called.toSorted()).toEqual(['first', 'second']);
    } finally {
      await endpoint.close();
      await server.close();
    }
  });

  it('preserves session MCP authentication behind the command capability', async () => {
    const server = await startBoxServer(tmp('boxes'), { live: true });
    const calls: string[] = [];
    const served = await serveTestTool(Schema.Struct({}), async () => {
      calls.push('called');
      return 'unexpected';
    });
    const endpoint = await startTools({ tool: served.entry }, served.context, () => {}, { session: 'auth' });
    try {
      const exit = await use(remote(server.url), s =>
        Effect.gen(function* () {
          const work = yield* s.checkout({ from: 'main' });
          return yield* s.exec(
            {
              ...sh(work.dir, ''),
              cmd: process.execPath,
              args: ['-e', client],
              tools: { url: endpoint.url, host: endpoint.host },
              env: { AGENTGRAPH_TOOL_URL: endpoint.url },
              secrets: { AGENTGRAPH_TOOL_SECRET: Redacted.make('wrong-session-bearer') },
            },
            work
          );
        })
      );
      expect(exit).toEqual(Exit.succeed({ code: 8, output: 'HTTP 401\n' }));
      expect(server.events).toContain('tool claimed');
      expect(calls).toEqual([]);
    } finally {
      await endpoint.close();
      await server.close();
    }
  });

  it('retains replay for an unsupported provider and refuses an explicit live command', async () => {
    const server = await startBoxServer(tmp('boxes'));
    try {
      const exit = await use(remote(server.url), s =>
        Effect.gen(function* () {
          const work = yield* s.checkout({ from: 'main' });
          const replay = yield* s.replay!(work.dir);
          const out = yield* Effect.result(
            s.exec(
              sh(work.dir, 'true', {
                tools: { url: 'http://tools-session.internal:1/session', host: '127.0.0.1' },
              }),
              work
            )
          );
          return { replay: !!replay, error: JSON.stringify(out) };
        })
      );
      expect(exit).toEqual(
        Exit.succeed({ replay: true, error: expect.stringContaining('does not support live tools') })
      );
      expect(server.runs).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it('cancels the host request and releases the pending caller when a running command is interrupted', async () => {
    const server = await startBoxServer(tmp('boxes'), { live: true });
    let started!: () => void;
    const waiting = new Promise<void>(resolve => {
      started = resolve;
    });
    const signals: AbortSignal[] = [];
    const served = await serveTestTool(Schema.Struct({}), async (_input, context) => {
      signals.push(context.signal);
      started();
      return new Promise((_resolve, reject) =>
        context.signal.addEventListener('abort', () => reject(new Error('closed')), { once: true })
      );
    });
    const endpoint = await startTools({ tool: served.entry }, served.context, () => {}, { session: 'cancel' });
    try {
      const exit = await use(remote(server.url), s =>
        Effect.gen(function* () {
          const work = yield* s.checkout({ from: 'main' });
          const command = yield* Effect.forkChild(
            s.exec(
              {
                ...sh(work.dir, ''),
                cmd: process.execPath,
                args: ['-e', client],
                tools: { url: endpoint.url, host: endpoint.host },
                env: { AGENTGRAPH_TOOL_URL: endpoint.url },
                secrets: { AGENTGRAPH_TOOL_SECRET: Redacted.make(endpoint.secret) },
              },
              work
            )
          );
          yield* Effect.raceFirst(
            Effect.promise(() => waiting),
            Fiber.join(command).pipe(Effect.andThen(Effect.fail(makeInfraError('command exited before tool call'))))
          );
          yield* Fiber.interrupt(command);
          return yield* s.exec(sh(work.dir, 'echo usable'), work);
        })
      );
      await vi.waitFor(() => expect(signals[0]?.aborted).toBe(true));
      expect(exit).toEqual(Exit.succeed({ code: 0, output: 'usable\n' }));
      expect(signals).toHaveLength(1);
    } finally {
      await endpoint.close();
      await server.close();
    }
  });

  it('authenticates and isolates commands, claims each request once, bounds bodies and revokes waiters over HTTP', async () => {
    const server = await startBoxServer(tmp('boxes'), { live: true });
    const base = `${server.url}/auth`;
    const first = {
      id: randomUUID(),
      client: randomUUID(),
      pump: randomUUID(),
      url: 'http://tools-first.internal:1/first',
    };
    const second = {
      id: randomUUID(),
      client: randomUUID(),
      pump: randomUUID(),
      url: 'http://tools-second.internal:1/second',
    };
    const control = (command: typeof first, method: string, body?: unknown, secret: string = command.pump) =>
      fetch(`${base}/relay?id=${command.id}`, {
        method,
        headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(5000),
      });
    const forward = (command: typeof first, body: string, secret: string = command.client) =>
      fetch(`${base}/tool`, {
        method: 'POST',
        headers: { authorization: `Bearer ${secret}`, 'x-agentgraph-tool-url': command.url },
        body,
        signal: AbortSignal.timeout(5000),
      });
    try {
      const capability = await use(remote(server.url), s =>
        Effect.gen(function* () {
          const work = yield* s.checkout({ from: 'main' });
          return !!(yield* s.replay!(work.dir));
        })
      );
      expect(capability).toEqual(Exit.succeed(false));
      expect((await control(first, 'PUT', { url: first.url, client: first.client, pump: first.pump })).status).toBe(
        204
      );
      expect((await control(second, 'PUT', { url: second.url, client: second.client, pump: second.pump })).status).toBe(
        204
      );
      expect((await control(first, 'GET', undefined, second.pump)).status).toBe(401);
      expect((await forward(first, '{}', 'wrong')).status).toBe(401);
      expect((await forward(first, '{}', second.client)).status).toBe(401);
      expect((await forward(first, 'x'.repeat(65537))).status).toBe(413);
      const waiting = forward(first, 'request one');
      let pending: { id: string; body: string } | undefined;
      await vi.waitFor(async () => {
        const polled = await control(first, 'GET');
        if (polled.status === 200) pending = (await polled.json()) as typeof pending;
        expect(pending).toBeDefined();
      });
      expect(pending?.body).toBe('request one');
      expect((await control(second, 'GET')).status).toBe(204);
      expect((await control(first, 'GET')).status).toBe(204);
      const result = { id: pending!.id, status: 403, type: 'application/json', body: '{"isError":true}' };
      expect((await control(first, 'POST', result)).status).toBe(204);
      expect((await control(first, 'POST', result)).status).toBe(204);
      const answer = await waiting;
      expect([answer.status, await answer.text()]).toEqual([403, '{"isError":true}']);
      const left = forward(second, 'pending');
      await vi.waitFor(async () => expect((await control(second, 'GET')).status).toBe(200));
      expect((await control(second, 'DELETE')).status).toBe(204);
      expect((await left).status).toBe(410);
      expect((await forward(second, '{}')).status).toBe(401);
      expect((await control(second, 'GET')).status).toBe(410);
      const restarted = forward(first, 'pending before restart');
      await vi.waitFor(async () => expect((await control(first, 'GET')).status).toBe(200));
      server.relays.get('auth')!.clear();
      expect((await restarted).status).toBe(410);
      expect((await control(first, 'POST', result)).status).toBe(410);
      expect((await forward(first, '{}')).status).toBe(401);
    } finally {
      server.relays.get('auth')?.clear();
      await server.close();
    }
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
