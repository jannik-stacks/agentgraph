import { type Context, Effect, Redacted, Stream } from 'effect';
import type { Rpc } from 'effect/rpc';
import { ReadCredential, type RunCommand, type RequestHost } from '../../requests.ts';
import type { SandboxRunner, RunnerCheckout } from '../../runner.ts';
import { makeInfraError } from '../../exec.ts';

const opened = new Map<string, { lines: RunnerCheckout['lines']; services: Context.Context<never> }>();

export const makeSharedRunner = <E, R>(factory: Effect.Effect<SandboxRunner, E, R>) =>
  Effect.map(factory, runner => ({
    ...runner,
    open: (...args: Parameters<SandboxRunner['open']>) =>
      Effect.tap(runner.open(...args), ({ lines }) =>
        Effect.acquireRelease(
          Effect.map(Effect.context(), services => {
            const entry = { lines, services };
            opened.set(args[0].dir, entry);
            return entry;
          }),
          entry => Effect.sync(() => opened.get(args[0].dir) === entry && opened.delete(args[0].dir))
        )
      ),
  }));

const waitForAbort = (signal: AbortSignal) =>
  Effect.callback<void>(resume => {
    if (signal.aborted) return resume(Effect.void);
    signal.addEventListener('abort', () => resume(Effect.void), { once: true });
  });

export async function* runRunnerCommand(payload: Rpc.Payload<typeof RunCommand>, { call, signal }: RequestHost) {
  const { argv, workspace, profile, env, credentials, timeoutMs } = payload;
  const found = opened.get(workspace.work);
  if (!found) throw makeInfraError(`${workspace.work} is not an open workspace`);
  const secrets = Object.fromEntries(
    await Promise.all(
      Object.entries(credentials).map(async ([name, reference]) => [
        name,
        Redacted.make(await call(ReadCredential, { reference })),
      ])
    )
  );
  const [cmd, ...args] = argv;
  const { work: dir, ...attached } = workspace;
  const command = { cmd, args, dir, ...attached, ...profile, env, secrets, minutes: timeoutMs / 60_000 };
  yield* Stream.toAsyncIterableWith(
    found.lines(command).pipe(
      Stream.map(item =>
        typeof item === 'string' ? { type: 'line' as const, text: item } : { type: 'exit' as const, ...item }
      ),
      Stream.interruptWhen(waitForAbort(signal)),
      Stream.scoped
    ),
    found.services
  );
}
