import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { zstdDecompress } from 'node:zlib';
import type { Plugin } from 'vite';
import { Effect, Schema, Struct } from 'effect';
import { JsonValue } from '../src/meta.ts';
import { PageData } from '../src/page.ts';
import { CheckEntry, RunRecord, Trace } from '../src/record.ts';
import { parseJson, parseJsonlRows } from '../src/read.ts';
import { TrackerError } from '../src/subjects.ts';
import { makeDispatch } from '../src/dispatch.ts';
import { ListRunRecords, makeHandler, makePluginFiles, ReadEvents, ReadRunFacts, Refused } from '../src/plugin.ts';
import type { InstanceHost } from '../src/store.ts';
import type * as PluginModule from '../src/plugin.ts';
import type { PageHost } from '../src/plugin.ts';
import type * as ResultsModule from '../bin/results.ts';
import type * as BenchModule from '../bench/runs.ts';
import type * as HarnessesModule from '../src/harnesses.ts';
import type * as ReadModule from '../src/read.ts';
import { ResultsData } from './src/results/data.ts';
import { BenchData } from './src/bench/data.ts';
import {
  layouts,
  makeServedGraphs,
  makeServedTopic,
  makeUnservedFilter,
  readModule,
  readQuery,
  servedIds,
  startWatch,
  type ServedGraph,
  type WatchRoot,
} from './served.ts';

const manifest = 'virtual:agentgraph-pages';

const readPageRun = async (data: string, id: string, journals: boolean) => {
  if (!id || id === '.' || id === '..' || /[/\\\0]/.test(id)) return;
  const root = await realpath(data).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!root) return;
  const dir = join(root, id);
  const info = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
    throw error;
  });
  if (!info?.isDirectory() || info.isSymbolicLink()) return;
  const directory = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const opened = await directory.stat();
    if (opened.dev !== info.dev || opened.ino !== info.ino) throw new Error('changed');
    const same = async () => {
      const current = await lstat(dir);
      if (!current.isDirectory() || current.dev !== opened.dev || current.ino !== opened.ino)
        throw new Error('changed');
    };
    const read = async (name: string) => {
      await same();
      const file = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return undefined;
          throw error;
        }
      );
      if (!file) return;
      try {
        if (!(await file.stat()).isFile()) throw new Error('not a file');
        const bytes = await file.readFile();
        await same();
        return bytes;
      } finally {
        await file.close();
      }
    };
    const raw = await read('run.json');
    if (!raw) return;
    let run: typeof RunRecord.Type;
    try {
      run = parseJson(RunRecord, raw.toString('utf8'), 'run');
    } catch (error) {
      if (!journals) return;
      throw error;
    }
    if (!journals) return { run };
    const lines = async (name: string) => {
      const raw = await read(name);
      if (raw) return raw.toString('utf8');
      const compressed = await read(`${name}.zst`);
      if (compressed) return (await promisify(zstdDecompress)(compressed)).toString('utf8');
      return (await read(name))?.toString('utf8') ?? '';
    };
    const [checks, trace] = await Promise.all([lines('checks.jsonl'), lines('trace.jsonl')]);
    return { run, checks: parseJsonlRows('checks', checks, CheckEntry), trace: parseJsonlRows('trace', trace, Trace) };
  } finally {
    await directory.close();
  }
};

export type StudioPage = {
  name: string;
  title: string;
  view: 'results' | 'bench' | 'data';
  schema: Schema.Codec<unknown, unknown>;
  watch: readonly string[];
  read: () => Promise<unknown>;
};

const readResultsPage = (one: ServedGraph): StudioPage => ({
  name: 'results',
  title: 'Results',
  view: 'results',
  schema: ResultsData as Schema.Codec<unknown, unknown>,
  watch: one.data ? [one.data] : [],
  read: async () => {
    const { readRunResults } = await readModule<typeof ResultsModule>('bin/results.ts');
    try {
      return Schema.decodeUnknownSync(ResultsData)({ kind: 'ready', sheet: readRunResults(one.data, one.graph) });
    } catch {
      return { kind: 'failed' as const, why: 'Could not read the results' };
    }
  },
});

const BenchConfig = Schema.Struct({
  bench: Schema.optional(Schema.Struct({ sets: Schema.optional(Schema.Array(Schema.String)) })),
});

const readBenchPages = async (one: ServedGraph): Promise<StudioPage[]> => {
  if (one.config === undefined || !one.graph) return [];
  const { readConfigFile } = await readModule<typeof HarnessesModule>('src/harnesses.ts');
  const { bench } = Schema.decodeUnknownSync(BenchConfig)(await Effect.runPromise(readConfigFile(one.config)));
  if (!bench) return [];
  const sets = bench.sets ?? [];
  const relative = sets.find(set => !isAbsolute(set));
  if (relative !== undefined) throw new Error(`bench set paths are absolute: ${relative}`);
  const { makeSetHost, readBenchData } = await readModule<typeof BenchModule>('bench/runs.ts');
  const host = () => makeSetHost(sets, one.host ? { [one.name]: one.host } : {});
  return [
    {
      name: 'bench',
      title: 'Bench',
      view: 'bench',
      schema: BenchData as Schema.Codec<unknown, unknown>,
      watch: host().configs.map(c => c.data),
      read: async () => readBenchData(host()),
    },
  ];
};

