import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Record, Schema, type SchemaAST, Struct } from 'effect';
import type { definePlugin, RequestHook, RequestHost } from '../define.ts';
import { isRecord } from '../meta.ts';
import { parseJson } from '../read.ts';
import { readDigest, runRequest, sent } from '../requests.ts';
import {
  CallContext,
  callHeader,
  contextHeader,
  startSocket,
  makeWireHandler,
  makeWireClient,
  type PluginDescription,
  pluginEnv,
  SchemaDocument,
} from '../serve.ts';

type DefinedPlugin = ReturnType<typeof definePlugin>;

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
  const hooks: Record<string, { stream?: true; digest: string; hook: RequestHook }> = { ...plugin.handles };
  for (const [tag, { request, hook }] of Record.toEntries(sent)) {
    const run = plugin.on?.[hook];
    if (run)
      hooks[tag] = { digest: readDigest(request), ...(tag === 'events' && { stream: true as const }), hook: run };
  }
  return hooks;
};

const describePlugin = (plugin: DefinedPlugin): typeof PluginDescription.Type => ({
  name: plugin.name,
  needs: plugin.needs,
  handles: Record.map(readHooks(plugin), hook => Struct.pick(hook, ['digest', 'stream'])),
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
  const needs = plugins.flatMap(plugin => Record.values(plugin.needs).map(need => [need.request, need] as const));
  const engine = await makeWireClient(join(sockets, 'engine.sock'), secret, Record.fromEntries(needs));
  const requests = plugins.flatMap((plugin, i) => {
    const schema = plugin.settingsSchema as Schema.Codec<unknown, unknown> | undefined;
    const decoded = schema && Schema.decodeUnknownSync(schema)(placed[i]!.settings, { onExcessProperty: 'error' });
    const listed = new Set(Record.values(plugin.needs).map(need => need.request));
    const openHost = (headers: Readonly<Record<string, string>>, signal: AbortSignal): RequestHost => {
      const context = parseJson(CallContext, headers[contextHeader] ?? '', `plugin ${plugin.name} call`);
      const call = { [callHeader]: headers[callHeader] ?? '' };
      return {
        ...Struct.pick(context, ['caller', 'operation', 'handled', 'key', 'repo', 'tracker']),
        subject: context.subject ?? undefined,
        files: { dir: placed[i]!.files },
        log: line => console.error(`${plugin.name}: ${line}`),
        signal,
        settings: decoded,
        env: {},
        meta: { read: () => context.meta },
        claim: async (_at, _name, key) => context.claims[key],
        need: (request, payload, schema) =>
          listed.has(request)
            ? runRequest(`${request} from plugin ${plugin.name}`, schema, 'encode', payload, encoded =>
                engine.call(request, encoded, call, signal)
              )
            : Promise.reject(new Error(`plugin ${plugin.name} calls ${request}, which it does not list in needs`)),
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
