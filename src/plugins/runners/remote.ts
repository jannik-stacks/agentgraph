import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { Readable } from 'node:stream';
import { copyFileSync, existsSync, rmSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { Duration, Effect, Exit, Schedule, Scope, Schema, Semaphore, Stream } from 'effect';
import { makeBlockReplay } from './replay.ts';
import { makeSandboxEnv, makeToolchainSetupCommands, readSecretValues } from './env.ts';
import { getCachePath, useIndexLock } from '../git.ts';
import { hostGit, makeHostEnv } from '../../git.ts';
import type { SandboxGraph, SandboxRunner } from '../../runner.ts';
import { Checkout } from '../../types.ts';
import { parseJson } from '../../read.ts';
import { readRequestBody } from '../../tools.ts';
import { sandboxPaths } from '../../sandbox.ts';
import { type SandboxCommand, type CommandExit, makeInfraError, SandboxError } from '../../exec.ts';

const exitFrame = '\u0000agentgraph-exit ';
const freshHeader = 'agentgraph-box-fresh';

const whyImageRefused = (image: SandboxGraph['image']) =>
  image !== undefined ? `a box runs one image; the graph names ${image}` : undefined;

const whyBoxRefused = (graph: SandboxGraph) => {
  const why = whyImageRefused(graph.image);
  if (why) return why;
  const limits = [graph.limits, ...Object.values(graph.workflows).flatMap(w => w.steps.flatMap(s => s.limits ?? []))];
  return limits.some(l => l.memory !== undefined || l.cpus !== undefined)
    ? 'a box cannot enforce memory or cpus limits'
    : undefined;
};

type SyncedDir = { box: string; git: Record<string, string>; tracked?: Record<string, string> };

export const makeBoxRunner = (
  data: string,
  open: (...args: Parameters<SandboxRunner['open']>) => Effect.Effect<
    {
      op: (
        name: 'init' | 'push' | 'pull' | 'put' | 'stop',
        args: string[],
        body?: Uint8Array
      ) => Effect.Effect<Uint8Array, SandboxError>;
      relay?: (
        id: string,
        endpoint: NonNullable<SandboxCommand['tools']>,
        secret: string
      ) => Effect.Effect<{ secret: string; pump: Effect.Effect<never, SandboxError> }, SandboxError, Scope.Scope>;
      run: (
        argv: string[],
        secrets: Record<string, string>,
        network: SandboxCommand['network'],
        id: string
      ) => Stream.Stream<string | Pick<CommandExit, 'code'>, SandboxError>;
    },
    SandboxError,
    Scope.Scope
  >,
  whyRefused?: SandboxRunner['whyRefused']
): Effect.Effect<SandboxRunner> =>
  Effect.gen(function* () {
    yield* Effect.promise(() => mkdir(getCachePath(data, 'sync'), { recursive: true }));

    return {
      whyRefused: graph => whyBoxRefused(graph) ?? whyRefused?.(graph),
      open: (work, graph) =>
        Effect.gen(function* () {
          const why = whyImageRefused(graph?.image);
          if (why) return yield* makeInfraError(why);
          if (!Schema.is(Checkout)(work))
            return yield* makeInfraError('this box runner does not support plain workspaces');
          const scope = yield* Scope.make();
          const box = yield* open(work, graph).pipe(
            Scope.provide(scope),
            Effect.onError(cause => Scope.close(scope, Exit.failCause(cause)))
          );
          const trees = new Map<string, string>();
          const unfinished = new Map<string, SyncedDir | undefined>();
          const sync = yield* Semaphore.make(1);
          const provisioning = yield* Semaphore.make(1);
          let graphDir: string | undefined;
          let roots: string | undefined;
          let ready = false;
          let toolchain: SandboxCommand | undefined;
          const syncIndex = getCachePath(data, 'sync', `${basename(work.dir)}.index`);
          const workDir: SyncedDir = {
            box: sandboxPaths.work,
            git: { ...work.git, GIT_INDEX_FILE: syncIndex },
            tracked: work.git,
          };

          const push = (dir: SyncedDir, from: string[] = []) =>
            Effect.gen(function* () {
              if (dir.tracked) {
                const paths = yield* hostGit(dir.tracked, ['ls-files', '-z']);
                yield* hostGit(dir.git, ['update-index', '--add', '--remove', '-z', '--stdin'], { input: paths });
              }
              yield* hostGit(dir.git, ['add', '-A']);
              const tree = (yield* hostGit(dir.git, ['write-tree'])).toString('utf8').trim();
              const known = trees.get(dir.box);
              if (tree === known) return;
              const git = { GIT_DIR: dir.git.GIT_DIR! };
              const objects = known ? [tree, '--not', known] : [...from, tree];
              const list = yield* hostGit(git, ['rev-list', '--objects', '--no-walk', ...objects]);
              const pack = yield* hostGit(git, ['pack-objects', '-q', '--stdout'], { input: list });
              yield* box.op('push', [dir.box, tree, ...(known ? [] : from)], pack);
              trees.set(dir.box, tree);
            });

          const pull = (dir: SyncedDir) =>
            Effect.gen(function* () {
              const known = trees.get(dir.box);
              if (!known) return;
              const body = Buffer.from(yield* box.op('pull', [dir.box, known]));
              const end = body.indexOf(10);
              const tree = body.subarray(0, end).toString('utf8');
              if (end < 0 || !/^[0-9a-f]{40,64}$/.test(tree))
                return yield* makeInfraError(`box pull ${dir.box}: no tree`);
              if (tree === known) return;
              yield* hostGit({ GIT_DIR: dir.git.GIT_DIR! }, ['index-pack', '--stdin', '--strict'], {
                input: body.subarray(end + 1),
              });
              yield* useIndexLock(
                dir.tracked ?? dir.git,
                Effect.gen(function* () {
                  yield* hostGit(dir.git, ['read-tree', '-u', '--reset', tree]);
                  if (!dir.tracked) return;
                  const forced = yield* hostGit(dir.git, [
                    'ls-files',
                    '-z',
                    '--cached',
                    '--ignored',
                    '--exclude-standard',
                  ]);
                  if (forced.length > 0)
                    yield* hostGit(dir.tracked, ['update-index', '--add', '-z', '--stdin'], { input: forced });
                })
              );
              trees.set(dir.box, tree);
            });

          const put = (from: string, to: string) =>
            Effect.flatMap(
              Effect.tryPromise({
                try: signal =>
                  promisify(execFile)('tar', ['-c', '-f', '-', '-C', from, '.'], {
                    encoding: 'buffer',
                    maxBuffer: Infinity,
                    signal,
                    killSignal: 'SIGKILL',
                    env: makeHostEnv({ COPYFILE_DISABLE: '1' }),
                  }),
                catch: e => makeInfraError(`tar ${from}: ${(e as Error).message}`),
              }),
              tar => box.op('put', [to], tar.stdout)
            );

          const pullBack = (home?: SyncedDir) => Effect.andThen(pull(workDir), home ? pull(home) : Effect.void);

          const recover = Effect.gen(function* () {
            const left = [...unfinished];
            yield* Effect.forEach(left, ([id]) => box.op('stop', [id]), { discard: true });
            for (const [id, home] of left) {
              yield* pullBack(home);
              unfinished.delete(id);
            }
          });

          const before = (c: SandboxCommand, home?: SyncedDir) =>
            sync.withPermits(1)(
              Effect.gen(function* () {
                if ((yield* box.op('init', [])).length > 0) {
                  const lost = unfinished.size > 0;
                  unfinished.clear();
                  trees.clear();
                  graphDir = undefined;
                  ready = false;
                  if (lost)
                    return yield* makeInfraError(
                      `the box restarted before its last work came back; look for kept/${basename(work.dir)}.tgz in the data bucket`
                    );
                }
                yield* recover;
                const { base, head = base } = work;
                const from = [...new Set([head, base])];
                if (roots !== from.join(' ')) trees.delete(sandboxPaths.work);
                yield* push(workDir, from);
                roots = from.join(' ');
                if (home) yield* push(home);
                if (c.graph && graphDir !== c.graph) {
                  yield* put(c.graph, sandboxPaths.graph);
                  graphDir = c.graph;
                }
              })
            );

          const lines = (c: SandboxCommand): Stream.Stream<string | Pick<CommandExit, 'code'>, SandboxError> =>
            Stream.unwrap(
              Effect.gen(function* () {
                if (c.limits?.memory !== undefined || c.limits?.cpus !== undefined)
                  return yield* makeInfraError('a box cannot enforce memory or cpus limits');
                if (c.tools && !box.relay) return yield* makeInfraError('this box does not support live tools');
                const path = c.home;
                const home = path
                  ? yield* Effect.gen(function* () {
                      const git = { GIT_DIR: getCachePath(data, 'sync', `${basename(path)}.git`), GIT_WORK_TREE: path };
                      yield* hostGit({}, ['init', '-q', '--bare', git.GIT_DIR]);
                      yield* hostGit(git, ['config', 'core.bare', 'false']);
                      yield* Effect.promise(() => writeFile(join(git.GIT_DIR, 'info', 'exclude'), '/.cache/\n'));
                      return { box: `/homes/${basename(path)}`, git };
                    })
                  : undefined;
                const late = () =>
                  new SandboxError({ reason: 'timeout', detail: `no exit after ${c.minutes} minutes` });
                const bounded = { duration: Duration.minutes(c.minutes), orElse: () => Effect.failSync(late) };
                yield* Effect.timeoutOrElse(before(c, home), bounded);
                if (c !== toolchain) yield* provision;
                const input = put(c.input ?? work.input, sandboxPaths.input);
                yield* Effect.timeoutOrElse(input, bounded);
                yield* Effect.forkScoped(
                  Effect.repeat(
                    input.pipe(Effect.catch(e => Effect.logWarning('box input refresh failed', e))),
                    Schedule.spaced('1 minute')
                  )
                );
                const env = makeSandboxEnv(c, home?.box ?? sandboxPaths.tmp);
                const secrets = readSecretValues(c.secrets);
                const id = randomUUID();
                if (c.tools && !secrets.AGENTGRAPH_TOOL_SECRET)
                  return yield* makeInfraError('live tools need a session bearer');
                const relay = c.tools
                  ? yield* Effect.timeoutOrElse(box.relay!(id, c.tools, secrets.AGENTGRAPH_TOOL_SECRET!), bounded)
                  : undefined;
                if (relay) secrets.AGENTGRAPH_TOOL_SECRET = relay.secret;
                const argv = [
                  String(c.minutes),
                  c.readonly ? 'ro' : 'rw',
                  ...Object.entries(env).map(([k, v]) => `${k}=${v}`),
                  c.cmd,
                  ...c.args,
                ];
                let code: number | undefined;
                let pulled = false;
                yield* Effect.addFinalizer(() =>
                  pulled
                    ? Effect.void
                    : Effect.timeout(
                        Effect.interruptible(
                          Effect.retry(sync.withPermits(1)(Effect.andThen(box.op('stop', [id]), pullBack(home))), {
                            times: 2,
                          })
                        ),
                        '5 minutes'
                      ).pipe(Effect.catchCause(() => Effect.sync(() => unfinished.set(id, home))))
                );
                const ended = Effect.gen(function* () {
                  if (code === undefined) return yield* makeInfraError('the box stream ended without an exit code');
                  yield* sync.withPermits(1)(pullBack(home));
                  pulled = true;
                  return { code };
                });
                return box.run(argv, secrets, c.network, id).pipe(
                  Stream.filter((piece): piece is string => {
                    code = typeof piece === 'string' ? undefined : piece.code;
                    return code === undefined;
                  }),
                  Stream.concat(Stream.fromEffect(ended)),
                  stream => (relay ? Stream.interruptWhen(stream, relay.pump) : stream),
                  Stream.interruptWhen(Effect.andThen(Effect.sleep(Duration.minutes(c.minutes)), Effect.fail(late())))
                );
              })
            );

          const provision = provisioning.withPermits(1)(
            Effect.gen(function* () {
              if (ready || !toolchain) return;
              const out = yield* Effect.scoped(
                Stream.runFold(
                  lines(toolchain),
                  () => ({ code: 0, output: '' }),
                  (exit, piece) =>
                    typeof piece === 'string'
                      ? { ...exit, output: (exit.output + piece + '\n').slice(-2000) }
                      : { ...exit, ...piece }
                )
              );
              if (out.code !== 0) return yield* makeInfraError(`toolchain exited ${out.code}: ${out.output.trim()}`);
              ready = true;
            })
          );

          if (work.git.GIT_INDEX_FILE && existsSync(work.git.GIT_INDEX_FILE))
            copyFileSync(work.git.GIT_INDEX_FILE, syncIndex);
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              yield* Effect.ignore(Effect.timeout(Effect.interruptible(sync.withPermits(1)(recover)), '5 minutes'));
              rmSync(syncIndex, { force: true });
              if (unfinished.size > 0)
                return yield* Effect.logWarning(
                  `kept the box of ${basename(work.dir)}: its last work did not come back`
                );
              yield* Effect.ignore(Effect.timeout(Effect.interruptible(Scope.close(scope, Exit.void)), '1 minute'));
            })
          );
          if (graph && !graph.readonly && work.base) {
            const files = yield* hostGit(work.git, ['ls-tree', '--name-only', work.head ?? work.base]);
            const steps = makeToolchainSetupCommands(files.toString('utf8').split('\n'), graph.toolchain);
            if (steps.length > 0) {
              toolchain = {
                cmd: 'sh',
                args: ['-ec', steps.join('\n')],
                dir: work.dir,
                env: {},
                network: 'open',
                minutes: 30,
              };
              yield* provision;
            }
          }
          return {
            lines,
            ...(box.relay
              ? { tools: () => Effect.succeed({ host: '127.0.0.1', subnet: '127.0.0.0/8' }) }
              : { replay: makeBlockReplay() }),
          };
        }),
    };
  });

