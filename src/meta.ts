import { Schema } from 'effect';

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
export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export const ownerPattern = /^[a-z][a-z0-9_-]*$/;
