import { getSha } from '../../hash.ts';
import { parseJson } from '../../read.ts';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { Cache, Cause, Duration, Effect, Layer, Queue, Schema, Stream } from 'effect';
import { isIP } from 'node:net';
import { isTemplateBranch } from '../../workflow.ts';
import type { Graph } from '../../folder.ts';
import {
  dependencyDirs,
  removeSharedMounts,
  isVolumeName,
  readSandboxSetup,
  readSetupInputKey,
  createSharedMounts,
  type SharedMount,
  packageManagerCacheEnv,
  readCacheWriteCount,
  runDockerCli,
  makeSandboxEnv,
  readSecretValues,
} from './env.ts';
import { ensureFreeDisk, writeEnvRefs } from './disk.ts';
import { startHeartbeat, waitForLock } from '../../owner.ts';
import { getCheckoutPaths, readWorktreeAdmin } from '../git.ts';
import { sandboxPaths, Runner } from '../../sandbox.ts';
import { engineRoot, isAgentBranch, makeHostEnv, readGit } from '../../git.ts';
import type { RunnerHost } from '../../plugin.ts';
import { type Checkout } from '../../types.ts';
import {
  type SandboxCommand,
  type CommandExit,
  dockerRunArgs,
  sandboxImage,
  makeInfraError,
  SandboxError,
} from '../../exec.ts';

const networks = { egress: 'agentgraph-sandbox', models: 'agentgraph-models' } as const;
const Names = Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String)));
const Networks = Schema.Record(Schema.String, Schema.Struct({ Aliases: Names, DNSNames: Names }));
const egress = 'http://egress:8888';
const bypass = (direct: string[], tools: SandboxCommand['tools']) =>
  [...direct, ...(tools ? [new URL(tools.url).hostname] : []), 'localhost', '127.0.0.1'].join(',');
const limits = { memory: '4g', cpus: '1.5', pids: '512' };

type Mount = { src: string; dst: string; readonly?: boolean };

