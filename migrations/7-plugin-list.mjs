#!/usr/bin/env node
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parseDocument } from 'yaml';

const files = process.argv.slice(2);
if (!files.length) {
  console.error('usage: migrations/7-plugin-list.mjs <instance.yaml|settings.yaml>...');
  process.exit(1);
}
const backup = '.bak-7-plugin-list';

for (const file of files) {
  const doc = parseDocument(readFileSync(file, 'utf8'));
  const plugins = doc.get('plugins');
  if (!plugins?.items) continue;
  const host = basename(file) === 'instance.yaml';
  const moved = plugins.items.filter(
    ({ key, value }) => host || value?.value === false || (String(key) === 'github' && value?.has?.('listen'))
  );
  if (!moved.length) continue;
  for (const { key, value } of moved) {
    const name = String(key);
    const json = JSON.stringify(value?.toJSON?.() ?? value?.value);
    const max = name === 'limits' && value?.toJSON?.().max;
    console.log(
      json === 'false'
        ? `${file}: plugins.${name} removed; leave ${name}() out of plugins in agentgraph.config.ts`
        : max
          ? `${file}: plugins.limits removed; set limits-max: ${JSON.stringify(max)} in settings.yaml`
          : `${file}: plugins.${name} removed; pass ${json} to ${name}() in agentgraph.config.ts, or move graph settings to settings.yaml`
    );
    doc.deleteIn(['plugins', key]);
  }
  if (doc.get('plugins').items.length === 0) doc.delete('plugins');
  if (!existsSync(file + backup)) copyFileSync(file, file + backup);
  writeFileSync(file, doc.toString());
}