export const makePageHost = (
  { tracker, data }: Pick<InstanceHost, 'store' | 'tracker' | 'data'>,
  caller: string
): PageHost => {
  const handles = {
    ...makeHandler(ReadEvents, ({ cursor, on }) => {
      if (on !== undefined) throw new TrackerError({ message: 'page event reads do not accept trigger filters' });
      return Effect.runPromise(tracker.readEvents(cursor));
    }),
    ...makeHandler(ListRunRecords, async () => {
      try {
        const entries = await readdir(data, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return [];
          throw error;
        });
        const runs = await Effect.runPromise(
          Effect.forEach(
            entries.filter(entry => entry.isDirectory()),
            entry => Effect.promise(() => readPageRun(data, entry.name, false)),
            { concurrency: 8 }
          )
        );
        return runs.flatMap(result =>
          result ? [Struct.pick(result.run, ['id', 'workflow', 'step', 'status', 'started', 'ended'])] : []
        );
      } catch {
        throw new Refused({ reason: 'run data unavailable' });
      }
    }),
    ...makeHandler(ReadRunFacts, async ({ id }) => {
      const result = await readPageRun(data, id, true).catch(() => {
        throw new Refused({ reason: 'run data unavailable' });
      });
      if (!result) throw new Refused({ reason: 'no run' });
      const { checks = [], trace = [] } = result;
      return {
        checks: checks.map(({ at, step, check }) => ({ at, step, check: { pass: check.pass } })),
        trace: [...trace].flatMap<(typeof ReadRunFacts.successSchema.Type.trace)[number]>(line => {
          const { at, step } = line;
          if ('sessionEvent' in line && line.sessionEvent.type === 'usage')
            return [{ at, step, sessionEvent: Struct.pick(line.sessionEvent, ['type', 'input', 'output', 'usd']) }];
          if ('event' in line)
            return [
              { at, step, event: Struct.pick(line.event, ['issue', 'id', 'kind', 'review', 'bot', 'source', 'at']) },
            ];
          if ('inputs' in line) return [{ at, step, inputs: line.inputs }];
          if ('saved' in line)
            return [
              {
                at,
                step,
                saved: {
                  ...('status' in line.saved && { status: line.saved.status }),
                  ...('waiting' in line.saved && { waiting: line.saved.waiting !== undefined }),
                },
                ...(line.cleared && {
                  cleared: line.cleared.filter(
                    (key): key is 'status' | 'waiting' => key === 'status' || key === 'waiting'
                  ),
                }),
              },
            ];
          return [];
        }),
      };
    }),
  };
  const requests = makeDispatch(
    { handlers: new Map(Object.entries(handles).map(([tag, handle]) => [tag, { ...handle, plugin: 'engine' }])) },
    plugin => ({
      settings: undefined,
      env: {},
      files: makePluginFiles(data, plugin),
      log: console.error,
      signal: new AbortController().signal,
    })
  )(caller, { caller: 'engine', subject: undefined, operation: caller });
  return { call: requests.call };
};

const unserved = { views: [{ view: 'text', text: 'No instance with run data is served.', tone: 'muted' }] };

const readPageFolders = async (name: string, data: string, watch: readonly string[] = []) => {
  const { makePluginFiles } = await readModule<typeof PluginModule>('src/plugin.ts');
  const { findPathUnder } = await readModule<typeof ReadModule>('src/read.ts');
  const { dir } = makePluginFiles(data, name);
  const folders = watch.map(path =>
    findPathUnder(dir, path).catch((e: Error) => {
      throw new Error(`plugin ${name}: page watch ${e.message}`);
    })
  );
  return [data, ...(await Promise.all(folders))];
};

const readDataPages = async ({ graph, host }: ServedGraph): Promise<StudioPage[]> => {
  if (!graph) return [];
  const { readPluginHost } = await readModule<typeof PluginModule>('src/plugin.ts');
  const context = host && {
    ...(await Effect.runPromise(readPluginHost(graph.registry.env))),
    data: host.data,
  };
  return Promise.all(
    Object.entries(graph.registry.pages).map(async ([name, page]) => {
      const pageHost = host && context && { ...context, ...makePageHost(host, name) };
      return {
        name,
        title: page.title,
        view: 'data' as const,
        schema: PageData as Schema.Codec<unknown, unknown>,
        watch: host ? await readPageFolders(name, host.data, page.watch) : [],
        read: async () => (pageHost ? page.read(pageHost) : unserved),
      };
    })
  );
};

