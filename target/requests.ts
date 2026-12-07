import { Schema as S, Struct } from 'effect';
import { Rpc } from 'effect/rpc';
import {
  AcceptedOperation,
  CheckResult,
  Refused,
  Subject,
  RunView,
  WorkIdentity,
  UsageSample,
  UsageEntry,
  WorkspaceRequirements,
} from './types.ts';

const text = S.NonEmptyString;
const dict = S.Record(S.String, S.String);
const run = { id: RunView.fields.id, instance: RunView.fields.instance };
const change = { ...run, key: text };
const reason = { ...change, why: text };
const changed = { success: RunView, error: Refused };
const entry = S.Struct({ at: text, step: text, check: text, result: CheckResult });
const usage = UsageSample.fields.usage;

export const engine = {
  startRun: Rpc.make('run.start', {
    payload: {
      instance: run.instance,
      workflow: text,
      key: text,
      text,
      subject: S.optionalKey(Subject),
      parent: S.optionalKey(run.id),
    },
    ...changed,
  }),
  tellRun: Rpc.make('run.tell', { payload: { ...change, text }, ...changed }),
  moveRun: Rpc.make('run.move', { payload: { ...reason, move: S.Literals(['pass', 'back']) }, ...changed }),
  stopRun: Rpc.make('run.stop', { payload: reason, ...changed }),
  endSession: Rpc.make('session.end', { payload: reason, ...changed }),
  resumeRun: Rpc.make('run.resume', { payload: change, ...changed }),
  restartRun: Rpc.make('run.restart', {
    payload: { ...change, step: S.optionalKey(text), definition: S.optionalKey(text) },
    ...changed,
  }),
  archiveRun: Rpc.make('run.archive', { payload: { ...change, archived: S.Boolean }, ...changed }),
  checkRun: Rpc.make('run.check', {
    payload: { ...change, checks: S.NonEmptyArray(text), work: WorkIdentity },
    ...changed,
  }),
  readOperation: Rpc.make('operation.read', {
    payload: change,
    success: AcceptedOperation,
    error: Refused,
  }),
  readUsage: Rpc.make('usage.read', {
    payload: { instance: run.instance, after: S.optionalKey(text) },
    success: S.Struct({ samples: S.Array(UsageEntry), cursor: text }),
    error: Refused,
  }),
  observeUsage: Rpc.make('usage.observe', {
    payload: { instance: run.instance, after: text },
    success: UsageEntry,
    stream: true,
    error: Refused,
  }),
  readRun: Rpc.make('run.read', { payload: run, ...changed }),
  listRuns: Rpc.make('run.list', {
    payload: { instance: run.instance, subject: S.optionalKey(Subject) },
    success: S.Array(RunView),
    error: Refused,
  }),
  readHistory: Rpc.make('run.history', {
    payload: run,
    success: S.Struct({ checks: S.Array(entry), trace: S.Array(S.Json) }),
    error: Refused,
  }),
  writeTrace: Rpc.make('trace.write', { payload: { ...change, data: S.Json }, error: Refused }),
};

export const notices = {
  sync: Rpc.make('instances.changed', {
    payload: { instance: run.instance },
    success: S.Struct({ due: S.optionalKey(S.Finite) }),
  }),
  changed: Rpc.make('status.changed', { payload: { run: RunView, key: text } }),
  result: Rpc.make('result.changed', { payload: { run: RunView, key: text, entry } }),
  checked: Rpc.make('session.checked', {
    payload: { run: RunView, usage },
    success: S.Struct({
      wait: S.optionalKey(text),
      maximum: S.optionalKey(usage.mapFields(Struct.map(S.optionalKey))),
    }),
  }),
};

const dir = S.Struct({ dir: text });
const command = {
  ...dir.fields,
  session: text,
  argv: S.NonEmptyArray(text),
  env: dict,
  credentials: dict,
  tools: S.optionalKey(S.Struct({ url: text, credential: text })),
  limits: S.optionalKey(S.Struct({ memoryBytes: S.Int, cpus: S.Finite })),
  network: S.Literals(['none', 'proxy', 'open']),
  timeoutMs: S.Finite,
};
const chunk = S.Union([S.Struct({ offset: S.Int, line: S.String }), S.Struct({ offset: S.Int, exit: S.Int, usage })]);

const executionError = S.Union([
  Refused,
  S.Struct({ failure: S.Literals(['infra', 'host', 'timeout']), detail: text }),
]);

export const runner = {
  open: Rpc.make('workspace.open', {
    payload: S.Struct({ ...run, requirements: WorkspaceRequirements, readonly: S.Boolean }),
    success: S.Struct({ ...dir.fields, relay: text }),
    error: executionError,
  }),
  close: Rpc.make('workspace.close', { payload: dir, error: executionError }),
  exec: Rpc.make('command.run', { payload: command, success: chunk, stream: true, error: executionError }),
  replay: Rpc.make('command.replay', {
    payload: { ...dir.fields, session: command.session, after: S.Int },
    success: chunk,
    stream: true,
    error: executionError,
  }),
  read: Rpc.make('file.read', { payload: { ...dir.fields, path: text }, success: S.String, error: executionError }),
  write: Rpc.make('file.write', { payload: { ...dir.fields, path: text, base64: S.String }, error: executionError }),
};

export const readCredential = Rpc.make('credential.read', {
  payload: { reference: text },
  success: S.RedactedFromValue(S.String),
  error: Refused,
});
export const checkLogin = Rpc.make('login.check', {
  payload: { url: text, headers: dict, form: S.optionalKey(dict) },
  success: S.Union([S.Struct({ user: text }), S.Struct({ login: text }), S.Struct({ refuse: text })]),
  error: Refused,
});
export const readPage = (owner: string) =>
  Rpc.make(`${owner}.page.read`, {
    payload: { instance: run.instance },
    success: S.Struct({
      views: S.Array(
        S.Union([
          S.Struct({ text: S.String }),
          S.Struct({ title: text, rows: S.Array(dict) }),
          S.Struct({ label: text, request: text, input: S.Record(S.String, S.Unknown) }),
        ])
      ),
    }),
    error: Refused,
  });

export const harness = {
  prepare: Rpc.make('session.prepare', {
    payload: { run: RunView, session: command.session, input: text, output: text },
    success: S.Struct({ argv: command.argv, env: dict, credentials: dict }),
    error: Refused,
  }),
  finish: Rpc.make('session.finish', {
    payload: { run: RunView, session: command.session, exit: S.Int, output: S.String },
    success: S.Union([S.Struct({ result: S.String }), S.Struct({ question: text }), S.Struct({ rejected: text })]),
    error: Refused,
  }),
};
