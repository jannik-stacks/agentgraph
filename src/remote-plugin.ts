import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { extname } from 'node:path';
import { createInterface } from 'node:readline';
import type { Socket } from 'node:net';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { type JsonSchema, Redacted, Schema, SchemaRepresentation } from 'effect';
import { isRecord, type JsonValue } from './meta.ts';
import { Proposal } from './proposal.ts';
import { parseJson } from './read.ts';

export const hookKinds = ['event', 'status', 'delivery', 'end', 'session'] as const;
export const keyLocations = ['settings', 'workflow', 'step', 'agent', 'check'] as const;
export const claimLocations = [...keyLocations, 'on'] as const;

export const SchemaDocument = Schema.declare(
  (value): value is JsonSchema.Document<'draft-2020-12'> => isRecord(value) && value.dialect === 'draft-2020-12'
);

export const PluginManifest = Schema.Struct({
  name: Schema.String,
  env: Schema.Array(Schema.String),
  settings: Schema.optionalKey(SchemaDocument),
  tools: Schema.Record(
    Schema.String,
    Schema.Struct({ description: Schema.String, inputSchema: Schema.Record(Schema.String, Schema.Unknown) })
  ),
  hooks: Schema.Array(Schema.Literals(hookKinds)),
  watch: Schema.optionalKey(Schema.Literal(true)),
  key: Schema.optionalKey(SchemaDocument),
  claims: Schema.optionalKey(
    Schema.Array(Schema.Struct({ at: Schema.Literals(claimLocations), key: Schema.String, schema: SchemaDocument }))
  ),
  data: Schema.optionalKey(
    Schema.Struct({ schema: SchemaDocument, reads: Schema.optionalKey(Schema.Array(Schema.String)) })
  ),
});
export type PluginManifest = typeof PluginManifest.Type;

const Ask = Schema.Union([
  Schema.Struct({ ask: Schema.Int, op: Schema.Literal('write'), issue: Schema.Int, proposal: Proposal }),
  Schema.Struct({
    ask: Schema.Int,
    op: Schema.Literal('searchIssues'),
    query: Schema.String,
    options: Schema.optionalKey(
      Schema.Struct({
        state: Schema.optionalKey(Schema.Literals(['open', 'closed', 'all'])),
        limit: Schema.optionalKey(Schema.Int),
      })
    ),
  }),
  Schema.Struct({ ask: Schema.Int, op: Schema.Literal('readFile'), ref: Schema.String }),
  Schema.Struct({ ask: Schema.Int, op: Schema.Literal('readData'), owner: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ ask: Schema.Int, op: Schema.Literal('writeData'), value: Schema.Unknown }),
  Schema.Struct({
    ask: Schema.Int,
    op: Schema.Literal('readClaim'),
    at: Schema.Literals(keyLocations),
    name: Schema.String,
    key: Schema.String,
    step: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ ask: Schema.Int, op: Schema.Literal('readInstances') }),
  Schema.Struct({ ask: Schema.Int, op: Schema.Literal('readEvents'), instance: Schema.String, since: Schema.String }),
  Schema.Struct({
    ask: Schema.Int,
    op: Schema.Literal('deliver'),
    instance: Schema.String,
    events: Schema.Array(Schema.Unknown),
    sweep: Schema.optionalKey(Schema.Literal(true)),
  }),
]);
type Ask = typeof Ask.Type;
export type AskFields = { [K in Ask['op']]: Omit<Extract<Ask, { op: K }>, 'ask'> }[Ask['op']];

const ServiceLine = Schema.Union([
  Ask,
  Schema.Struct({ done: Schema.Literal(true), result: Schema.optionalKey(Schema.Unknown) }),
  Schema.Struct({ error: Schema.String }),
]);
export type ServiceLine = typeof ServiceLine.Encoded;

