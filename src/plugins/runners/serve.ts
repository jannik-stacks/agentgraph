import { Cause, type Context, Effect, Queue, Redacted, Stream } from 'effect';
import { randomUUID } from 'node:crypto';
import { mkdtemp, open, rm, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Rpc } from 'effect/rpc';
import { ReadCredential, RunCommand, type ReplayCommand, type RequestHost } from '../../requests.ts';
import type { SandboxRunner, RunnerCheckout } from '../../runner.ts';
import { makeInfraError, SandboxError } from '../../exec.ts';
import { formatRedactedText } from '../../context.ts';
import { parseJson } from '../../read.ts';

type CommandOutput = {
  file: string;
  ends: number[];
  waiting: Set<() => void>;
  done: boolean;
  error?: SandboxError;
};

type RunnerWorkspace = Pick<RunnerCheckout, 'lines'> & {
  dir: string;
  services: Context.Context<never>;
  stop: AbortController;
  sessions: Map<string, CommandOutput>;
  spool: string;
  active: Set<Promise<void>>;
  readers: Set<FileHandle>;
};

const authority = Symbol('runner');
const opened = new WeakSet<RunnerWorkspace>();
const calls = new WeakMap<AbortSignal, RunnerWorkspace>();

const wake = (output: CommandOutput) => {
  for (const resolve of output.waiting) resolve();
};

export const makeSharedRunner = <E, R>(factory: Effect.Effect<SandboxRunner, E, R>) =>
  Effect.map(factory, runner => ({
    ...runner,
    open: (...args: Parameters<SandboxRunner['open']>) =>
      Effect.flatMap(runner.open(...args), checkout =>
        Effect.acquireRelease(
          Effect.gen(function* () {
            const services = yield* Effect.context<never>();
            const spool = yield* Effect.tryPromise({
              try: () => mkdtemp(join(tmpdir(), 'agentgraph-output-')),
              catch: error => makeInfraError(String(error)),
            });
            const entry: RunnerWorkspace = {
              dir: args[0].dir,
              lines: checkout.lines,
              services,
              stop: new AbortController(),
              sessions: new Map(),
              spool,
              active: new Set(),
              readers: new Set(),
            };
            opened.add(entry);
            return { ...checkout, [authority]: entry };
          }),
          receipt =>
            Effect.promise(async () => {
              const entry = receipt[authority];
              opened.delete(entry);
              entry.stop.abort();
              for (const output of entry.sessions.values()) wake(output);
              await Promise.all(entry.active);
              await Promise.all([...entry.readers].map(file => file.close()));
              entry.readers.clear();
              for (const output of entry.sessions.values()) {
                output.error ??= makeInfraError('the workspace closed');
                output.done = true;
                output.ends.length = 0;
                wake(output);
              }
              entry.sessions.clear();
              await rm(entry.spool, { recursive: true, force: true });
            })
        )
      ),
  }));

export async function* runRunnerCall<T>(
  checkout: RunnerCheckout,
  signal: AbortSignal,
  run: () => Promise<AsyncIterable<T>>
) {
  const entry = (checkout as RunnerCheckout & Partial<Record<typeof authority, RunnerWorkspace>>)[authority];
  if (!entry) {
    yield* await run();
    return;
  }
  if (!opened.has(entry) || signal.aborted || calls.has(signal))
    throw makeInfraError('the command has no live runner receipt');
  calls.set(signal, entry);
  const release = () => {
    calls.delete(signal);
    signal.removeEventListener('abort', release);
  };
  signal.addEventListener('abort', release, { once: true });
  try {
    yield* await run();
  } finally {
    release();
  }
}

const waitForAbort = (signal: AbortSignal) =>
  Effect.callback<void>(resume => {
    if (signal.aborted) return resume(Effect.void);
    const stop = () => resume(Effect.void);
    signal.addEventListener('abort', stop, { once: true });
    return Effect.sync(() => signal.removeEventListener('abort', stop));
  });

const readWorkspace = (dir: string, host: RequestHost) => {
  const entry = calls.get(host.signal);
  if (host.caller !== 'engine' || !entry || !opened.has(entry) || entry.dir !== dir)
    throw makeInfraError('the request has no live runner receipt');
  return entry;
};

