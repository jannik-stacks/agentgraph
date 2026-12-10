import { makeSubject } from '../src/event.ts';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { findIssueDir } from '../examples/plugins/trackers/folder.ts';
import { Effect, Layer, type Schema, type Scope } from 'effect';
import { readCredential, type RunCommandCall } from '../src/command.ts';
import gitPlugin from '../src/plugins/git.ts';
import { definePlugin, makeHandler, type RequestHost } from '../src/define.ts';
import { engineRequests, makeDispatch, makeHandlers } from '../src/dispatch.ts';
import { engine, type PluginRequest, RunCommand, ReplayCommand, runRequest } from '../src/requests.ts';
import { type PluginContext, readPlugins } from '../src/plugin.ts';
import { makeSharedRunner, runRunnerCommand, readRunnerOutput } from '../src/plugins/runners/serve.ts';
import { makeSubjectHandlers } from '../src/plugins/subjects.ts';
import type { SandboxRunner } from '../src/runner.ts';
import { makeSandbox } from '../src/sandbox.ts';
import { makeRunnerCall } from '../src/services.ts';
import { ReadCheckoutToken, ReadTracker } from '../src/subjects.ts';
import type { RunRecord } from '../src/record.ts';

export const makeTestContext = <S = undefined>(settings?: S): PluginContext<S> => ({
  settings: settings as S,
  env: {},
  files: { dir: tmpdir(), read: async () => undefined, write: async () => {} },
  log: () => {},
});

type FakeEngine = Partial<Record<keyof typeof engine, (input: never) => unknown>>;

const defaultEngineRequests = { ...engineRequests };

export const defineFakeEngine = (handlers: FakeEngine) =>
  Object.assign(
    engineRequests,
    defaultEngineRequests,
    Object.assign(
      {},
      ...Object.entries(handlers).map(([name, run]) =>
        makeHandler(engine[name as keyof typeof engine], (async (input: never) => run(input)) as never)
      )
    )
  );

export const fakeCall = (handlers: FakeEngine) =>
  (async (request: PluginRequest, input: unknown) => {
    const run = Object.entries(handlers).find(([name]) => engine[name as keyof typeof engine] === request)?.[1];
    if (!run) throw new Error(`${request._tag} is unused here`);
    return run(input as never);
  }) as RequestHost['call'];

export const unusedCall = fakeCall({});

export const callAs = (plugin: string) =>
  makeDispatch(makeHandlers([]), () => makeTestHookContext())(plugin, {
    caller: plugin,
    subject: undefined,
    operation: 'test',
  }).call;

export const runInProcess: RunCommandCall = (payload, signal) =>
  runRequest(RunCommand._tag, RunCommand, 'encode', payload, encoded =>
    makeHandler(RunCommand, runRunnerCommand)['command.run']!.hook(encoded, {
      ...makeTestHookContext(),
      signal,
      call: (async (_: unknown, asked: { reference: string }) =>
        readCredential(asked.reference, { caller: 'local', signal }, 'local')) as never,
    })
  );

export type GitOrigin = {
  data: string;
  origin: string;
  mirror?: string;
  push?: string;
  token?: () => Promise<Readonly<Record<string, string>>>;
};

export const openGitRequests = ({ data, token, ...read }: GitOrigin) => {
  const origin = definePlugin({
    name: 'origin',
    handles: [ReadTracker, ...(token ? [ReadCheckoutToken] : [])],
    hooks: { 'tracker.read': async () => read, ...(token && { 'checkout.token': token }) },
  });
  const registry = readPlugins([gitPlugin, origin]);
  return (signal?: AbortSignal): Pick<RequestHost, 'call'> => ({
    call: (async (request, input) =>
      (await registry)
        .openRequests('engine', { data, env: {}, tracker: { plugin: 'origin' } }, signal)
        .call(request, input)) as RequestHost['call'],
  });
};

export const serveSandbox = (o: GitOrigin, runner: Effect.Effect<SandboxRunner, never, Scope.Scope>) =>
  Layer.unwrap(
    Effect.map(makeSharedRunner(runner), runner =>
      makeSandbox({
        openRequests: openGitRequests(o),
        run: makeRunnerCall(runInProcess),
        readOutput: makeRunnerCall((payload: typeof ReplayCommand.payloadSchema.Type, signal) =>
          runRequest(ReplayCommand._tag, ReplayCommand, 'encode', payload, encoded =>
            makeHandler(ReplayCommand, readRunnerOutput)['command.replay']!.hook(encoded, {
              ...makeTestHookContext(),
              signal,
            })
          )
        ),
        runner,
      })
    )
  );

