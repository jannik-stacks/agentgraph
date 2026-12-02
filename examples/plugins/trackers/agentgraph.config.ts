import config from '../../../agentgraph.config.ts';
import { comments } from '../comments.ts';
import { folder } from './folder.ts';

export default {
  ...config,
  plugins: [comments(), ...config.plugins.filter(p => p.name !== 'github'), folder()],
};
