import { Option, Schema } from 'effect';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

const isPlain = (value: unknown, depth = 0): boolean =>
  typeof value !== 'object' ||
  value === null ||
  (depth <= 32 &&
    Reflect.ownKeys(value).every(key => {
      const field = Object.getOwnPropertyDescriptor(value, key)!;
      return (
        typeof key === 'string' &&
        ((key === 'length' && Array.isArray(value)) ||
          (field.enumerable === true && 'value' in field && isPlain(field.value, depth + 1)))
      );
    }));

export const JsonValue = Schema.declare<JsonValue>(
  (value): value is JsonValue => isPlain(value) && Schema.is(Schema.Json)(value)
);
const Origin = Schema.Struct({
  plugin: Schema.String,
  version: Schema.String,
  job: Schema.String,
  input: JsonValue,
});
const EngineMetadata = Schema.Struct({
  origin: Schema.optionalKey(Origin),
  continued: Schema.optionalKey(Schema.Struct({ ...Origin.fields, at: Schema.String })),
});
export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export const readPath = (value: unknown, path: string) =>
  path.split('.').reduce<unknown>((at, key) => (isRecord(at) ? at[key] : undefined), value);

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

export const ownerPattern = /^[a-z][a-z0-9_-]*$/;

const Owner = Schema.String.check(Schema.isPattern(ownerPattern));

export const PluginMetadata = JsonValue.check(
  Schema.makeFilter(value =>
    isRecord(value) && Object.keys(value).every(Schema.is(Owner)) ? true : 'metadata needs owner names'
  )
).pipe(
  Schema.decodeTo(
    Schema.Record(Owner, JsonValue).check(
      Schema.makeFilter(meta =>
        bytes(meta) <= 32_768 && Object.values(meta).every(value => bytes(value) <= 8_192)
          ? true
          : 'metadata exceeds 8192 bytes per owner or 32768 bytes total'
      ),
      Schema.makeFilter(meta =>
        !Object.hasOwn(meta, 'engine') ||
        Option.isSome(Schema.decodeUnknownOption(EngineMetadata, { onExcessProperty: 'error' })(meta.engine))
          ? true
          : 'meta.engine must contain engine origin or continuation data'
      )
    )
  )
);
export type PluginMetadata = typeof PluginMetadata.Type;

export const getRunOrigin = (meta: PluginMetadata | undefined) => {
  const origin = meta?.engine === undefined ? undefined : Schema.decodeUnknownSync(EngineMetadata)(meta.engine).origin;
  if (origin === undefined) return;
  const json = JSON.stringify(origin);
  return Schema.decodeUnknownSync(Origin)(JSON.parse(json));
};

export const makeContinuedMeta = (
  before: PluginMetadata | undefined,
  input: PluginMetadata,
  at: string
): PluginMetadata => {
  const engine = before?.engine === undefined ? {} : Schema.decodeUnknownSync(EngineMetadata)(before.engine);
  const origin = getRunOrigin(input);
  return { ...before, ...input, engine: { ...engine, ...(origin && { continued: { ...origin, at } }) } };
};
