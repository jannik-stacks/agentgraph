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
import type { PageHost } from './page.ts';
import { type Binding, readFailure, RequestFailure } from './requests.ts';

export const hookKinds = ['event', 'status', 'delivery', 'end', 'session'] as const;
export const keyLocations = ['settings', 'workflow', 'step', 'agent', 'check'] as const;

export const SchemaDocument = Schema.declare(
  (value): value is JsonSchema.Document<'draft-2020-12'> => isRecord(value) && value.dialect === 'draft-2020-12'
);

const Names = Schema.Array(Schema.String);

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
    Schema.Array(
      Schema.Struct({ at: Schema.Literals([...keyLocations, 'on']), key: Schema.String, schema: SchemaDocument })
    )
  ),
  data: Schema.optionalKey(Schema.Struct({ schema: SchemaDocument, reads: Schema.optionalKey(Names) })),
  page: Schema.optionalKey(
    Schema.Struct({ title: Schema.String, schema: SchemaDocument, watch: Schema.optionalKey(Names) })
  ),
  needs: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        request: Schema.String,
        digest: Schema.String,
        optional: Schema.optionalKey(Schema.Literal(true)),
      })
    )
  ),
  handles: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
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
  Schema.Struct({
    ask: Schema.Int,
    op: Schema.Literal('need'),
    request: Schema.String,
    payload: Schema.optionalKey(Schema.Unknown),
  }),
  Schema.Struct({ ask: Schema.Int, op: Schema.Literal('readRuns') }),
  Schema.Struct({ ask: Schema.Int, op: Schema.Literal('readRun'), run: Schema.String }),
  Schema.Struct({ ask: Schema.Int, op: Schema.Literal('readEvents'), since: Schema.String }),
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
  Schema.Struct({ error: Schema.String, failure: Schema.optionalKey(Schema.Unknown) }),
  Schema.Struct({ stream: Schema.Literal(true) }),
  Schema.Struct({ item: Schema.Unknown }),
]);
export type ServiceLine = typeof ServiceLine.Encoded;

export type ServedEntry = { manifest: unknown } & ({ spawn: URL; args?: JsonValue } | { url: string; secret?: string });
type Service = { url: string; secret?: string };
type CallContext = Partial<PageHost> & {
  readonly settings: unknown;
  readonly env: Readonly<Record<string, Redacted.Redacted>>;
  readonly files: { readonly dir: string };
  readonly prices?: string | undefined;
  readonly repo?: string | undefined;
  readonly tracker?: {
    searchIssues(query: string, options?: Extract<Ask, { op: 'searchIssues' }>['options']): Promise<unknown>;
  };
  readInstances?(): Promise<unknown>;
  deliver?(delivery: Omit<Extract<Ask, { op: 'deliver' }>, 'ask' | 'op'>): Promise<unknown>;
  write?(issue: number, proposal: Proposal): Promise<unknown>;
  readFile?(ref: string): Promise<{ bytes: Uint8Array; type: string }>;
  readonly data?: { read(owner?: string): Promise<unknown>; write(value: unknown): Promise<void> };
  claim?(at: (typeof keyLocations)[number], name: string, key: string, step?: string): Promise<unknown>;
  need?(request: string, payload: unknown): Promise<unknown>;
  handled?: readonly string[];
};

const serviceFile = fileURLToPath(
  new URL(extname(import.meta.filename) === '.ts' ? './plugin-service.ts' : './plugin-service.mjs', import.meta.url)
);
const services = new Map<string, Promise<Service>>();
const writable = new Set(['comment', 'label', 'react', 'field']);

export const readSchema = (document: JsonSchema.Document<'draft-2020-12'>) =>
  SchemaRepresentation.fromJsonSchemaDocument(document, { patterns: 'apply' }) as Schema.Codec<unknown, unknown>;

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
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk)).pipe(process.stderr, { end: false });
  const [line] = await Promise.race([
    once(createInterface({ input: child.stdout }), 'line'),
    once(child, 'exit').then(([code]) => {
      throw new Error(/^\w*Error: (.*)$/m.exec(stderr)?.[1] ?? `plugin service ${module.href} exited ${code}`);
    }),
  ]);
  child.unref();
  for (const pipe of [child.stdin, child.stdout, child.stderr]) (pipe as unknown as Socket).unref();
  const { port } = parseJson(Schema.Struct({ port: Schema.Int }), String(line), module.href);
  return { url: `http://127.0.0.1:${port}`, secret };
};

const readAuth = (service: Service) => (service.secret ? { authorization: `Bearer ${service.secret}` } : {});