const bind = ({ src, dst, readonly }: Mount) => {
  if (/[,\n"]/.test(src + dst) || ['/', '/run', '/var/run'].includes(src) || src.endsWith('docker.sock'))
    throw makeInfraError(`mount not allowed: ${src}`);
  return ['--mount', `type=bind,src=${src},dst=${dst}${readonly ? ',readonly' : ''}`];
};

const whyRoot = () =>
  process.getuid?.() === 0
    ? 'agentgraph refuses to run a container as root. Run it as a user in the docker group.'
    : undefined;

const user = () => {
  const why = whyRoot();
  if (why) throw makeInfraError(why);
  return `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;
};

export type CheckoutContainerSpec = {
  mounts: Mount[];
  sharedMounts?: SharedMount[];
  cache?: string;
  direct?: string[];
} & Pick<Graph, 'image' | 'network'>;

const volume = (name: string, dst: string, nocopy = false, readonly = false) => {
  if (!isVolumeName(name) || /[,\n"]/.test(dst)) throw makeInfraError(`volume name not allowed: ${name}`);
  return [
    '--mount',
    `type=volume,src=${name},dst=${dst}${nocopy ? ',volume-nocopy' : ''}${readonly ? ',readonly' : ''}`,
  ];
};

const scratch = Object.fromEntries(
  Object.entries(packageManagerCacheEnv).map(([k, v]) => [k, v.replace(/^\/cache/, '/tmp')])
);

const getMounts = (c: SandboxCommand, mounts: Mount[]): Mount[] => [
  { src: c.dir, dst: sandboxPaths.work, readonly: !!c.readonly },
  ...(c.home ? [{ src: c.home, dst: sandboxPaths.home }] : []),
  ...(c.graph ? [{ src: c.graph, dst: sandboxPaths.graph, readonly: true }] : []),
  ...(c.input ? [{ src: c.input, dst: sandboxPaths.input, readonly: true }] : []),
  ...(c.output ? [{ src: c.output, dst: sandboxPaths.output }] : []),
  ...mounts.flatMap(m =>
    c.input && m.dst === sandboxPaths.input
      ? []
      : [{ ...m, readonly: !!(m.readonly || (c.readonly && m.dst !== sandboxPaths.scratch)) }]
  ),
];

export const dockerArgs = (
  c: SandboxCommand,
  image: string,
  name: string,
  { mounts, sharedMounts = [], cache = '', network = 'egress', direct = [] }: CheckoutContainerSpec,
  size = limits
) => [
  ...dockerRunArgs,
  '--rm',
  '--init',
  '--name',
  name,
  '--network',
  c.network === 'proxy' ? networks[network] : c.network === 'open' ? 'bridge' : c.tools ? `${name}-tools` : 'none',
  '--read-only',
  '--tmpfs',
  `${sandboxPaths.tmp}:rw,exec,nosuid,nodev,size=1g`,
  '--user',
  user(),
  '--memory',
  c.limits?.memory ?? size.memory,
  '--memory-swap',
  c.limits?.memory ?? size.memory,
  '--cpus',
  String(c.limits?.cpus ?? size.cpus),
  '--pids-limit',
  size.pids,
  ...getMounts(c, mounts).flatMap(bind),
  ...(cache && !sharedMounts.some(l => l.dst === sandboxPaths.cache)
    ? volume(cache, sandboxPaths.cache, false, true)
    : []),
  ...sharedMounts.flatMap(l => volume(l.name, l.dst, true, c.readonly)),
  '--workdir',
  sandboxPaths.work,
  ...Object.entries(
    makeSandboxEnv(c, c.home ? sandboxPaths.home : sandboxPaths.tmp, {
      ...(cache &&
        (!c.readonly && sharedMounts.some(l => l.dst === sandboxPaths.cache) ? packageManagerCacheEnv : scratch)),
      ...(c.network === 'proxy' &&
        network === 'egress' && {
          HTTPS_PROXY: egress,
          HTTP_PROXY: egress,
          https_proxy: egress,
          http_proxy: egress,
          NO_PROXY: bypass(direct, c.tools),
          no_proxy: bypass(direct, c.tools),
        }),
    })
  ).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
  ...Object.keys(c.secrets ?? {}).flatMap(key => ['-e', key]),
  image,
  'sh',
  '-c',
  `"$@"; s=$?; { p=$(cat /sys/fs/cgroup/memory.peak) && echo && echo agentgraph-used $p $(grep -hw -e usage_usec -e oom_kill /sys/fs/cgroup/cpu.stat /sys/fs/cgroup/memory.events); } 2>/dev/null; exit $s`,
  'sh',
  c.cmd,
  ...c.args,
];

const readUsed = (line: string): CommandExit['used'] => {
  const m = /^agentgraph-used (\d+) usage_usec (\d+) oom_kill (\d+)$/.exec(line);
  if (!m) return undefined;
  const [peak = 0, cpu = 0, oom = 0] = m.slice(1).map(Number);
  return { peak, cpu: Math.round(cpu / 1000), ...(oom > 0 && { oom: true }) };
};

const docker = (args: string[]) =>
  Effect.tryPromise({ try: () => runDockerCli(args), catch: e => makeInfraError((e as Error).message) });

const locked = <A, E>(name: string, e: Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => waitForLock(name)),
    () => e,
    release => Effect.promise(release)
  );

const builds: Record<string, string> = { [sandboxImage]: 'sandbox', 'agentgraph-egress:local': 'egress' };

const ensureImage = (tag: string, fresh = false, say: (line: string) => void = () => {}) =>
  Effect.gen(function* () {
    const dir = builds[tag];
    const label = fresh && dir ? '{{index .Config.Labels "agentgraph.source"}}' : '{{.Id}}';
    const built = (yield* docker(['image', 'inspect', '--format', label, tag]).pipe(
      Effect.catch(e => (/no such image/i.test(e.detail) ? Effect.succeed('') : Effect.fail(e)))
    )).trim();
    if (!dir)
      return built
        ? false
        : yield* new SandboxError({
            reason: 'host',
            detail: tag.startsWith('sha256:')
              ? `Pinned image ${tag} is missing. Rebuild or pull the original image to restore this ID before resuming.`
              : `The image ${tag} is missing on the runner host. Run \`docker pull ${tag}\` there.`,
          });
    const source = join(engineRoot, 'infra', 'local', dir);
    const files = readdirSync(source, { withFileTypes: true }).filter(f => f.isFile());
    const digest = getSha(
      Buffer.concat(files.flatMap(f => [Buffer.from(f.name), readFileSync(join(source, f.name))])),
      12
    );
    if (fresh ? built === digest : built) return false;
    say(`building ${tag}`);
    yield* docker(['build', '-q', '--label', `agentgraph.source=${digest}`, '-t', tag, source]).pipe(
      Effect.mapError(
        e =>
          new SandboxError({
            reason: 'host',
            detail: `Building ${tag} failed on the runner host: ${e.detail}\nFix that, then run \`docker build -t ${tag} ${source}\` there.`,
          })
      )
    );
    return true;
  });

