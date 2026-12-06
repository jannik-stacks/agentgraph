import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';
import { JsonValue } from '../src/meta.ts';

const cyclic: Record<string, unknown> = {};
cyclic.self = cyclic;
const accessor = Object.defineProperty({}, 'value', { get: () => 'hidden', enumerable: true });

describe('JSON values', () => {
  it.each([
    { bench: null },
    { bench: [true, 1, 'a', { nested: false }] },
    { bench: Object.create(null) },
    { engine: { origin: { plugin: 'bench', version: 'v1', job: 'smoke', input: {} } } },
  ])('accepts public JSON %j', value => {
    expect(Schema.decodeUnknownSync(JsonValue)(value)).toEqual(value);
  });

  it.each([
    { bench: undefined },
    { bench: () => 1 },
    { bench: 1n },
    { bench: Infinity },
    { bench: NaN },
    { bench: new Date() },
    { bench: cyclic },
    { bench: accessor },
    { bench: Object.defineProperty({}, 'toJSON', { value: () => 'unexpected' }) },
    { bench: Object.assign(Array(1), { extra: true }) },
    { bench: { [Symbol('key')]: 1 } },
    { bench: Array(1) },
    { bench: Array.from({ length: 34 }).reduce<unknown>(value => [value], null) },
    new Date(),
  ])('rejects invalid JSON %#', value => {
    expect(Schema.decodeUnknownResult(JsonValue)(value)._tag).toBe('Failure');
  });
});
