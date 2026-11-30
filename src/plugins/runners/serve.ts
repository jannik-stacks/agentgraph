import { type Context, Effect, Layer, Redacted, Stream } from 'effect';
import { makeHandler, makePlugin, type PluginContext, type RunnerHost } from '../../plugin.ts';
import { ReadCredential, readDigest, RunCommand } from '../../requests.ts';
import { Runner, type RunnerCheckout } from '../../sandbox.ts';
import { SandboxError } from '../../types.ts';

const opened = new Map<string, { lines: RunnerCheckout['lines']; services: Context.Context<never> }>();

export const makeSharedRunner = <E, R>(layer: Layer.Layer<Runner, E, R>) =>
  Layer.effect(
    Runner,
    Effect.gen(function* () {
      const runner = yield* Runner;
      return {
        ...runner,
        open: (...args: Parameters<Runner['Service']['open']>) =>
          Effect.tap(runner.open(...args), ({ lines }) =>
            Effect.acquireRelease(
              Effect.map(Effect.context(), services => opened.set(args[0].dir, { lines, services })),
              () => Effect.sync(() => opened.delete(args[0].dir))
            )
          ),
      };
    })
  ).pipe(Layer.provide(layer));

const waitForAbort = (signal: AbortSignal) =>
  Effect.callback<void>(resume => {
    if (signal.aborted) return resume(Effect.void);
    signal.addEventListener('abort', () => resume(Effect.void), { once: true });
  });

const handles = makeHandler(RunCommand, async function* (payload, { need, signal }) {
  const { argv, workspace, profile, env, credentials, timeoutMs } = payload;
  const found = opened.get(workspace.work);
  if (!found) throw new SandboxError({ reason: 'infra', detail: `${workspace.work} is not an open workspace` });
  const secrets = Object.fromEntries(
    await Promise.all(
      Object.entries(credentials).map(async ([name, reference]) => [
        name,
        Redacted.make(String(await need(ReadCredential._tag, { reference }, ReadCredential))),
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
});

export const makeRunnerPlugin = (definition: {
  name: string;
  env?: string[];
  runner: (host: PluginContext & RunnerHost) => Layer.Layer<Runner, unknown>;
}) =>
  makePlugin({
    ...definition,
    runner: host => makeSharedRunner(definition.runner(host)),
    needs: { credential: { request: ReadCredential._tag, digest: readDigest(ReadCredential) } },
    handles,
  });
