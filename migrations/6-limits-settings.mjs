#!/usr/bin/env node
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseDocument } from 'yaml';

const files = process.argv.slice(2);
if (!files.length) {
  console.error('usage: migrations/6-limits-settings.mjs <settings.yaml|instance.yaml>...');
  process.exit(1);
}
const backup = '.bak-6-limits-settings';
const moves = [
  [
    ['limits', 'usd-per-run'],
    ['plugins', 'limits', 'usd-per-run'],
  ],
  [['limits', 'max'], ['limits-max']],
  [['plugins', 'limits', 'max'], ['limits-max']],
];

for (const file of files) {
  const doc = parseDocument(readFileSync(file, 'utf8'));
  const due = moves.filter(([from]) => doc.hasIn(from));
  if (!due.length) continue;
  if (doc.getIn(['plugins', 'limits']) === false) throw new Error(`${file}: plugins.limits is false`);
  for (const [from, to] of due) {
    if (doc.hasIn(to)) throw new Error(`${file}: ${to.join('.')} is already set`);
    doc.setIn(to, doc.getIn(from, true));
    doc.deleteIn(from);
  }
  for (const path of [['plugins', 'limits'], ['plugins'], ['limits']])
    if (doc.getIn(path, true)?.items?.length === 0) doc.deleteIn(path);
  if (!existsSync(file + backup)) copyFileSync(file, file + backup);
  writeFileSync(file, doc.toString());
  console.log(`${file}: ${due.map(([from, to]) => `${from.join('.')} moved to ${to.join('.')}`).join(', ')}`);
}
