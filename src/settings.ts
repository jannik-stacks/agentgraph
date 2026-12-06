import { Effect, Schema } from 'effect';
import { GraphSettings } from './schemas.ts';
import { PositiveInt } from './event.ts';

export const InstanceFile = Schema.Struct({
  checkout: Schema.String,
  repo: Schema.optionalKey(Schema.String),
  graph: Schema.optionalKey(Schema.String),
  base: Schema.String,
  owner: Schema.String,
  runner: Schema.optionalKey(Schema.String),
  trust: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
  env: Schema.optionalKey(Schema.String),
  loop: Schema.Boolean.pipe(Schema.withDecodingDefaultType(Effect.succeed(false))),
  provider: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  readonly: Schema.optionalKey(Schema.Boolean),
  exported: Schema.mutableKey(Schema.Record(Schema.String, Schema.String)),
  image: GraphSettings.fields.image,
  limits: Schema.optionalKey(Schema.Struct({ parallel: PositiveInt })),
});

export type Instance = typeof InstanceFile.Type & { dir: string; tracker: string; data: string };