const readStudioPages = async (served: ReturnType<typeof makeServedGraphs>) => {
  const scoped = await Promise.all(
    (await served.read()).map(async one =>
      [readResultsPage(one), ...(await readBenchPages(one)), ...(await readDataPages(one))].map(page => ({
        ...page,
        instance: one.name,
        key: one.name ? `${one.name}/${page.name}` : page.name,
        href: page.view === 'results' ? `/${page.name}` : `/plugins/${page.name}`,
      }))
    )
  );
  const pages = scoped.flat();
  const twice = pages.find((page, i) => pages.findIndex(other => other.key === page.key) !== i);
  if (twice) throw new Error(`studio page ${twice.name} is defined twice`);
  return pages;
};

const readWatchRoots = (pages: Awaited<ReturnType<typeof readStudioPages>>, served: ServedGraph[]): WatchRoot[] => {
  return [
    ...served.flatMap(one => [
      ...(one.dir ? [{ root: one.dir, topic: makeServedTopic(one.name, 'graph'), layout: layouts.any }] : []),
      ...one.files.map(root => ({ root, topic: makeServedTopic(one.name, 'graph'), layout: () => false })),
      ...(one.data
        ? [{ root: one.data, topic: makeServedTopic(one.name, 'data'), layout: layouts.data, perRun: true }]
        : []),
    ]),
    ...pages.flatMap(page =>
      page.watch.map(root => ({
        root,
        topic: makeServedTopic(page.instance, page.name),
        layout: layouts.data,
      }))
    ),
  ];
};

export const makeStudioPagesPlugin = (
  served = makeServedGraphs()
): Plugin & { readStores: () => Promise<readonly string[]> } => {
  let pages = readStudioPages(served);
  let roots: WatchRoot[] = [];
  let unserved = makeUnservedFilter(roots);
  let dispose: (() => Promise<void>) | undefined;
  return {
    readStores: async () => (await pages).flatMap(page => page.watch),
    name: 'agentgraph:pages',
    enforce: 'pre',
    async config() {
      roots = readWatchRoots(await pages, await served.read());
      unserved = makeUnservedFilter(roots);
      return { server: { watch: { ignored: [(path: string) => unserved(path)] } } };
    },
    resolveId: source => (source === manifest ? `\0${source}` : undefined),
    async load(id) {
      if (id !== `\0${manifest}`) return;
      const listed = (await pages).map(({ name, title, view, href, instance }) => ({
        name,
        title,
        view,
        href,
        instance,
      }));
      return `export const pages = ${JSON.stringify(listed)};`;
    },
    async closeBundle() {
      await dispose?.();
    },
    async configureServer(server) {
      let loaded = await pages;
      const watch = async () => {
        await dispose?.();
        dispose = startWatch(server, roots, topics => {
          if (!topics.some(topic => topic.split(':').at(-1) === 'graph'))
            return server.ws.send('agi:changed', { topics });
          served.forget();
          pages = readStudioPages(served);
          void pages
            .then(async current => {
              loaded = current;
              roots = readWatchRoots(loaded, await served.read());
              unserved = makeUnservedFilter(roots);
              await watch();
              for (const id of [...servedIds, manifest]) {
                const module = server.moduleGraph.getModuleById(`\0${id}`);
                if (module) server.moduleGraph.invalidateModule(module);
              }
              server.ws.send({ type: 'full-reload' });
            })
            .catch((e: Error) => server.config.logger.error(e.message));
        });
      };
      await watch();
      server.middlewares.use('/api/plugins', (req, res) => {
        res.setHeader('content-type', 'application/json');
        const name = /^\/([^/?]+)\/data(?:\?.*)?$/.exec(req.url ?? '')?.[1];
        const instance = readQuery(req).get('instance') ?? '';
        const page = loaded.find(page => page.key === (instance ? `${instance}/${name}` : name));
        if (!page) {
          res.statusCode = 404;
          return res.end('{"error":"Unknown plugin page"}');
        }
        if (req.method !== 'GET') {
          res.statusCode = 405;
          return res.end('{"error":"GET required"}');
        }
        void page
          .read()
          .then(value => Schema.encodeUnknownSync(page.schema, { onExcessProperty: 'error' })(value))
          .then(value => {
            if (!Schema.is(JsonValue)(value)) throw new Error('Plugin data must be JSON');
            const text = JSON.stringify(value);
            if (Buffer.byteLength(text) > 16_777_216) throw new Error('Plugin data exceeds 16 MiB');
            res.end(text);
          })
          .catch((e: Error) => {
            server.config.logger.error(`studio  plugin ${page.name} could not read its data: ${e.message}`);
            res.statusCode = 500;
            res.end('{"error":"Could not read plugin data"}');
          });
        return undefined;
      });
    },
  };
};