export async function* runRunnerCommand(payload: Rpc.Payload<typeof RunCommand>, host: RequestHost) {
  const { argv, workspace, profile, env, credentials, timeoutMs, session } = payload;
  const found = readWorkspace(workspace.work, host);
  if (found.sessions.has(session)) throw makeInfraError('the command session already exists');
  const output: CommandOutput = {
    file: join(found.spool, randomUUID()),
    ends: [],
    waiting: new Set(),
    done: false,
  };
  found.sessions.set(session, output);
  const stop = new AbortController();
  const signal = AbortSignal.any([host.signal, found.stop.signal, stop.signal]);
  const primary = Effect.runSync(Queue.bounded<Rpc.SuccessChunk<typeof RunCommand>, SandboxError | Cause.Done>(1));
  const abort = () => {
    Queue.shutdownUnsafe(primary);
  };
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  const pending = (async () => {
    let file: FileHandle | undefined;
    let hidden: string[] = [];
    try {
      const secrets = Object.fromEntries(
        await Promise.all(
          Object.entries(credentials).map(
            async ([name, reference]) => [name, Redacted.make(await host.call(ReadCredential, { reference }))] as const
          )
        )
      );
      hidden = Object.values(secrets).flatMap(secret => {
        const value = Redacted.value(secret);
        return [value, JSON.stringify(value).slice(1, -1), ...value.split(/[\n"]/)].filter(Boolean);
      });
      file = await open(output.file, 'wx', 0o600);
      const [cmd, ...args] = argv;
      const { work: dir, ...attached } = workspace;
      const command = { cmd, args, dir, ...attached, ...profile, env, secrets, minutes: timeoutMs / 60_000 };
      const frames = Stream.toAsyncIterableWith(
        found.lines(command).pipe(
          Stream.takeUntil(item => typeof item !== 'string'),
          Stream.interruptWhen(waitForAbort(signal)),
          Stream.scoped
        ),
        found.services
      );
      let exited = false;
      for await (const item of frames) {
        const offset = output.ends.length + 1;
        const frame =
          typeof item === 'string'
            ? { type: 'line' as const, offset, text: item }
            : { type: 'exit' as const, offset, ...item };
        const retained = frame.type === 'line' ? { ...frame, text: formatRedactedText(frame.text, hidden) } : frame;
        const text = JSON.stringify(retained) + '\n';
        await file.writeFile(text);
        output.ends.push((output.ends.at(-1) ?? 0) + Buffer.byteLength(text));
        if (frame.type === 'exit') exited = true;
        wake(output);
        await Effect.runPromise(Queue.offer(primary, frame));
      }
      if (!exited)
        throw makeInfraError(signal.aborted ? 'the command was cancelled' : 'the command ended without an exit frame');
    } catch (error) {
      output.error = new SandboxError({
        reason: error instanceof SandboxError ? error.reason : 'infra',
        detail: formatRedactedText(String(error), hidden),
      });
    } finally {
      try {
        await file?.close();
      } catch (error) {
        output.error ??= makeInfraError(formatRedactedText(String(error), hidden));
      }
      output.done = true;
      wake(output);
      if (output.error) Queue.failCauseUnsafe(primary, Cause.fail(output.error));
      else Queue.endUnsafe(primary);
    }
  })();
  found.active.add(pending);
  void pending.then(() => found.active.delete(pending));
  try {
    yield* Stream.toAsyncIterableWith(Stream.fromQueue(primary), found.services);
  } finally {
    stop.abort();
    await pending;
    signal.removeEventListener('abort', abort);
  }
}

export async function* readRunnerOutput({ dir, session, after }: Rpc.Payload<typeof ReplayCommand>, host: RequestHost) {
  const workspace = readWorkspace(dir, host);
  const output = workspace.sessions.get(session);
  if (!output || !Number.isSafeInteger(after) || after < 0 || after > output.ends.length)
    throw makeInfraError('the command output cursor is unavailable');
  let cursor = after;
  let file: FileHandle | undefined;
  try {
    while (true) {
      if (host.signal.aborted) return;
      if (!opened.has(workspace)) throw makeInfraError('the workspace closed');
      const end = output.ends[cursor];
      if (end !== undefined) {
        if (!file) {
          file = await open(output.file, 'r');
          if (!opened.has(workspace)) throw makeInfraError('the workspace closed');
          workspace.readers.add(file);
        }
        const position = output.ends[cursor - 1] ?? 0;
        const buffer = Buffer.alloc(end - position);
        let read = 0;
        while (read < buffer.length) {
          const { bytesRead } = await file.read(buffer, read, buffer.length - read, position + read);
          if (!bytesRead) throw makeInfraError('the command output is unavailable');
          read += bytesRead;
        }
        if (!opened.has(workspace)) throw makeInfraError('the workspace closed');
        const frame = parseJson(RunCommand.successSchema.success, buffer.toString('utf8'), 'command output');
        cursor++;
        yield frame;
        if (frame.type === 'exit') return;
        continue;
      }
      if (output.error) throw output.error;
      if (output.done) return;
      await new Promise<void>(resolve => {
        const ready = () => {
          output.waiting.delete(ready);
          host.signal.removeEventListener('abort', ready);
          resolve();
        };
        output.waiting.add(ready);
        host.signal.addEventListener('abort', ready, { once: true });
        if (host.signal.aborted) ready();
      });
    }
  } finally {
    await file?.close();
    if (file) workspace.readers.delete(file);
  }
}