const checkedImages = new Map<string, NonNullable<Checkout['image']>['packages']>();

const parseGlobalPackages = (text: string) => {
  try {
    const found: { dependencies?: Record<string, { version?: unknown }> } = JSON.parse(text);
    return Object.fromEntries(
      Object.entries(found.dependencies ?? {}).flatMap(([name, { version }]) =>
        typeof version === 'string' ? [[name, version]] : []
      )
    );
  } catch {
    return {};
  }
};

const runImageProbe = (id: string, command: string) =>
  Effect.gen(function* () {
    const uid = yield* Effect.try({ try: user, catch: error => error as SandboxError });
    const name = `agentgraph-image-${randomBytes(6).toString('hex')}`;
    return yield* docker([
      ...dockerRunArgs,
      '--rm',
      '--name',
      name,
      '--network',
      'none',
      '--read-only',
      '--user',
      uid,
      '--tmpfs',
      '/tmp:rw,exec,nosuid,nodev,size=64m',
      '--workdir',
      '/tmp',
      '-e',
      'HOME=/tmp',
      '--memory',
      limits.memory,
      '--memory-swap',
      limits.memory,
      '--cpus',
      limits.cpus,
      '--pids-limit',
      limits.pids,
      id,
      'sh',
      '-c',
      command,
    ]).pipe(
      Effect.timeoutOrElse({
        duration: '10 seconds',
        orElse: () => Effect.fail(makeInfraError(`image ${id} did not run the command probe`)),
      }),
      Effect.onError(() =>
        docker(['rm', '-f', name]).pipe(
          Effect.catch(e => Effect.sync(() => console.error(`1 skipped image probe cleanup: ${e.detail}`)))
        )
      )
    );
  });

export const readImage = (graph: Pick<Graph, 'image'> = {}, fallback = sandboxImage, override?: string) =>
  Effect.gen(function* () {
    if ([override, graph.image, fallback].some(value => value !== undefined && typeof value !== 'string'))
      return yield* new SandboxError({ reason: 'host', detail: 'Image references must be strings.' });
    const tag = override ?? graph.image ?? fallback;
    yield* locked('images', ensureImage(tag));
    const id = yield* docker(['image', 'inspect', '--format', '{{.Id}}', tag]);
    if (!checkedImages.has(id)) {
      if ((yield* runImageProbe(id, 'printf agentgraph-command-ready')) !== 'agentgraph-command-ready')
        return yield* new SandboxError({
          reason: 'host',
          detail: `Image ${id} must run supplied commands directly; check its entrypoint.`,
        });
      const listed = yield* runImageProbe(id, 'npm ls -g --json --depth=0 2>/dev/null; true').pipe(
        Effect.catch(() => Effect.succeed(''))
      );
      checkedImages.set(id, parseGlobalPackages(listed));
    }
    return { id, packages: checkedImages.get(id) ?? {} };
  });

