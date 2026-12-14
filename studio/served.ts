import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ViteDevServer } from 'vite';
import { readRealPath } from '../src/instance.ts';
import type { Instance } from '../src/settings.ts';
import type * as InstanceModule from '../src/instance.ts';
import type * as MainModule from '../src/main.ts';
import type * as HarnessesModule from '../src/harnesses.ts';
import type * as ServicesModule from '../src/services.ts';
import type * as EngineModule from '../src/engine.ts';
import type * as TrackerModule from '../src/trackers.ts';
import type { Graph } from '../src/folder.ts';
import type { Problem } from '../src/workflow.ts';

export type ServedGraph = {
  name: string;
  title: string;
  dir?: string;
  data?: string;
  config?: string;
  files: string[];
  local: boolean;
  verbs: string[];
  graph?: Graph;
  host?: ReturnType<typeof EngineModule.makeInstanceHost>;
  close?: () => Promise<unknown>;
  problems: Problem[];
};

const root = new URL('../', import.meta.url);
export const writeJson = (res: ServerResponse, value: unknown, status = 200) => {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(value));
};

export const readModule = <T>(path: string): Promise<T> => import(new URL(path, root).href);

const makeServedHost = async (
  data: string,
  graph?: Graph,
  tracker?: Parameters<typeof EngineModule.makeInstanceHost>[1]
) => {
  const { makeInstanceHost } = await readModule<typeof EngineModule>('src/engine.ts');
  return makeInstanceHost({ data, ...(graph && { checks: graph.checks }) }, tracker);
};

export const readQuery = (req: IncomingMessage) => new URL(req.url ?? '/', 'http://studio').searchParams;

export type StudioInstances = { root: string; names: string[]; graph?: string };

const loadGraph = async (
  dir: string,
  instance: Instance | undefined,
  scope: Pick<Awaited<ReturnType<typeof MainModule.readInstanceEnv>>, 'settings'>
) => {
  const { Effect, Result } = await import('effect');
  const { readConfiguredGraph } = await readModule<typeof HarnessesModule>('src/harnesses.ts');
  const loaded = await Effect.runPromise(Effect.result(readConfiguredGraph(dir, scope.settings, instance)));
  return Result.isSuccess(loaded) ? { graph: loaded.success, problems: [] } : { problems: loaded.failure.problems };
};

const readChoice = () => JSON.parse(process.env.AGI_STUDIO_HARNESS_CHOICE ?? '{}');

const readInstanceServed = async ({ root, graph: explicit }: StudioInstances, name: string): Promise<ServedGraph> => {
  const { readInstance, ensureInstanceGraph } = await readModule<typeof InstanceModule>('src/instance.ts');
  const { readInstanceEnv } = await readModule<typeof MainModule>('src/main.ts');
  const { makeTrackerSetup, readConfiguredPlugins } = await readModule<typeof ServicesModule>('src/services.ts');
  const files = [join(root, name, 'instance.yaml')];
  let data: string | undefined;
  let close: ServedGraph['close'];
  try {
    const instance = readInstance(root, name);
    if (!instance) throw new Error(`there is no instance ${name} under ${root}`);
    data = instance.data;
    if (instance.env) files.push(instance.env);
    const scope = await readInstanceEnv(instance, readChoice());
    const current = scope.settings;
    const { config } = current;
    const known = current.graph ? await loadGraph(current.graph, instance, scope) : undefined;
    const registry = known?.graph?.registry ?? (await readConfiguredPlugins(config));
    close = registry.close;
    const setup = await makeTrackerSetup(current, registry);
    if (setup.mirror && !existsSync(setup.mirror))
      throw new Error(
        `the tracker folder ${dirname(setup.mirror)} has no origin.git; restore it, or move ${instance.dir} aside to start anew`
      );
    const dir = await ensureInstanceGraph(instance, explicit ?? current.graph);
    const loaded =
      known && current.graph && resolve(current.graph) === dir ? known : await loadGraph(dir, instance, scope);
    current.graph = dir;
    const trust = loaded.graph?.trust ?? current.trust;
    const host = await makeServedHost(instance.data, loaded.graph, { layer: setup.layer(trust, instance.owner) });
    const verbs = Object.keys(registry.verbs);
    return {
      name,
      title: name,
      dir,
      data: instance.data,
      config,
      files,
      local: !!setup.local,
      verbs,
      host,
      close,
      ...loaded,
    };
  } catch (e) {
    await close?.();
    const problems = [{ path: 'instance.yaml', message: (e as Error).message }];
    return {
      name,
      title: name,
      ...(data && { data, host: await makeServedHost(data) }),
      files,
      local: false,
      verbs: [],
      problems,
    };
  }
};

