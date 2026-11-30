import config from '../../agentgraph.config.ts';
import { makeRemotePlugin } from '../../src/plugin.ts';
import manifest from './dashboard/dashboard.json' with { type: 'json' };

const dashboard = makeRemotePlugin({ manifest, spawn: new URL('./dashboard/dashboard.ts', import.meta.url) });

export default { ...config, plugins: [...config.plugins, dashboard], bench: { sets: [] } };
