#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

const [data, folder] = process.argv.slice(2);
if (!data) {
  console.error('usage: migrations/9-field-events.mjs <data-dir> [folder-tracker-dir]');
  process.exit(1);
}
const backup = '.bak-9-field-events';

const moveEvent = event => {
  if (event?.kind !== 'column') return event;
  const { column, ...rest } = event;
  return { ...rest, kind: 'field', field: { project: column.project, field: 'Status', value: column.name } };
};
const getInboxKey = m => {
  const parts = [m.issue, m.id, m.kind, m.comment?.body, m.comment?.edited, m.label, m.reviewer, m.field?.value];
  const text = JSON.stringify([...parts, m.commit?.title, m.check?.conclusion]);
  return `${createHash('sha256').update(text).digest('hex')}.${m.trusted}`;
};
const migrateLines = (text, bare) => {
  let changed = false;
  const keys = new Map();
  const lines = text.split('\n').map(raw => {
    if (!raw.trim()) return raw;
    const line = JSON.parse(raw);
    if (keys.has(line.ack)) {
      changed = true;
      return JSON.stringify({ ack: keys.get(line.ack) });
    }
    const event = moveEvent(bare ? line : line.event);
    if (event === (bare ? line : line.event)) return raw;
    changed = true;
    if (bare) return JSON.stringify(event);
    if (line.key !== undefined) keys.set(line.key, getInboxKey(event));
    return JSON.stringify({ ...line, ...(line.key !== undefined && { key: keys.get(line.key) }), event });
  });
  return changed ? lines.join('\n') : undefined;
};
const replace = (path, content) => {
  if (!existsSync(path + backup)) copyFileSync(path, path + backup);
  writeFileSync(`${path}.tmp`, content);
  renameSync(`${path}.tmp`, path);
};
const findTimelines = (dir, nested = true) =>
  readdirSync(dir, { withFileTypes: true }).flatMap(d =>
    !d.isDirectory() || d.name.startsWith('.')
      ? []
      : /^\d+$/.test(d.name)
        ? [join(dir, d.name, 'events.jsonl')]
        : nested
          ? findTimelines(join(dir, d.name), false)
          : []
  );

let files = 0;
const inbox = join(data, 'inbox', 'events.jsonl');
const traces = readdirSync(data).map(id => join(data, id, 'trace.jsonl'));
const timelines = new Set(folder ? findTimelines(folder) : []);
for (const path of [inbox, ...traces, ...timelines]) {
  const bare = timelines.has(path);
  const plain = existsSync(path) && migrateLines(readFileSync(path, 'utf8'), bare);
  if (plain) replace(path, plain);
  const packed =
    existsSync(`${path}.zst`) && migrateLines(zstdDecompressSync(readFileSync(`${path}.zst`)).toString(), bare);
  if (packed) replace(`${path}.zst`, zstdCompressSync(packed));
  files += Number(!!plain) + Number(!!packed);
}
console.log(`${data}: ${files} files moved from column to field events`);