const findMissingModelHosts = (hosts: string[]) =>
  Effect.gen(function* () {
    if (hosts.length === 0) return [];
    const filters = Object.values(networks).flatMap(n => ['--filter', `network=${n}`]);
    const ids = (yield* docker(['ps', '-q', ...filters])).split('\n').filter(Boolean);
    const lines = ids.length
      ? yield* docker(['inspect', '--format', '{{json .NetworkSettings.Networks}}', ...ids])
      : '';
    const answered = new Set(
      lines
        .split('\n')
        .filter(Boolean)
        .flatMap(line =>
          Object.entries(parseJson(Networks, line, 'docker inspect networks'))
            .filter(([name]) => (Object.values(networks) as string[]).includes(name))
            .flatMap(([, n]) => [...(n.Aliases ?? []), ...(n.DNSNames ?? [])])
        )
    );
    return hosts.filter(h => !answered.has(h));
  });

const checked = new Set<string>();
const sayHost = (line: string) => console.error(`sandbox  ${line}`);

export const ensureDockerHost = (o: Pick<RunnerHost, 'image' | 'direct' | 'data'>) =>
  Effect.gen(function* () {
    const key = JSON.stringify([o.image, o.direct, o.data]);
    if (checked.has(key)) return;
    const root = whyRoot();
    if (root) return yield* makeInfraError(root);
    const missing = yield* findMissingModelHosts((o.direct ?? []).filter(host => !host.includes('.')));
    if (missing.length)
      return yield* makeInfraError(
        [
          `Nothing answers to ${missing.join(' or ')} on the sandbox network, so sessions cannot reach a model.`,
          'Start the model stack with `npm run up` in the agentgraph checkout (infra/local/README.md), or pick another provider.',
        ].join('\n')
      );
    const version = yield* Effect.mapError(docker(['version', '--format', '{{.Server.Version}}']), () =>
      makeInfraError(
        "agentgraph runs the repo's code only in a container, and docker is not running.\nStart Docker Desktop, colima or podman (DOCKER_HOST), or pick another runner with --runner."
      )
    );
    yield* locked(
      'images',
      Effect.gen(function* () {
        const has = (args: string[]) =>
          docker(args).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false)
          );
        const made = [
          ['sandbox', networks.egress, true],
          ['models', networks.models, true],
          ['egress', 'agentgraph-egress', false],
        ] as const;
        for (const [key, name, internal] of made)
          if (!(yield* has(['network', 'inspect', name])))
            yield* docker([
              ...`network create --label com.docker.compose.project=agentgraph --label com.docker.compose.network=${key}`.split(
                ' '
              ),
              ...(internal ? ['--internal'] : []),
              name,
            ]);
        if ((o.image ?? sandboxImage) === sandboxImage) yield* ensureImage(sandboxImage, true, sayHost);
        if (yield* ensureImage('agentgraph-egress:local', true, sayHost)) yield* has(['rm', '-f', 'agentgraph-egress']);
        const containers = yield* docker([
          'network',
          'inspect',
          '--format',
          '{{range .Containers}}{{.Name}} {{end}}',
          networks.egress,
        ]);
        if (!containers.includes('egress') && !(yield* has(['start', 'agentgraph-egress']))) {
          const extra = join(o.data, 'egress');
          yield* Effect.promise(() => mkdir(extra, { recursive: true }));
          const flags = `run -d --name agentgraph-egress --restart unless-stopped --read-only --tmpfs /tmp:size=1m
        --cap-drop ALL --security-opt no-new-privileges:true --memory 128m --pids-limit 512 --network ${networks.egress}
        --network-alias egress`;
          yield* docker([
            ...flags.split(/\s+/),
            ...bind({ src: extra, dst: '/etc/agentgraph/egress', readonly: true }),
            'agentgraph-egress:local',
          ]);
        }
        yield* has(['network', 'connect', 'agentgraph-egress', 'agentgraph-egress']);
      })
    );
    sayHost(`docker ${version}`);
    checked.add(key);
  });

