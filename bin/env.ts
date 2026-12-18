import { parseArgs } from 'node:util';
import {
  parseByteSize,
  removeStaleCaches,
  readDiskCacheEntries,
  type DiskCacheEntry,
  pin,
  unpin,
} from '../src/plugins/runners/disk.ts';
import { removeOrphans } from '../src/plugins/runners/env.ts';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    cap: { type: 'string' },
    root: { type: 'string', multiple: true, default: [] },
    days: { type: 'string', default: '14' },
    'dry-run': { type: 'boolean', default: false },
  },
});
const [command, name, ...globs] = positionals;
const gb = (b: number) => `${(b / 1e9).toFixed(2)} GB`;
const row = (i: DiskCacheEntry) =>
  `  ${gb(i.bytes).padStart(10)}  ${i.kind.padEnd(6)}  ${i.refs.join(' ')}${i.gone ? `  (unreachable: ${i.gone})` : ''}${i.held ? `  (held: ${i.held})` : ''}`;
const sum = (items: DiskCacheEntry[]) => gb(items.reduce((n, i) => n + i.bytes, 0));

if (command === 'list') {
  const items = await readDiskCacheEntries({ roots: values.root });
  for (const i of items.sort((a, b) => b.bytes - a.bytes)) console.log(row(i));
  console.log(`${items.length} items, ${sum(items)}`);
} else if (command === 'collect') {
  const dry = values['dry-run'];
  const { removed, items } = await removeStaleCaches({
    dry,
    roots: values.root,
    ...(values.cap && { limit: parseByteSize(values.cap) }),
  });
  console.log(`${dry ? 'would remove' : 'removed'} ${removed.length} items, ${sum(removed)}:`);
  for (const i of removed) console.log(row(i));
  const kept = items.filter(i => !removed.includes(i));
  console.log(`kept ${kept.length} items, ${sum(kept)}:`);
  for (const i of kept) console.log(row(i));
} else if (command === 'pin' && name && globs.length) pin(name, globs, Number(values.days));
else if (command === 'unpin' && name) unpin(name);
else if (command === 'sweep') console.log(`removed ${await removeOrphans()} leftover containers, networks and volumes`);
else {
  console.error(
    'usage: node bin/env.ts (list | collect [--cap 60g] [--root <dir>]... [--dry-run] | pin <name> <glob>... [--days 14] | unpin <name> | sweep)'
  );
  process.exit(1);
}
