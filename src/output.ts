import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Schema, Stream, type Scope } from 'effect';
import type { Rpc } from 'effect/rpc';
import { ActionError, ReadOutput } from './actions.ts';
import { getSha } from './hash.ts';
import { type SandboxError, makeInfraError } from './exec.ts';
import { findPathUnder, parseJson, readFileUnder } from './read.ts';
import { RequestFailure, runRequest } from './requests.ts';
import { makeWireClient, makeWireHandler, startSocket } from './serve.ts';
import { writeFileAtomic } from './store.ts';

const OutputReader = Schema.Struct({ socket: Schema.String, secret: Schema.String });
const unavailable = () => ActionError.make({ message: 'command output unavailable' });
const rootHeader = 'x-agentgraph-root';
const requests = { output: { stream: true as const } };
const findOutput = async (data: string, id: string, session: string) => {
  if (!id || id === '.' || id === '..' || /[/\\\0]/.test(id)) throw unavailable();
  return findPathUnder(await realpath(data), `${id}/.output/${getSha(session)}`);
};

export const startRunOutput = (
  data: string,
  read: (session: string, after: number, signal: AbortSignal) => Promise<unknown>
): Effect.Effect<
  (at: Omit<Rpc.Payload<typeof ReadOutput>, 'after'>) => Effect.Effect<void, SandboxError, Scope.Scope>,
  SandboxError,
  Scope.Scope
> =>
  Effect.gen(function* () {
    const root = yield* Effect.tryPromise({
      try: () => realpath(data),
      catch: () => makeInfraError('output store unavailable'),
    });
    const dir = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => mkdtemp(join(tmpdir(), 'agi-')),
        catch: () => makeInfraError('output listener unavailable'),
      }),
      dir => Effect.promise(() => rm(dir, { recursive: true, force: true }))
    );
    const reader = { socket: join(dir, 's'), secret: randomUUID() };
    const stop = new AbortController();
    const published = new Set<string>();
    const handler = makeWireHandler({
      output: {
        stream: true,
        run: (input, headers, signal) =>
          runRequest('output', ReadOutput, 'decode', input, async encoded => {
            const { id, session, after } = Schema.decodeUnknownSync(ReadOutput.payloadSchema)(encoded);
            const allowed = headers[rootHeader] === root && published.has(JSON.stringify([id, session]));
            if (!allowed || stop.signal.aborted) throw new RequestFailure('output unavailable', unavailable());
            return (async function* () {
              try {
                yield* (await read(session, after, AbortSignal.any([signal, stop.signal]))) as AsyncIterable<unknown>;
                if (stop.signal.aborted) throw unavailable();
              } catch {
                throw unavailable();
              }
            })();
          }),
      },
    });
    yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => startSocket(reader.socket, reader.secret, handler.handler),
        catch: () => makeInfraError('output listener unavailable'),
      }),
      server =>
        Effect.promise(async () => {
          published.clear();
          stop.abort();
          server.closeAllConnections();
          await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
          await handler.dispose();
        })
    );
    return ({ id, session }) =>
      Effect.asVoid(
        Effect.acquireRelease(
          Effect.tryPromise({
            try: async () => {
              const path = await findOutput(root, id, session);
              await mkdir(join(path, '..'), { recursive: true });
              await mkdir(path, { mode: 0o700 });
              try {
                writeFileAtomic(join(path, 'reader.json'), reader, { mode: 0o600 });
                published.add(JSON.stringify([id, session]));
                return path;
              } catch (error) {
                await rm(path, { recursive: true, force: true });
                throw error;
              }
            },
            catch: () => makeInfraError('command output cannot be published'),
          }),
          path =>
            Effect.promise(async () => {
              published.delete(JSON.stringify([id, session]));
              const closed = `${path}.${randomUUID()}.closed`;
              await rename(path, closed);
              await rm(closed, { recursive: true, force: true });
            })
        )
      );
  });

export const readRunOutput = (data: string, input: Rpc.Payload<typeof ReadOutput>) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const root = yield* Effect.tryPromise({ try: () => realpath(data), catch: unavailable });
      const reader = yield* Effect.tryPromise({
        try: async () => {
          const path = await findOutput(root, input.id, input.session);
          const text = await readFileUnder(path, 'reader.json');
          if (!text) throw unavailable();
          return parseJson(OutputReader, text, 'output reader');
        },
        catch: unavailable,
      });
      const client = yield* Effect.acquireRelease(
        Effect.tryPromise({ try: () => makeWireClient(reader.socket, reader.secret, requests), catch: unavailable }),
        client => Effect.promise(() => client.close())
      );
      const controller = new AbortController();
      yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()));
      const frames = yield* Effect.tryPromise({
        try: () =>
          runRequest('output', ReadOutput, 'encode', input, encoded =>
            client.call('output', encoded, { [rootHeader]: root }, controller.signal)
          ) as Promise<AsyncIterable<Rpc.SuccessChunk<typeof ReadOutput>>>,
        catch: unavailable,
      });
      return Stream.fromAsyncIterable(frames, unavailable);
    })
  );
