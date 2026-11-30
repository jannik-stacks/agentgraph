import { Effect, Schema } from 'effect';
import { GraphSettings } from './folder.ts';
import { PositiveInt } from './event.ts';

export const InstanceFile = Schema.Struct({
  checkout: Schema.String,
  repo: Schema.optionalKey(Schema.String),
  graph: Schema.optionalKey(Schema.String),
  base: Schema.String,
  owner: Schema.String,
  tracker: Schema.optionalKey(Schema.String),
  runner: Schema.optionalKey(Schema.String),
  trust: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
  env: Schema.optionalKey(Schema.String),
  loop: Schema.Boolean.pipe(Schema.withDecodingDefaultType(Effect.succeed(false))),
  provider: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  readonly: Schema.optionalKey(Schema.Boolean),
  exported: Schema.mutableKey(Schema.Record(Schema.String, Schema.String)),
  image: GraphSettings.fields.image,
  limits: Schema.optionalKey(Schema.Struct({ parallel: PositiveInt })),
  plugins: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

export type Instance = Omit<typeof InstanceFile.Type, 'tracker'> & {
  dir: string;
  tracker: string;
  trackerName?: string;
  data: string;
};
