#!/usr/bin/env node
import { copyFileSync, existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

const [data, plugin] = process.argv.slice(2);
if (!data || !plugin) {
  console.error('usage: migrations/8-run-subject.mjs <data-dir> <tracker plugin: github or folder>');
  process.exit(1);
}
const backup = '.bak-8-run-subject';

const moveIssue = record => {
  if (record === null || typeof record !== 'object' || !('issue' in record)) return record;
  const { issue, ...rest } = record;
  return { ...rest, subject: { plugin, id: String(issue) } };
};
const migrateLine = line => {
  const saved = moveIssue(line.saved);
  const cleared = Array.isArray(line.cleared) ? line.cleared.map(k => (k === 'issue' ? 'subject' : k)) : line.cleared;
  return saved === line.saved && cleared?.join() === line.cleared?.join() ? line : { ...line, saved, cleared };
};
const migrateTrace = text => {
  let changed = false;
  const lines = text.split('\n').map(raw => {
    if (!raw.trim()) return raw;
    const line = JSON.parse(raw);
    const next = migrateLine(line);
    if (next === line) return raw;
    changed = true;
    return JSON.stringify(next);
  });
  return changed ? lines.join('\n') : undefined;
};
const replace = (path, content) => {
  if (!existsSync(path + backup)) copyFileSync(path, path + backup);
  writeFileSync(`${path}.tmp`, content);
  renameSync(`${path}.tmp`, path);
};

let runs = 0;
for (const id of readdirSync(data)) {
  const dir = join(data, id);
  const run = join(dir, 'run.json');
  if (existsSync(run)) {
    const before = JSON.parse(readFileSync(run, 'utf8'));
    const after = moveIssue(before);
    if (after !== before) {
      replace(run, `${JSON.stringify(after, null, 2)}\n`);
      runs++;
    }
  }
  const trace = join(dir, 'trace.jsonl');
  const plain = existsSync(trace) && migrateTrace(readFileSync(trace, 'utf8'));
  if (plain) replace(trace, plain);
  const packed =
    existsSync(`${trace}.zst`) && migrateTrace(zstdDecompressSync(readFileSync(`${trace}.zst`)).toString());
  if (packed) replace(`${trace}.zst`, zstdCompressSync(packed));
}
console.log(`${data}: ${runs} runs moved from issue to subject ${plugin}`);
