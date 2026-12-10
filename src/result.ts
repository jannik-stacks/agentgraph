import { Option, Predicate, Schema, type Types } from 'effect';
import { Flag } from './exec.ts';
import { JsonValue } from './meta.ts';
import { OptionalText } from './proposal.ts';

export const CheckMode = Schema.Literals(['info', 'warn', 'block', 'stop']);

export type ResultType = {
  readonly type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean';
  readonly properties?: Readonly<Record<string, ResultType>>;
  readonly required?: readonly string[];
  readonly items?: ResultType;
  readonly enum?: readonly unknown[];
  readonly const?: unknown;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly description?: string;
  readonly unit?: 'usd' | 'minutes' | 'seconds' | 'tokens' | 'share';
};

const nested = Schema.suspend((): Schema.Codec<ResultType> => ResultType);

const appliesTo = { properties: 'object', required: 'object', items: 'array', minimum: 'number', maximum: 'number' };

export const ResultType = Schema.Struct({
  type: Schema.optionalKey(Schema.Literals(['object', 'array', 'string', 'number', 'integer', 'boolean'])),
  properties: Schema.optionalKey(Schema.Record(Schema.String, nested)),
  required: Schema.optionalKey(Schema.Array(Schema.String)),
  items: Schema.optionalKey(nested),
  enum: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  const: Schema.optionalKey(Schema.Unknown),
  minimum: Schema.optionalKey(Schema.Finite),
  maximum: Schema.optionalKey(Schema.Finite),
  description: Schema.optionalKey(Schema.String),
  unit: Schema.optionalKey(Schema.Literals(['usd', 'minutes', 'seconds', 'tokens', 'share'])),
}).check(
  Schema.makeFilter(
    t => {
      const type = t.type === 'integer' ? 'number' : t.type;
      const wrong = Object.entries(appliesTo).find(([key, applies]) => key in t && type && type !== applies);
      return !wrong || `${wrong[0]} needs type ${wrong[1]}, not ${t.type}`;
    },
    { representation: { id: 'result-type-applies', payload: appliesTo } }
  )
);

export type Result = Record<string, unknown>;

export const Measure = Schema.Struct({
  op: Schema.Literals(['sum', 'count', 'max', 'min', 'last']),
  of: Schema.optionalKey(Schema.Array(Schema.String)),
  where: Schema.optionalKey(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]))),
});
export type Measure = typeof Measure.Type;

export const Watch = Schema.Struct({ measures: Schema.Record(Schema.String, Measure), pass: ResultType });
export type Watch = typeof Watch.Type;

export const PolicyWatch = Schema.Struct({
  when: Schema.Struct({
    measure: Schema.Union([
      Measure,
      Schema.Struct({ op: Schema.Literal('published'), plugin: Schema.NonEmptyString, key: Schema.NonEmptyString }),
    ]),
    comparison: Schema.Literals(['above', 'atLeast', 'below', 'atMost', 'equal', 'notEqual']),
    value: Schema.Finite,
  }),
  action: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal('command'),
      command: Schema.Literal('session.wait'),
      why: Schema.NonEmptyString,
    }),
    Schema.Struct({
      kind: Schema.Literal('request'),
      request: Schema.NonEmptyString,
      digest: Schema.NonEmptyString,
      input: JsonValue,
      debounce: Schema.optionalKey(
        Schema.Struct({
          waitMs: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 2147483647 })),
          maxWaitMs: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 2147483647 })),
        }).check(
          Schema.makeFilter(value => value.maxWaitMs >= value.waitMs || 'maxWaitMs must be at least waitMs', {
            representation: { id: 'debounce-order', payload: {} },
          })
        )
      ),
    }),
  ]),
});

export const spendMeasures = {
  usd: { op: 'sum', of: ['sessionEvent.usd', 'usd'] },
  unpriced: { op: 'last', of: ['sessionEvent.unpriced', 'unpriced'] },
  input: { op: 'sum', of: ['sessionEvent.input'], where: { 'sessionEvent.type': 'usage' } },
  output: { op: 'sum', of: ['sessionEvent.output'], where: { 'sessionEvent.type': 'usage' } },
} as const satisfies Record<string, Measure>;

const readPath = (line: unknown, path: string) =>
  path.split('.').reduce<unknown>((at, key) => (Predicate.isObject(at) ? (at as Result)[key] : undefined), line);

export const makeNextValue = (value: Result, line: unknown, measures: Record<string, Measure>): Result => {
  const next = { ...value };
  for (const [key, m] of Object.entries(measures)) {
    if (Object.entries(m.where ?? {}).some(([path, want]) => readPath(line, path) !== want)) continue;
    const x = m.of ? m.of.map(path => readPath(line, path)).find(v => v !== undefined) : true;
    if (x === undefined) continue;
    const was = next[key];
    if (m.op === 'count') next[key] = Number(was ?? 0) + 1;
    else if (m.op === 'sum') next[key] = Number(was ?? 0) + (typeof x === 'number' ? x : 0);
    else if (m.op === 'last' || was === undefined) next[key] = x;
    else if (m.op === 'max' ? (x as number) > (was as number) : (x as number) < (was as number)) next[key] = x;
  }
  return next;
};

export const defaultReturns = {
  type: 'object',
  required: ['pass'],
  properties: {
    pass: { type: 'boolean', description: 'true when the check passes, false when it fails' },
    why: {
      type: 'string',
      description: 'your findings: what you checked and, when it fails, what is wrong, where, and the smallest fix',
    },
  },
} as const satisfies ResultType;

