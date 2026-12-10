import { randomUUID } from 'node:crypto';
import { Effect, Redacted, Stream, Struct } from 'effect';
import type { Rpc } from 'effect/rpc';
import { Refused, type RunCommand } from './requests.ts';
import { type CommandExit, type SandboxCommand, makeInfraError, SandboxError } from './exec.ts';

type Frame = Rpc.SuccessChunk<typeof RunCommand>;
export type RunCommandCall = (payload: Rpc.Payload<typeof RunCommand>, signal: AbortSignal) => Promise<unknown>;

const held = new Map<string, { value: Redacted.Redacted; signal: AbortSignal }>();

export const readCredential = async (
  reference: string,
  host: { caller: string; signal: AbortSignal },
  runner?: string
) => {
  const found = held.get(reference);
  if (!found || found.signal !== host.signal || host.caller !== runner)
    throw new Refused({ reason: `no credential ${reference} is held for a command of plugin ${host.caller}` });
  return Redacted.value(found.value);
};

const holdCredentials = (signal: AbortSignal, secrets: SandboxCommand['secrets'] = {}) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Object.fromEntries(
        Object.entries(secrets).map(([name, value]) => {
          const reference = randomUUID();
          held.set(reference, { value, signal });
          return [name, reference];
        })
      )
    ),
    references => Effect.sync(() => Object.values(references).forEach(reference => held.delete(reference)))
  );

export const makeRequestError = (request: string) => (e: unknown) =>
  e instanceof SandboxError ? e : makeInfraError(`${request}: ${String(e)}`);
const infra = makeRequestError('command.run');

export const readCommandLines = (run: RunCommandCall, c: SandboxCommand, session?: string) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const controller = new AbortController();
      const credentials = yield* holdCredentials(controller.signal, c.secrets);
      const payload = {
        session: session ?? randomUUID(),
        argv: [c.cmd, ...c.args] as const,
        workspace: { work: c.dir, ...Struct.pick(c, ['home', 'graph', 'input', 'output']) },
        profile: { ...Struct.pick(c, ['network', 'limits', 'tools']), ...(c.readonly && { readonly: true as const }) },
        env: c.env,
        credentials,
        timeoutMs: c.minutes * 60_000,
      };
      yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()));
      const frames = yield* Effect.tryPromise({
        try: async () => ((await run(payload, controller.signal)) as AsyncIterable<Frame>)[Symbol.asyncIterator](),
        catch: infra,
      });
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          controller.abort();
          await frames.return?.();
        })
      );
      let exited = false;
      return Stream.fromAsyncIterable({ [Symbol.asyncIterator]: () => frames }, infra).pipe(
        Stream.takeUntil(frame => frame.type === 'exit'),
        Stream.map((frame): string | Pick<CommandExit, 'code' | 'used'> => {
          if (frame.type === 'line') return frame.text;
          exited = true;
          return { code: frame.code, ...(frame.used && { used: frame.used }) };
        }),
        Stream.concat(
          Stream.suspend(() => (exited ? Stream.empty : Stream.fail(infra('the command ended without an exit frame'))))
        )
      );
    })
  );
