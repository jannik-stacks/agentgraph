import { makeSubject } from '../src/event.ts';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { findIssueDir } from '../examples/plugins/trackers/folder.ts';
import { Effect, Layer } from 'effect';
import { readCredential, type RunCommandCall } from '../src/command.ts';
import { makeSandbox } from '../src/mirror.ts';
import { RunCommand, runRequest } from '../src/requests.ts';
import type { Engine, HookContext, PluginContext } from '../src/plugin.ts';
import { local } from '../src/plugins/runners.ts';
import { makeSharedRunner } from '../src/plugins/runners/serve.ts';
import { makeSubjectHandlers } from '../src/plugins/subjects.ts';
import type { Runner } from '../src/sandbox.ts';
import type { RunRecord } from '../src/types.ts';

export const makeTestContext = <S = undefined>(settings?: S): PluginContext<S> => ({
  settings: settings as S,
  env: {},
  files: { dir: tmpdir(), read: async () => undefined, write: async () => {} },
  log: () => {},
});

export const unusedEngine = new Proxy({} as Engine, {
  get: (_, name) => () => Promise.reject(new Error(`engine ${String(name)} is unused here`)),
});

export const runInProcess: RunCommandCall = (payload, signal) =>
  runRequest(RunCommand._tag, RunCommand, 'encode', payload, encoded =>
    local().handles!['command.run']!.hook(encoded, {
      ...makeTestHookContext(),
      signal,
      need: async (_, asked) =>
        readCredential((asked as { reference: string }).reference, { caller: 'local', signal }, 'local'),
    })
  );

export const serveSandbox = (o: Omit<Parameters<typeof makeSandbox>[0], 'run'>, runner: Layer.Layer<Runner>) =>
  makeSandbox({ ...o, run: runInProcess }).pipe(Layer.provide(makeSharedRunner(runner)));

export const makeTestHookContext = <S = undefined>(
  settings?: S,
  write: HookContext<S>['write'] = async (_, proposal) => ({ proposal, ok: true })
): HookContext<S> => ({
  ...makeTestContext(settings),
  repo: 'acme/app',
  meta: { read: () => undefined },
  signal: new AbortController().signal,
  key: undefined,
  claim: async () => undefined,
  write,
  caller: 'engine',
  subject: { plugin: 'tracker', id: '7' },
  operation: 'test',
  handled: [],
  need: async request => {
    throw new Error(`no handler for ${request}`);
  },
  readInstances: async () => [],
});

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
