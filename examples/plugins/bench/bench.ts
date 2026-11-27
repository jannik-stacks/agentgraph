import { isAbsolute } from 'node:path';
import { Effect } from 'effect';
import { makePlugin } from '@jannik-stacks/agi/plugins';
import type { InstanceHosts } from '@jannik-stacks/agi/plugins';
import { makeSetHost, readBenchData } from '../../../bench/runs.ts';
import { BenchData } from './data.ts';

export const bench = ({ sets = [] }: { sets?: readonly string[] } = {}) => {
  const relative = sets.find(set => !isAbsolute(set));
  if (relative !== undefined) throw new Error(`bench set paths are absolute: ${relative}`);
  return makePlugin({
    name: 'bench',
    studio: {
      title: 'Bench',
      page: new URL('./BenchPage.tsx', import.meta.url),
      dataSchema: BenchData,
      watch: (_settings, hosts: InstanceHosts) => makeSetHost(sets, hosts).configs.map(c => c.data),
      read: (_settings, hosts) => Effect.sync(() => readBenchData(makeSetHost(sets, hosts))),
    },
  });
};