export const makeTestHookContext = (
  settings?: unknown,
  write: NonNullable<RequestHost['write']> = async (_, proposal) => ({ proposal, ok: true })
): RequestHost => ({
  ...makeTestContext(settings),
  repo: 'acme/app',
  signal: new AbortController().signal,
  key: undefined,
  claim: async () => undefined,
  write,
  caller: 'engine',
  subject: { plugin: 'tracker', id: '7' },
  operation: 'test',
  call: unusedCall,
});

export const serveTestTool = async <I>(
  input: Schema.Codec<I, unknown>,
  run: (input: I, context: Pick<RequestHost, 'readFile' | 'signal'>) => Promise<unknown>,
  lookup = async () => {}
) => {
  const registry = await readPlugins([
    definePlugin({ name: 'fixture', tools: { tool: { description: 'Test', input, run } } }),
  ]);
  const view = makeRun({ id: 'r1', subject: makeIssueSubject(7), started: '2026-12-05T00:00:00.000Z' });
  return {
    entry: registry.tools['fixture.tool']!,
    context: {
      run: { id: 'r1' },
      open: (plugin: string, operation: string, signal: AbortSignal) => {
        const host = registry.openRequests(plugin, { data: tmpdir(), env: {} }, signal, undefined, operation);
        const call = (async (request: PluginRequest, payload: never) =>
          request === engine.readRun
            ? lookup().then(() => ({ run: view }))
            : host.call(request, payload)) as RequestHost['call'];
        return { ...host, call };
      },
    },
  };
};

export const makeTestTracker = (name: string, number: number) => ({
  name,
  handles: makeSubjectHandlers({
    read: () => Effect.die('unused'),
    find: () => Effect.succeed([{ number, title: '', body: '', state: 'open', labels: [], author: name, url: '' }]),
    events: () => Effect.succeed([]),
    base: () => Effect.succeed('main'),
  }),
});

export const makeIssueSubject = (n: number) => makeSubject({ plugin: 'folder' }, n);

export const makeRun = (run: Partial<RunRecord> & Pick<RunRecord, 'id'>): RunRecord => ({
  workflow: 'issue',
  step: 'triage',
  status: 'done',
  tries: 0,
  rounds: {},
  sessions: {},
  started: '',
  ...run,
});

export const isPidRunning = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

export const tmp = (name: string) => mkdtempSync(join(tmpdir(), `agentgraph-${name}-`));

export const issuePath = (dir: string, n: number, name = 'issue.md') => join(findIssueDir(dir, n), name);

export const writeIssueAt = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

export const appendIssueAt = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, text);
};

export const findStatus = (dir: string, n: number) => {
  const at = findIssueDir(dir, n);
  return existsSync(join(at, 'issue.md')) ? relative(dir, dirname(at)) : undefined;
};

export const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

export const write = (root: string, files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
};

export const commit = (cwd: string, files: Record<string, string>) => {
  write(cwd, files);
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'c');
  return git(cwd, 'rev-parse', 'HEAD');
};

export const change = (before: Record<string, string>, after: Record<string, string> = {}, remove: string[] = []) => {
  const dir = tmp('change');
  git(dir, 'init', '-q', '-b', 'main');
  write(dir, { '.gitignore': 'node_modules/\n', ...before });
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'base');
  const base = git(dir, 'rev-parse', 'HEAD');
  write(dir, after);
  for (const path of remove) rmSync(join(dir, path));
  return { dir, base };
};

export const runScript = (
  path: string,
  { dir, base }: { dir: string; base?: string },
  args: string[] = [],
  env: Record<string, string> = {}
) => {
  const result = spawnSync(process.execPath, [path, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: tmpdir(),
      TMPDIR: tmpdir(),
      ...(base && { AGENTGRAPH_BASE: base }),
      ...env,
    },
  });
  return { ok: result.status === 0, out: `${result.stdout}${result.stderr}`.trim() };
};

export const importPlugin = async (module: URL): Promise<unknown> => (await import(module.href)).default;

export const writePlugin = (name: string, source: string) => {
  const file = join(tmp(`plugin-${name}`), `${name}.ts`);
  writeFileSync(file, source);
  return importPlugin(pathToFileURL(file));
};
