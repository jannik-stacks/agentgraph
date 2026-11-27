import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import { createInterface } from 'node:readline';
import type { Socket } from 'node:net';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { tool, jsonSchema, type JSONSchema7 } from 'ai';
import { type JsonSchema, Redacted, Schema, SchemaRepresentation } from 'effect';
import { isRecord } from './meta.ts';
import type { HookContext, PluginContext, ToolContext } from './plugin.ts';
import { Proposal } from './proposal.ts';
import { parseJson } from './read.ts';

export const hookKinds = ['event', 'status', 'delivery', 'end', 'session'] as const;

export const SchemaDocument = Schema.declare(
  (value): value is JsonSchema.Document<'draft-2020-12'> => isRecord(value) && value.dialect === 'draft-2020-12'
);

export const PluginManifest = Schema.Struct({
  name: Schema.String,
  env: Schema.Array(Schema.String),
  settings: Schema.optionalKey(SchemaDocument),
  triggers: Schema.Record(Schema.String, SchemaDocument),
  tools: Schema.Record(
    Schema.String,
    Schema.Struct({ description: Schema.String, inputSchema: Schema.Record(Schema.String, Schema.Unknown) })
  ),
  hooks: Schema.Array(Schema.Literals(hookKinds)),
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
]);
type Ask = typeof Ask.Type;
export type AskFields = { [K in Ask['op']]: Omit<Extract<Ask, { op: K }>, 'ask'> }[Ask['op']];

const ServiceLine = Schema.Union([
  Ask,
  Schema.Struct({ done: Schema.Literal(true), result: Schema.optionalKey(Schema.Unknown) }),
  Schema.Struct({ error: Schema.String }),
]);
export type ServiceLine = typeof ServiceLine.Encoded;

type RemoteEntry = { manifest: unknown } & ({ spawn: URL } | { url: string; secret?: string });
type Service = { url: string; secret?: string };
type CallContext = Pick<PluginContext<unknown>, 'settings' | 'env' | 'files'> &
  Pick<HookContext<unknown>, 'repo' | 'tracker'> &
  Partial<Pick<HookContext<unknown>, 'write'> & Pick<ToolContext<unknown>, 'readFile'>>;

const findError = (stderr: string) =>
  stderr
    .split('\n')
    .find(line => /^\w*Error: /.test(line))
    ?.replace(/^\w*Error: /, '');

const manifests = new Map<string, Promise<Record<string, unknown>>>();

export const readManifest = (path: string, hash: string) => {
  const known = manifests.get(hash);
  if (known) return known;
  const read = new Promise<Record<string, unknown>>((resolve, reject) =>
    execFile(
      process.execPath,
      [serviceFile, path, '--manifest'],
      { env: {}, cwd: dirname(path) },
      (error, stdout, stderr) =>
        error
          ? reject(new Error(findError(stderr) ?? error.message))
          : resolve(parseJson(Schema.Record(Schema.String, Schema.Unknown), stdout, path))
    )
  );
  manifests.set(hash, read);
  read.catch(() => manifests.delete(hash));
  return read;
};

const serviceFile = fileURLToPath(
  new URL(extname(import.meta.filename) === '.ts' ? './plugin-service.ts' : './plugin-service.mjs', import.meta.url)
);
const services = new Map<string, Promise<Service>>();
const writable = new Set(['comment', 'label', 'react', 'field']);

const readSchema = (document: JsonSchema.Document<'draft-2020-12'>) =>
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

const startService = async (module: URL, context: CallContext): Promise<Service> => {
  await mkdir(context.files.dir, { recursive: true });
  const secret = randomBytes(32).toString('hex');
  const child = spawn(process.execPath, [serviceFile, module.href], {
    cwd: context.files.dir,
    env: {
      ...readEnv(context),
      AGENTGRAPH_PLUGIN_SETTINGS: JSON.stringify(context.settings ?? {}),
      AGENTGRAPH_PLUGIN_SECRET: secret,
      ...(process.env.AGENTGRAPH_PRICES && { AGENTGRAPH_PRICES: process.env.AGENTGRAPH_PRICES }),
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
      throw new Error(findError(stderr) ?? `plugin service ${module.href} exited ${code}`);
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

const openService = (entry: RemoteEntry, context: CallContext) => {
  const key =
    'url' in entry
      ? entry.url
      : JSON.stringify([entry.spawn.href, context.files.dir, context.settings, readEnv(context)]);
  const known = services.get(key);
  if (known) return known;
  const opened = ('url' in entry ? Promise.resolve(entry) : startService(entry.spawn, context)).then(service =>
    checkManifest(service, entry.manifest)
  );
  services.set(key, opened);
  opened.catch(() => services.delete(key));
  return opened;
};

const answer = async (ask: Ask, context: CallContext, issues: Set<number>) => {
  if (ask.op === 'searchIssues') return context.tracker.searchIssues(ask.query, ask.options);
  if (ask.op === 'readFile') {
    if (!context.readFile) throw new Error('readFile is open to tools only');
    const file = await context.readFile(ask.ref);
    return { type: file.type, bytes: Buffer.from(file.bytes).toString('base64') };
  }
  if (!context.write || !writable.has(ask.proposal.kind)) throw new Error(`a plugin cannot write ${ask.proposal.kind}`);
  if (!issues.has(ask.issue))
    return { proposal: ask.proposal, ok: false, reason: `issue ${ask.issue} is outside this call` };
  return context.write(ask.issue, ask.proposal as Parameters<HookContext['write']>[1]);
};

const callService = async (
  entry: RemoteEntry,
  name: string,
  path: string,
  context: CallContext,
  body: { input: unknown; meta?: unknown },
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

export const makeRemotePlugin = (entry: RemoteEntry) => {
  const manifest = Schema.decodeUnknownSync(PluginManifest)(entry.manifest);
  const settings = manifest.settings && readSchema(manifest.settings);
  const call = (path: string, context: CallContext, body: Parameters<typeof callService>[4], signal?: AbortSignal) =>
    callService(entry, manifest.name, path, context, body, signal);
  return {
    name: manifest.name,
    env: manifest.env,
    ...(settings && { settingsSchema: settings, repoSettingsSchema: settings }),
    triggers: Object.fromEntries(
      Object.entries(manifest.triggers).map(([key, document]) => [key, { settingsSchema: readSchema(document) }])
    ),
    tools: Object.fromEntries(
      Object.entries(manifest.tools).map(([key, { description, inputSchema }]) => [
        key,
        tool<unknown, unknown, ToolContext<unknown>>({
          description,
          inputSchema: jsonSchema(inputSchema as JSONSchema7, { validate: async value => ({ success: true, value }) }),
          execute: (input, { context, abortSignal }) => call(`tools/${key}`, context, { input }, abortSignal),
        }),
      ])
    ),
    on: Object.fromEntries(
      manifest.hooks.map(kind => [
        kind,
        (input: unknown, context: HookContext<unknown>) =>
          call(`hooks/${kind}`, context, { input, meta: context.meta.read() }, context.signal),
      ])
    ),
  };
};
