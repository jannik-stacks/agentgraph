import config from '../../agentgraph.config.ts';
import { bench } from './bench/bench.ts';
import { dashboard } from './dashboard/dashboard.ts';

export default { ...config, plugins: [...config.plugins, dashboard(), bench()] };
