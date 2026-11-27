import { makePlugin, PageData } from '@jannik-stacks/agi/plugins';
import { DashboardSettings } from './data.ts';
import { readDashboard } from './read.ts';

export default makePlugin({
  name: 'dashboard',
  settingsSchema: DashboardSettings,
  page: { title: 'Dashboard', schema: PageData, read: context => readDashboard(context.settings, context) },
});
