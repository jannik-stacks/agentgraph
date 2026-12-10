import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Effect } from 'effect';
import { runActions } from '../src/actions.ts';
import { makeRun, tmp } from './kit.ts';

export const studioDir = join(import.meta.dirname, '..', 'studio');

export const startOutputOwner = async (mode = 'lines') => {
  const data = tmp('output');
  mkdirSync(join(data, 'r1'));
  writeFileSync(join(data, 'r1', 'run.json'), JSON.stringify(makeRun({ id: 'r1', status: 'running' })));
  writeFileSync(
    join(data, 'r1', 'trace.jsonl'),
    JSON.stringify({
      at: new Date().toISOString(),
      step: 'triage',
      command: 'command',
    }) + '\n'
  );
  const child = fork(new URL('./fixtures/output-owner.ts', import.meta.url), [data, mode], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const messages: { kind: string; at?: number; executions?: number }[] = [];
  const waiting = new Set<() => void>();
  const failures: string[] = [];
  child.stderr!.on('data', chunk => failures.push(String(chunk)));
  child.on('message', message => {
    messages.push(message as (typeof messages)[number]);
    for (const ready of waiting) ready();
  });
  child.on('exit', () => {
    for (const ready of waiting) ready();
  });
  const wait = (kind: string, at?: number) =>
    new Promise<(typeof messages)[number]>((resolve, reject) => {
      const ready = () => {
        const found = messages.find(message => message.kind === kind && (at === undefined || message.at === at));
        if (found || child.exitCode !== null) {
          waiting.delete(ready);
          if (found) resolve(found);
          else reject(new Error(failures.join('') || `owner exited ${child.exitCode}`));
        }
      };
      waiting.add(ready);
      ready();
    });
  await wait('ready');
  return { data, child, wait };
};

const importFile = <T>(file: string, query = ''): Promise<T> =>
  import(/* @vite-ignore */ pathToFileURL(file).href + query) as Promise<T>;

export const studioModule = <T>(path: string) => importFile<T>(join(studioDir, 'src', path));

export const studioDependency = <T>(name: string) =>
  importFile<T>(createRequire(join(studioDir, 'package.json')).resolve(name));

let configs = 0;

// UNEXPECTED: servers sharing the config's cache folder rewrite each other's prebundled deps and send reloads.
export const createStudioServer = async (include: string[] = []) => {
  const { createServer, mergeConfig } = await import(
    pathToFileURL(join(studioDir, 'node_modules/vite/dist/node/index.js')).href
  );
  const { default: config } = await importFile<{ default: object }>(
    join(studioDir, 'vite.config.ts'),
    `?server=${++configs}`
  );
  return createServer(
    mergeConfig(config, {
      configFile: false,
      root: studioDir,
      cacheDir: mkdtempSync(join(tmpdir(), 'agentgraph-vite-')),
      optimizeDeps: { noDiscovery: true, include },
      server: { port: 0, strictPort: false, warmup: { clientFiles: [] }, watch: { usePolling: true } },
      logLevel: 'silent',
    })
  );
};

export const startStudioServer = async () => {
  const server = await createStudioServer();
  await server.listen();
  const base: string = server.resolvedUrls.local[0].replace(/\/$/, '');
  return { server, base };
};

export const runStudioAction = <A, E>(url: string, use: Parameters<typeof runActions<A, E>>[2]) =>
  Effect.runPromise(runActions(url, fetch, use));
