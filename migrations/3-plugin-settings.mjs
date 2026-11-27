#!/usr/bin/env node
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseDocument } from 'yaml';

const files = process.argv.slice(2);
if (!files.length) {
  console.error('usage: migrations/3-plugin-settings.mjs <settings.yaml>...');
  process.exit(1);
}
const backup = '.bak-3-plugin-settings';

for (const file of files) {
  const doc = parseDocument(readFileSync(file, 'utf8'));
  const auth = doc.get('auth');
  if (auth === undefined) continue;
  if (typeof auth !== 'string') throw new Error(`${file}: auth is not a plugin name`);
  if (!doc.hasIn(['plugins', auth])) doc.setIn(['plugins', auth], doc.createNode({}));
  doc.delete('auth');
  if (!existsSync(file + backup)) copyFileSync(file, file + backup);
  writeFileSync(file, doc.toString());
  console.log(`${file}: auth ${auth} moved to plugins.${auth}`);
}
