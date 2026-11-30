import { isDeepStrictEqual } from 'node:util';
import { Record, Schema, type SchemaAST, Struct } from 'effect';
import type { definePlugin, RequestHook } from '../define.ts';
import { isRecord } from '../meta.ts';
import { readDigest, sent } from '../requests.ts';
import { type PluginDescription, SchemaDocument } from '../serve.ts';

export type DefinedPlugin = ReturnType<typeof definePlugin>;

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
    const run = plugin.on?.[hook];
    if (run)
      hooks[tag] = { digest: readDigest(request), ...(tag === 'events' && { stream: true as const }), hook: run };
  }
  return hooks;
};

export const makeDescription = (plugin: DefinedPlugin): typeof PluginDescription.Type => ({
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

const served = new Set(['name', 'settingsSchema', 'claims', 'on', 'watch', 'needs', 'handles']);
const hooks = new Set<string>(Record.collect(sent, (_, { hook }) => hook));

export const whyUnserved = (plugin: Record<string, unknown>) => {
  const on = isRecord(plugin.on) ? plugin.on : {};
  const parts = [
    ...Object.keys(plugin).filter(key => plugin[key] !== undefined && !served.has(key)),
    ...Object.keys(on).flatMap(hook => (hooks.has(hook) ? [] : [`on.${hook}`])),
    ...(plugin.watch && !on.events ? ['watch'] : []),
  ];
  return parts.length
    ? `plugin ${String(plugin.name)} defines ${parts.join(', ')}, which a plugin process does not serve`
    : undefined;
};

export const findDescription = (plugin: unknown) =>
  isRecord(plugin) && !whyUnserved(plugin) ? makeDescription(plugin as DefinedPlugin) : undefined;
