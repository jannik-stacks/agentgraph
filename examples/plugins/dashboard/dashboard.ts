import { Effect } from 'effect';
import { type InstanceHosts, makePlugin } from '@jannik-stacks/agi/plugins';
import { DashboardData, DashboardSettings } from './data.ts';
import { readDashboard } from './read.ts';

export const dashboard = () =>
  makePlugin({
    name: 'dashboard',
    settingsSchema: DashboardSettings,
    studio: {
      title: 'Dashboard',
      page: new URL('./DashboardPage.tsx', import.meta.url),
      dataSchema: DashboardData,
      read: (settings, hosts: InstanceHosts) =>
        Effect.forEach(
          Object.entries(hosts),
          ([instance, host]): Effect.Effect<(typeof DashboardData.Type)[number], unknown> =>
            'why' in host
              ? Effect.succeed({ instance, why: host.why })
              : Effect.map(readDashboard(settings, host), snapshot => ({ instance, ...snapshot }))
        ),
      watch: (_settings, hosts) => Object.values(hosts).flatMap(host => ('why' in host ? [] : [host.data])),
    },
  });
