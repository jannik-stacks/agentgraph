import { randomUUID } from 'node:crypto';
import { Effect, Redacted, Stream } from 'effect';
import type { Rpc } from 'effect/rpc';
import { Refused, type RunCommand } from './requests.ts';
import { type CommandExit, type SandboxCommand, SandboxError } from './types.ts';

type Frame = Rpc.SuccessChunk<typeof RunCommand>;
export type RunCommandCall = (payload: Rpc.Payload<typeof RunCommand>, signal: AbortSignal) => Promise<unknown>;

const held = new Map<string, Redacted.Redacted>();

export const readCredential = async (reference: string) => {
  const value = held.get(reference);
  if (!value) throw new Refused({ reason: `no credential ${reference} is held for a running command` });
  return Redacted.value(value);
};

const holdCredentials = (secrets: SandboxCommand['secrets'] = {}) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Object.fromEntries(
        Object.entries(secrets).map(([name, value]) => {
          const reference = randomUUID();
          held.set(reference, value);
          return [name, reference];
        })
      )
    ),
    references => Effect.sync(() => Object.values(references).forEach(reference => held.delete(reference)))
  );

const infra = (e: unknown) =>
  e instanceof SandboxError ? e : new SandboxError({ reason: 'infra', detail: `command.run: ${String(e)}` });

export const readCommandLines = (run: RunCommandCall, c: SandboxCommand) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const credentials = yield* holdCredentials(c.secrets);
      const controller = new AbortController();
      const payload = {
        argv: [c.cmd, ...c.args] as const,
        workspace: {
          work: c.dir,
          ...(c.home && { home: c.home }),
          ...(c.graph && { graph: c.graph }),
          ...(c.input && { input: c.input }),
          ...(c.output && { output: c.output }),
        },
        profile: {
          network: c.network,
          ...(c.readonly && { readonly: true as const }),
          ...(c.limits && { limits: c.limits }),
          ...(c.tools && { tools: c.tools }),
        },
        env: c.env,
        credentials,
        timeoutMs: c.minutes * 60_000,
      };
      const frames = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: async () => ((await run(payload, controller.signal)) as AsyncIterable<Frame>)[Symbol.asyncIterator](),
          catch: infra,
        }),
        frames =>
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