export type ServedEntry = { manifest: unknown } & ({ spawn: URL; args?: JsonValue } | { url: string; secret?: string });
type Service = { url: string; secret?: string };
type CallContext = {
  readonly settings: unknown;
  readonly env: Readonly<Record<string, Redacted.Redacted>>;
  readonly files: { readonly dir: string };
  readonly prices?: string | undefined;
  readonly repo: string;
  readonly tracker?: {
    searchIssues(query: string, options?: Extract<Ask, { op: 'searchIssues' }>['options']): Promise<unknown>;
  };
  readonly watching?: {
    readInstances(): Promise<{ name: string; files: unknown; readEvents(since: string): Promise<unknown> }[]>;
    deliver(delivery: Omit<Extract<Ask, { op: 'deliver' }>, 'ask' | 'op'>): Promise<unknown>;
  };
  write?(issue: number, proposal: Proposal): Promise<unknown>;
  readFile?(ref: string): Promise<{ bytes: Uint8Array; type: string }>;
  readonly data?: { read(owner?: string): Promise<unknown>; write(value: unknown): Promise<void> };
  claim?(at: (typeof keyLocations)[number], name: string, key: string, step?: string): Promise<unknown>;
};

const serviceFile = fileURLToPath(
  new URL(extname(import.meta.filename) === '.ts' ? './plugin-service.ts' : './plugin-service.mjs', import.meta.url)
);
const services = new Map<string, Promise<Service>>();
const writable = new Set(['comment', 'label', 'react', 'field']);

export const readSchema = (document: JsonSchema.Document<'draft-2020-12'>) =>
  SchemaRepresentation.fromJsonSchemaDocument(document, { patterns: 'apply' }) as Schema.Codec<unknown, unknown>;

const listIssues = (value: unknown): number[] =>
  Array.isArray(value)
    ? value.flatMap(listIssues)
    : isRecord(value)
      ? Object.entries(value).flatMap(([key, v]) =>
          key !== 'issue'
            ? listIssues(v)
            : typeof v === 'number'
              ? [v]
              : isRecord(v) && typeof v.number === 'number'
                ? [v.number, ...listIssues(v)]
                : listIssues(v)
        )
      : [];

const readEnv = (context: CallContext) =>
  Object.fromEntries(Object.entries(context.env).map(([name, value]) => [name, Redacted.value(value)]));