const call = (url: string, init: RequestInit, markFresh: (fresh: boolean) => void) =>
  Effect.tryPromise({
    try: async signal => {
      const response = await fetch(url, { signal, ...init });
      markFresh(response.headers.has(freshHeader));
      if (!response.ok) {
        const detail = response.body
          ? await readRequestBody(
              Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0], { signal }),
              2000
            )
          : '';
        throw new Error(`${response.status} ${detail?.trim() ?? 'error response exceeds 2000 bytes'}`);
      }
      return response;
    },
    catch: e => makeInfraError(`box ${init.method ?? 'GET'} ${url}: ${(e as Error).message}`),
  }).pipe(
    Effect.timeoutOrElse({
      duration: '5 minutes',
      orElse: () => Effect.fail(makeInfraError(`box ${init.method ?? 'GET'} ${url} timed out`)),
    })
  );

const RelayRequest = Schema.Struct({
  id: Schema.String,
  body: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
});

const forwardTool = (
  endpoint: NonNullable<SandboxCommand['tools']>,
  secret: string,
  pending: typeof RelayRequest.Type
) =>
  Effect.tryPromise({
    try: signal =>
      new Promise<{ status: number; type: string; body: string }>((resolve, reject) => {
        const url = new URL(endpoint.url);
        const outgoing = request({
          host: endpoint.host,
          port: url.port,
          path: url.pathname,
          method: 'POST',
          headers: {
            Host: url.host,
            Authorization: `Bearer ${secret}`,
            'Content-Type': pending.headers['content-type'] ?? 'application/json',
            Accept: pending.headers.accept ?? 'application/json, text/event-stream',
          },
          signal,
        });
        outgoing.once('error', reject);
        outgoing.once('response', incoming => {
          void readRequestBody(incoming).then(body => {
            if (body === undefined) return reject(new Error('tool response exceeds 65536 bytes'));
            if (incoming.statusCode === undefined) return reject(new Error('missing tool response status'));
            resolve({ status: incoming.statusCode, type: incoming.headers['content-type'] ?? '', body });
          }, reject);
        });
        outgoing.end(pending.body);
      }),
    catch: () => makeInfraError('live tool forwarding failed'),
  }).pipe(
    Effect.timeoutOrElse({
      duration: '30 seconds',
      orElse: () => Effect.fail(makeInfraError('live tool forwarding timed out')),
    })
  );

