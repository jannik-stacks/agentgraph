import config from './trackers/agentgraph.config.ts';
import dashboard from './dashboard/dashboard.ts';

export default { ...config, plugins: [...config.plugins, dashboard], bench: { sets: [] } };
