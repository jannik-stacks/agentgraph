import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Effect, Record, Redacted, Schema, type SchemaAST, Struct } from 'effect';
import type { PluginFile, RequestHook, RequestHost } from '../define.ts';
import { isRecord } from '../meta.ts';
import { parseJson, readFileUnder, readPluginEnv, writeFileUnder } from '../read.ts';
import { type Handle, readDigest, readRequest, runRequest, sent } from '../requests.ts';
import {
  CallContext,
  callHeader,
  callRoutes,
  contextHeader,
  startSocket,
  makeWireHandler,
  makeWireClient,
  type PluginDescription,
  pluginEnv,
  SchemaDocument,
} from '../serve.ts';

type DefinedPlugin = typeof PluginFile.Type;

const notNull = { type: ['object', 'array', 'string', 'number', 'boolean'] };

const replaceNotNull = (value: unknown): unknown =>
  isDeepStrictEqual(value, { not: { type: 'null' } })
    ? notNull
    : Array.isArray(value)
      ? value.map(replaceNotNull)
      : isRecord(value)
        ? Record.map(value, replaceNotNull)
        : value;

const findLoss = (ast: SchemaAST.AST, path: string): string | undefined => {
  if (ast.checks?.some(check => !check.annotations?.toJsonSchema)) return `${path} has a filter without JSON Schema`;
  if (ast.encoding && !(ast._tag === 'Objects' && ast.encoding.every(link => link.to._tag === 'Objects')))
    return `${path} transforms its value, such as a decoding default`;
  const children =
    ast._tag === 'Objects'
      ? ast.propertySignatures.map(p => [p.type, `${path}.${String(p.name)}`] as const)
      : ast._tag === 'Union' || ast._tag === 'Arrays'
        ? [...('types' in ast ? ast.types : [...ast.elements, ...ast.rest])].map(type => [type, path] as const)
        : [];
  return children.map(([child, at]) => findLoss(child, at)).find(Boolean);
};

const toDocument = (schema: Schema.Top, where: string) => {
  const loss = findLoss(schema.ast, where);
  if (loss) throw new Error(`${loss}; JSON Schema cannot express it, so restate it`);
  return Schema.decodeUnknownSync(SchemaDocument)(
    replaceNotNull(Schema.toJsonSchemaDocument(schema, { onExcessProperty: 'error' }))
  );
};

const readHooks = (plugin: DefinedPlugin) => {
  const hooks: Record<string, typeof Handle.Type & { hook: RequestHook }> = { ...plugin.handles };
  for (const [tag, { request, hook }] of Record.toEntries(sent)) {
    const run = plugin.on?.[hook];
    if (run) hooks[tag] = { digest: readDigest(request), hook: run };
  }
  return hooks;
};

const describePlugin = (plugin: DefinedPlugin): typeof PluginDescription.Type => ({
  name: plugin.name,
  handles: Record.map(readHooks(plugin), hook => Struct.pick(hook, ['digest', 'stream', 'tools'])),
  ...(plugin.settingsSchema && { settings: toDocument(plugin.settingsSchema, `plugin ${plugin.name} settings`) }),
  claims: (plugin.claims ?? []).map(({ at, key, schema }) => ({
    at,
    key,
    schema: toDocument(schema, `plugin ${plugin.name} key ${key} in ${at}`),
  })),
});

const serveGroup = async (modules: string[]) => {
  const { AGENTGRAPH_PLUGIN_SECRET: secret, AGENTGRAPH_PLUGIN_SOCKETS: sockets = process.cwd() } = process.env;
  for (const name of pluginEnv) delete process.env[name];
  if (!secret) throw new Error('set AGENTGRAPH_PLUGIN_SECRET; the plugin answers only requests that carry it');
  const [line] = await once(createInterface({ input: process.stdin }), 'line');
  const placed: { files: string; settings: unknown }[] = JSON.parse(String(line));
  const plugins: DefinedPlugin[] = await Promise.all(
    modules.map(async module => (await import(module.includes(':') ? module : pathToFileURL(module).href)).default)
  );
  const engine = await makeWireClient(join(sockets, 'engine.sock'), secret, callRoutes);
  const requests = plugins.flatMap((plugin, i) => {
    const schema = plugin.settingsSchema as Schema.Codec<unknown, unknown> | undefined;
    const decoded = schema && Schema.decodeUnknownSync(schema)(placed[i]!.settings, { onExcessProperty: 'error' });
    const env = Record.map(Effect.runSync(Effect.orDie(readPluginEnv(plugin.env ?? []))), value =>
      Redacted.make(value)
    );
    const openHost = (headers: Readonly<Record<string, string>>, signal: AbortSignal): RequestHost => {
      const context = parseJson(CallContext, headers[contextHeader] ?? '', `plugin ${plugin.name} call`);
      const call = { [callHeader]: headers[callHeader] ?? '' };
      return {
        ...Struct.pick(context, ['caller', 'operation', 'key', 'repo', 'tracker']),
        subject: context.subject ?? undefined,
        files: {
          dir: placed[i]!.files,
          read: path => readFileUnder(placed[i]!.files, path),
          write: (path, text) => writeFileUnder(placed[i]!.files, path, text),
        },
        log: line => console.error(`${plugin.name}: ${line}`),
        signal,
        settings: decoded,
        env,
        readFile: async ref => {
          const file = (await engine.call('file.read', ref, call, signal)) as {
            type: 'image/png' | 'image/jpeg';
            base64: string;
          };
          if (
            !file ||
            !['image/png', 'image/jpeg'].includes(file.type) ||
            typeof file.base64 !== 'string' ||
            file.base64.length > 14 * 1024 * 1024
          )
            throw new Error('invalid file transfer');
          const bytes = new Uint8Array(Buffer.from(file.base64, 'base64'));
          if (bytes.length > 10 * 1024 * 1024) throw new Error('file transfer exceeds 10 MiB');
          await engine.call('file.received', ref, call, signal);
          return { type: file.type, bytes };
        },
        claim: (at, name, key, step) =>
          engine.call('claim', { at, name, key, ...(step !== undefined && { step }) }, call, signal),
        call: ((request, input) =>
          runRequest(`${request._tag} from plugin ${plugin.name}`, request, 'encode', input, encoded =>
            engine.call(
              readRequest(request).stream ? 'call.stream' : 'call',
              { plugin: plugin.name, tag: request._tag, digest: readDigest(request), input: encoded },
              call,
              signal.aborted ? new AbortController().signal : signal
            )
          )) as RequestHost['call'],
      };
    };
    return Record.toEntries(readHooks(plugin)).map(
      ([tag, { stream, hook }]) =>
        [
          `${plugin.name}/${tag}`,
          {
            ...(stream && { stream }),
            run: (payload: unknown, headers: Readonly<Record<string, string>>, signal: AbortSignal) =>
              hook(payload, openHost(headers, signal)),
          },
        ] as const
    );
  });
  const handler = makeWireHandler(Record.fromEntries(requests));
  await startSocket(join(sockets, 'plugin.sock'), secret, request => handler.handler(request));
  process.stdout.write(`${JSON.stringify(plugins.map(describePlugin))}\n`);
  process.stdin.on('end', () => process.exit(0));
};

if (process.argv[1] === import.meta.filename) void serveGroup(process.argv.slice(2));