const checkManifest = async (service: Service, manifest: unknown) => {
  const response = await fetch(`${service.url}/manifest`, {
    headers: readAuth(service),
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

const answer = async (ask: Ask, context: CallContext) => {
  const { tracker, readInstances, readRuns, readRun, readEvents, deliver, data, claim, readFile, write } = context;
  if (ask.op === 'searchIssues' && tracker) return tracker.searchIssues(ask.query, ask.options);
  if (ask.op === 'readInstances' && readInstances) return readInstances();
  if (ask.op === 'readRuns' && readRuns) return readRuns();
  if (ask.op === 'readRun' && readRun) return readRun(ask.run);
  if (ask.op === 'readEvents' && readEvents) return readEvents(ask.since);
  if (ask.op === 'deliver' && deliver) return deliver(ask);
  if (ask.op === 'need' && context.need) return context.need(ask.request, ask.payload);
  if (ask.op === 'readClaim' && claim) return claim(ask.at, ask.name, ask.key, ask.step);
  if (ask.op === 'readData' && data) return data.read(ask.owner);
  if (ask.op === 'writeData' && data) return data.write(ask.value);
  if (ask.op === 'readFile' && readFile)
    return readFile(ask.ref).then(file => ({ type: file.type, bytes: Buffer.from(file.bytes).toString('base64') }));
  if (ask.op !== 'write' || !write) throw new Error(`${ask.op} is not open to this call`);
  if (!writable.has(ask.proposal.kind)) throw new Error(`a plugin cannot write ${ask.proposal.kind}`);
  return write(ask.issue, ask.proposal);
};

export const makeService = (entry: ServedEntry) => {
  const manifest = Schema.decodeUnknownSync(PluginManifest, { onExcessProperty: 'error' })(entry.manifest);
  const call = async (
    path: string,
    context: CallContext,
    body: { input: unknown; meta?: unknown; key?: unknown; subject?: Binding['subject'] | null } & Partial<
      Omit<Binding, 'subject'> & { handled: readonly string[] }
    >,
    signal?: AbortSignal
  ) => {
    const service = await openService(entry, context);
    const id = randomUUID();
    const stop = new AbortController();
    const post = (route: string, payload: object) =>
      fetch(`${service.url}/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...readAuth(service) },
        body: JSON.stringify(payload),
        signal: signal ? AbortSignal.any([signal, stop.signal]) : stop.signal,
      });
    const response = await post(path, { call: id, repo: context.repo, ...body });
    if (!response.ok || !response.body) throw new Error(`plugin ${manifest.name}: ${path} answered ${response.status}`);
    const lines = createInterface({ input: Readable.fromWeb(response.body as ReadableStream) })[Symbol.asyncIterator]();
    const read = async () => {
      for (let next = await lines.next(); !next.done; next = await lines.next()) {
        const line = parseJson(ServiceLine, next.value, `plugin ${manifest.name}`);
        if ('failure' in line) throw new RequestFailure(line.error, line.failure);
        if ('error' in line) throw new Error(`plugin ${manifest.name}: ${line.error}`);
        if (!('ask' in line)) return line;
        const reply = await answer(line, context).then(
          value => ({ value }),
          (error: unknown) => ({ error: error instanceof Error ? error.message : String(error), ...readFailure(error) })
        );
        await post('answers', { call: id, ask: line.ask, ...reply });
      }
      throw new Error(`plugin ${manifest.name}: ${path} ended without a result`);
    };
    const first = await read();
    if (!('stream' in first)) return 'done' in first ? first.result : undefined;
    return (async function* () {
      try {
        for (let line = await read(); 'item' in line; line = await read()) yield line.item;
      } catch (e) {
        if (!signal?.aborted) throw e;
      } finally {
        stop.abort();
      }
    })();
  };
  const watch = async (context: CallContext) => {
    const stop = new AbortController();
    call('watch', context, { input: {}, ...(context.handled && { handled: context.handled }) }, stop.signal).catch(
      (e: Error) => stop.signal.aborted || console.error(`${manifest.name}: watch ended: ${e.message}`)
    );
    return async () => stop.abort();
  };
  return {
    manifest,
    settingsSchema: manifest.settings && readSchema(manifest.settings),
    triggers: Object.fromEntries(
      (manifest.claims ?? []).flatMap(c => (c.at === 'on' ? [[c.key, { settingsSchema: readSchema(c.schema) }]] : []))
    ),
    data: manifest.data && { ...manifest.data, schema: readSchema(manifest.data.schema) },
    call,
    ...(manifest.watch && { watch }),
  };
};
