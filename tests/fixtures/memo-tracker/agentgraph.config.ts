import config from '../../../agentgraph.config.ts';
import { memo } from './memo.ts';

export default { ...config, plugins: [...config.plugins.filter(p => p.name !== 'github'), memo()] };
