import { basename, extname } from 'node:path';
import { Record, Result, Schema, SchemaIssue, Struct } from 'effect';
import { isRecord } from './meta.ts';

export const keyLocations = ['settings', 'workflow', 'step', 'agent', 'check'] as const;
export type KeyLocation = (typeof keyLocations)[number];
export type KeyClaim = { plugin: string; at: KeyLocation; key: string; schema: Schema.Codec<unknown, unknown> };
type KeyClaims = Partial<Record<KeyLocation, Record<string, KeyClaim>>>;
type KeyPlace = { at: KeyLocation; name: string; step?: string; path: string; blocks: Record<string, unknown> };
export type GraphKeys = KeyPlace[];
export type EngineKeys = Record<KeyLocation, readonly string[]>;

const wrapping = new Set<KeyLocation>(['settings', 'workflow', 'step']);

const omitGroup = (value: unknown) => (isRecord(value) ? Struct.omit(value, ['container', 'group']) : value);

export const readPluginName = (key: string) =>
  key.startsWith('./') ? basename(key, extname(key)) : key.startsWith('npm:') ? basename(key.slice(4)) : key;

export const splitKeys = (
  keys: GraphKeys | undefined,
  place: Omit<KeyPlace, 'blocks'>,
  data: unknown,
  engine: EngineKeys
) => {
  if (!keys || !isRecord(data)) return data;
  const [own, blocks] = [true, false].map(own =>
    Object.fromEntries(Object.entries(data).filter(([key]) => engine[place.at].includes(key) === own))
  );
  const plugins = isRecord(data.plugins)
    ? Record.mapEntries(data.plugins, (value, key) => [readPluginName(key), omitGroup(value)])
    : data.plugins;
  keys.push({ ...place, blocks: place.at === 'settings' ? { ...blocks, plugins } : blocks! });
  return own;
};

export const splitWorkflowKeys = (keys: GraphKeys | undefined, name: string, data: unknown, engine: EngineKeys) => {
  const path = `workflows/${name}.md`;
  const front = splitKeys(keys, { at: 'workflow', name, path }, data, engine);
  if (!isRecord(front) || !isRecord(front.steps)) return front;
  const steps = Object.entries(front.steps).map(([step, s]) => [
    step,
    splitKeys(keys, { at: 'step', name, step, path }, s, engine),
  ]);
  return { ...front, steps: Object.fromEntries(steps) };
};

export const makeKeyClaims = (list: readonly KeyClaim[]) => {
  const claims: KeyClaims = {};
  for (const claim of list) {
    const at = (claims[claim.at] ??= {});
    const held = at[claim.key];
    if (held)
      throw new Error(`plugins ${held.plugin} and ${claim.plugin} both claim the key ${claim.key} in ${claim.at}`);
    at[claim.key] = claim;
  }
  return claims;
};

export const compileKeys = (
  keys: GraphKeys,
  claims: KeyClaims,
  engine: EngineKeys,
  problems: { path: string; message: string }[]
) => {
  for (const at of keyLocations)
    for (const claim of Object.values(claims[at] ?? {}))
      if (claim.plugin !== claim.key && engine[at].includes(claim.key))
        problems.push({
          path: 'plugins',
          message: `plugin ${claim.plugin} claims the key ${claim.key} in ${at}, which the engine already has`,
        });
  for (const place of keys) {
    const prefix = place.step === undefined ? '' : `steps.${place.step}.`;
    const owned = claims[place.at] ?? {};
    const wraps = wrapping.has(place.at);
    const wrapped = wraps && isRecord(place.blocks.plugins) ? place.blocks.plugins : {};
    const entries = [
      ...Object.entries(place.blocks).flatMap(([key, value]) =>
        key === 'plugins' && wraps ? [] : [{ key, value, at: prefix, into: place.blocks }]
      ),
      ...Object.entries(wrapped).flatMap(([key, value]) =>
        place.at === 'settings' && owned[key]?.plugin !== key
          ? []
          : [{ key, value, at: `${prefix}plugins.`, into: wrapped }]
      ),
    ];
    for (const { key, value, at, into } of entries) {
      const say = (message: string) => problems.push({ path: place.path, message: `${at}${key}${message}` });
      const claim = owned[key];
      if (!claim || (claim.plugin === key) !== (into === wrapped)) {
        const known =
          into === wrapped ? [] : [...engine[place.at], ...Object.keys(owned).filter(k => owned[k]!.plugin !== k)];
        say(`: is unexpected, no listed plugin claims it${known.length ? `, expected: "${known.join('" | "')}"` : ''}`);
      } else {
        const decoded = Schema.decodeUnknownResult(claim.schema, { onExcessProperty: 'error', errors: 'all' })(value);
        if (Result.isFailure(decoded))
          for (const issue of SchemaIssue.makeFormatterStandardSchemaV1()(decoded.failure.issue).issues)
            say(`${(issue.path ?? []).map(p => `.${String(p)}`).join('')}: ${issue.message}`);
      }
    }
  }
  return keys;
};

export const readClaim = (keys: GraphKeys, at: KeyLocation, name: string, key: string, step?: string) => {
  const place = keys.find(p => p.at === at && (at === 'settings' || p.name === name) && p.step === step);
  const wrapped = place && wrapping.has(at) && isRecord(place.blocks.plugins) ? place.blocks.plugins[key] : undefined;
  return wrapped ?? place?.blocks[key];
};

export const readKey = (
  keys: GraphKeys,
  name: string,
  at: { workflow?: string | undefined; step?: string | undefined }
) => {
  const blocks = [
    readClaim(keys, 'settings', '', name),
    readClaim(keys, 'workflow', at.workflow ?? '', name),
    at.step === undefined ? undefined : readClaim(keys, 'step', at.workflow ?? '', name, at.step),
  ].filter(block => block !== undefined);
  return blocks.length > 1 && blocks.every(isRecord) ? Object.assign({}, ...blocks) : blocks.at(-1);
};
