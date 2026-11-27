#!/usr/bin/env node
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseDocument } from 'yaml';

const files = process.argv.slice(2);
if (!files.length) {
  console.error('usage: migrations/6-limits-settings.mjs <settings.yaml|instance.yaml>...');
  process.exit(1);
}
const backup = '.bak-6-limits-settings';
const keys = ['usd-per-run', 'max'];

for (const file of files) {
  const doc = parseDocument(readFileSync(file, 'utf8'));
  const moved = keys.filter(key => doc.hasIn(['limits', key]));
  if (!moved.length) continue;
  if (doc.getIn(['plugins', 'limits']) === false) throw new Error(`${file}: plugins.limits is false`);
  for (const key of moved) {
    if (doc.hasIn(['plugins', 'limits', key])) throw new Error(`${file}: plugins.limits.${key} is already set`);
    doc.setIn(['plugins', 'limits', key], doc.getIn(['limits', key], true));
    doc.deleteIn(['limits', key]);
  }
  if (doc.get('limits', true)?.items?.length === 0) doc.delete('limits');
  if (!existsSync(file + backup)) copyFileSync(file, file + backup);
  writeFileSync(file, doc.toString());
  console.log(`${file}: limits ${moved.join(', ')} moved to plugins.limits`);
}