export const defaultPass = { required: ['pass'], properties: { pass: { const: true } } } as const satisfies ResultType;

export const whyPassUndecided = (returns: ResultType, pass: ResultType, at = 'result'): string | undefined => {
  const numeric = returns.type === 'number' || returns.type === 'integer';
  if ((pass.minimum !== undefined || pass.maximum !== undefined) && !numeric)
    return `${at} is not a number in returns, so it has no minimum or maximum`;
  for (const [key, field] of Object.entries(pass.properties ?? {})) {
    const own = returns.properties?.[key];
    if (!own || !returns.required?.includes(key)) return `${at}.${key} is not a required field of returns`;
    const why = whyPassUndecided(own, field, `${at}.${key}`);
    if (why) return why;
  }
  return undefined;
};

export const findMismatch = (type: ResultType, value: unknown, at = 'result'): string | undefined => {
  const kind = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  const same = process.getBuiltinModule('node:util').isDeepStrictEqual;
  const describe = (t: ResultType | undefined) => (t?.description ? ` (${t.description})` : '');
  if (type.type && type.type !== kind && !(type.type === 'integer' && Number.isInteger(value)))
    return `${at} must be ${/^[aeiou]/.test(type.type) ? 'an' : 'a'} ${type.type}${describe(type)}`;
  if (type.enum && !type.enum.some(e => same(e, value)))
    return `${at} must be one of ${JSON.stringify(type.enum)}${describe(type)}`;
  if ('const' in type && !same(type.const, value))
    return `${at} must be ${JSON.stringify(type.const)}${describe(type)}`;
  if (typeof value === 'number' && type.minimum !== undefined && value < type.minimum)
    return `${at} must be at least ${type.minimum}${describe(type)}`;
  if (typeof value === 'number' && type.maximum !== undefined && value > type.maximum)
    return `${at} must be at most ${type.maximum}${describe(type)}`;
  if (Array.isArray(value) && type.items)
    return value.map((item, i) => findMismatch(type.items!, item, `${at}[${i}]`)).find(Boolean);
  if (kind !== 'object') return undefined;
  const fields = value as Record<string, unknown>;
  for (const key of type.required ?? [])
    if (!(key in fields)) return `${at}.${key} is missing${describe(type.properties?.[key])}`;
  return Object.entries(type.properties ?? {})
    .filter(([key]) => key in fields)
    .map(([key, field]) => findMismatch(field, fields[key], `${at}.${key}`))
    .find(Boolean);
};

const server = `
const findMismatch = ${findMismatch.toString()};
const schema = JSON.parse(process.argv[1]);
const tool = { name: 'result', description: process.argv[2], inputSchema: schema };
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
const answer = ({ method, params }) => {
  if (method === 'initialize')
    return {
      protocolVersion: params?.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'agentgraph', version: '1' },
    };
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools: [tool] };
  if (method !== 'tools/call' || params?.name !== 'result') return;
  const wrong = findMismatch(schema, params.arguments ?? null);
  return { content: [{ type: 'text', text: wrong ? wrong + '. Call result again.' : 'Recorded.' }], isError: !!wrong };
};
require('node:readline')
  .createInterface({ input: process.stdin })
  .on('line', line => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return send({ id: null, error: { code: -32700, message: 'not JSON' } });
    }
    if (message?.id === undefined) return;
    const result = answer(message);
    send(result ? { id: message.id, result } : { id: message.id, error: { code: -32601, message: 'unknown call' } });
  });
`;

export const makeResultServer = (returns: ResultType) => ({
  command: 'node',
  args: [
    '-e',
    server,
    JSON.stringify({ ...returns, type: 'object' }),
    'Records your result for the check. Call it once you have decided.',
  ],
});

export const resultTool = 'mcp__agentgraph__result';

export const getRecordedResult = (
  returns: ResultType,
  { name, input, ok }: { name: string; input: unknown; ok?: boolean }
) =>
  ok &&
  (name === resultTool || name === 'agentgraph_result') &&
  Predicate.isObject(input) &&
  !findMismatch(returns, input)
    ? input
    : undefined;

export const readScriptResult = (output: string) =>
  Option.getOrUndefined(
    Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))(output.trim().split('\n').at(-1) ?? '')
  );

export const CheckResult = Schema.Struct({
  check: Schema.String,
  pass: Schema.Boolean,
  value: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  share: Schema.optionalKey(Schema.Number),
  empty: Flag,
  na: Flag,
  findings: OptionalText,
  ms: Schema.Number,
});

export type CheckResult = Types.Mutable<typeof CheckResult.Type>;

export const PolicyMatch = Schema.Struct({
  instance: Schema.NonEmptyString,
  run: Schema.NonEmptyString,
  id: Schema.NonEmptyString,
  sequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  key: Schema.NonEmptyString,
  revision: Schema.NonEmptyString,
  first: Schema.Struct({ at: Schema.String, value: Schema.Finite }),
  latest: Schema.Struct({ at: Schema.String, value: Schema.Finite, matched: Schema.Boolean }),
  crossings: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});

const UsageOffset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const UsageCursor = Schema.Record(Schema.String, Schema.Struct({ trace: UsageOffset, checks: UsageOffset }));
export const UsageSample = Schema.Struct({
  run: Schema.String,
  record: Schema.Literals(['trace', 'checks']),
  offset: Schema.Int.check(Schema.isGreaterThan(0)),
  at: Schema.String,
  session: OptionalText,
  usd: Schema.Finite,
  unpriced: OptionalText,
});