const startService = async (
  { spawn: module, args }: Extract<ServedEntry, { spawn: URL }>,
  context: CallContext
): Promise<Service> => {
  await mkdir(context.files.dir, { recursive: true });
  const secret = randomBytes(32).toString('hex');
  const child = spawn(process.execPath, [serviceFile, module.href], {
    cwd: context.files.dir,
    env: {
      ...readEnv(context),
      AGENTGRAPH_PLUGIN_SETTINGS: JSON.stringify(context.settings ?? {}),
      ...(args !== undefined && { AGENTGRAPH_PLUGIN_ARGS: JSON.stringify(args) }),
      AGENTGRAPH_PLUGIN_SECRET: secret,
      ...(context.prices && { AGENTGRAPH_PRICES: context.prices }),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk;
    process.stderr.write(chunk);
  });
  const [line] = await Promise.race([
    once(createInterface({ input: child.stdout }), 'line'),
    once(child, 'exit').then(([code]) => {
      const error = stderr
        .split('\n')
        .find(line => /^\w*Error: /.test(line))
        ?.replace(/^\w*Error: /, '');
      throw new Error(error ?? `plugin service ${module.href} exited ${code}`);
    }),
  ]);
  child.unref();
  for (const pipe of [child.stdin, child.stdout, child.stderr]) (pipe as unknown as Socket).unref();
  const { port } = parseJson(Schema.Struct({ port: Schema.Int }), String(line), module.href);
  return { url: `http://127.0.0.1:${port}`, secret };
};

const checkManifest = async (service: Service, manifest: unknown) => {
  const response = await fetch(`${service.url}/manifest`, {
    headers: service.secret ? { authorization: `Bearer ${service.secret}` } : {},
    signal: AbortSignal.timeout(10_000),
  });
  if (!isDeepStrictEqual(await response.json(), manifest))
    throw new Error(`plugin service at ${service.url} serves a manifest that differs from its entry`);
  return service;
};

const openService = (entry: ServedEntry, context: CallContext) => {
  const key =
    'url' in entry
      ? entry.url
      : JSON.stringify([entry.spawn.href, entry.args, context.files.dir, context.settings, readEnv(context)]);
  const known = services.get(key);
  if (known) return known;
  const opened = ('url' in entry ? Promise.resolve(entry) : startService(entry, context)).then(service =>
    checkManifest(service, entry.manifest)
  );
  services.set(key, opened);
  opened.catch(() => services.delete(key));
  return opened;
};

const answer = async (ask: Ask, context: CallContext, issues: Set<number>) => {
  if (ask.op === 'searchIssues') {
    if (!context.tracker) throw new Error('searchIssues is open to tools and hooks only');
    return context.tracker.searchIssues(ask.query, ask.options);
  }
  if (ask.op === 'readInstances' || ask.op === 'readEvents' || ask.op === 'deliver') {
    if (!context.watching) throw new Error(`${ask.op} is open to watch only`);
    if (ask.op === 'deliver') return context.watching.deliver(ask);
    const instances = await context.watching.readInstances();
    if (ask.op === 'readInstances') return instances.map(({ files: _, readEvents: _r, ...i }) => i);
    const i = instances.find(i => i.name === ask.instance);
    if (!i) throw new Error(`no instance ${ask.instance}`);
    return i.readEvents(ask.since);
  }
  if (ask.op === 'readFile') {
    if (!context.readFile) throw new Error('readFile is open to tools only');
    const file = await context.readFile(ask.ref);
    return { type: file.type, bytes: Buffer.from(file.bytes).toString('base64') };
  }
  if (ask.op === 'readClaim') {
    if (!context.claim) throw new Error('readClaim is open to hooks only');
    return context.claim(ask.at, ask.name, ask.key, ask.step);
  }
  if (ask.op === 'readData' || ask.op === 'writeData') {
    if (!context.data) throw new Error(`${ask.op} is open to hooks only`);
    return ask.op === 'readData' ? context.data.read(ask.owner) : context.data.write(ask.value);
  }
  if (!context.write || !writable.has(ask.proposal.kind)) throw new Error(`a plugin cannot write ${ask.proposal.kind}`);
  if (!issues.has(ask.issue))
    return { proposal: ask.proposal, ok: false, reason: `issue ${ask.issue} is outside this call` };
  return context.write(ask.issue, ask.proposal);
};

const callService = async (
  entry: ServedEntry,
  name: string,
  path: string,
  context: CallContext,
  body: { input: unknown; meta?: unknown; key?: unknown },
  signal?: AbortSignal
) => {
  const service = await openService(entry, context);
  const call = randomUUID();
  const post = (route: string, payload: object) =>
    fetch(`${service.url}/${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(service.secret && { authorization: `Bearer ${service.secret}` }),
      },
      body: JSON.stringify(payload),
      ...(signal && { signal }),
    });
  const response = await post(path, { call, repo: context.repo, ...body });
  if (!response.ok || !response.body) throw new Error(`plugin ${name}: ${path} answered ${response.status}`);
  const issues = new Set(listIssues(body.input));
  for await (const text of createInterface({ input: Readable.fromWeb(response.body as ReadableStream) })) {
    const line = parseJson(ServiceLine, text, `plugin ${name}`);
    if ('error' in line) throw new Error(`plugin ${name}: ${line.error}`);
    if ('done' in line) return line.result;
    const reply = await answer(line, context, issues).then(
      value => ({ value }),
      (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) })
    );
    await post('answers', { call, ask: line.ask, ...reply });
  }
  throw new Error(`plugin ${name}: ${path} ended without a result`);
};

export const makeService = (entry: ServedEntry) => {
  const manifest = Schema.decodeUnknownSync(PluginManifest)(entry.manifest);
  return {
    manifest,
    settingsSchema: manifest.settings && readSchema(manifest.settings),
    data: manifest.data && { ...manifest.data, schema: readSchema(manifest.data.schema) },
    call: (
      path: string,
      context: CallContext,
      body: { input: unknown; meta?: unknown; key?: unknown },
      signal?: AbortSignal
    ) => callService(entry, manifest.name, path, context, body, signal),
  };
};
