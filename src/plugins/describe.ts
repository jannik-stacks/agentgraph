import { isDeepStrictEqual } from 'node:util';
import { Record, Schema, type SchemaAST, Struct } from 'effect';
import { type definePlugin, formatNeeds, type RequestHook, type RequestHost } from '../define.ts';
import { isRecord } from '../meta.ts';
import { type PageHost, ReadPage, ReadPageEvents, ReadRun, ReadRuns } from '../page.ts';
import type { makePlugin, PluginContext, PluginWatch, Trigger } from '../plugin.ts';
import { Deliver, ReadInstances, readDigest, sent } from '../requests.ts';
import { type PluginDescription, SchemaDocument } from '../serve.ts';

export type DefinedPlugin = ReturnType<typeof definePlugin> & {
  triggers?: Record<string, Pick<Trigger, 'settingsSchema' | 'match' | 'columns'>>;
  env?: readonly string[];
  watch?: PluginWatch<unknown>;
  page?: Parameters<typeof makePlugin>[0]['page'];
};

const watchNeeds = formatNeeds({ readInstances: ReadInstances, deliver: Deliver });
const pageNeeds = formatNeeds({ readRuns: ReadRuns, readRun: ReadRun, readEvents: ReadPageEvents });

export const readNeeds = (plugin: DefinedPlugin) => ({
  ...plugin.needs,
  ...(plugin.watch && watchNeeds),
  ...(plugin.page && pageNeeds),
});

const readPage =
  (page: NonNullable<DefinedPlugin['page']>) =>
  async (_: unknown, host: RequestHost & Pick<PluginContext<unknown>, 'files'>) => {
    const reads: PageHost = {
      readRuns: () => host.need(ReadRuns._tag, undefined) as never,
      readRun: run => host.need(ReadRun._tag, { run }) as never,
      readEvents: since => host.need(ReadPageEvents._tag, { since }) as never,
    };
    return Schema.encodeUnknownSync(page.schema)(await page.read({ ...host, ...reads }));
  };

const watchEvents = (watch: PluginWatch<unknown>) =>
  async function* (_: unknown, host: RequestHost & Pick<PluginContext<unknown>, 'files'>) {
    const stop = await watch({
      ...host,
      readInstances: () => host.need(ReadInstances._tag, undefined) as never,
      deliver: delivery => host.need(Deliver._tag, delivery) as never,
    });
    try {
      yield* await new Promise<never[]>(resolve =>
        host.signal.addEventListener('abort', () => resolve([]), { once: true })
      );
    } finally {
      await stop();
    }
  };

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

export const readHooks = (plugin: DefinedPlugin) => {
  const hooks: Record<string, { stream?: true; digest: string; hook: RequestHook }> = { ...plugin.handles };
  for (const [tag, { request, hook }] of Record.toEntries(sent)) {
    const run =
      plugin.on?.[hook] ?? (tag === 'events' && plugin.watch ? (watchEvents(plugin.watch) as never) : undefined);
    if (run)
      hooks[tag] = {
        digest: readDigest(request),
        ...(tag === 'events' && { stream: true as const }),
        hook: run,
      };
  }
  if (plugin.page) hooks[ReadPage._tag] = { digest: readDigest(ReadPage), hook: readPage(plugin.page) as never };
  return hooks;
};

export const makeDescription = (plugin: DefinedPlugin): typeof PluginDescription.Type => ({
  name: plugin.name,
  needs: readNeeds(plugin),
  ...(plugin.env && { env: plugin.env }),
  ...(plugin.page && { page: Struct.pick(plugin.page, ['title', 'watch']) }),
  handles: Record.map(readHooks(plugin), hook => Struct.pick(hook, ['digest', 'stream'])),
  ...(plugin.settingsSchema && {
    settings: toDocument(plugin.settingsSchema, `plugin ${plugin.name} settings`),
  }),
  claims: (plugin.claims ?? []).map(({ at, key, schema }) => ({
    at,
    key,
    schema: toDocument(schema, `plugin ${plugin.name} key ${key} in ${at}`),
  })),
  ...(plugin.triggers && {
    triggers: Record.map(plugin.triggers, ({ settingsSchema, ...data }, key) => ({
      schema: toDocument(settingsSchema, `plugin ${plugin.name} key ${key} in on`),
      ...data,
    })),
  }),
});

const served = new Set([
  'name',
  'settingsSchema',
  'claims',
  'on',
  'needs',
  'handles',
  'triggers',
  'env',
  'watch',
  'page',
]);
const shipped = Symbol.for('agentgraph.shipped');
const dataParts = new Set(['settingsSchema', 'match', 'columns']);
const hooks = new Set<string>(Record.collect(sent, (_, { hook }) => hook));

export const whyUnserved = (plugin: Record<string, unknown>) => {
  const on = isRecord(plugin.on) ? plugin.on : {};
  const parts = [
    ...Object.keys(plugin).filter(key => plugin[key] !== undefined && !served.has(key)),
    ...(plugin.watch !== undefined && on.events ? ['watch'] : []),
    ...Object.keys(on).flatMap(hook => (hooks.has(hook) ? [] : [`on.${hook}`])),
    ...Object.entries(isRecord(plugin.triggers) ? plugin.triggers : {}).flatMap(([key, trigger]) =>
      Object.keys(Object(trigger)).flatMap(part => (dataParts.has(part) ? [] : [`triggers.${key}.${part}`]))
    ),
  ];
  return parts.length
    ? `plugin ${String(plugin.name)} defines ${parts.join(', ')}, which a plugin process does not serve`
    : undefined;
};

export const defineShipped = <T extends { on?: object | undefined; handles?: object | undefined }>(plugin: T) => {
  if (Object.isFrozen(plugin)) return plugin;
  const described = () => (whyUnserved(plugin as never) ? undefined : makeDescription(plugin as never));
  Object.defineProperty(plugin, shipped, { value: described });
  for (const part of [plugin.on, ...Object.values(plugin.handles ?? {}), plugin.handles, plugin])
    if (part) Object.freeze(part);
  return plugin;
};