export const makeRemoteRunner = (o: { url: string; data: string }): Effect.Effect<SandboxRunner> =>
  makeBoxRunner(o.data, (work, graph) =>
    Effect.gen(function* () {
      const url = `${o.url}/${basename(work.dir)}`;
      let restarted = false;
      const markFresh = (fresh: boolean) => void (restarted ||= fresh);
      yield* Effect.addFinalizer(() =>
        Effect.ignore(
          Effect.timeout(
            call(url, { method: 'DELETE' }, () => undefined),
            '1 minute'
          )
        )
      );
      const initialized = yield* call(`${url}/init`, { method: 'POST' }, markFresh);
      const capability = initialized.headers.get('agentgraph-box-tools');
      if (capability !== null && capability !== 'relay-v1')
        return yield* makeInfraError(`unknown box tools capability ${capability}`);
      const relay =
        capability === 'relay-v1'
          ? (id: string, endpoint: NonNullable<SandboxCommand['tools']>, secret: string) =>
              Effect.gen(function* () {
                const client = randomUUID();
                const pump = randomUUID();
                const path = `${url}/relay?id=${encodeURIComponent(id)}`;
                const headers = { Authorization: `Bearer ${pump}`, 'Content-Type': 'application/json' };
                const close = call(path, { method: 'DELETE', headers }, markFresh).pipe(
                  Effect.asVoid,
                  Effect.timeout('5 seconds'),
                  Effect.ignore
                );
                yield* Effect.addFinalizer(() => close);
                yield* call(
                  path,
                  {
                    method: 'PUT',
                    headers,
                    body: JSON.stringify({ url: endpoint.url, client, pump }),
                  },
                  markFresh
                );
                const next = Effect.gen(function* () {
                  const response = yield* call(path, { method: 'GET', headers }, markFresh);
                  if (response.status === 204) return yield* Effect.sleep('100 millis');
                  const pending = yield* Effect.tryPromise({
                    try: async signal => {
                      if (!response.body) throw new Error('missing live tool body');
                      const body = await readRequestBody(
                        Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0], { signal }),
                        7 * 65_536
                      );
                      if (body === undefined) throw new Error('live tool envelope exceeds limit');
                      const pending = parseJson(RelayRequest, body, 'live tool request');
                      if (Buffer.byteLength(pending.body) > 65_536) throw new Error('live tool body exceeds limit');
                      return pending;
                    },
                    catch: () => makeInfraError('invalid live tool request'),
                  });
                  const result = yield* forwardTool(endpoint, secret, pending);
                  yield* call(
                    path,
                    {
                      method: 'POST',
                      headers,
                      body: JSON.stringify({ id: pending.id, ...result }),
                    },
                    markFresh
                  );
                });
                return {
                  secret: client,
                  pump: Effect.forever(
                    next.pipe(
                      Effect.timeoutOrElse({
                        duration: '35 seconds',
                        orElse: () => Effect.fail(makeInfraError('live tool relay timed out')),
                      })
                    )
                  ).pipe(Effect.onError(() => close)),
                };
              })
          : undefined;
      return {
        ...(relay && { relay }),
        op: (name, args, body) =>
          Effect.gen(function* () {
            const response = yield* call(
              `${url}/${name}?${new URLSearchParams(args.map(arg => ['arg', arg]))}`,
              { method: 'POST', ...(body && { body: new Uint8Array(body) }) },
              markFresh
            );
            if (name === 'init') {
              const fresh = restarted;
              restarted = false;
              return new TextEncoder().encode(fresh ? 'fresh' : '');
            }
            if (response.headers.has(freshHeader)) return yield* makeInfraError(`the box restarted during ${name}`);
            return yield* Effect.tryPromise({
              try: () => response.arrayBuffer().then(b => new Uint8Array(b)),
              catch: e => makeInfraError(`box ${name} ${url}: ${(e as Error).message}`),
            });
          }),
        run: (argv, secrets, network, id) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const response = yield* call(
                `${url}/run?network=${network === 'proxy' ? (graph?.network ?? 'egress') : network}&id=${id}`,
                { method: 'POST', body: JSON.stringify({ argv, secrets }) },
                markFresh
              );
              if (response.headers.has(freshHeader))
                return yield* makeInfraError('the box restarted before the command ran');
              return Stream.fromReadableStream({
                evaluate: () => response.body!,
                onError: e => makeInfraError(`box run: ${(e as Error).message}`),
              }).pipe(
                Stream.decodeText(),
                Stream.splitLines,
                Stream.map(line => (line.startsWith(exitFrame) ? { code: Number(line.slice(exitFrame.length)) } : line))
              );
            })
          ),
      };
    })
  );
