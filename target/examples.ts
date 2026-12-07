import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { definePlugin, makeStepRequest, Refused, type RequestContext, type StepSpec } from './types.ts';
import { checkLogin, engine, notices, readPage, runCli, runner } from './requests.ts';

export const folder = definePlugin({
  name: 'folder',
  settings: { at: ['instance'], schema: Schema.Struct({ inbox: Schema.String }) },
  setup(handle) {
    handle(notices.sync, async ({ instance }, { call, settings }) => {
      for (const file of await readdir(settings.inbox)) {
        if (!file.endsWith('.md')) continue;
        const text = await readFile(join(settings.inbox, file), 'utf8');
        await call(engine.startRun, { instance, key: file, workflow: 'repair', text });
      }
      return {};
    });
  },
});

declare function nextDelivery(
  dir: string,
  instance: string
): Promise<
  | {
      key: string;
      thread: string;
      body: string;
      trusted: boolean;
      run?: string;
    }
  | undefined
>;
declare function recordDelivery(
  dir: string,
  instance: string,
  key: string,
  receipt: { run: string; thread: string } | { skipped: string }
): Promise<void>;

export const github = definePlugin({
  name: 'github',
  setup(handle) {
    handle(notices.sync, async ({ instance }, { files, call }) => {
      const delivery = await nextDelivery(files.dir, instance);
      if (!delivery) return {};
      const { key, thread, body: text } = delivery;
      if (!delivery.trusted) {
        await recordDelivery(files.dir, instance, key, { skipped: 'Sender cannot start or answer a run.' });
        return {};
      }
      const run = delivery.run
        ? await call(engine.tellRun, { instance, id: delivery.run, key, text })
        : await call(engine.startRun, { instance, key, workflow: 'repair', text });
      await recordDelivery(files.dir, instance, key, { run: run.id, thread });
      return {};
    });
  },
});

declare const containers: {
  [K in keyof typeof runner]: (
    input: Rpc.Payload<(typeof runner)[K]>,
    signal: AbortSignal
  ) => [Rpc.SuccessChunk<(typeof runner)[K]>] extends [never]
    ? Promise<Rpc.Success<(typeof runner)[K]>>
    : AsyncIterable<Rpc.SuccessChunk<(typeof runner)[K]>>;
};

export const docker = definePlugin({
  name: 'docker',
  setup(handle) {
    handle(runner.open, (at, ctx) => containers.open(at, ctx.signal));
    handle(runner.exec, (cmd, ctx) => containers.exec(cmd, ctx.signal));
    handle(runner.replay, (cursor, ctx) => containers.replay(cursor, ctx.signal));
    handle(runner.read, (file, ctx) => containers.read(file, ctx.signal));
    handle(runner.write, (file, ctx) => containers.write(file, ctx.signal));
    handle(runner.close, (work, ctx) => containers.close(work, ctx.signal));
  },
});

declare function verifyToken(token: string): Promise<string | undefined>;

export const auth = definePlugin({
  name: 'access',
  setup(handle) {
    handle(checkLogin, async ({ headers }) => {
      const token = headers.authorization;
      const user = token && (await verifyToken(token));
      return user ? { user } : { refuse: 'A valid access token is required.' };
    });
  },
});

export const limits = definePlugin({
  name: 'limits',
  settings: { at: ['instance', 'workflow', 'step'], schema: Schema.Struct({ usd: Schema.Finite }) },
  setup(handle) {
    handle(notices.checked, async ({ usage }, { settings }) =>
      usage.usd >= settings.usd
        ? { wait: `Spent ${usage.usd}. Cap is ${settings.usd}.` }
        : { maximum: { usd: settings.usd } }
    );
  },
});

export const countRuns = Rpc.make('counts.read', {
  payload: { instance: Schema.String },
  success: Schema.Int,
  error: Refused,
});

export const counts = definePlugin({
  name: 'counts',
  settings: { at: ['instance'], schema: Schema.Struct({ label: Schema.String }) },
  env: [],
  page: { title: 'Run count', watch: ['status.changed'] },
  cli: { count: { what: 'Count runs', args: '', flags: [] } },
  tools: { count: { description: 'Count runs in this instance', request: countRuns } },
  setup(handle) {
    handle(countRuns, async (input, { call }) => (await call(engine.listRuns, input)).length);
    handle(readPage('counts'), async (input, { call, settings }) => ({
      views: [{ text: `${settings.label}: ${await call(countRuns, input)}` }],
    }));
    handle(runCli('counts'), async ({ instance, command }, { call }) => {
      if (command !== 'count') throw new Refused({ reason: `Unknown command ${command}` });
      return { exit: 0, text: String(await call(countRuns, { instance })) };
    });
  },
});

export const readCount = (ctx: RequestContext, instance: string) => ctx.call(countRuns, { instance });

const confirmRelease = makeStepRequest('release.confirm', Schema.Struct({ version: Schema.NonEmptyString }));

export const release = definePlugin({
  name: 'release',
  setup(handle) {
    handle(confirmRelease, async ({ input, event }): Promise<Rpc.Success<typeof confirmRelease>> => {
      if (event.kind === 'start') return { kind: 'wait', question: `Release ${input.version}?` };
      if (event.answer === 'yes') return { kind: 'pass', report: `Approved ${input.version}` };
      return { kind: 'failed', why: 'Release needs approval.' };
    });
  },
});

export const releaseApproval = {
  name: 'approval',
  kind: 'release.confirm',
  input: { version: 'v2' },
} satisfies StepSpec<typeof confirmRelease>;
