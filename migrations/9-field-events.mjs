#!/usr/bin/env node
import { copyFileSync, existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

const [data] = process.argv.slice(2);
if (!data) {
  console.error('usage: migrations/9-field-events.mjs <data-dir>');
  process.exit(1);
}
const backup = '.bak-9-field-events';

const moveEvent = event => {
  if (event?.kind !== 'column') return event;
  const { column, ...rest } = event;
  return { ...rest, kind: 'field', field: { project: column.project, field: 'Status', value: column.name } };
};
const migrateLines = text => {
  let changed = false;
  const lines = text.split('\n').map(raw => {
    if (!raw.trim()) return raw;
    const line = JSON.parse(raw);
    const event = moveEvent(line.event);
    if (event === line.event) return raw;
    changed = true;
    return JSON.stringify({ ...line, event });
  });
  return changed ? lines.join('\n') : undefined;
};
const replace = (path, content) => {
  if (!existsSync(path + backup)) copyFileSync(path, path + backup);
  writeFileSync(`${path}.tmp`, content);
  renameSync(`${path}.tmp`, path);
};

let files = 0;
const inbox = join(data, 'inbox', 'events.jsonl');
const traces = readdirSync(data).map(id => join(data, id, 'trace.jsonl'));
for (const path of [inbox, ...traces]) {
  const plain = existsSync(path) && migrateLines(readFileSync(path, 'utf8'));
  if (plain) replace(path, plain);
  const packed = existsSync(`${path}.zst`) && migrateLines(zstdDecompressSync(readFileSync(`${path}.zst`)).toString());
  if (packed) replace(`${path}.zst`, zstdCompressSync(packed));
  files += Number(!!plain) + Number(!!packed);
}
console.log(`${data}: ${files} files moved from column to field events`);
