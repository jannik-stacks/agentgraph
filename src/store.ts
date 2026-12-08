import { getSha } from './hash.ts';
import {
  formatCause,
  parseJson,
  parseJsonlRows,
  readDirOrEmpty,
  readDirEntriesOrEmpty,
  readJsonlRows,
  readOrUndefined,
  whyNotJson,
} from './read.ts';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { open, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { gunzip, gzip, zstdCompress, zstdDecompress } from 'node:zlib';
import { Context, Data, Effect, Layer, Predicate, Schema, Stream, type Scope, Semaphore } from 'effect';
import { createLock, LockHeldError, waitForLock } from './owner.ts';
import { isRunDone } from './workflow.ts';
import { type Check } from './schemas.ts';
import type { Event } from './plugins/events.ts';
import type { TrackerError } from './subjects.ts';
import { CheckEntry, type StoredLog, type Run, RunRecord, Trace, isOnSubject } from './record.ts';

export class StoreError extends Data.TaggedError('StoreError')<{ path: string; cause: unknown }> {
  override get message() {
    const cause = formatCause(this.cause);
    return cause.startsWith(this.path) ? cause : `${this.path}: ${cause}`;
  }
}

const changes = (before: RunRecord | undefined, next: RunRecord): Trace | undefined => {
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(next)])] as (keyof RunRecord)[];
  const changed = keys.filter(k => JSON.stringify(before?.[k]) !== JSON.stringify(next[k]));
  if (changed.length === 0) return;
  const cleared = changed.filter(k => next[k] === undefined);
  return {
    at: new Date().toISOString(),
    step: next.step,
    saved: Object.fromEntries(changed.filter(k => next[k] !== undefined).map(k => [k, next[k]])),
    ...(cleared.length > 0 && { cleared }),
  };
};