const readPlainServed = async (): Promise<ServedGraph> => {
  const { AGI_STUDIO_DIR: dir, AGI_STUDIO_DATA: data, AGI_STUDIO_TRACKER: tracker } = process.env;
  const { makeFolderLayer } = await readModule<typeof TrackerModule>('src/trackers.ts');
  const makeHost = async (graph?: Graph) =>
    data
      ? {
          host: await makeServedHost(
            data,
            graph,
            tracker === undefined ? undefined : { layer: makeFolderLayer(tracker, undefined, graph?.trust) }
          ),
        }
      : {};
  const local = tracker !== undefined;
  const plain = { name: '', title: basename(dir ?? data ?? ''), ...(data && { data }), files: [], local, verbs: [] };
  if (!dir) return { ...plain, ...(await makeHost()), problems: [] };
  const { readInstanceEnv } = await readModule<typeof MainModule>('src/main.ts');
  const scope = await readInstanceEnv(undefined, readChoice());
  const loaded = await loadGraph(dir, undefined, scope);
  return { ...plain, dir, config: scope.settings.config, ...(await makeHost(loaded.graph)), ...loaded };
};

const readServedGraphs = async (): Promise<ServedGraph[]> => {
  const listed = process.env.AGI_STUDIO_INSTANCES;
  if (listed) {
    const instances: StudioInstances = JSON.parse(listed);
    const { removeShellSettings } = await readModule<typeof MainModule>('src/main.ts');
    removeShellSettings(instances.names.length);
    return Promise.all(instances.names.map(name => readInstanceServed(instances, name)));
  }
  return process.env.AGI_STUDIO_DIR || process.env.AGI_STUDIO_DATA ? [await readPlainServed()] : [];
};

export const makeServedTopic = (name: string, topic: string) => (name ? `${name}:${topic}` : topic);

const dataInfra = /^(cache|homes|logs|\.attic|\.locks|\.envs|.+\.git)$/;
const neverServed = /\.lockb?$|^(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|[jt]sconfig.*\.json)$/;

export const layouts = {
  data: (names: string[]) => !dataInfra.test(names[0]!) && names.length <= 2,
  any: () => true,
};

export type WatchRoot = { root: string; topic: string; layout: (names: string[]) => boolean; perRun?: boolean };

export const makeUnservedFilter = (roots: WatchRoot[]) => {
  const all = roots.flatMap(({ root, layout }) =>
    [...new Set([resolve(root), readRealPath(root)])].map(root => ({ root, layout }))
  );
  return (path: string) => {
    const under = all.filter(({ root }) => path === root || path.startsWith(root + sep));
    if (!under.length) return false;
    if (neverServed.test(basename(path)) || existsSync(join(path, '.git'))) return true;
    return !under.some(({ root, layout }) => layout(path.slice(root.length + 1).split(sep)));
  };
};

export const servedIds = ['virtual:fixtures', 'virtual:served'];

export const makeServedGraphs = () => {
  let served: Promise<ServedGraph[]> | undefined;
  const replaced: Promise<ServedGraph[]>[] = [];
  const retire = (old: Promise<ServedGraph[]>) =>
    old
      .then(graphs => Promise.all(graphs.flatMap(one => [one.graph?.registry.close(), one.close?.()])))
      .catch(() => {});
  return {
    read: () => {
      if (served) return served;
      const reading: Promise<ServedGraph[]> = readServedGraphs().then(
        async graphs => {
          await Promise.all(replaced.splice(0).map(retire));
          return graphs;
        },
        (e: unknown) => {
          if (served === reading) served = undefined;
          throw e;
        }
      );
      return (served = reading);
    },
    forget: () => {
      if (served) replaced.push(served);
      served = undefined;
    },
  };
};

export const startWatch = (server: ViteDevServer, roots: WatchRoot[], send: (topics: string[]) => void) => {
  const real = roots.map(({ root, ...rest }) => ({ ...rest, root: readRealPath(root) }));
  const topics = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const changed = (_event: string, path: string) => {
    const hit = real.filter(
      ({ root, layout }) =>
        path === root || (path.startsWith(root + sep) && layout(path.slice(root.length + 1).split(sep)))
    );
    if (!hit.length) return;
    for (const { root, topic, perRun } of hit) {
      topics.add(topic);
      const [run, file] = path.slice(root.length + 1).split(sep);
      if (perRun && file) topics.add(`${topic}:${run}`);
    }
    clearTimeout(timer);
    timer = setTimeout(() => {
      send([...topics]);
      topics.clear();
    }, 150);
  };
  server.watcher.add([...new Set(real.map(({ root }) => root))]);
  server.watcher.on('all', changed);
  const stop = async () => {
    clearTimeout(timer);
    server.watcher.off('all', changed);
    server.httpServer?.off('close', close);
    await server.watcher.unwatch(real.map(({ root }) => root));
  };
  const close = () => void stop();
  server.httpServer?.once('close', close);
  return stop;
};
