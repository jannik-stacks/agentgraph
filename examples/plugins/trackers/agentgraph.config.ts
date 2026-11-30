import config from '../../../agentgraph.config.ts';
import { folder } from './folder.ts';

export default { ...config, plugins: [...config.plugins.filter(p => p.name !== 'github'), folder()] };