const syncDirectory = (path: string) => {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

export const writeFileAtomic = (path: string, v: unknown, o: { mode?: number; signal?: AbortSignal } = {}) => {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    const fd = openSync(tmp, 'w', o.mode);
    try {
      writeFileSync(fd, typeof v === 'string' || v instanceof Uint8Array ? v : `${JSON.stringify(v, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    o.signal?.throwIfAborted();
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
};

export const checkLogs = ['all', 'failed', 'off'] as const;

export const getRunInstance = (runDir: string) => basename(dirname(dirname(runDir)));

export class Store extends Context.Service<
  Store,
  InstanceHost['store'] & {
    get: (id: string) => Effect.Effect<Run | undefined, StoreError>;
    put: (run: RunRecord) => Effect.Effect<void, StoreError>;
    trace: (id: string, ...lines: Trace[]) => Effect.Effect<void, StoreError>;
    addChecks: (id: string, ...entries: CheckEntry[]) => Effect.Effect<void, StoreError>;
    lock: (name: string, space?: string) => Effect.Effect<void, StoreError, Scope.Scope>;
    log: (output: string, pass: boolean) => Effect.Effect<StoredLog | undefined, StoreError>;
    putFile: (bytes: Uint8Array, signal: AbortSignal) => Effect.Effect<string, StoreError>;
    getRunDir: (id: string) => string;
  }
>()('agentgraph/Store') {}

const traceListeners = new Map<string, Map<string, () => Effect.Effect<void>>>();

export const startTraceWatch = (runDir: string, listener: () => Effect.Effect<void>, owner = 'status') => {
  const listeners = traceListeners.get(runDir) ?? new Map();
  traceListeners.set(runDir, listeners.set(owner, listener));
};
const notifyTrace = (runDir: string) => Effect.forEach(traceListeners.get(runDir)?.values() ?? [], read => read());

export const readLockedRun = (id: string) =>
  Effect.gen(function* () {
    const store = yield* Store;
    return (yield* Effect.isSuccess(store.lock(id))) ? yield* store.get(id) : undefined;
  });

const readOrAbsent = (e: unknown): undefined => {
  if ((e as NodeJS.ErrnoException).code !== 'ENOTDIR') readOrUndefined(e);
};

const readRecord = async (path: string) =>
  (await readFile(path, 'utf8').catch(readOrAbsent)) ??
  (await readFile(`${path}.zst`)
    .then(async packed => (await promisify(zstdDecompress)(packed)).toString('utf8'))
    .catch(readOrAbsent)) ??
  // UNEXPECTED: an append can unpack the record between the plain and the compressed read.
  (await readFile(path, 'utf8').catch(readOrAbsent)) ??
  '';

export const writeIdleRunsCompressed = async (dir: string, days: number) => {
  if (!days) return;
  const before = Date.now() - days * 86_400_000;
  for (const id of readDirOrEmpty(dir)) {
    const idle: string[] = [];
    for (const path of [getRecordPath(dir, id, 'trace'), getRecordPath(dir, id, 'checks')]) {
      const modified = (await stat(path).catch(readOrAbsent))?.mtimeMs;
      if (modified !== undefined && modified <= before) idle.push(path);
    }
    if (idle.length === 0) continue;
    if (!readRunSync(dir, id)?.ended) continue;
    for (const path of idle) {
      writeFileAtomic(`${path}.zst`, await promisify(zstdCompress)(await readFile(path)));
      await rm(path);
    }
  }
};

const recordFiles = { run: 'run.json', trace: 'trace.jsonl', checks: 'checks.jsonl' } as const;

export const getRecordPath = (dir: string, id: string, record: keyof typeof recordFiles) =>
  join(dir, id, recordFiles[record]);

export const readRunSync = (dir: string, id: string) => {
  const path = getRecordPath(dir, id, 'run');
  return existsSync(path) ? parseJson(RunRecord, readFileSync(path, 'utf8'), path) : undefined;
};

export const readTraceSync = (dir: string, id: string) => readJsonlRows(getRecordPath(dir, id, 'trace'), Trace);

export const readChecksSync = (dir: string, id: string) => readJsonlRows(getRecordPath(dir, id, 'checks'), CheckEntry);

const writers = new Map<string, Semaphore.Semaphore>();

export const appendJsonlRows = (path: string, lines: unknown[]) => {
  const writer = writers.get(path) ?? Semaphore.makeUnsafe(1);
  writers.set(path, writer);
  return writer.withPermits(1)(
    Effect.tryPromise({
      try: async () => {
        await mkdir(dirname(path), { recursive: true });
        const release = await waitForLock(
          `${basename(dirname(path))}.${basename(path)}`,
          join(dirname(path), '..', '.locks')
        );
        try {
          if (existsSync(`${path}.zst`)) {
            writeFileAtomic(path, await readRecord(path));
            await rm(`${path}.zst`);
          }
          const file = await open(path, 'a+');
          try {
            const { size } = await file.stat();
            if (size > 0) {
              const last = Buffer.alloc(1);
              await file.read(last, 0, 1, size - 1);
              if (last[0] !== 10) {
                const content = await file.readFile();
                const cut = content.lastIndexOf(10) + 1;
                const tail = content.subarray(cut);
                if (whyNotJson(tail.toString('utf8')) === undefined) await file.appendFile('\n');
                else {
                  await writeFile(`${path}.${randomUUID()}.partial`, tail);
                  await file.truncate(cut);
                }
              }
            }
            await file.appendFile(lines.map(line => `${JSON.stringify(line)}\n`).join(''));
            await file.sync();
          } finally {
            await file.close();
          }
          syncDirectory(dirname(path));
        } finally {
          await release();
        }
      },
      catch: cause => new StoreError({ path, cause }),
    })
  );
};

export const fileStore = (dir: string, logs: (typeof checkLogs)[number] = 'all'): Layer.Layer<Store> => {
  const io = <A>(path: string, f: () => Promise<A>) =>
    Effect.tryPromise({ try: f, catch: cause => new StoreError({ path, cause }) });
  const readLines = <S extends Schema.ConstraintDecoder<unknown>>(path: string, schema: S) =>
    io(path, async () => parseJsonlRows(path, await readRecord(path), schema));
  const skip = (e: StoreError) => Effect.as(Effect.logWarning(`1 skipped run ${e.message}`), undefined);
  const readRun = (id: string) => {
    const path = getRecordPath(dir, id, 'run');
    return io(path, () => readFile(path, 'utf8').then(text => parseJson(RunRecord, text, path), readOrUndefined));
  };
  const readKept = (id: string) => Effect.catchIf(readRun(id), e => !Predicate.hasProperty(e.cause, 'code'), skip);
  const listRecords = (filter: Parameters<InstanceHost['store']['list']>[0] = {}) =>
    io(dir, async () => readDirEntriesOrEmpty(dir).flatMap(e => (e.isDirectory() ? [e.name] : []))).pipe(
      Effect.flatMap(ids => Effect.forEach(ids, id => Effect.catch(readRun(id), skip), { concurrency: 8 })),
      Effect.map(runs =>
        runs.filter(
          (run): run is RunRecord =>
            run !== undefined &&
            Object.entries(filter).every(([key, value]) => isDeepStrictEqual(run[key as keyof Run], value))
        )
      )
    );
  const trace = (id: string, ...lines: Trace[]) =>
    appendJsonlRows(getRecordPath(dir, id, 'trace'), lines).pipe(
      Effect.andThen(Effect.suspend(() => notifyTrace(join(dir, id)))),
      Effect.asVoid
    );

  const isHash = (hash: string) => /^[0-9a-f]{64}$/.test(hash);
  const logFile = (hash: string) => join(dir, 'logs', `${hash}.gz`);
  const log = (output: string, pass: boolean) => {
    if (!output || logs === 'off' || (logs === 'failed' && pass)) return Effect.succeed(undefined);
    const hash = getSha(output);
    const path = logFile(hash);
    return io(path, async () => {
      if (!existsSync(path)) writeFileAtomic(path, await promisify(gzip)(output), { mode: 0o600 });
      return { hash, bytes: Buffer.byteLength(output) };
    });
  };

  return Layer.succeed(Store, {
    putFile: (input, signal) =>
      io(join(dir, 'files'), async () => {
        signal.throwIfAborted();
        const bytes = new Uint8Array(input);
        const hash = getSha(bytes);
        writeFileAtomic(join(dir, 'files', hash), bytes, { mode: 0o600, signal });
        syncDirectory(join(dir, 'files'));
        syncDirectory(dir);
        return hash;
      }),
    getRecord: readKept,
    getRunDir: id => join(dir, id),
    get: id => readRun(id).pipe(Effect.map(run => (run && isOnSubject(run) ? run : undefined))),
    listRecords,
    list: filter => listRecords(filter).pipe(Effect.map(runs => runs.filter(isOnSubject))),
    put: given =>
      Effect.gen(function* () {
        const next = yield* io(getRecordPath(dir, given.id, 'run'), async () =>
          Schema.decodeUnknownSync(RunRecord)(given)
        );
        const before = yield* readKept(next.id);
        const path = getRecordPath(dir, next.id, 'run');
        const { ended: _ended, ...open } = next;
        const ended = next.ended ?? before?.ended ?? new Date().toISOString();
        const run: RunRecord = isRunDone(next) ? { ...next, ended } : open;
        const line = changes(before, run);
        if (line) yield* trace(run.id, line);
        yield* io(path, async () => writeFileAtomic(path, run));
      }),
    trace,
    read: (id, from = 0) =>
      Stream.fromIterableEffect(
        Effect.map(readLines(getRecordPath(dir, id, 'trace'), Trace), lines => lines.slice(from))
      ),
    addChecks: (id, ...entries) =>
      appendJsonlRows(getRecordPath(dir, id, 'checks'), entries).pipe(
        Effect.andThen(Effect.suspend(() => notifyTrace(join(dir, id)))),
        Effect.asVoid
      ),
    readChecks: id => readLines(getRecordPath(dir, id, 'checks'), CheckEntry),
    lock: (name, space = '') => {
      const path = join(dir, '.locks', space, `${name.replaceAll('/', '_')}.lock`);
      return Effect.asVoid(
        Effect.acquireRelease(
          io(path, () => mkdir(dirname(path), { recursive: true }).then(() => createLock(path))),
          release => Effect.promise(release)
        )
      ).pipe(
        Effect.tapError(e => (e.cause instanceof LockHeldError ? Effect.void : Effect.logError(`lock ${path}`, e)))
      );
    },
    log,
    readLog: hash =>
      isHash(hash)
        ? io(logFile(hash), () =>
            readFile(logFile(hash)).then(async gz => (await promisify(gunzip)(gz)).toString('utf8'), readOrUndefined)
          )
        : Effect.succeed(undefined),
  });
};

export const pruneLogs = async (dir: string, apply = false) => {
  const named = new Set<string>();
  for (const id of readDirOrEmpty(dir))
    for (const record of ['trace', 'checks'] as const)
      for (const [hash] of (await readRecord(getRecordPath(dir, id, record))).matchAll(/[0-9a-f]{64}/g))
        named.add(hash);
  const unused = { files: 0, bytes: 0 };
  for (const name of readDirOrEmpty(join(dir, 'logs'))) {
    const hash = /^([0-9a-f]{64})\.gz$/.exec(name)?.[1];
    if (!hash || named.has(hash)) continue;
    const path = join(dir, 'logs', name);
    unused.files++;
    unused.bytes += (await stat(path)).size;
    if (apply) await rm(path);
  }
  return unused;
};

export const startRun = <A extends RunRecord, E = never, R = never>(
  run: A,
  ready: (run: A) => Effect.Effect<A, E, R> = Effect.succeed,
  resume = false,
  before: Effect.Effect<unknown, E, R> = Effect.void
) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const locked = yield* store.lock(run.id).pipe(
      Effect.catchIf(
        e => e.cause instanceof LockHeldError,
        () => Effect.succeed(false)
      )
    );
    if (locked === false) return;
    const old = yield* store.getRecord(run.id);
    if (old && !(resume && old.pendingStart)) return;
    if (!old) {
      yield* before;
      yield* store.put(run);
    }
    const first = yield* ready(run);
    if (first !== run || resume) yield* store.put(first);
    return first;
  }).pipe(Effect.scoped);

export type InstanceHost = {
  readonly data: string;
  readonly checks?: Readonly<Record<string, Check & { version: string }>>;
  readonly store: {
    getRecord: (id: string) => Effect.Effect<RunRecord | undefined, StoreError>;
    list: (filter?: Partial<Pick<Run, 'workflow' | 'subject' | 'status'>>) => Effect.Effect<Run[], StoreError>;
    listRecords: (filter?: Parameters<InstanceHost['store']['list']>[0]) => Effect.Effect<RunRecord[], StoreError>;
    read: (id: string, from?: number) => Stream.Stream<Trace, StoreError>;
    readChecks: (id: string) => Effect.Effect<CheckEntry[], StoreError>;
    readLog: (hash: string) => Effect.Effect<string | undefined, StoreError>;
  };
  readonly tracker: {
    readEvents: (cursor: string) => Effect.Effect<Event[], TrackerError>;
  };
};
