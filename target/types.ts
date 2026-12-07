import { Schema, Struct, type Redacted } from 'effect';
import { Rpc } from 'effect/rpc';

export type PluginRequest = Rpc.AnyWithProps;

type Reply<R> = [Rpc.SuccessChunk<R>] extends [never] ? Promise<Rpc.Success<R>> : AsyncIterable<Rpc.SuccessChunk<R>>;

export type RequestContext<S = undefined> = {
  readonly settings: S;
  readonly caller: string;
  readonly operation: string;
  readonly session?: { readonly run: RunView; readonly id: string };
  readonly signal: AbortSignal;
  readonly files: { readonly dir: string };
  readonly env: Readonly<Record<string, Redacted.Redacted<string> | undefined>>;
  log(line: string): void;
  call<R extends PluginRequest>(request: R, input: NoInfer<Rpc.Payload<R>>): Promise<Awaited<Reply<R>>>;
};

const { TaggedError: makeErrorClass } = Schema;
export class Refused extends makeErrorClass<Refused>()('Refused', {
  reason: Schema.NonEmptyString,
  busy: Schema.optionalKey(Schema.Literal(true)),
}) {}

declare const registered: unique symbol;

export declare function definePlugin<S extends Schema.Top = Schema.Undefined>(plugin: {
  name: string;
  settings?: { at: readonly ('instance' | 'workflow' | 'step' | 'agent' | 'check')[]; schema: S };
  env?: readonly string[];
  setup: (
    handle: <R extends PluginRequest>(
      request: R,
      run: (input: NoInfer<Rpc.Payload<R>>, context: RequestContext<S['Type']>) => NoInfer<Reply<R>>
    ) => void
  ) => void;
  page?: { title: string; watch?: readonly string[] };
  cli?: Readonly<Record<string, { description: string; request: PluginRequest; args?: readonly string[] }>>;
  tools?: Readonly<Record<string, { description: string; request: PluginRequest }>>;
}): { readonly name: string; readonly [registered]: true };

export const CheckResult = Schema.Union([
  Schema.Struct({ status: Schema.Literals(['passed', 'failed']), text: Schema.String }),
  Schema.Struct({ status: Schema.Literal('skipped'), why: Schema.NonEmptyString }),
]);

export type CheckResult = typeof CheckResult.Type;

export type Workflow = {
  name: string;
  steps: Readonly<
    Record<
      string,
      {
        does: { agent: string; skill?: string } | { run: readonly string[] } | { ask: string };
        needs?: readonly string[];
        checks?: readonly string[];
        tries?: number;
        back?: { to: string; rounds: number };
      }
    >
  >;
  checks: Readonly<Record<string, { run: readonly string[] } | { judge: string }>>;
  endChecks?: readonly string[];
};

const State = Schema.Union([
  Schema.Struct({ status: Schema.Literal('running') }),
  Schema.Struct({ status: Schema.Literal('waiting'), question: Schema.NonEmptyString }),
  Schema.Struct({ status: Schema.Literal('waiting'), why: Schema.NonEmptyString }),
  Schema.Struct({ status: Schema.Literal('waiting'), child: Schema.String }),
  Schema.Struct({ status: Schema.Literal('parked'), why: Schema.NonEmptyString }),
  Schema.Struct({ status: Schema.Literal('done'), result: Schema.String }),
  Schema.Struct({ status: Schema.Literal('stopped'), why: Schema.NonEmptyString }),
]);

export const Subject = Schema.Struct({ plugin: Schema.NonEmptyString, id: Schema.NonEmptyString });

export const DefinitionSnapshot = Schema.Struct({
  hash: Schema.NonEmptyString,
  entry: Schema.NonEmptyString,
  files: Schema.Record(Schema.String, Schema.String),
});

export const WorkIdentity = Schema.Struct({ plugin: Schema.NonEmptyString, revision: Schema.NonEmptyString });

export const AcceptedOperation = Schema.Struct({
  id: Schema.NonEmptyString,
  caller: Schema.NonEmptyString,
  key: Schema.NonEmptyString,
  request: Schema.NonEmptyString,
  input: Schema.Json,
  work: Schema.optionalKey(WorkIdentity),
  state: Schema.Union([
    Schema.Struct({ status: Schema.Literal('accepted') }),
    Schema.Struct({ status: Schema.Literal('running'), progress: Schema.Json }),
    Schema.Struct({ status: Schema.Literal('waiting'), why: Schema.NonEmptyString, progress: Schema.Json }),
    Schema.Struct({
      status: Schema.Literal('completed'),
      result: Schema.Union([Schema.Struct({ success: Schema.Json }), Schema.Struct({ error: Schema.Json })]),
      pendingNotifications: Schema.Array(
        Schema.Struct({ key: Schema.NonEmptyString, request: Schema.NonEmptyString, input: Schema.Json })
      ),
    }),
  ]),
});

export const UsageSample = Schema.Struct({
  id: Schema.NonEmptyString,
  at: Schema.NonEmptyString,
  run: Schema.Struct({ id: Schema.NonEmptyString, instance: Schema.NonEmptyString }),
  session: Schema.NonEmptyString,
  usage: Schema.Struct({
    usd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    minutes: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    input: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    output: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
});

export const UsageEntry = Schema.Struct({ cursor: Schema.NonEmptyString, sample: UsageSample });

const RunRecord = Schema.Struct({
  id: Schema.String,
  instance: Schema.String,
  workflow: Schema.String,
  definition: DefinitionSnapshot,
  subject: Schema.optionalKey(Subject),
  parent: Schema.optionalKey(Schema.NonEmptyString),
  step: Schema.String,
  tries: Schema.Int,
  state: State,
  rounds: Schema.Record(Schema.String, Schema.Int),
  operations: Schema.Array(AcceptedOperation),
  usage: Schema.Array(UsageEntry),
});

export const RunView = RunRecord.mapFields(({ operations: _operations, usage: _usage, definition, ...view }) => ({
  ...view,
  definition: definition.mapFields(Struct.pick(['hash', 'entry'])),
}));
export type RunView = typeof RunView.Type;

export const StepOutcome = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('pass'), report: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('failed'), why: Schema.NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal('wait'), question: Schema.NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal('back'), why: Schema.NonEmptyString }),
]);

export function makeStepRequest<const Name extends string, Input extends Schema.Top>(name: Name, input: Input) {
  return Rpc.make(name, {
    payload: {
      run: RunView,
      input,
      event: Schema.Union([
        Schema.Struct({ kind: Schema.Literal('start') }),
        Schema.Struct({ kind: Schema.Literal('resume'), answer: Schema.String }),
      ]),
    },
    success: StepOutcome,
    error: Refused,
  });
}

export type StepSpec<R extends PluginRequest> = {
  name: string;
  kind: R['_tag'];
  input: Rpc.Payload<R> extends { readonly input: infer Input } ? Input : never;
};

export const WorkspaceRequirements = Schema.Struct({
  image: Schema.optionalKey(Schema.NonEmptyString),
  limits: Schema.Array(
    Schema.Struct({ memoryBytes: Schema.optionalKey(Schema.Int), cpus: Schema.optionalKey(Schema.Finite) })
  ),
  network: Schema.Literals(['egress', 'models']),
  sessions: Schema.Boolean,
  offlineCommands: Schema.Boolean,
});
