import { Effect, Layer, Schema, Struct } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';
import { Rpc, RpcClient, type RpcClientError, RpcGroup, RpcMiddleware, RpcSerialization } from 'effect/rpc';
import { NonNegativeInt, PositiveInt, VerbCall } from './event.ts';
import { ReadSubjectView } from './plugins/subjects/requests.ts';
import { ResultSheet } from './results.ts';
import { Run, RunRecord, TimelineLine, Verdict } from './record.ts';
import { CommandCursor, CommandFrame } from './exec.ts';

export const ActionError = Schema.TaggedStruct('ActionError', { message: Schema.String });

export const ReadOutput = Rpc.make('output', {
  payload: { id: RunRecord.fields.id, ...CommandCursor.fields },
  success: CommandFrame,
  error: ActionError,
  stream: true,
});

export const listedRunFields = [
  'id',
  'workflow',
  'subject',
  'title',
  'body',
  'step',
  'status',
  'tries',
  'rounds',
  'reason',
  'waiting',
  'costNote',
  'replyTo',
  'parent',
  'started',
  'ended',
] as const;

export const ServedRun = Schema.Struct({
  fixture: Schema.String,
  repo: Schema.String,
  run: RunRecord.mapFields(Struct.pick(listedRunFields)),
  labels: Schema.Record(Schema.String, Schema.String),
  trace: Schema.optionalKey(Schema.mutable(Schema.Array(TimelineLine))),
  data: Schema.optionalKey(Schema.String),
  instance: Schema.optionalKey(Schema.String),
  pull: Schema.optionalKey(Schema.String),
  branch: Schema.optionalKey(Schema.String),
  usd: Schema.Number,
  limit: Schema.optionalKey(Schema.String),
  lastAt: Schema.optionalKey(Schema.String),
  urls: Schema.Array(Schema.String),
});
export type ServedRun = typeof ServedRun.Type;

export const OpenedRun = Schema.Struct({
  ...ServedRun.fields,
  run: RunRecord,
  trace: Schema.mutable(Schema.Array(TimelineLine)),
});
export type OpenedRun = typeof OpenedRun.Type;

export const RunLineCount = Schema.Struct({
  trace: NonNegativeInt,
  checks: NonNegativeInt,
});

export const Trail = Schema.mutable(
  Schema.Array(
    Schema.Struct({
      at: Run.mapFields(Struct.pick(['step', 'status', 'tries', 'rounds'])),
      outcome: Schema.Union([
        Schema.Struct({ kind: Schema.Literal('failed'), failed: Schema.Number }),
        Schema.Struct({ kind: Schema.Literal('back'), outOfRounds: Schema.Literal(true) }),
        Schema.Struct({ kind: Schema.Literals(['pass', 'back', 'ask', 'answer', 'stop']) }),
      ]),
    })
  )
);
export type Trail = typeof Trail.Type;

export class ActionUser extends RpcMiddleware.Service<ActionUser>()('ActionUser', { error: ActionError }) {}

export const Actions = RpcGroup.make(
  ReadOutput,
  Rpc.make('show', {
    payload: { issue: Schema.optionalKey(PositiveInt) },
    success: Schema.Struct({
      issues: ReadSubjectView.successSchema,
      runs: Schema.Array(Run),
      notes: Schema.Array(Schema.String),
    }),
    error: ActionError,
  }),
  Rpc.make('log', { payload: { hash: Schema.String }, success: Schema.NullOr(Schema.String), error: ActionError }),
  Rpc.make('runs', {
    success: Schema.Array(Schema.Struct({ ...ServedRun.fields, trail: Trail })),
    error: ActionError,
  }),
  Rpc.make('run', {
    payload: { id: Schema.String, after: Schema.optionalKey(RunLineCount) },
    success: Schema.NullOr(OpenedRun),
    error: ActionError,
  }),
  Rpc.make('results', { success: ResultSheet, error: ActionError }),
  Rpc.make('watch', {
    payload: { issue: Schema.optionalKey(PositiveInt) },
    success: Schema.Array(RunRecord),
    stream: true,
    error: ActionError,
  }),
  Rpc.make('verdicts', {
    payload: { workflow: Schema.String, step: Schema.String, check: Schema.String },
    success: Schema.Array(Verdict),
    error: ActionError,
  }),
  Rpc.make('say', {
    payload: { issue: PositiveInt, text: Schema.Trimmed.check(Schema.isNonEmpty()) },
    error: ActionError,
  }),
  Rpc.make('label', {
    payload: { id: Schema.String, patch: Schema.Record(Schema.String, Schema.NullOr(Schema.String)) },
    success: Schema.Record(Schema.String, Schema.String),
    error: ActionError,
  }),
  Rpc.make('prune', {
    payload: { apply: Schema.Boolean },
    success: Schema.Struct({ files: Schema.Number, bytes: Schema.Number }),
    error: ActionError,
  }),
  Rpc.make('instruct', {
    payload: Schema.Union([
      Schema.Struct({
        kind: Schema.Literal('check'),
        checks: Schema.Array(Schema.String),
        workflow: Schema.optionalKey(Schema.String),
        issue: Schema.optionalKey(PositiveInt),
      }),
      VerbCall,
    ]),
    success: Schema.Array(RunRecord),
    error: ActionError,
  })
).middleware(ActionUser);

export const runActions = <A, E>(
  href: string,
  fetch: typeof globalThis.fetch,
  use: (actions: RpcClient.FromGroup<typeof Actions, RpcClientError.RpcClientError>) => Effect.Effect<A, E>
) => {
  const url = new URL(href);
  const protocol = RpcClient.layerProtocolHttp({
    url: url.origin + url.pathname,
    transformClient: HttpClient.mapRequest(HttpClientRequest.setUrlParams(url.searchParams)),
  }).pipe(
    Layer.provide([
      FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))),
      RpcSerialization.layerNdjson,
    ])
  );
  return Effect.scoped(Effect.flatMap(RpcClient.make(Actions).pipe(Effect.provide(protocol)), use));
};