const start = (args: string[], secrets: SandboxCommand['secrets'], name: string, on: (chunk: string) => void) => {
  const env = makeHostEnv(readSecretValues(secrets));
  const child = spawn('docker', args, { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  child.stdout.setEncoding('utf8').on('data', on);
  child.stderr.setEncoding('utf8').on('data', on);
  const closed = new Promise<number>(done => {
    child.once('error', () => done(127));
    child.once('close', code => done(code ?? 137));
  });
  const stop = () =>
    Effect.promise(async () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {}
      await runDockerCli(['rm', '-f', name]).catch(() => '');
      return closed;
    });
  return { closed, stop };
};

const timeout = (c: SandboxCommand) => () =>
  new SandboxError({ reason: 'timeout', detail: `no exit after ${c.minutes} minutes` });

const readTrustedCommits = (mirror: string, local: boolean, workflows: Graph['workflows'] = {}) => {
  const templates = Object.values(workflows).flatMap(w => w.branch ?? []);
  const bases = Object.values(workflows).flatMap(w =>
    w.base && !/[{}]/.test(w.base) && !isAgentBranch(w.base) && !templates.some(t => isTemplateBranch(t, w.base!))
      ? [w.base]
      : []
  );
  return Effect.forEach([local ? 'HEAD' : 'refs/remotes/origin/HEAD', ...bases.map(b => `refs/heads/${b}`)], name =>
    readGit({ GIT_DIR: mirror }, ['rev-parse', '--verify', '--quiet', `${name}^{commit}`]).pipe(
      Effect.orElseSucceed(() => '')
    )
  );
};

export const dockerRunner = (o: RunnerHost): Layer.Layer<Runner> =>
  Layer.effect(
    Runner,
    Effect.gen(function* () {
      const image = o.image ?? sandboxImage;
      const cache = o.cache ?? 'agentgraph-cache';
      const roomy = (base: string) =>
        Effect.tryPromise({
          try: () => ensureFreeDisk({ dir: o.data, ...(cache && { image: base }) }),
          catch: e => makeInfraError((e as Error).message),
        });
      const made = new Map<string, CheckoutContainerSpec>();
      const internal = yield* Cache.make({
        capacity: 8,
        lookup: (network: string) =>
          docker(['network', 'inspect', '--format', '{{.Internal}}', network]).pipe(
            Effect.filterOrFail(
              internal => internal === 'true',
              () => makeInfraError(`the ${network} network is not internal`)
            )
          ),
      });

      const tools = yield* Effect.cached(
        process.platform === 'linux'
          ? Effect.flatMap(
              docker(['network', 'inspect', '--format', '{{json .IPAM.Config}}', 'agentgraph-egress']),
              text =>
                Effect.try({
                  try: () => {
                    const routes = Schema.decodeUnknownSync(
                      Schema.Array(Schema.Struct({ Gateway: Schema.String, Subnet: Schema.String }))
                    )(JSON.parse(text));
                    const route = routes.find(entry => isIP(entry.Gateway) === 4);
                    if (!route) throw new Error('the egress network has no IPv4 host gateway');
                    return { host: route.Gateway, subnet: route.Subnet };
                  },
                  catch: error => makeInfraError(String(error)),
                })
            )
          : Effect.succeed({ host: '127.0.0.1', subnet: '127.0.0.0/8' })
      );

      const prepare = (c: SandboxCommand) =>
        Effect.gen(function* () {
          const box = made.get(c.dir) ?? { mounts: [] };
          yield* roomy(box.image ?? image);
          if (c.network === 'proxy') yield* Cache.get(internal, networks[box.network ?? 'egress']);
          const name = `agentgraph-${randomBytes(6).toString('hex')}`;
          if (c.tools) {
            const endpoint = yield* Effect.try({
              try: () => new URL(c.tools!.url),
              catch: error => makeInfraError(String(error)),
            });
            const relay = `agentgraph-tools-${randomBytes(6).toString('hex')}`;
            const alone = c.network === 'none' && `${name}-tools`;
            const owned = `agentgraph.layer=${startHeartbeat()}`;
            if (alone)
              yield* Effect.acquireRelease(
                docker([
                  'network',
                  'create',
                  '--label',
                  'com.docker.compose.project=agentgraph',
                  '--label',
                  owned,
                  '--internal',
                  alone,
                ]),
                () => docker(['network', 'rm', alone]).pipe(Effect.orElseSucceed(() => ''))
              );
            yield* Effect.acquireRelease(Effect.succeed(relay), name =>
              docker(['rm', '-f', name]).pipe(Effect.orElseSucceed(() => ''))
            );
            yield* docker([
              ...dockerRunArgs,
              '-d',
              '--rm',
              '--name',
              relay,
              '--label',
              owned,
              '--network',
              'agentgraph-egress',
              '--add-host',
              `host.docker.internal:${c.tools.host === '127.0.0.1' ? 'host-gateway' : c.tools.host}`,
              '--read-only',
              '--memory',
              '32m',
              '--pids-limit',
              '64',
              '--entrypoint',
              'socat',
              'agentgraph-egress:local',
              `TCP-LISTEN:${endpoint.port},fork,reuseaddr`,
              `TCP:host.docker.internal:${endpoint.port}`,
            ]).pipe(Effect.uninterruptible);
            yield* docker([
              'network',
              'connect',
              '--alias',
              endpoint.hostname,
              alone || networks[box.network ?? 'egress'],
              relay,
            ]);
          }
          const args = yield* Effect.try({
            try: () => dockerArgs(c, box.image ?? image, name, { ...box, direct: o.direct ?? [] }),
            catch: e => e as SandboxError,
          });
          yield* Effect.tryPromise({
            try: async () => {
              const mounts = getMounts(c, box.mounts);
              const destinations = [...mounts, ...(box.sharedMounts ?? [])];
              for (const mount of destinations) {
                const parent = destinations
                  .filter(m => mount.dst.startsWith(`${m.dst}/`))
                  .toSorted((a, b) => b.dst.length - a.dst.length)[0];
                if (parent && 'src' in parent) {
                  let path = parent.src;
                  for (const part of mount.dst.slice(parent.dst.length + 1).split('/')) {
                    if (part === '..' || part === '.') throw new Error(`invalid mountpoint: ${mount.dst}`);
                    path = join(path, part);
                    await mkdir(path, { recursive: true });
                    if ((await lstat(path)).isSymbolicLink()) throw new Error(`symlink mountpoint: ${path}`);
                  }
                }
              }
            },
            catch: e => makeInfraError((e as Error).message),
          });
          return { name, args };
        });

      const lines = (c: SandboxCommand) =>
        Stream.unwrap(
          Effect.map(prepare(c), ({ name, args }) => {
            let code = 0;
            let tail = '';
            let measured: CommandExit['used'];
            return Stream.callback<string, SandboxError>(queue =>
              Effect.acquireRelease(
                Effect.sync(() => {
                  const proc = start(args, c.secrets, name, chunk => {
                    tail = (tail + chunk).slice(-2000);
                    Queue.offerUnsafe(queue, chunk);
                  });
                  void proc.closed.then(closed => {
                    code = closed;
                    return code === 125
                      ? Queue.failCauseUnsafe(
                          queue,
                          Cause.fail(makeInfraError(`docker could not start the container: ${tail.trim()}`))
                        )
                      : Queue.endUnsafe(queue);
                  });
                  return proc;
                }),
                proc => proc.stop()
              )
            ).pipe(
              Stream.splitLines,
              Stream.mapAccum(
                () => false,
                (blank, line) => {
                  const used = readUsed(line);
                  if (used) {
                    measured = used;
                    return [false, []];
                  }
                  const held = blank ? [''] : [];
                  return line === '' ? [true, held] : [false, [...held, line]];
                },
                { onHalt: blank => (blank ? [''] : []) }
              ),
              Stream.concat(Stream.sync(() => ({ code, ...(measured && { used: measured }) }))),
              Stream.interruptWhen(
                Effect.andThen(Effect.sleep(Duration.minutes(c.minutes)), Effect.failSync(timeout(c)))
              )
            );
          })
        );

      const open = (work: Parameters<Runner['Service']['open']>[0], graph?: Parameters<Runner['Service']['open']>[1]) =>
        Effect.gen(function* () {
          const found = yield* readImage(graph, image);
          const box = found.id;
          const { scratch } = getCheckoutPaths(o.data, basename(work.dir));
          const base = work.base;
          const prepared = base
            ? yield* Effect.gen(function* () {
                const mirror = work.git.GIT_DIR;
                const rev = work.head ?? base;
                yield* roomy(box);
                const setup = graph?.setup?.includes('AGENTGRAPH_DIR') ? undefined : graph?.setup;
                const { cache: repoCache, env } =
                  graph && cache && !graph.readonly
                    ? yield* Effect.gen(function* () {
                        const local = mirror !== join(o.data, 'mirror.git');
                        const trusted = yield* readTrustedCommits(mirror, local, graph.workflows);
                        const origin = yield* readGit({ GIT_DIR: mirror }, ['config', 'remote.origin.url']);
                        return yield* Effect.tryPromise({
                          try: () =>
                            readSandboxSetup({
                              repo: graph.repo ?? '',
                              origin: URL.canParse(origin) ? origin : resolve(origin),
                              image: box,
                              git: mirror,
                              base,
                              cache,
                              trusted: trusted.filter(Boolean),
                              ...(setup && { setup }),
                              ...(graph.toolchain && { toolchain: graph.toolchain }),
                            }),
                          catch: e => makeInfraError((e as Error).message),
                        });
                      })
                    : { cache: '', env: undefined };
                yield* Effect.sync(() =>
                  writeEnvRefs(o.data, [...(repoCache ? [repoCache] : []), ...(env ? [env.image] : [])])
                );
                const match = env
                  ? yield* Effect.promise(() =>
                      readSetupInputKey(mirror, rev, env.mode).then(
                        i => i === env.inputs,
                        () => false
                      )
                    )
                  : false;
                const sharedMounts = repoCache
                  ? yield* Effect.acquireRelease(
                      Effect.tryPromise({
                        try: async () =>
                          createSharedMounts(
                            env ?? { image: box, outputs: [] },
                            basename(work.dir),
                            work.dir,
                            await dependencyDirs(mirror, rev),
                            repoCache
                          ),
                        catch: e => makeInfraError((e as Error).message),
                      }),
                      mounts => Effect.promise(() => removeSharedMounts(mounts))
                    )
                  : [];
                const admin = yield* Effect.try({
                  try: () => readWorktreeAdmin(mirror, work.dir),
                  catch: e => makeInfraError((e as Error).message),
                });
                return {
                  image: env?.image ?? box,
                  cache: repoCache,
                  sharedMounts,
                  mounts: [
                    { src: dirname(dirname(admin)), dst: dirname(dirname(admin)), readonly: true },
                    { src: admin, dst: admin },
                  ],
                  checkout: {
                    ...(env?.complete && setup && !work.saved && match && { ready: true }),
                    ...(env && { env: { key: env.key, mode: env.mode, match } }),
                    written: () => readCacheWriteCount(sharedMounts, env?.image ?? box),
                  },
                };
              })
            : undefined;
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              made.set(work.dir, {
                image: prepared?.image ?? box,
                ...(prepared && { cache: prepared.cache }),
                ...(graph?.network !== undefined && { network: graph.network }),
                sharedMounts: prepared?.sharedMounts ?? [],
                mounts: [
                  ...(prepared?.mounts ?? []),
                  { src: work.input, dst: sandboxPaths.input, readonly: true },
                  { src: scratch, dst: sandboxPaths.scratch },
                ],
              })
            ),
            () => Effect.sync(() => made.delete(work.dir))
          );
          return { lines, tools: () => tools, image: found, ...prepared?.checkout };
        });

      return { open };
    })
  );
